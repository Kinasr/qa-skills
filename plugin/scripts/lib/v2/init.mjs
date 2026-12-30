// @ts-check
// Bootstrap and configuration `init` mode engine for `qa.mjs`: exports `resolveDefaultQaRoot(cwd)`
// for `qa.mjs` (`projectPolicy: "optional"`), inspects `.qa/project.md` and the Agent pointer via
// `init state`, materializes v2 `.qa/` trees via `init apply --input <file>` through `writeQaV2`
// and `gitignore-line.mjs`, writes or upgrades the Agent pointer in `AGENTS.md` and
// `CLAUDE.md` via `init pointer --input <file>` through `changeset.mjs:writeAll`, and moves an
// older project to the current schema_version via `init migrate`.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { writeAll } from "../changeset.mjs";
import { readAccessSet } from "../access-read.mjs";
import { fileStanding, ignoredAfterAppend, resetFileStandingCache } from "../credential-source.mjs";
import { parseYaml } from "../dialect.mjs";
import { repositoryOf } from "../git-tree-raw.mjs";
import { appendIgnoreLines, ignoreLineProblem } from "../gitignore-line.mjs";
import { loadKnownSecrets } from "../header-credential.mjs";
import { splitFile } from "../markdown.mjs";
import { isContained, resolvesInside } from "../paths.mjs";
import {
  appendBlock,
  appendImport,
  detectPointer,
  hasImportLine,
  refusalForWrite,
  renderBlock,
  replaceBlock,
} from "./agent-pointer.mjs";
import { isUsageError, usageError } from "./args.mjs";
import { emptyOverlayState, summarizeLocalState } from "./local-overlay.mjs";
import { loadWorkingGraph } from "./graph-index.mjs";
import { lintGraph } from "./graph-lint.mjs";
import { normalizeText } from "./parse.mjs";
import { LINT_CODES, PASSTHROUGH_WRITE_CODES, SCHEMA_VERSION, computeContentHash, toPosix } from "./schema.mjs";
import { overlayLocalProject, parseLocalProject, readProject, validateAutomationFrontmatter, validateExecutionSettings } from "./schema-guard.mjs";
import { SYNC_DEFAULT_DEPS, countUnkeyedTests } from "./sync.mjs";
import { parseTrackerCapabilities } from "./tracker-publish-schema.mjs";
import { scanTextForSecrets, writeQaV2 } from "./write-qa.mjs";

/** @import { ChangesetWrite } from "../changeset.mjs" */
/** @import { KnownSecretInput } from "../credentials.mjs" */
/** @import { PointerDetection, PointerFile, PointerFileName } from "./agent-pointer.mjs" */
/** @import { V2Context, V2Mode, V2OptionalProjectContext, V2Result } from "./modes.mjs" */
/** @import { WorkingGraph } from "./graph-index.mjs" */
/** @import { Project } from "./schema-guard.mjs" */

/**
 * Refusal codes owned by `init` mode.
 * @type {readonly string[]}
 */
export const INIT_REFUSAL_CODES = Object.freeze([
  "schema_v1_unsupported",
  "schema_upgrade_required",
  "schema_malformed",
  "schema_newer",
  "migration_check_failed",
  "init_invalid_payload",
  "source_repos_invalid",
  "source_repo_local_path_forbidden",
  "source_repo_slug_invalid",
  "source_repo_slug_duplicate",
  "source_repo_same_repo_duplicate",
  "source_repo_remote_invalid",
  "source_repo_default_branch_invalid",
  "project_local_key_forbidden",
  "project_local_target_unknown",
  "project_local_source_repo_unknown",
  "project_local_source_repo_same_repo_conflict",
  "project_local_invalid",
  "access_local_invalid",
  "access_local_requires_access_md",
  "local_overlay_tracked",
  "local_overlay_not_ignored",
  "local_overlay_symlink_outside",
  "tracker_policy_invalid",
  "secret_detected",
  "write_failed",
  "pointer_invalid_payload",
  "pointer_file_changed",
  "pointer_not_writable",
]);

/**
 * Agent pointer status reported by `init state`.
 * @typedef {{
 *   status: "missing" | "present" | "outdated" | "edited" | "conflict",
 *   reason: "malformed_pointer" | "duplicate" | null,
 *   writable: boolean,
 *   not_writable_reason: "no_repository" | "qa_outside_repo" | "home_directory" | "outside_repo" | "unreadable" | null,
 *   target: PointerFileName | null,
 *   pointer: { file: PointerFileName, line: number, marked: boolean } | null,
 *   import: "not_needed" | "present" | "missing",
 *   files: Partial<Record<PointerFileName, string | null>>,
 *   package_scope: boolean,
 *   template_block: string,
 * }} AgentPointerState
 */

/**
 * Input payload accepted by `init pointer --input <file>`.
 * @typedef {{
 *   target: PointerFileName,
 *   write_pointer: boolean,
 *   add_import: boolean,
 *   expect: Partial<Record<PointerFileName, string | null>>,
 * }} PointerPayload
 */

/**
 * Structured refusal returned by `init` operations.
 * @typedef {{ code: string, hint: string, [fact: string]: unknown }} InitRefusal
 */

/**
 * Shallow write result at the `init` dependency seam.
 * @typedef {{ ok: true, written: string[], deleted: string[] } | { ok: false, refusal: InitRefusal }} InitWriteResult
 */

/**
 * File-system and writer dependencies for `initMode`.
 * @typedef {{
 *   exists: (path: string) => boolean,
 *   readFile: (path: string, encoding: "utf8") => string,
 *   mkdir: (path: string, options: { recursive: boolean }) => string | undefined,
 *   lstat: (path: string) => { isSymbolicLink(): boolean, isDirectory(): boolean },
 *   realpath: (path: string) => string,
 *   writeQa: (input: { root: string, writes: readonly { path: string, content: string, absent?: boolean }[], deletes?: readonly string[], expect_hashes?: Readonly<Record<string, string | null>>, check_only?: boolean }) => InitWriteResult,
 * }} InitFsDeps
 */

/**
 * Git and `.gitignore` dependencies for `initMode`.
 * @typedef {{
 *   repositoryOf: (dir: string) => { top: string, prefix: string } | null,
 *   appendIgnoreLines: (top: string, lines: readonly string[]) => { added: boolean },
 *   ignoreLineProblem: (line: string) => string | null,
 * }} InitGitDeps
 */

/**
 * Secret-loading dependencies for `initMode`.
 * @typedef {{
 *   loadKnownSecrets: (root: string) => { entries: KnownSecretInput[], headerNames: string[] },
 * }} InitScrubDeps
 */

