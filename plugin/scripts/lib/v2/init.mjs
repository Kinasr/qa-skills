// @ts-check
// Bootstrap and configuration `init` mode engine for `qa.mjs` (Wave 4 PR 1): exports
// `resolveDefaultQaRoot(cwd)` for `qa.mjs` (`projectPolicy: "optional"`), inspects `.qa/project.md`
// via `init state`, and materializes v2 `.qa/` trees via `init apply --input <file>` through
// `writeQaV2` and `gitignore-line.mjs`.
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { parseYaml } from "../dialect.mjs";
import { repositoryOf } from "../git-tree-raw.mjs";
import { appendIgnoreLine, ignoreLineProblem } from "../gitignore-line.mjs";
import { loadKnownSecrets } from "../header-credential.mjs";
import { splitFile } from "../markdown.mjs";
import { isContained, resolvesInside } from "../paths.mjs";
import { isUsageError, usageError } from "./args.mjs";
import { normalizeText } from "./parse.mjs";
import { toPosix } from "./schema.mjs";
import { readProject } from "./schema-guard.mjs";
import { scanTextForSecrets, writeQaV2 } from "./write-qa.mjs";

/** @import { KnownSecretInput } from "../credentials.mjs" */
/** @import { V2Mode, V2OptionalProjectContext, V2Result } from "./modes.mjs" */
/** @import { Project } from "./schema-guard.mjs" */

/**
 * Refusal codes owned by `init` mode.
 * @type {readonly string[]}
 */
export const INIT_REFUSAL_CODES = Object.freeze([
  "schema_v1_unsupported",
  "schema_malformed",
  "schema_newer",
  "init_invalid_payload",
  "secret_detected",
  "write_failed",
]);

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
 *   writeQa: (input: { root: string, writes: readonly { path: string, content: string, absent?: boolean }[], deletes?: readonly string[] }) => InitWriteResult,
 * }} InitFsDeps
 */

/**
 * Git and `.gitignore` dependencies for `initMode`.
 * @typedef {{
 *   repositoryOf: (dir: string) => { top: string, prefix: string } | null,
 *   appendIgnoreLine: (top: string, line: string) => { added: boolean },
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
    appendIgnoreLine,
    ignoreLineProblem,
  },
  scrub: {
    loadKnownSecrets: (root) => loadKnownSecrets(root, undefined, { verifyIgnored: false }),
  },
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
 * @param {Project} project
 * @param {Record<string, unknown>} fmData
 * @returns {Record<string, unknown>}
 */