/**
 * Injectable dependencies for `initMode`.
 * @typedef {{
 *   fs: InitFsDeps,
 *   git: InitGitDeps,
 *   scrub: InitScrubDeps,
 *   countUnkeyedTests: (qaRoot: string) => number | null,
 * }} InitDeps
 */

/**
 * Minimal FS/git callbacks consumed by `resolveRepoQaPrefix`.
 * @typedef {{
 *   exists: (path: string) => boolean,
 *   realpath: (path: string) => string,
 *   repositoryOf: (dir: string) => { top: string, prefix: string } | null,
 * }} RepoQaPrefixDeps
 */

const DROPPED_V1_PROJECT_KEYS = new Set([
  "commit_mode",
  "code_host",
  "pr",
  "roles",
  "tags",
  "custom_fields",
  "levels",
]);

const SCAFFOLD_DIRS = Object.freeze(["audits", "plans", "features"]);

const DEFAULT_CONVENTIONS_MD = [
  "# Conventions",
  "",
  "## General",
  "",
  "<!-- Example, not a rule: cases in the `pay` Feature get the tag `payments`. /qa-publish applies a tagging rule written here outside a comment. -->",
  "",
  "## Test Design",
  "",
  "## Test Code",
  "",
  "## Test Data & Execution",
  "",
  "## Bug Reports",
  "",
  "## Requirements & Deep Dive",
  "",
  "## Audit",
  "",
].join("\n");

const canonicalPath = realpathSync.native ?? realpathSync;

/** @type {InitDeps} */
export const INIT_DEFAULT_DEPS = {
  fs: {
    exists: existsSync,
    readFile: readFileSync,
    mkdir: mkdirSync,
    lstat: lstatSync,
    realpath: canonicalPath,
    writeQa: writeQaV2,
  },
  git: {
    repositoryOf,
    appendIgnoreLines,
    ignoreLineProblem,
  },
  scrub: {
    loadKnownSecrets: (root) => loadKnownSecrets(root, undefined, { verifyIgnored: false }),
  },
  countUnkeyedTests: (qaRoot) => countUnkeyedTests(SYNC_DEFAULT_DEPS, qaRoot),
};

/**
 * Resolves the default `.qa/` root for an uninitialized directory: `<repoTop>/.qa` inside a git
 * repository, or `<cwd>/.qa` outside git.
 * @param {string} cwd
 * @returns {string}
 */
export function resolveDefaultQaRoot(cwd) {
  return resolve(repositoryOf(cwd)?.top ?? cwd, ".qa");
}

/**
 * Resolves the git repository enclosing `qaRoot` and the repo-relative `.qa/` POSIX path when
 * contained inside `repo.top`, or `null` when outside a git repository.
 * @param {string} qaRoot
 * @param {RepoQaPrefixDeps} [deps]
 * @returns {{ top: string, relQa: string } | null}
 */
export function resolveRepoQaPrefix(
  qaRoot,
  deps = { exists: existsSync, realpath: canonicalPath, repositoryOf },
) {
  const absQa = resolve(qaRoot);
  const probeDir = deps.exists(absQa) ? absQa : dirname(absQa);
  const repo = deps.repositoryOf(probeDir);
  if (!repo) return null;
  const repoTopReal = deps.realpath(repo.top);
  const qaReal = deps.exists(absQa) ? deps.realpath(absQa) : resolve(deps.realpath(dirname(absQa)), ".qa");
  if (!isContained(repoTopReal, qaReal)) return null;
  const relQa = toPosix(relative(repoTopReal, qaReal)).replace(/\/+$/, "");
  if (!relQa || relQa === ".") return null;
  return { top: repoTopReal, relQa };
}

/**
 * Git's standing of each `.qa/` local file in `names`: `null` when git ignores it, or outside Git.
 * @param {{ top: string, relQa: string } | null} repo
 * @param {readonly string[]} names
 */
function localStandings(repo, names) {
  if (repo === null) return [];
  return names.map((name) => {
    const relPath = `${repo.relQa}/${name}`;
    const codes = { tracked: "local_overlay_tracked", notIgnored: "local_overlay_not_ignored" };
    return { name, relPath, standing: fileStanding(repo.top, relPath, codes, { skipOutsideRepo: true }) };
  });
}

/**
 * The refusal for the first local file git tracks, which no ignore line can fix, or `null`.
 * @param {{ top: string, relQa: string } | null} repo
 * @param {readonly string[]} names
 * @returns {InitRefusal | null}
 */
export function trackedLocalRefusal(repo, names) {
  for (const { name, standing } of localStandings(repo, names)) {
    if (standing?.code === "local_overlay_tracked") return { ...standing, path: name, hint: standing.message };
  }
  return null;
}

/**
 * The refusal for the first local file git would still not ignore with `lines` added to the root
 * `.gitignore`, or `null`. Changes nothing.
 * @param {{ top: string, relQa: string } | null} repo
 * @param {readonly string[]} names
 * @param {readonly string[]} lines
 * @returns {InitRefusal | null}
 */
export function unignoredLocalRefusal(repo, names, lines) {
  for (const { name, relPath, standing } of localStandings(repo, names)) {
    if (repo === null || standing === null) continue;
    try {
      if (ignoredAfterAppend(repo.top, relPath, lines)) continue;
    } catch (err) {
      const reason = /** @type {NodeJS.ErrnoException} */ (err)?.code ?? "unexpected error";
      return {
        code: "write_failed",
        path: name,
        hint: `Could not check whether git will ignore \`${name}\`: ${reason}.`,
      };
    }
    return { ...standing, path: name, hint: standing.message };
  }
  return null;
}

/**
 * Adds `lines` to the root `.gitignore`, then asks git about the real files: `unignoredLocalRefusal`
 * worked on a copy. On a refusal nothing may be written to `.qa/`, and `.gitignore` keeps the lines.
 * @param {(top: string, lines: readonly string[]) => { added: boolean }} append
 * @param {{ top: string, relQa: string } | null} repo
 * @param {readonly string[]} names
 * @param {readonly string[]} lines
 * @returns {{ added: boolean, refusal?: never } | { added?: never, refusal: InitRefusal }}
 */
export function addIgnoreLines(append, repo, names, lines) {
  if (repo === null || lines.length === 0) return { added: false };
  let added = false;
  try {
    added = append(repo.top, lines).added;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { refusal: { code: "write_failed", path: ".gitignore", hint: `Could not update \`.gitignore\`: ${reason}` } };
  }
  resetFileStandingCache(repo.top);
  for (const { name, standing } of localStandings(repo, names)) {
    if (standing !== null) return { refusal: { ...standing, path: name, hint: standing.message } };
  }
  return { added };
}

/**
 * Builds an exit-1 JSON refusal for `init` mode.
 * @param {InitRefusal} refusal
 * @returns {V2Result}
 */
function refuse(refusal) {
  return { exit: 1, json: { mode: "init", ok: false, refusals: [refusal] } };
}

/**
 * Checks whether a value is a plain non-array object.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Safely loads known secrets from `.qa/auth`, returning `[]` when absent.
 * @param {InitDeps} deps
 * @param {string} root
 * @returns {readonly KnownSecretInput[]}
 */
function safeKnownSecrets(deps, root) {
  try {
    return deps.scrub.loadKnownSecrets(root).entries;
  } catch {
    return [];
  }
}

/**
 * Reads optional frontmatter map from `project.md` text without failing on missing body.
 * @param {string} text
 * @returns {Record<string, unknown>}
 */
function readFrontmatterMap(text) {
  const doc = splitFile(normalizeText(text));
  if (!doc.frontmatter) return {};
  const parsed = parseYaml(doc.frontmatter.text, doc.frontmatter.firstLine);
  return parsed.data;
}

/**
 * Builds the JSON-serializable `project` summary returned by `init state`.
 * Exposes declared `source_repos` metadata (`slug`, `same_repo`, `remote`, `default_branch`)
 * without leaking machine-local checkout paths.
 * @param {Project} project
 * @param {Record<string, unknown>} fmData
 * @returns {Record<string, unknown>}
 */
function buildProjectSummary(project, fmData) {
  const automationProblem = validateAutomationFrontmatter(fmData);
  const diagnostics = automationProblem === null
    ? project.diagnostics
    : [
        ...project.diagnostics,
        {
          code: "automation_config_malformed",
          severity: "warning",
          path: "project.md",
          line: 1,
          ids: [],
          related: [],
          field: automationProblem.field,
          hint: automationProblem.hint,
        },
      ];
  return {
    schema_version: project.version,
    targets: project.targets,
    invalid_targets: project.invalidTargets,
    source_repos: project.sourceRepos.map((decl) => ({
      slug: decl.slug,
      same_repo: decl.same_repo,
      remote: decl.remote,
      default_branch: decl.default_branch,
    })),
    invalid_source_repos: project.invalidSourceRepos,
    ...(fmData.stack !== undefined && { stack: fmData.stack }),
    ...(fmData.test_runner !== undefined && { test_runner: fmData.test_runner }),
    ...(fmData.module_paths !== undefined && { module_paths: fmData.module_paths }),
    ...(fmData.annotation_map !== undefined && { annotation_map: fmData.annotation_map }),
    ...(fmData.automation_key_pattern !== undefined && { automation_key_pattern: fmData.automation_key_pattern }),
    ...(fmData.automation_key_mint !== undefined && { automation_key_mint: fmData.automation_key_mint }),
    diagnostics,
  };
}

/**
 * Strips dropped v1 top-level keys (`commit_mode`, `code_host`, `pr`, `roles`, `tags`,
 * `custom_fields`, `levels`) from `project.md` frontmatter while leaving v2 keys and prose intact.
 * @param {string} projectMd
 * @returns {string}
 */
function dropV1KeysFromProjectMd(projectMd) {
  const normalized = normalizeText(projectMd);
  const lines = normalized.split("\n");
  if (lines[0] !== "---") return projectMd;
  const closeIdx = lines.indexOf("---", 1);
  if (closeIdx < 0) return projectMd;

  const fmLines = lines.slice(1, closeIdx);
  /** @type {string[]} */
  const kept = [];
  let skipping = false;

  for (const line of fmLines) {
    const topMatch = /^([A-Za-z_][A-Za-z0-9_-]*):(?:\s|$)/.exec(line);
    if (topMatch) {
      skipping = DROPPED_V1_PROJECT_KEYS.has(topMatch[1]);
      if (!skipping) kept.push(line);
      continue;
    }
    if (skipping) {
      // Continuation lines (indented block value or blank line inside a skipped key) are dropped.
      if (/^\s*$/.test(line) || /^\s+/.test(line)) continue;
      skipping = false;
    }
    kept.push(line);
  }

  if (kept.length === fmLines.length) return projectMd;
  const lineEnding = projectMd.includes("\r\n") ? "\r\n" : "\n";
  return ["---", ...kept, "---", ...lines.slice(closeIdx + 1)].join(lineEnding);
}

/**
 * Maps a `writeQaV2` refusal into `INIT_REFUSAL_CODES`.
 * @param {InitRefusal} refusal
 * @returns {InitRefusal}
 */
function mapWriteRefusal(refusal) {
  if (INIT_REFUSAL_CODES.includes(refusal.code) || PASSTHROUGH_WRITE_CODES.includes(refusal.code)) return refusal;
  if (refusal.code === "invalid_input") {
    return { ...refusal, code: "init_invalid_payload" };
  }
  return { ...refusal, code: "write_failed" };
}

const SHA256_HEX = /^[0-9a-f]{64}$/;
const POINTER_PAYLOAD_KEYS = ["target", "write_pointer", "add_import", "expect"];
const CASE_INSENSITIVE_FS = process.platform === "win32" || process.platform === "darwin";

/**
 * Compares two real paths, ignoring case on Windows and macOS.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function sameRealPath(a, b) {
  return CASE_INSENSITIVE_FS ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * @typedef {{
 *   name: PointerFileName,
 *   state: "absent" | "readable" | "unreadable" | "outside_repo",
 *   realPath: string | null,
 *   sha256: string | null,
 *   body: string,
 *   hasBom: boolean,
 * }} ScannedGuidanceFile
 */

/**
 * Reads one guidance file (`AGENTS.md` or `CLAUDE.md`) inside `guidanceReal` per the spec's
 * containment, UTF-8, and BOM rules.
 * @param {string | null} guidanceReal
 * @param {PointerFileName} name
 * @param {string | null} repoTopReal
 * @returns {ScannedGuidanceFile}
 */