function buildProjectSummary(project, fmData) {
  return {
    schema_version: project.version,
    targets: project.targets,
    invalid_targets: project.invalidTargets,
    ...(fmData.stack !== undefined && { stack: fmData.stack }),
    ...(fmData.test_runner !== undefined && { test_runner: fmData.test_runner }),
    ...(fmData.module_paths !== undefined && { module_paths: fmData.module_paths }),
    ...(fmData.annotation_map !== undefined && { annotation_map: fmData.annotation_map }),
    ...(fmData.automation_key_pattern !== undefined && { automation_key_pattern: fmData.automation_key_pattern }),
    ...(fmData.automation_key_mint !== undefined && { automation_key_mint: fmData.automation_key_mint }),
    diagnostics: project.diagnostics,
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
  if (INIT_REFUSAL_CODES.includes(refusal.code)) return refusal;
  if (refusal.code === "invalid_input") {
    return { ...refusal, code: "init_invalid_payload" };
  }
  return { ...refusal, code: "write_failed" };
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
    },
  };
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
      hint: "`--input` file must contain valid JSON `{ project_md, conventions_md?, gitignore_lines? }`.",
    });
  }

  if (!isPlainObject(payload) || typeof payload.project_md !== "string" || payload.project_md.trim() === "") {
    return refuse({
      code: "init_invalid_payload",
      field: "project_md",
      hint: "`--input` JSON must include a non-empty string `project_md`.",
    });
  }

  if (payload.conventions_md !== undefined && typeof payload.conventions_md !== "string") {
    return refuse({
      code: "init_invalid_payload",
      field: "conventions_md",
      hint: "`conventions_md` must be a string when provided.",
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

  const knownSecrets = safeKnownSecrets(deps, ctx.root);
  const rawProjectSecret = scanTextForSecrets(
    "project.md",
    payload.project_md,
    knownSecrets,
    readFrontmatterMap(payload.project_md),
  );
  if (rawProjectSecret !== null) return refuse(rawProjectSecret);

  const rawRead = readProject(payload.project_md);
  if ("refusal" in rawRead) {
    return refuse({ ...rawRead.refusal, path: "project.md" });
  }
  if (rawRead.project.invalidTargets.length > 0) {
    return refuse({
      code: "schema_malformed",
      path: "project.md",
      invalid_targets: rawRead.project.invalidTargets,
      hint: `Invalid \`targets\` in \`project.md\`: ${rawRead.project.invalidTargets.map((t) => `${t.key} (${t.reason})`).join("; ")}.`,
    });
  }

  const cleanedProjectMd = dropV1KeysFromProjectMd(payload.project_md);
  /** @type {Array<{ path: string, content: string }>} */
  const writes = [{ path: "project.md", content: cleanedProjectMd }];

  const conventionsPath = join(ctx.root, "conventions.md");
  if (typeof payload.conventions_md === "string") {
    writes.push({ path: "conventions.md", content: payload.conventions_md });
  } else if (!deps.fs.exists(conventionsPath)) {
    writes.push({ path: "conventions.md", content: DEFAULT_CONVENTIONS_MD });
  }

  const writeRes = deps.fs.writeQa({ root: ctx.root, writes });
  if (!writeRes.ok) {
    return refuse(mapWriteRefusal(writeRes.refusal));
  }

  for (const dirName of SCAFFOLD_DIRS) {
    const absDir = join(ctx.root, dirName);
    if (!resolvesInside(ctx.root, dirName)) {
      return refuse({
        code: "write_failed",
        path: dirName,
        hint: `Scaffold directory \`${dirName}/\` resolves outside \`.qa/\`.`,
      });
    }
    if (deps.fs.exists(absDir)) {
      const stat = deps.fs.lstat(absDir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        return refuse({
          code: "write_failed",
          path: dirName,
          hint: `Scaffold path \`.qa/${dirName}\` exists and is not a real directory.`,
        });
      }
      continue;
    }
    try {
      deps.fs.mkdir(absDir, { recursive: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return refuse({
        code: "write_failed",
        path: dirName,
        hint: `Could not create \`.qa/${dirName}/\`: ${msg}`,
      });
    }
  }

  let gitignoreUpdated = false;
  const repoInfo = resolveRepoQaPrefix(ctx.root, {
    exists: deps.fs.exists,
    realpath: deps.fs.realpath,
    repositoryOf: deps.git.repositoryOf,
  });
  if (repoInfo !== null) {
    const defaultLines = [`/${repoInfo.relQa}/auth`, `/${repoInfo.relQa}/.cache/`];
    const allLines = extraGitignoreLines === undefined
      ? defaultLines
      : [...new Set([...defaultLines, ...extraGitignoreLines])];
    for (const line of allLines) {
      try {
        const res = deps.git.appendIgnoreLine(repoInfo.top, line);
        if (res.added) gitignoreUpdated = true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return refuse({
          code: "write_failed",
          path: ".gitignore",
          hint: `Could not update \`.gitignore\`: ${msg}`,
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
      written: writeRes.written,
      gitignore_updated: gitignoreUpdated,
    },
  };
}

/**
 * The `init` mode for `qa.mjs` (`state`, `apply`).
 * @param {InitDeps} [deps]
 * @returns {V2Mode}
 */
export function initMode(deps = INIT_DEFAULT_DEPS) {
  return {
    usage: "init <state | apply --input <file>>",
    projectPolicy: "optional",
    actions: {
      state: {
        usage: "init state [--root <dir>]",
        options: {},
        positionals: { min: 0, max: 0 },
        projectPolicy: "optional",
        run: (_args, ctx) => runState(deps, ctx),
      },
      apply: {
        usage: "init apply --input <file>",
        options: { input: "value" },
        positionals: { min: 0, max: 0 },
        projectPolicy: "optional",
        run: (_args, ctx) => runApply(deps, ctx),
      },
    },
  };
}