function readGuidanceFile(guidanceReal, name, repoTopReal) {
  if (guidanceReal === null) {
    return { name, state: "absent", realPath: null, sha256: null, body: "", hasBom: false };
  }
  const candidate = join(guidanceReal, name);
  /** @type {import("node:fs").Stats} */
  let st;
  try {
    st = lstatSync(candidate);
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException} */ (err).code;
    return {
      name,
      state: code === "ENOENT" ? "absent" : "unreadable",
      realPath: null,
      sha256: null,
      body: "",
      hasBom: false,
    };
  }

  let realPath = candidate;
  if (st.isSymbolicLink()) {
    try {
      realPath = canonicalPath(candidate);
    } catch {
      return { name, state: "unreadable", realPath: null, sha256: null, body: "", hasBom: false };
    }
    if (repoTopReal !== null && !isContained(repoTopReal, realPath)) {
      return { name, state: "outside_repo", realPath, sha256: null, body: "", hasBom: false };
    }
  }

  /** @type {Buffer} */
  let rawBytes;
  try {
    rawBytes = readFileSync(realPath);
  } catch {
    return { name, state: "unreadable", realPath, sha256: null, body: "", hasBom: false };
  }

  const sha256 = createHash("sha256").update(rawBytes).digest("hex");
  /** @type {string} */
  let decoded;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(rawBytes);
  } catch {
    return { name, state: "unreadable", realPath, sha256, body: "", hasBom: false };
  }

  const hasBom = decoded.startsWith("\uFEFF");
  const body = hasBom ? decoded.slice(1) : decoded;
  return { name, state: "readable", realPath, sha256, body, hasBom };
}

/**
 * Scans the guidance folder and builds both `AgentPointerState` and the raw file metadata used by
 * `runPointer`.
 * @param {string} qaRoot
 * @returns {{
 *   state: AgentPointerState,
 *   repoTop: string | null,
 *   guidanceReal: string | null,
 *   rawFiles: Record<PointerFileName, ScannedGuidanceFile>,
 *   detection: PointerDetection,
 * }}
 */
function scanAgentPointer(qaRoot) {
  const absQa = resolve(qaRoot);
  const guidanceDir = dirname(absQa);
  const prefix = resolveRepoQaPrefix(absQa);

  /** @type {string | null} */
  let repoTop = prefix ? prefix.top : null;
  /** @type {"no_repository" | "qa_outside_repo" | null} */
  let repoProblem = null;
  if (prefix === null) {
    const repo = existsSync(guidanceDir) ? repositoryOf(guidanceDir) : null;
    if (repo === null) {
      repoProblem = "no_repository";
    } else {
      repoTop = canonicalPath(repo.top);
      repoProblem = "qa_outside_repo";
    }
  }

  /** @type {string | null} */
  let guidanceReal = null;
  if (existsSync(guidanceDir)) {
    try {
      guidanceReal = canonicalPath(guidanceDir);
    } catch {
      guidanceReal = null;
    }
  }

  /** @type {string | null} */
  let homeReal = null;
  try {
    homeReal = canonicalPath(homedir());
  } catch {
    homeReal = null;
  }
  const isHomeDir = guidanceReal !== null && homeReal !== null && sameRealPath(guidanceReal, homeReal);

  const agents = readGuidanceFile(guidanceReal, "AGENTS.md", repoTop);
  const claudeRaw = readGuidanceFile(guidanceReal, "CLAUDE.md", repoTop);
  const sameRealFile =
    agents.realPath !== null &&
    claudeRaw.realPath !== null &&
    sameRealPath(agents.realPath, claudeRaw.realPath);

  /** @type {PointerFile[]} */
  const scanInputs = [];
  if (agents.state === "readable") scanInputs.push({ name: "AGENTS.md", body: agents.body });
  if (!sameRealFile && claudeRaw.state === "readable") scanInputs.push({ name: "CLAUDE.md", body: claudeRaw.body });

  const detection = detectPointer(scanInputs);

  /** @type {PointerFileName | null} */
  let target = null;
  if (detection.status !== "conflict" && detection.found !== null) {
    target = detection.found.file;
  } else if (agents.state !== "absent") {
    target = "AGENTS.md";
  } else if (!sameRealFile && claudeRaw.state !== "absent") {
    target = "CLAUDE.md";
  }

  /** @type {"not_needed" | "present" | "missing"} */
  let importStatus;
  if (target === "CLAUDE.md" || sameRealFile) {
    importStatus = "not_needed";
  } else if (claudeRaw.state === "readable" && hasImportLine(claudeRaw.body)) {
    importStatus = "present";
  } else {
    importStatus = "missing";
  }

  /** @type {Partial<Record<PointerFileName, string | null>>} */
  const files = {};
  if (target === null) {
    files["AGENTS.md"] = agents.sha256;
    files["CLAUDE.md"] = claudeRaw.sha256;
  } else if (target === "AGENTS.md" && importStatus === "missing") {
    files["AGENTS.md"] = agents.sha256;
    files["CLAUDE.md"] = claudeRaw.sha256;
  } else if (target === "AGENTS.md") {
    files["AGENTS.md"] = agents.sha256;
  } else {
    files["CLAUDE.md"] = claudeRaw.sha256;
  }

  /** @type {AgentPointerState["not_writable_reason"]} */
  let notWritableReason = null;
  if (repoProblem !== null) {
    notWritableReason = repoProblem;
  } else if (isHomeDir) {
    notWritableReason = "home_directory";
  } else {
    const fileKeys = /** @type {PointerFileName[]} */ (Object.keys(files));
    const rawMap = { "AGENTS.md": agents, "CLAUDE.md": claudeRaw };
    if (fileKeys.some((name) => rawMap[name].state === "outside_repo")) {
      notWritableReason = "outside_repo";
    } else if (
      fileKeys.some((name) => rawMap[name].state === "unreadable") ||
      agents.state === "unreadable" ||
      (!sameRealFile && claudeRaw.state === "unreadable")
    ) {
      notWritableReason = "unreadable";
    }
  }

  /** @type {AgentPointerState["pointer"]} */
  let pointer = null;
  if (detection.status === "conflict" && detection.reason === "malformed_pointer" && detection.malformedAt !== null) {
    pointer = {
      file: detection.malformedAt.file,
      line: detection.malformedAt.line,
      marked: detection.malformedAt.marked,
    };
  } else if (detection.found !== null) {
    pointer = {
      file: detection.found.file,
      line: detection.found.firstLine,
      marked: detection.found.marked,
    };
  }

  /** @type {AgentPointerState} */
  const state = {
    status: detection.status,
    reason: detection.reason,
    writable: notWritableReason === null,
    not_writable_reason: notWritableReason,
    target,
    pointer,
    import: importStatus,
    files,
    package_scope: repoTop !== null && guidanceReal !== null && !sameRealPath(guidanceReal, repoTop),
    template_block: renderBlock("\n"),
  };

  return {
    state,
    repoTop,
    guidanceReal,
    rawFiles: { "AGENTS.md": agents, "CLAUDE.md": claudeRaw },
    detection,
  };
}

/**
 * Builds the `AgentPointerState` object reported by `init state` and validated by `init pointer`.
 * @param {string} qaRoot
 * @returns {AgentPointerState}
 */
function buildAgentPointer(qaRoot) {
  return scanAgentPointer(qaRoot).state;
}

/**
 * Executes `qa.mjs init state [--root <dir>]`.
 * @param {InitDeps} deps
 * @param {V2OptionalProjectContext} ctx
 * @returns {V2Result}
 */
function runState(deps, ctx) {
  const projectPath = join(ctx.root, "project.md");
  /** @type {Project | null} */
  let project = ctx.project;
  /** @type {Record<string, unknown>} */
  let fmData = {};

  if (project === null && deps.fs.exists(projectPath)) {
    /** @type {string} */
    let rawText;
    try {
      rawText = deps.fs.readFile(projectPath, "utf8");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return refuse({ code: "write_failed", path: "project.md", hint: `Cannot read \`.qa/project.md\`: ${msg}` });
    }
    const read = readProject(rawText);
    if ("refusal" in read) {
      if (read.refusal.code !== "qa_missing") return refuse(read.refusal);
    } else {
      project = read.project;
      fmData = readFrontmatterMap(rawText);
    }
  } else if (project !== null && deps.fs.exists(projectPath)) {
    try {
      fmData = readFrontmatterMap(deps.fs.readFile(projectPath, "utf8"));
    } catch {
      fmData = {};
    }
  }

  const overlay = ctx.overlay ?? emptyOverlayState(project);
  const accessSet = readAccessSet(ctx.root, { checkStanding: false, validate: false });
  const local = summarizeLocalState(ctx.root, overlay, accessSet);
  const projectRefusal = validateExecutionSettings(fmData);

  return {
    exit: 0,
    json: {
      mode: "init",
      action: "state",
      ok: true,
      initialized: project !== null,
      existing_version: project ? project.version : null,
      qa_root: ctx.root,
      project: project ? buildProjectSummary(project, fmData) : null,
      unkeyed_tests: project ? deps.countUnkeyedTests(ctx.root) : null,
      agent_pointer: buildAgentPointer(ctx.root),
      local,
      ...(projectRefusal !== null && { project_refusal: projectRefusal }),
      ...(overlay.project_local_refusal !== null && { project_local_refusal: overlay.project_local_refusal }),
      ...(overlay.access_local_refusal !== null && { access_local_refusal: overlay.access_local_refusal }),
    },
  };
}

/**
 * Why a folder `init apply` scaffolds can't be made or used, or `null`.
 * @param {InitDeps} deps
 * @param {string} root The `.qa/` folder.
 * @returns {InitRefusal | null}
 */
function scaffoldProblem(deps, root) {
  if (!deps.fs.exists(root)) return null;
  for (const dirName of SCAFFOLD_DIRS) {
    if (!resolvesInside(root, dirName)) {
      return {
        code: "write_failed",
        path: dirName,
        hint: `Scaffold directory \`${dirName}/\` resolves outside \`.qa/\`.`,
      };
    }
    const absDir = join(root, dirName);
    if (!deps.fs.exists(absDir)) continue;
    const stat = deps.fs.lstat(absDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return {
        code: "write_failed",
        path: dirName,
        hint: `Scaffold path \`.qa/${dirName}\` exists and is not a real directory.`,
      };
    }
  }
  return null;
}

/**
 * Executes `qa.mjs init apply --input <file>`.
 * @param {InitDeps} deps
 * @param {V2OptionalProjectContext} ctx
 * @returns {V2Result}
 */
function runApply(deps, ctx) {
  const rawInputOpt = ctx.options.input;
  if (typeof rawInputOpt !== "string" || rawInputOpt.trim() === "") {
    throw usageError("`--input <file>` is required and must be a non-empty file path.", {
      mode: "init",
      action: "apply",
    });
  }

  /** @type {unknown} */
  let payload;
  try {
    payload = JSON.parse(ctx.readInput());
  } catch (error) {
    if (isUsageError(error)) throw error;
    return refuse({
      code: "init_invalid_payload",
      hint: "`--input` file must contain valid JSON `{ project_md?, project_local_md?, conventions_md?, gitignore_lines?, gitignore_local? }`.",
    });
  }

  if (!isPlainObject(payload)) {
    return refuse({
      code: "init_invalid_payload",
      field: "project_md",
      hint: "`--input` JSON must be an object `{ project_md?, project_local_md?, conventions_md?, gitignore_lines?, gitignore_local? }`.",
    });
  }

  const hasProjectMd = payload.project_md !== undefined;
  if (hasProjectMd && (typeof payload.project_md !== "string" || payload.project_md.trim() === "")) {
    return refuse({
      code: "init_invalid_payload",
      field: "project_md",
      hint: "`project_md` must be a non-empty string when provided.",
    });
  }

  const hasProjectLocalMd = payload.project_local_md !== undefined;
  if (hasProjectLocalMd && typeof payload.project_local_md !== "string") {
    return refuse({
      code: "init_invalid_payload",
      field: "project_local_md",
      hint: "`project_local_md` must be a string when provided.",
    });
  }

  if (payload.conventions_md !== undefined && typeof payload.conventions_md !== "string") {
    return refuse({
      code: "init_invalid_payload",
      field: "conventions_md",
      hint: "`conventions_md` must be a string when provided.",
    });
  }

  if (payload.gitignore_local !== undefined && typeof payload.gitignore_local !== "boolean") {
    return refuse({
      code: "init_invalid_payload",
      field: "gitignore_local",
      hint: "`gitignore_local` must be a boolean when provided.",
    });
  }
  const wantsGitignoreLocal = payload.gitignore_local === true;

  if (!hasProjectMd && !hasProjectLocalMd && !wantsGitignoreLocal) {
    return refuse({
      code: "init_invalid_payload",
      field: "project_md",
      hint: "`--input` JSON must include `project_md`, `project_local_md`, or `gitignore_local: true`.",
    });
  }

  /** @type {string[] | undefined} */
  let extraGitignoreLines;
  if (payload.gitignore_lines !== undefined) {
    if (!Array.isArray(payload.gitignore_lines) || !payload.gitignore_lines.every((l) => typeof l === "string")) {
      return refuse({
        code: "init_invalid_payload",
        field: "gitignore_lines",
        hint: "`gitignore_lines` must be an array of root-anchored `.gitignore` line strings.",
      });
    }
    for (const line of payload.gitignore_lines) {
      const problem = deps.git.ignoreLineProblem(line);
      if (problem !== null) {
        return refuse({
          code: "init_invalid_payload",
          field: "gitignore_lines",
          line,
          hint: `Invalid \`.gitignore\` line \`${line}\`: ${problem}.`,
        });
      }
    }
    extraGitignoreLines = payload.gitignore_lines;
  }

  const repoInfo = resolveRepoQaPrefix(ctx.root, {
    exists: deps.fs.exists,
    realpath: deps.fs.realpath,
    repositoryOf: deps.git.repositoryOf,
  });

  // The local files this call writes, or offers to ignore.
  const localNames = hasProjectLocalMd ? ["project.local.md"] : wantsGitignoreLocal ? ["project.local.md", "access.local.md"] : [];
  const trackedRefusal = trackedLocalRefusal(repoInfo, localNames);
  if (trackedRefusal !== null) return refuse(trackedRefusal);

  const knownSecrets = safeKnownSecrets(deps, ctx.root);
  /** @type {Project | null} */
  let sharedProject = null;
  /** @type {Array<{ path: string, content: string }>} */
  const writes = [];

  if (hasProjectMd) {
    const projectMd = /** @type {string} */ (payload.project_md);
    const projectFmData = readFrontmatterMap(projectMd);
    const rawProjectSecret = scanTextForSecrets(
      "project.md",
      projectMd,
      knownSecrets,
      projectFmData,
    );
    if (rawProjectSecret !== null) return refuse(rawProjectSecret);

    const rawRead = readProject(projectMd);
    if ("refusal" in rawRead) {
      return refuse({ ...rawRead.refusal, path: "project.md" });
    }
    if (projectFmData.tracker !== undefined) {
      const capRes = parseTrackerCapabilities(projectFmData.tracker);
      if (!capRes.ok) {
        return refuse({ ...capRes.refusal, path: "project.md" });
      }
    }
    const automationRefusal = validateAutomationFrontmatter(projectFmData);
    if (automationRefusal !== null) {
      return refuse(automationRefusal);
    }
    if (rawRead.project.invalidTargets.length > 0) {
      return refuse({
        code: "schema_malformed",
        path: "project.md",
        invalid_targets: rawRead.project.invalidTargets,
        hint: `Invalid \`targets\` in \`project.md\`: ${rawRead.project.invalidTargets.map((t) => `${t.key} (${t.reason})`).join("; ")}.`,
      });
    }
    if (rawRead.project.invalidSourceRepos.length > 0) {
      const first = rawRead.project.invalidSourceRepos[0];
      return refuse({
        code: first.code,
        path: "project.md",
        key: first.key,
        invalid_source_repos: rawRead.project.invalidSourceRepos,
        hint: first.reason,
      });
    }
    const executionRefusal = validateExecutionSettings(projectFmData);
    if (executionRefusal !== null) {
      return refuse(executionRefusal);
    }
    sharedProject = rawRead.project;
    writes.push({ path: "project.md", content: dropV1KeysFromProjectMd(projectMd) });
  } else if (hasProjectLocalMd) {
    const projectPath = join(ctx.root, "project.md");
    if (!deps.fs.exists(projectPath)) {
      const missing = readProject(null);
      if ("refusal" in missing) return refuse(missing.refusal);
    }
    /** @type {string} */
    let existingProjectText;
    try {
      existingProjectText = deps.fs.readFile(projectPath, "utf8");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return refuse({ code: "write_failed", path: "project.md", hint: `Cannot read \`.qa/project.md\`: ${msg}` });
    }
    const existingRead = readProject(existingProjectText);
    if ("refusal" in existingRead) return refuse(existingRead.refusal);
    sharedProject = existingRead.project;
  }

  const conventionsPath = join(ctx.root, "conventions.md");
  if (typeof payload.conventions_md === "string") {
    const convSecret = scanTextForSecrets("conventions.md", payload.conventions_md, knownSecrets);
    if (convSecret !== null) return refuse(convSecret);
    writes.push({ path: "conventions.md", content: payload.conventions_md });
  } else if (hasProjectMd && !deps.fs.exists(conventionsPath)) {
    writes.push({ path: "conventions.md", content: DEFAULT_CONVENTIONS_MD });
  }

  if (hasProjectLocalMd) {
    const localMd = /** @type {string} */ (payload.project_local_md);
    const localTextSecret = scanTextForSecrets("project.local.md", localMd, knownSecrets);
    if (localTextSecret !== null) return refuse(localTextSecret);

    const parsedLocal = parseLocalProject(localMd);
    if ("refusal" in parsedLocal) return refuse(parsedLocal.refusal);

    const localFmSecret = scanTextForSecrets(
      "project.local.md",
      "",
      knownSecrets,
      readFrontmatterMap(localMd),
    );
    if (localFmSecret !== null) return refuse(localFmSecret);

    const merged = overlayLocalProject(/** @type {Project} */ (sharedProject), parsedLocal);
    if ("refusal" in merged) return refuse(merged.refusal);

    writes.push({ path: "project.local.md", content: localMd });
  }

  // Every refusal that can be known comes before `.gitignore` changes. After that the command stops
  // only when git turns out not to ignore a local file after all, or when a write fails; `.gitignore`
  // then keeps the added lines.
  /** @type {string[]} */
  const ignoreLines = [];
  if (repoInfo !== null) {
    if (hasProjectMd) {
      ignoreLines.push(`/${repoInfo.relQa}/auth`, `/${repoInfo.relQa}/.cache/`);
    }
    if (extraGitignoreLines !== undefined) {
      ignoreLines.push(...extraGitignoreLines);
    }
    if (wantsGitignoreLocal) {
      ignoreLines.push(`/${repoInfo.relQa}/project.local.md`, `/${repoInfo.relQa}/access.local.md`);
    }
  }

  const unignored = unignoredLocalRefusal(repoInfo, localNames, ignoreLines);
  if (unignored !== null) return refuse(unignored);

  const scaffolds = hasProjectMd || writes.length > 0;
  if (writes.length > 0) {
    const checked = deps.fs.writeQa({ root: ctx.root, writes, check_only: true });
    if (!checked.ok) return refuse(mapWriteRefusal(checked.refusal));
  }
  if (scaffolds) {
    const problem = scaffoldProblem(deps, ctx.root);
    if (problem !== null) return refuse(problem);
  }

  const ignored = addIgnoreLines(deps.git.appendIgnoreLines, repoInfo, localNames, ignoreLines);
  if (ignored.refusal) return refuse(ignored.refusal);

  /** @type {string[]} */
  let written = [];
  if (writes.length > 0) {
    const writeRes = deps.fs.writeQa({ root: ctx.root, writes });
    if (!writeRes.ok) {
      return refuse(mapWriteRefusal(writeRes.refusal));
    }
    written = writeRes.written;
  }

  if (scaffolds) {
    for (const dirName of SCAFFOLD_DIRS) {
      try {
        deps.fs.mkdir(join(ctx.root, dirName), { recursive: true });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return refuse({
          code: "write_failed",
          path: dirName,
          hint: `Could not create \`.qa/${dirName}/\`: ${msg}`,
        });
      }
    }
  }

  return {
    exit: 0,
    json: {
      mode: "init",
      action: "apply",
      ok: true,
      qa_root: ctx.root,
      written,
      gitignore_updated: ignored.added,
    },
  };
}

/**
 * Validates the `init pointer --input <file>` payload shape before checking filesystem state.
 * @param {unknown} raw
 * @returns {{ ok: true, payload: PointerPayload } | { ok: false, refusal: InitRefusal }}
 */
function parsePointerPayload(raw) {
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      refusal: {
        code: "pointer_invalid_payload",
        field: "input",
        hint: "`--input` JSON must be an object `{ target, write_pointer, add_import, expect }`.",
      },
    };
  }

  for (const key of Object.keys(raw)) {
    if (!POINTER_PAYLOAD_KEYS.includes(key)) {
      return {
        ok: false,
        refusal: {
          code: "pointer_invalid_payload",
          field: key,
          hint: `Unknown key \`${key}\` in \`init pointer\` payload.`,
        },
      };
    }
  }

  if (raw.target !== "AGENTS.md" && raw.target !== "CLAUDE.md") {
    return {
      ok: false,
      refusal: {
        code: "pointer_invalid_payload",
        field: "target",
        hint: '`target` must be `"AGENTS.md"` or `"CLAUDE.md"`.',
      },
    };
  }

  if (typeof raw.write_pointer !== "boolean") {
    return {
      ok: false,
      refusal: {
        code: "pointer_invalid_payload",
        field: "write_pointer",
        hint: "`write_pointer` must be a boolean.",
      },
    };
  }

  if (typeof raw.add_import !== "boolean") {
    return {
      ok: false,
      refusal: {
        code: "pointer_invalid_payload",
        field: "add_import",
        hint: "`add_import` must be a boolean.",
      },
    };
  }

  if (!raw.write_pointer && !raw.add_import) {
    return {
      ok: false,
      refusal: {
        code: "pointer_invalid_payload",
        field: "write_pointer",
        hint: "At least one of `write_pointer` or `add_import` must be true.",
      },
    };
  }

  if (!isPlainObject(raw.expect)) {
    return {
      ok: false,
      refusal: {
        code: "pointer_invalid_payload",
        field: "expect",
        hint: "`expect` must be an object mapping file names to SHA-256 hex strings or `null`.",
      },
    };
  }

  for (const val of Object.values(raw.expect)) {
    if (val !== null && (typeof val !== "string" || !SHA256_HEX.test(val))) {
      return {
        ok: false,
        refusal: {
          code: "pointer_invalid_payload",
          field: "expect",
          hint: "`expect` values must be 64-character lowercase SHA-256 hex strings or `null`.",
        },
      };
    }
  }

  return { ok: true, payload: /** @type {PointerPayload} */ (raw) };
}

/**
 * Executes `qa.mjs init pointer --input <file>`.
 * @param {InitDeps} deps
 * @param {V2OptionalProjectContext} ctx
 * @returns {V2Result}
 */
function runPointer(deps, ctx) {
  const rawInputOpt = ctx.options.input;
  if (typeof rawInputOpt !== "string" || rawInputOpt.trim() === "") {
    throw usageError("`--input <file>` is required and must be a non-empty file path.", {
      mode: "init",
      action: "pointer",
    });
  }

  /** @type {unknown} */
  let rawPayload;
  try {
    rawPayload = JSON.parse(ctx.readInput());
  } catch {
    return refuse({
      code: "pointer_invalid_payload",
      field: "input",
      hint: "`--input` file must be readable JSON `{ target, write_pointer, add_import, expect }`.",
    });
  }

  const parsed = parsePointerPayload(rawPayload);
  if (!parsed.ok) return refuse(parsed.refusal);
  const { payload } = parsed;

  if (!deps.fs.exists(join(ctx.root, "project.md"))) {
    return refuse({
      code: "pointer_not_writable",
      reason: "qa_missing",
      hint: "`.qa/project.md` does not exist; run `init apply` first.",
    });
  }

  const scan = scanAgentPointer(ctx.root);
  const { state } = scan;

  if (!state.writable) {
    return refuse({
      code: "pointer_not_writable",
      reason: state.not_writable_reason,
      hint: `Cannot write Agent pointer here (${state.not_writable_reason}).`,
    });
  }

  if (state.status === "conflict") {
    return refuse({
      code: "pointer_not_writable",
      reason: state.reason,
      hint: `Cannot write Agent pointer while status is \`conflict\` (${state.reason}).`,
    });
  }

  if (state.target !== null && state.target !== payload.target) {
    return refuse({
      code: "pointer_invalid_payload",
      field: "target",
      hint: `\`target\` must match the detected target \`${state.target}\`.`,
    });
  }

  if (payload.write_pointer && state.status === "edited") {
    return refuse({
      code: "pointer_not_writable",
      reason: "edited",
      hint: "Existing Agent pointer was edited by hand; merge or remove it manually and rerun `init state`.",
    });
  }

  if (payload.add_import && (payload.target !== "AGENTS.md" || state.import !== "missing")) {
    return refuse({
      code: "pointer_invalid_payload",
      field: "add_import",
      hint: "`add_import` requires `target: \"AGENTS.md\"` and `import: \"missing\"`.",
    });
  }

  /** @type {PointerFileName[]} */
  const writeTargets = [];
  if (payload.write_pointer) writeTargets.push(payload.target);
  if (payload.add_import) writeTargets.push("CLAUDE.md");

  const expectKeys = Object.keys(payload.expect).sort();
  const expectedKeys = [...writeTargets].sort();
  if (expectKeys.length !== expectedKeys.length || expectKeys.some((k, i) => k !== expectedKeys[i])) {
    return refuse({
      code: "pointer_invalid_payload",
      field: "expect",
      hint: "`expect` keys must match exactly the files this call writes.",
    });
  }

  const repoTop = /** @type {string} */ (scan.repoTop);
  const guidanceReal = /** @type {string} */ (scan.guidanceReal);
  const relFor = (/** @type {PointerFileName} */ name) => {
    const info = scan.rawFiles[name];
    return toPosix(relative(repoTop, info.realPath ?? join(guidanceReal, name)));
  };

  for (const name of writeTargets) {
    const info = scan.rawFiles[name];
    if (payload.expect[name] !== info.sha256) {
      return refuse({
        code: "pointer_file_changed",
        path: relFor(name),
        hint: `\`${relFor(name)}\` changed after \`init state\`; rerun \`init state\` and confirm again.`,
      });
    }
  }

  /** @type {ChangesetWrite[]} */
  const writes = [];
  if (payload.write_pointer) {
    const info = scan.rawFiles[payload.target];
    const relPath = relFor(payload.target);
    if (state.status === "missing") {
      if (info.state === "absent") {
        writes.push({ path: relPath, text: renderBlock("\n"), absent: true });
      } else {
        const nextBody = appendBlock(info.body);
        writes.push({ path: relPath, text: (info.hasBom ? "\uFEFF" : "") + nextBody });
      }
    } else if (state.status === "outdated" && scan.detection.found !== null) {
      const nextBody = replaceBlock(info.body, scan.detection.found);
      writes.push({ path: relPath, text: (info.hasBom ? "\uFEFF" : "") + nextBody });
    }
  }

  if (payload.add_import) {
    const info = scan.rawFiles["CLAUDE.md"];
    const relPath = relFor("CLAUDE.md");
    if (info.state === "absent") {
      writes.push({ path: relPath, text: appendImport(null), absent: true });
    } else {
      const nextBody = appendImport(info.body);
      writes.push({ path: relPath, text: (info.hasBom ? "\uFEFF" : "") + nextBody });
    }
  }

  if (writes.length === 0) {
    return {
      exit: 0,
      json: {
        mode: "init",
        action: "pointer",
        ok: true,
        written: [],
        agent_pointer: state,
      },
    };
  }

  const writeRes = writeAll(repoTop, { writes }, ctx.root);
  const writeRefusal = refusalForWrite(writeRes);
  if (writeRefusal !== null) return refuse(writeRefusal);

  return {
    exit: 0,
    json: {
      mode: "init",
      action: "pointer",
      ok: true,
      written: writes.map((w) => w.path),
      agent_pointer: buildAgentPointer(ctx.root),
    },
  };
}

/**
 * The lint errors that stop a migration when `working` is read as `project`.
 * @param {WorkingGraph} working
 * @param {Project} project
 */
function migrationErrors(working, project) {
  return lintGraph(working.graph, project).filter((d) => d.severity === "error");
}

/**
 * Refuses a migration with what its check found.
 * @param {"before" | "after"} stage
 * @param {ReturnType<typeof lintGraph>} errors
 * @param {string[]} unreadable
 * @returns {V2Result}
 */
function refuseMigration(stage, errors, unreadable = []) {
  return refuse({
    code: "migration_check_failed",
    stage,
    diagnostics: errors.map((d) => ({ ...d, hint: LINT_CODES[d.code].hint })),
    ...(unreadable.length > 0 && { unreadable }),
    hint: stage === "before"
      ? "The project has errors, so nothing was changed. Fix them and run the migration again."
      : `The project would have errors at schema_version ${SCHEMA_VERSION}, so nothing was changed. Fix them and run the migration again.`,
  });
}

/**
 * Executes `qa.mjs init migrate`: moves a schema_version 9 or 10 project to the current version.
 * The only change is `schema_version` in `project.md`. The project is checked as it stands, then
 * as it would read after the change, and nothing is written unless both checks pass. Nothing is
 * staged or committed.
 * @param {InitDeps} deps
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runMigrate(deps, ctx) {
  const text = String(deps.fs.readFile(join(ctx.root, "project.md"), "utf8"));
  const read = readProject(text);
  if ("refusal" in read) return refuse(read.refusal);
  const from = read.project.version;
  const done = (/** @type {string[]} */ written) => ({
    exit: 0,
    json: { mode: "init", action: "migrate", ok: true, from, to: SCHEMA_VERSION, changed: written.length > 0, written },
  });
  if (from === SCHEMA_VERSION) return done([]);

  const working = loadWorkingGraph(ctx.root);
  if ("refusal" in working) return refuse(working.refusal);
  // `automation: never` is an error only until the move, so it does not stop it.
  const before = migrationErrors(working, read.project).filter((d) => d.code !== "case_automation_unsupported");
  if (before.length > 0 || working.unreadable.length > 0) return refuseMigration("before", before, working.unreadable);

  const next = text.replace(/^(schema_version:[ \t]*)\d+/m, `$1${SCHEMA_VERSION}`);
  const reread = readProject(next);
  if ("refusal" in reread) return refuse(reread.refusal);
  const after = migrationErrors(working, reread.project);
  if (reread.project.version !== SCHEMA_VERSION || after.length > 0) return refuseMigration("after", after);

  const result = deps.fs.writeQa({
    root: ctx.root,
    writes: [{ path: "project.md", content: next }],
    expect_hashes: { "project.md": computeContentHash(text) },
  });
  if (!result.ok) return refuse(mapWriteRefusal(result.refusal));
  return done(["project.md"]);
}

/**
 * The `init` mode for `qa.mjs` (`state`, `apply`, `pointer`, `migrate`).
 * @param {InitDeps} [deps]
 * @returns {V2Mode}
 */
export function initMode(deps = INIT_DEFAULT_DEPS) {
  return {
    usage: "init <state | apply --input <file> | pointer --input <file> | migrate>",
    projectPolicy: "optional",
    localOverlayPolicy: "report",
    actions: {
      state: {
        usage: "init state [--root <dir>]",
        options: {},
        positionals: { min: 0, max: 0 },
        projectPolicy: "optional",
        localOverlayPolicy: "report",
        run: (_args, ctx) => runState(deps, ctx),
      },
      apply: {
        usage: "init apply --input <file>",
        options: { input: "value" },
        positionals: { min: 0, max: 0 },
        projectPolicy: "optional",
        localOverlayPolicy: "report",
        run: (_args, ctx) => runApply(deps, ctx),
      },
      pointer: {
        usage: "init pointer --input <file>",
        options: { input: "value" },
        positionals: { min: 0, max: 0 },
        projectPolicy: "optional",
        localOverlayPolicy: "report",
        run: (_args, ctx) => runPointer(deps, ctx),
      },
      migrate: {
        usage: "init migrate [--root <dir>]",
        options: {},
        positionals: { min: 0, max: 0 },
        projectPolicy: "required",
        localOverlayPolicy: "report",
        run: (_args, ctx) => runMigrate(deps, ctx),
      },
    },
  };
}
