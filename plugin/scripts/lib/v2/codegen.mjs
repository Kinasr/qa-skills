// @ts-check
// Automation generation `codegen` mode engine for `qa.mjs`:
// `codegen brief <scope...> [--target <name>] [--port <n>]` resolves target, stack/runner, matching
// `@AutomationKey`s via `../code-index.mjs` + `../stack.mjs`, Case claims, and conventions;
// `codegen write --input <file>` guards test source edits via `../edit-guard.mjs` +
// `../secret-scan.mjs`, enforces `automates:`-only updates on `### tc_<8>` blocks, validates
// automation keys + touched-scope graph lint, and writes `.qa/features/` via `writeQaV2`.
// On an agent-assisted stack (ADR-0089) keys come from `../key-search.mjs`, and a new link also needs
// its test to pass through the project's own command.
// Uniform `noGitCommit`: zero `pr.mjs` / `pr-git.mjs` / `--pr` / `commitViaCli` usage.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { buildCodeIndex, keyPatterns } from "../code-index.mjs";
import { scrubText } from "../credentials.mjs";
import { isMap, parseYaml } from "../dialect.mjs";
import { checkEdits } from "../edit-guard.mjs";
import { isTracked, repositoryOf, runGit } from "../git.mjs";
import { loadKnownSecrets } from "../header-credential.mjs";
import { keyReader, searchKeys } from "../key-search.mjs";
import { parseMintRecipe, prefixRule, resolveAutomationKeyMode } from "../keys.mjs";
import { splitFile } from "../markdown.mjs";
import { isSafeRelativePath, resolvesInside } from "../paths.mjs";
import { isPort } from "../port-range.mjs";
import { newRunId } from "../run-dir.mjs";
import { agentAssistedRunnerProblem, defaultRunnerConfig } from "../runners/descriptors.mjs";
import { addedCredential } from "../secret-scan.mjs";
import { isAgentAssisted, resolveAdapter, testRunnerMatchesStack } from "../stack.mjs";
import { proveSelection } from "../test-proof.mjs";
import { isUsageError, usageError } from "./args.mjs";
import {
  compileBindAutomatesPatches,
  compilePatchSafely,
  normalizeBindAutomates,
  normalizeExpectHashes,
} from "./block-patch.mjs";
import { createConventionsScrubber, readConventionsTopics } from "./conventions.mjs";
import { lintModifiedFeatures, makeReadQaText } from "./feature.mjs";
import { byCodeUnit, lookup, outbound } from "./graph.mjs";
import { loadWorkingGraph } from "./graph-index.mjs";
import { agentAssistedFacts, failedProofText, proveKeys, selectFoundKeys, testCommand } from "./key-proof.mjs";
import { repeatTable } from "./repeat-table.mjs";
import { rowNamesByKey } from "./row-results.mjs";
import { CASE_ID, RULE_ID } from "./keys.mjs";
import { normalizeText, parseFile } from "./parse.mjs";
import { extractRawCaseBlocks } from "./proof-verify.mjs";
import { LINT_CODES, PASSTHROUGH_WRITE_CODES, featurePathRefusal, fileKind, toPosix } from "./schema.mjs";
import { checkAutomationKeys } from "./schema-guard.mjs";
import { PORT_FIELD_HINT, readPortOption, resolveTarget } from "./target-instance.mjs";
import { canonicalScenarioWithoutAutomates } from "./tracker-schema.mjs";
import { verifyExpectHashes, writeQaV2 } from "./write-qa.mjs";

/** @import { CodeIndex, KeyPatterns } from "../code-index.mjs" */
/** @import { ConventionsSection, ConventionsTopic } from "../conventions-parse.mjs" */
/** @import { KnownSecretInput } from "../credentials.mjs" */
/** @import { FirstKey, GuardEdit, GuardRefusal, TextKeys } from "../edit-guard.mjs" */
/** @import { FoundKey } from "../key-search.mjs" */
/** @import { MintRecipe } from "../keys.mjs" */
/** @import { TestRunner } from "../runners/descriptors.mjs" */
/** @import { RunnerOptions } from "../runners/index.mjs" */
/** @import { ScannedEdit } from "../secret-scan.mjs" */
/** @import { StackAdapter } from "../stack.mjs" */
/** @import { NormalizedBindPatch, PatchError } from "./block-patch.mjs" */
/** @import { IndexDeps, WorkingGraph } from "./graph-index.mjs" */
/** @import { V2Context, V2Mode, V2Result } from "./modes.mjs" */
/** @import { KeyProof, KeyProofDeps } from "./key-proof.mjs" */
/** @import { CaseNode, Fragment, RuleNode } from "./parse.mjs" */
/** @import { Project } from "./schema-guard.mjs" */
/** @import { TargetRequest } from "./target-instance.mjs" */

/**
 * Refusal codes owned by `codegen` mode.
 * @type {readonly string[]}
 */
export const CODEGEN_REFUSAL_CODES = Object.freeze([...new Set([
  "scope_required",
  "target_required",
  "target_unknown",
  "target_port_undeclared",
  "stack_unconfigured",
  "automation_key_invalid",
  "edit_guard_blocked",
  "secret_detected",
  "proof_failed",
  "write_failed",
  "reserved_rules_filename",
  "feature_rules_missing",
  ...PASSTHROUGH_WRITE_CODES,
])]);

/**
 * Structured refusal returned by `codegen` operations.
 * @typedef {{ code: string, hint: string, [fact: string]: unknown }} CodegenRefusal
 */

/**
 * Stack descriptor parsed from `.qa/project.md`.
 * @typedef {{ language: string, framework: string, root: string }} ProjectStackConfig
 */

/**
 * Parsed `codegen` + runner slices from `.qa/project.md`.
 * @typedef {{
 *   stack: ProjectStackConfig | null,
 *   test_runner: TestRunner | null,
 *   module_paths: string[],
 *   annotation_map: Record<string, string[]>,
 *   aut_pattern_raw: unknown,
 *   aut_mint_raw: unknown,
 *   aut_recipe: MintRecipe | null,
 *   default_target: string | null,
 *   codegen: {
 *     default_target: string | null,
 *     feature_targets: Record<string, string>,
 *     repeats: number,
 *     attempts: number,
 *   },
 *   codefix: {
 *     default_target: string | null,
 *     attempts: number,
 *     flaky_repeats: number,
 *   },
 * }} AutomationProjectConfig
 */

/**
 * One source file edit entry passed to `codegen write` or `codefix verify`.
 * @typedef {{ path: string, before: string | null, after: string | null }} SourceEditEntry
 */

/**
 * One `.qa/features/` write entry passed to `codegen write`.
 * @typedef {{ path: string, content: string }} FeatureWriteEntry
 */

/**
 * Shallow `.qa/` write result at the `codegen` dependency seam.
 * @typedef {{ ok: true, written: string[], deleted: string[] } | { ok: false, refusal: CodegenRefusal }} CodegenWriteResult
 */

/**
 * File-system and transactional writer dependencies for `codegenMode`.
 * @typedef {IndexDeps & {
 *   exists: (path: string) => boolean,
 *   mkdir: (path: string, options: { recursive: boolean }) => string | undefined,
 *   writeFile: (path: string, content: string) => void,
 *   rm: (path: string, options?: { force?: boolean, recursive?: boolean }) => void,
 *   writeQa: (input: {
 *     root: string,
 *     writes: readonly FeatureWriteEntry[],
 *     deletes?: readonly string[],
 *     expect_hashes?: Readonly<Record<string, string | null>>,
 *   }) => CodegenWriteResult,
 * }} CodegenFsDeps
 */

/**
 * Shallow stack resolution result at the `codegen`/`codefix` dependency seam (within type-depth budget).
 * @typedef {{
 *   adapter: unknown,
 *   version: string | null,
 *   unavailable: { reason?: string, message?: string, fix?: string } | null,
 * }} ShallowResolvedStack
 */

/**
 * Shallow `checkEdits` input at the `codegen`/`codefix` dependency seam.
 * @typedef {{
 *   repo: string,
 *   modulePaths: readonly string[],
 *   annotationMap?: Record<string, readonly string[]> | null,
 *   adapter: unknown,
 *   patterns: unknown,
 *   edits: readonly GuardEdit[],
 *   firstKeys?: readonly FirstKey[],
 *   textKeys?: TextKeys | null,
 * }} ShallowGuardInput
 */

/**
 * Shallow `checkEdits` result at the `codegen`/`codefix` dependency seam.
 * @typedef {{
 *   ok: boolean,
 *   refusals: GuardRefusal[],
 *   files: string[],
 * }} ShallowGuardResult
 */

/**
 * Shallow `buildCodeIndex` result at the `codegen`/`codefix` dependency seam.
 * @typedef {{
 *   files: number,
 *   functions: CodeIndex["functions"],
 *   classes?: CodeIndex["classes"],
 *   headers?: CodeIndex["headers"],
 * }} ShallowCodeIndex
 */

/**
 * The project's test stack once its settings are complete: its adapter, or `agentAssisted` when no
 * adapter reads it.
 * @typedef {{
 *   ok: true,
 *   stack: ProjectStackConfig,
 *   stackLabel: string,
 *   runner: TestRunner,
 *   adapter: unknown,
 *   agentAssisted: boolean,
 * }} ConfiguredStack
 */

/**
 * Injectable dependencies for `codegenMode`.
 * @typedef {{
 *   fs: CodegenFsDeps,
 *   repositoryOf: (dir: string) => { top: string, prefix: string } | null,
 *   isTracked?: (dir: string, path: string) => boolean,
 *   readTrackedBaseline?: (dir: string, path: string) => string | null,
 *   loadKnownSecrets: (root: string) => { entries: KnownSecretInput[], headerNames: string[] },
 *   scrubText: (text: unknown, entries?: readonly KnownSecretInput[], headerNames?: readonly string[]) => string,
 *   loadWorkingGraph: typeof loadWorkingGraph,
 *   resolveAdapter: (stack: ProjectStackConfig | null, repo: string) => ShallowResolvedStack,
 *   buildCodeIndex: (repo: string, modulePaths: readonly string[], annotationMap: Record<string, string[]>, adapter: unknown, patterns: KeyPatterns) => ShallowCodeIndex,
 *   searchKeys: typeof searchKeys,
 *   checkEdits: (input: ShallowGuardInput) => ShallowGuardResult,
 *   addedCredential: (edits: readonly ScannedEdit[], knownSecrets?: readonly KnownSecretInput[]) => { path: string, at_line: number } | null,
 *   tmpdir: KeyProofDeps["tmpdir"],
 *   newRunId: KeyProofDeps["newRunId"],
 *   proveSelection: KeyProofDeps["proveSelection"],
 *   platformContext?: KeyProofDeps["platformContext"],
 * }} CodegenDeps
 */

/** @type {CodegenDeps} */
export const CODEGEN_DEFAULT_DEPS = {
  fs: {
    exists: existsSync,
    readFile: readFileSync,
    readdir: readdirSync,
    mkdir: mkdirSync,
    writeFile: writeFileSync,
    rm: rmSync,
    writeQa: writeQaV2,
  },
  repositoryOf,
  loadKnownSecrets: (root) => loadKnownSecrets(root, undefined, { verifyIgnored: false }),
  scrubText,
  loadWorkingGraph,
  resolveAdapter,
  buildCodeIndex: (repo, modulePaths, annotationMap, adapter, patterns) =>
    buildCodeIndex(repo, modulePaths, annotationMap, /** @type {StackAdapter} */ (adapter), patterns),
  searchKeys,
  checkEdits: (input) =>
    checkEdits(/** @type {import("../edit-guard.mjs").GuardInput} */ (input)),
  addedCredential,
  tmpdir,
  newRunId,
  proveSelection: (options, repeats) =>
    proveSelection(/** @type {RunnerOptions & { knownSecrets?: readonly KnownSecretInput[] }} */ (options), repeats),
};

const CODEGEN_CONVENTIONS_TOPICS = /** @type {readonly ConventionsTopic[]} */ ([
  "general",
  "test-code",
  "test-data",
]);

const DEFAULT_CODEGEN_REPEATS = 3;
const DEFAULT_CODEGEN_ATTEMPTS = 3;
const DEFAULT_CODEFIX_ATTEMPTS = 3;
const DEFAULT_CODEFIX_FLAKY_REPEATS = 5;

/**
 * Builds an exit-1 JSON refusal for `codegen` mode.
 * @param {string} action
 * @param {CodegenRefusal} refusal
 * @returns {V2Result}
 */
function refuse(action, refusal) {
  return { exit: 1, json: { mode: "codegen", action, ok: false, refusals: [refusal] } };
}

/**
 * Checks whether a value is a plain non-array object.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Clamps an integer option within `[min, max]`, returning `fallback` when invalid.
 * @param {unknown} raw
 * @param {number} min
 * @param {number} max
 * @param {number} fallback
 * @returns {number}
 */
function intInRange(raw, min, max, fallback) {
  return typeof raw === "number" && Number.isInteger(raw) && raw >= min && raw <= max ? raw : fallback;
}

/**
 * Parses `stack`, `test_runner`, `module_paths`, `annotation_map`, `automation_key_mint`,
 * `codegen`, and `codefix` slices from `.qa/project.md` raw text.
 * @param {string | null | undefined} projectRawText
 * @returns {AutomationProjectConfig}
 */
export function readAutomationProjectConfig(projectRawText) {
  /** @type {AutomationProjectConfig} */
  const empty = {
    stack: null,
    test_runner: null,
    module_paths: [],
    annotation_map: {},
    aut_pattern_raw: undefined,
    aut_mint_raw: undefined,
    aut_recipe: null,
    default_target: null,
    codegen: {
      default_target: null,
      feature_targets: {},
      repeats: DEFAULT_CODEGEN_REPEATS,
      attempts: DEFAULT_CODEGEN_ATTEMPTS,
    },
    codefix: {
      default_target: null,
      attempts: DEFAULT_CODEFIX_ATTEMPTS,
      flaky_repeats: DEFAULT_CODEFIX_FLAKY_REPEATS,
    },
  };
  if (typeof projectRawText !== "string" || projectRawText.trim() === "") return empty;

  const doc = splitFile(normalizeText(projectRawText));
  if (!doc.frontmatter) return empty;
  const parsed = parseYaml(doc.frontmatter.text, doc.frontmatter.firstLine);
  if (parsed.errors.length > 0 || !isMap(parsed.data)) return empty;
  const d = parsed.data;

  if (isMap(d.stack) && typeof d.stack.language === "string" && typeof d.stack.framework === "string") {
    const language = d.stack.language.trim();
    const framework = d.stack.framework.trim();
    if (language && framework) {
      empty.stack = {
        language,
        framework,
        root: typeof d.stack.root === "string" && d.stack.root.trim() !== "" ? d.stack.root.trim() : ".",
      };
    }
  }

  if (isMap(d.test_runner) && typeof d.test_runner.tool === "string" && d.test_runner.tool.trim() !== "") {
    const withDefaults = defaultRunnerConfig(d.test_runner);
    empty.test_runner = /** @type {TestRunner} */ ({
      ...withDefaults,
      target_env: Array.isArray(withDefaults.target_env)
        ? withDefaults.target_env.filter((v) => typeof v === "string")
        : [],
    });
  }

  if (Array.isArray(d.module_paths)) {
    empty.module_paths = d.module_paths
      .filter((v) => typeof v === "string" && v.trim() !== "")
      .map((v) => v.trim());
  }

  if (isMap(d.annotation_map)) {
    for (const [role, val] of Object.entries(d.annotation_map)) {
      if (Array.isArray(val)) {
        empty.annotation_map[role] = val.filter((v) => typeof v === "string");
      }
    }
  }

  if (d.automation_key_pattern !== undefined) {
    empty.aut_pattern_raw = d.automation_key_pattern;
  }

  if (d.automation_key_mint !== undefined) {
    empty.aut_mint_raw = d.automation_key_mint;
    const parsedMint = parseMintRecipe(d.automation_key_mint);
    if (parsedMint.recipe) {
      empty.aut_recipe = parsedMint.recipe;
    }
  }

  if (typeof d.default_target === "string" && d.default_target.trim() !== "") {
    empty.default_target = d.default_target.trim();
  } else if (isMap(d.execute) && typeof d.execute.default_target === "string" && d.execute.default_target.trim() !== "") {
    empty.default_target = d.execute.default_target.trim();
  }

  if (isMap(d.codegen)) {
    if (typeof d.codegen.default_target === "string" && d.codegen.default_target.trim() !== "") {
      empty.codegen.default_target = d.codegen.default_target.trim();
    }
    if (isMap(d.codegen.feature_targets)) {
      for (const [feat, tgt] of Object.entries(d.codegen.feature_targets)) {
        if (typeof tgt === "string" && tgt.trim() !== "") {
          empty.codegen.feature_targets[feat] = tgt.trim();
        }
      }
    }
    empty.codegen.repeats = intInRange(d.codegen.repeats, 1, 10, DEFAULT_CODEGEN_REPEATS);
    empty.codegen.attempts = intInRange(d.codegen.attempts, 1, 5, DEFAULT_CODEGEN_ATTEMPTS);
  }

  if (isMap(d.codefix)) {
    if (typeof d.codefix.default_target === "string" && d.codefix.default_target.trim() !== "") {
      empty.codefix.default_target = d.codefix.default_target.trim();
    }
    empty.codefix.attempts = intInRange(d.codefix.attempts, 1, 5, DEFAULT_CODEFIX_ATTEMPTS);
    empty.codefix.flaky_repeats = intInRange(d.codefix.flaky_repeats, 3, 10, DEFAULT_CODEFIX_FLAKY_REPEATS);
  }

  return empty;
}

const BASELINE_MAX_BUFFER = 32 * 1024 * 1024;

/**
 * @typedef {|
 *   { ok: true, tracked: boolean, submodule: boolean, caseConflict: string | null } |
 *   { ok: false, hint: string }
 * } ProbeTrackedResult
 */

/**
 * Probes git index (`ls-files --stage`) and `HEAD` (`ls-tree` per path segment, non-recursive)
 * strictly for `relPath` and its ancestor directories—avoiding full-repo enumerations in large
 * monorepos while catching submodules (`160000`), case variants, deleted files, and git errors.
 * @param {string} repoTop
 * @param {string} relPath
 * @returns {ProbeTrackedResult}
 */
function probeTrackedPath(repoTop, relPath) {
  const segments = relPath.split("/").filter(Boolean);
  const idx = runGit(repoTop, ["ls-files", "--stage", "-z", "--", relPath, `:(icase)${relPath}`], {
    maxBuffer: BASELINE_MAX_BUFFER,
  });
  if (idx.error || idx.status !== 0 || typeof idx.stdout !== "string") {
    return { ok: false, hint: "Unable to read git tracked-file index (`git ls-files` failed)." };
  }

  const lowerRel = relPath.toLowerCase();
  let inIndex = false;
  /** @type {string | null} */
  let caseConflict = null;
  for (const raw of idx.stdout.split("\0")) {
    if (!raw) continue;
    const tab = raw.indexOf("\t");
    if (tab === -1) continue;
    const mode = raw.slice(0, tab).split(/\s+/)[0];
    const posix = toPosix(raw.slice(tab + 1));
    const lowerPosix = posix.toLowerCase();
    if (mode === "160000" && lowerPosix === lowerRel) {
      return { ok: true, tracked: false, submodule: true, caseConflict: null };
    }
    if (posix === relPath) {
      inIndex = true;
    } else if (lowerPosix === lowerRel && caseConflict === null) {
      caseConflict = posix;
    }
  }
  for (let i = 1; i < segments.length; i++) {
    const anc = segments.slice(0, i).join("/");
    const rev = runGit(repoTop, ["rev-parse", "--verify", "--quiet", `:0:${anc}`]);
    if (rev.error || (rev.status !== 0 && rev.status !== 1)) {
      return { ok: false, hint: "Unable to verify git index entry while inspecting tracked files." };
    }
    if (rev.status === 0) {
      const ancIdx = runGit(repoTop, ["ls-files", "--stage", "-z", "--", anc], {
        maxBuffer: BASELINE_MAX_BUFFER,
      });
      if (ancIdx.error || ancIdx.status !== 0 || typeof ancIdx.stdout !== "string") {
        return { ok: false, hint: "Unable to read git tracked-file index (`git ls-files` failed)." };
      }
      for (const raw of ancIdx.stdout.split("\0")) {
        if (!raw) continue;
        const tab = raw.indexOf("\t");
        if (tab === -1) continue;
        const mode = raw.slice(0, tab).split(/\s+/)[0];
        if (mode === "160000") {
          return { ok: true, tracked: false, submodule: true, caseConflict: null };
        }
      }
    }
  }
  if (caseConflict !== null && !inIndex) {
    return { ok: true, tracked: false, submodule: false, caseConflict };
  }

  const hasHead = runGit(repoTop, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (hasHead.error || (hasHead.status !== 0 && hasHead.status !== 1)) {
    return { ok: false, hint: "Unable to verify git `HEAD` commit while inspecting tracked files." };
  }
  let inHead = false;
  if (hasHead.status === 0) {
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const treeRef = i === 0 ? "HEAD^{tree}" : `HEAD:${segments.slice(0, i).join("/")}`;
      const tree = runGit(repoTop, ["ls-tree", "-z", treeRef], { maxBuffer: BASELINE_MAX_BUFFER });
      if (tree.error || tree.status !== 0 || typeof tree.stdout !== "string") {
        return { ok: false, hint: "Unable to read git `HEAD` tree (`git ls-tree` failed)." };
      }
      /** @type {{ mode: string, name: string } | null} */
      let exactMatch = null;
      /** @type {{ mode: string, name: string } | null} */
      let icaseMatch = null;
      for (const raw of tree.stdout.split("\0")) {
        if (!raw) continue;
        const tab = raw.indexOf("\t");
        if (tab === -1) continue;
        const mode = raw.slice(0, tab).split(/\s+/)[0];
        const name = raw.slice(tab + 1);
        if (name === seg) {
          exactMatch = { mode, name };
          break;
        }
        if (icaseMatch === null && name.toLowerCase() === seg.toLowerCase()) {
          icaseMatch = { mode, name };
        }
      }
      if (!exactMatch) {
        if (icaseMatch) {
          if (icaseMatch.mode === "160000") {
            return { ok: true, tracked: false, submodule: true, caseConflict: null };
          }
          if (i === segments.length - 1 || icaseMatch.mode === "040000") {
            const matchedPath = [...segments.slice(0, i), icaseMatch.name, ...segments.slice(i + 1)].join("/");
            return { ok: true, tracked: false, submodule: false, caseConflict: matchedPath };
          }
        }
        break;
      }
      if (exactMatch.mode === "160000") {
        return { ok: true, tracked: false, submodule: true, caseConflict: null };
      }
      if (i === segments.length - 1) {
        if (exactMatch.mode !== "040000") inHead = true;
      } else if (exactMatch.mode !== "040000") {
        break;
      }
    }
  }
  return { ok: true, tracked: inIndex || inHead, submodule: false, caseConflict: null };
}

/**
 * Normalizes `baseline` line endings to match the edit's target/disk EOL when `initialDisk` exists,
 * avoiding false `addedLines` diffs in `secret-scan` under `core.autocrlf` / `.gitattributes`.
 * @param {string | null} baseline
 * @param {"\r\n" | "\n"} eol
 * @param {string | null} initialDisk
 * @returns {string | null}
 */
function normalizeBaselineEol(baseline, eol, initialDisk) {
  if (baseline === null || initialDisk === null) return baseline;
  return eol === "\r\n"
    ? baseline.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n")
    : baseline.replace(/\r\n/g, "\n");
}

/**
 * Checks on-disk directory listings so case-insensitive filesystems cannot open a file under a
 * different case spelling than its stored directory entry.
 * @param {Pick<CodegenFsDeps, "exists"> & { readdir?: CodegenFsDeps["readdir"] }} fs
 * @param {string} repoTop
 * @param {string} relPath
 * @returns {string | null}
 */
function findDiskCaseConflict(fs, repoTop, relPath) {
  if (typeof fs.readdir !== "function") return null;
  const segments = relPath.split("/");
  let curDir = repoTop;
  /** @type {string[]} */
  const walked = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!fs.exists(join(curDir, seg))) return null;
    /** @type {Array<{ name: string }>} */
    let entries;
    try {
      entries = fs.readdir(curDir, { withFileTypes: true });
    } catch {
      return null;
    }
    if (!entries.some((e) => e.name === seg)) {
      const alt = entries.find((e) => e.name.toLowerCase() === seg.toLowerCase());
      if (alt) return [...walked, alt.name, ...segments.slice(i + 1)].join("/");
    }
    walked.push(seg);
    curDir = join(curDir, seg);
  }
  return null;
}

/**
 * Reads the committed or staged baseline of a git-tracked file (`HEAD:<path>` falling back to
 * index `:<path>`), or returns `null` when unavailable.
 * @param {string} repoTop
 * @param {string} relPath
 * @returns {string | null}
 */
export function readTrackedBaseline(repoTop, relPath) {
  const inHead = runGit(repoTop, ["cat-file", "-e", `HEAD:${relPath}`]);
  if (inHead.status === 0) {
    const res = runGit(repoTop, ["show", `HEAD:${relPath}`], { maxBuffer: BASELINE_MAX_BUFFER });
    if (res.status === 0) return res.stdout;
    return null;
  }
  const inIndex = runGit(repoTop, ["show", `:${relPath}`], { maxBuffer: BASELINE_MAX_BUFFER });
  return inIndex.status === 0 ? inIndex.stdout : null;
}

/**
 * Reads raw `.qa/project.md` text safely.
 * @param {(path: string, encoding: "utf8") => string} readFile
 * @param {string} qaRoot
 * @returns {string}
 */
export function readProjectRawText(readFile, qaRoot) {
  try {
    return readFile(join(qaRoot, "project.md"), "utf8");
  } catch {
    return "";
  }
}

/**
 * Resolves the repository top directory enclosing `qaRoot`.
 * @param {(dir: string) => { top: string, prefix: string } | null} findRepo
 * @param {string} qaRoot
 * @returns {string}
 */
export function resolveRepoTop(findRepo, qaRoot) {
  return findRepo(qaRoot)?.top ?? dirname(resolve(qaRoot));
}

/**
 * Safely creates text scrubbers backed by `loadKnownSecrets` + `scrubText` + URL query
 * stripping (`scrub` strips all queries for runtime/committed files; `scrubConventions`
 * preserves safe documentation queries), and returns the loaded `entries`.
 * @param {{
 *   loadKnownSecrets: (root: string) => { entries: KnownSecretInput[], headerNames: string[] },
 *   scrubText: (text: unknown, entries?: readonly KnownSecretInput[], headerNames?: readonly string[]) => string,
 * }} deps
 * @param {string} qaRoot
 * @returns {{ entries: KnownSecretInput[], scrub: (text: unknown) => string, scrubConventions: (text: unknown) => string }}
 */
export function createScrubber(deps, qaRoot) {
  const { entries, scrub, scrubConventions } = createConventionsScrubber(deps, qaRoot);
  return { entries, scrub, scrubConventions };
}

/**
 * Validates and normalizes `source_edits` JSON array entries.
 * @param {unknown} rawEdits
 * @returns {{ ok: true, edits: SourceEditEntry[] } | { ok: false, refusal: CodegenRefusal }}
 */
export function parseSourceEditsPayload(rawEdits) {
  if (rawEdits === undefined) return { ok: true, edits: [] };
  if (!Array.isArray(rawEdits)) {
    return {
      ok: false,
      refusal: {
        code: "edit_guard_blocked",
        field: "source_edits",
        hint: "`source_edits` must be an array of `{ path, before, after }` objects.",
      },
    };
  }
  /** @type {SourceEditEntry[]} */
  const edits = [];
  for (let i = 0; i < rawEdits.length; i++) {
    const entry = rawEdits[i];
    if (
      !isPlainObject(entry) ||
      typeof entry.path !== "string" ||
      entry.path.trim() === "" ||
      (entry.before !== null && typeof entry.before !== "string") ||
      (entry.after !== null && typeof entry.after !== "string") ||
      (entry.before === null && entry.after === null)
    ) {
      return {
        ok: false,
        refusal: {
          code: "edit_guard_blocked",
          field: `source_edits[${i}]`,
          hint: "Each `source_edits` entry must have non-empty string `path` and string-or-null `before` and `after`.",
        },
      };
    }
    const posixPath = toPosix(entry.path.trim()).replace(/^\.\//, "");
    edits.push({
      path: posixPath,
      before: entry.before,
      after: entry.after,
    });
  }
  return { ok: true, edits };
}

/**
 * Every Automation key in the test files, by text search, for an agent-assisted stack.
 * @param {{ searchKeys: CodegenDeps["searchKeys"] }} deps
 * @param {{ repoTop: string, qaRoot: string, config: AutomationProjectConfig, project: Project, known: readonly string[] }} input
 *   `known` are keys to look for as written, besides those that match the project's pattern.
 * @returns {TextKeys}
 */
export function readTextKeys(deps, { repoTop, qaRoot, config, project, known }) {
  const pattern = keyPatterns({ autPattern: project.automationKey, autRecipe: config.aut_recipe }).automation_key;
  return {
    read: keyReader({ pattern, known }),
    found: deps.searchKeys(repoTop, config.module_paths, { pattern, known, qaRoot }).found,
  };
}

/**
 * What an edit check refused, in words; the checks that are not here have only their facts.
 * @type {Readonly<Record<string, (refusal: GuardRefusal) => string>>}
 */
const GUARD_HINTS = {
  test_expects_failure: ({ fn, path }) => `The edit to \`${path}\` marks "${fn}" with \`test.fail\`, so a failure would count as a pass. Write a test that passes when the application is right.`,
  test_focused: ({ fn, path }) => `The edit to \`${path}\` marks "${fn}" with \`.only\`, which stops every other test from running. Remove it.`,
  key_removed: ({ key, path }) => `The edit removes the Automation key \`${key}\` from \`${path}\`, and every key in an edited file must stay. If \`${key}\` is not a key, make \`automation_key_pattern\` narrower with \`/qa-init\`.`,
  key_duplicated: ({ key, path }) => `The edit to \`${path}\` leaves the Automation key \`${key}\` in one more place in the test files, and each key belongs to one test. If \`${key}\` is not a key, make \`automation_key_pattern\` narrower with \`/qa-init\`.`,
  not_utf8: ({ path }) => `\`${path}\` is not UTF-8 text, so an edit could not be undone exactly. Edit it by hand, or convert it to UTF-8 first.`,
};

/**
 * Runs `addedCredential` (secret scan) and `checkEdits` (scope + identity edit guard, or scope + keys
 * with `textKeys` on an agent-assisted stack) on `source_edits`. Returns `null` when all edits pass,
 * or a structured refusal.
 * @param {{
 *   addedCredential: CodegenDeps["addedCredential"],
 *   checkEdits: CodegenDeps["checkEdits"],
 * }} deps
 * @param {{
 *   repoTop: string,
 *   config: AutomationProjectConfig,
 *   adapter: unknown,
 *   textKeys?: TextKeys | null,
 *   project: Project,
 *   edits: readonly SourceEditEntry[],
 *   knownSecrets: readonly KnownSecretInput[],
 * }} input
 * @returns {CodegenRefusal | null}
 */
export function guardSourceEdits(deps, { repoTop, config, adapter, textKeys = null, project, edits, knownSecrets }) {
  if (edits.length === 0) return null;

  const secretHit = deps.addedCredential(edits, knownSecrets);
  if (secretHit !== null) {
    return {
      code: "secret_detected",
      path: secretHit.path,
      at_line: secretHit.at_line,
      hint: `Credential detected in added test code at \`${secretHit.path}:${secretHit.at_line}\`; remove it and reference \`env:NAME\` or \`auth:KEY\` instead.`,
    };
  }

  const patterns = keyPatterns({
    autPattern: project.automationKey,
    autRecipe: config.aut_recipe,
  });
  const guard = deps.checkEdits({
    repo: repoTop,
    modulePaths: config.module_paths,
    annotationMap: config.annotation_map,
    adapter,
    patterns,
    edits: /** @type {readonly GuardEdit[]} */ (edits),
    textKeys,
  });
  if (!guard.ok) {
    const first = guard.refusals[0];
    return {
      code: "edit_guard_blocked",
      refusals: guard.refusals,
      ...(first?.path && { path: first.path }),
      hint: first
        ? GUARD_HINTS[first.code]?.(first) ?? `Edit guard blocked \`${first.path ?? "source edit"}\` (${first.code}${first.what ? `: ${first.what}` : ""}).`
        : "Edit guard blocked one or more source edits.",
    };
  }
  return null;
}

/**
 * Counts exact non-overlapping occurrences of `needle` inside `haystack`.
 * @param {string} haystack
 * @param {string} needle
 * @returns {number}
 */
function countOccurrences(haystack, needle) {
  if (needle === "") return 0;
  let count = 0;
  let idx = 0;
  while ((idx = haystack.indexOf(needle, idx)) !== -1) {
    count++;
    idx += needle.length;
  }
  return count;
}

/**
 * Checks whether caller injected custom git tracking or baseline seams for testing.
 * @param {{
 *   isTracked?: (dir: string, path: string) => boolean,
 *   readTrackedBaseline?: (dir: string, path: string) => string | null,
 * }} deps
 * @returns {boolean}
 */
function hasCustomGitDeps(deps) {
  return Boolean(
    (deps.isTracked && deps.isTracked !== isTracked) ||
    (deps.readTrackedBaseline && deps.readTrackedBaseline !== readTrackedBaseline),
  );
}

/**
 * Resolves `source_edits` entries against the working tree, supporting both full-file and unique
 * minimal-snippet edits (sequentially chained per file, preserving CRLF EOL), narrow verified-create
 * (`before: ""` on an existing untracked file inside a git repository matching disk `after` modulo
 * LF/CRLF normalization when `allowVerifiedCreate: true`), and fails closed on tracked/non-git
 * `empty_before` or missing/ambiguous `before` matches while pinning git-tracked files to their
 * `HEAD`/index baseline for `guardSourceEdits`.
 * @param {{
 *   fs: Pick<CodegenFsDeps, "exists" | "readFile"> & { readdir?: CodegenFsDeps["readdir"] },
 *   repositoryOf?: (dir: string) => { top: string, prefix: string } | null,
 *   isTracked?: (dir: string, path: string) => boolean,
 *   readTrackedBaseline?: (dir: string, path: string) => string | null,
 * }} deps
 * @param {string} repoTop
 * @param {readonly SourceEditEntry[]} edits
 * @param {{ allowVerifiedCreate?: boolean, pinTrackedBaseline?: boolean }} [options]
 * @returns {{ ok: true, edits: SourceEditEntry[], verifiedCreatePaths: string[] } | { ok: false, refusal: CodegenRefusal }}
 */
export function resolveSourceEdits(deps, repoTop, edits, options = {}) {
  if (edits.length === 0) return { ok: true, edits: [], verifiedCreatePaths: [] };

  const findRepo = deps.repositoryOf ?? repositoryOf;
  const useCustomGitDeps = hasCustomGitDeps(deps);
  const checkTracked = deps.isTracked ?? isTracked;
  const readBaseline = deps.readTrackedBaseline ?? readTrackedBaseline;
  const allowVerifiedCreate = options.allowVerifiedCreate === true;
  const pinTrackedBaseline = options.pinTrackedBaseline === true || allowVerifiedCreate;
  /** @type {boolean | null} */
  let cachedInGitRepo = null;
  /** @type {Map<string, ProbeTrackedResult>} */
  const trackedProbeCache = new Map();
  const isInGitRepo = () => {
    if (cachedInGitRepo === null) cachedInGitRepo = findRepo(repoTop) !== null;
    return cachedInGitRepo;
  };
  /** @param {string} path */
  const probePath = (path) => {
    let res = trackedProbeCache.get(path);
    if (!res) {
      res = probeTrackedPath(repoTop, path);
      trackedProbeCache.set(path, res);
    }
    return res;
  };

  /** @type {Map<string, { path: string, initialDisk: string | null, current: string | null, eol: "\r\n" | "\n", inGitRepo: boolean, tracked: boolean, headBaseline: string | null, verifiedCreate: boolean, touched: boolean }>} */
  const stateByPath = new Map();

  for (const edit of edits) {
    if (!isSafeRelativePath(edit.path) || !resolvesInside(repoTop, edit.path)) {
      return {
        ok: false,
        refusal: {
          code: "edit_guard_blocked",
          path: edit.path,
          reason: "unsafe_path",
          hint: `Source edit path \`${edit.path}\` is unsafe or outside the repository.`,
        },
      };
    }

    const relPath = posix.normalize(toPosix(edit.path));
    const key = relPath.toLowerCase();
    let state = stateByPath.get(key);
    if (state && state.path !== relPath) {
      return {
        ok: false,
        refusal: {
          code: "edit_guard_blocked",
          path: relPath,
          reason: "case_conflict",
          hint: `Conflicting casing for \`source_edits\` path \`${relPath}\` vs \`${state.path}\`.`,
        },
      };
    }
    if (!state) {
      if (pinTrackedBaseline) {
        const diskConflict = findDiskCaseConflict(deps.fs, repoTop, relPath);
        if (diskConflict !== null) {
          return {
            ok: false,
            refusal: {
              code: "edit_guard_blocked",
              path: relPath,
              reason: "case_conflict",
              hint: `Source edit path \`${relPath}\` differs only in casing from on-disk path \`${diskConflict}\`.`,
            },
          };
        }
      }
      const inGitRepo = pinTrackedBaseline ? isInGitRepo() : false;
      let tracked = false;
      if (pinTrackedBaseline && inGitRepo) {
        if (useCustomGitDeps) {
          tracked = checkTracked(repoTop, relPath);
        } else {
          const probe = probePath(relPath);
          if (!probe.ok) {
            return {
              ok: false,
              refusal: {
                code: "edit_guard_blocked",
                path: relPath,
                reason: "baseline_unreadable",
                hint: probe.hint,
              },
            };
          }
          if (probe.submodule) {
            return {
              ok: false,
              refusal: {
                code: "edit_guard_blocked",
                path: relPath,
                reason: "submodule_unsupported",
                hint: `Source edit path \`${relPath}\` lies inside a git submodule and cannot be modified or verified safely.`,
              },
            };
          }
          if (probe.caseConflict !== null) {
            return {
              ok: false,
              refusal: {
                code: "edit_guard_blocked",
                path: relPath,
                reason: "case_conflict",
                hint: `Source edit path \`${relPath}\` differs only in casing from tracked path \`${probe.caseConflict}\`.`,
              },
            };
          }
          tracked = probe.tracked;
        }
      }
      const headBaseline = tracked ? readBaseline(repoTop, relPath) : null;
      if (tracked && headBaseline === null) {
        return {
          ok: false,
          refusal: {
            code: "edit_guard_blocked",
            path: relPath,
            reason: "baseline_unreadable",
            hint: `Unable to read git baseline for tracked file \`${relPath}\`.`,
          },
        };
      }
      const abs = join(repoTop, ...relPath.split("/"));
      const existed = deps.fs.exists(abs);
      const initialDisk = existed ? deps.fs.readFile(abs, "utf8") : null;
      const eol = initialDisk !== null && initialDisk.includes("\r\n") ? "\r\n" : "\n";
      state = {
        path: relPath,
        initialDisk,
        current: initialDisk,
        eol,
        inGitRepo,
        tracked,
        headBaseline,
        verifiedCreate: false,
        touched: false,
      };
      stateByPath.set(key, state);
    }

    if (edit.after === null) {
      if (state.current === null) {
        return {
          ok: false,
          refusal: {
            code: "edit_guard_blocked",
            path: relPath,
            reason: "file_missing",
            hint: `Cannot delete missing file \`${relPath}\`.`,
          },
        };
      }
      if (edit.before !== null && edit.before !== "" && edit.before !== state.current) {
        const crlfBefore = state.eol === "\r\n" && !edit.before.includes("\r\n") ? edit.before.replace(/\n/g, "\r\n") : edit.before;
        if (crlfBefore !== state.current) {
          return {
            ok: false,
            refusal: {
              code: "edit_guard_blocked",
              path: relPath,
              reason: "before_not_found",
              hint: `Deletion \`before\` content did not match \`${relPath}\`.`,
            },
          };
        }
      }
      state.current = null;
      state.touched = true;
      continue;
    }

    if (state.current === null) {
      if (edit.before !== null && edit.before !== "") {
        return {
          ok: false,
          refusal: {
            code: "edit_guard_blocked",
            path: relPath,
            reason: "before_not_found",
            hint: `Cannot match non-empty \`before\` snippet because \`${relPath}\` does not exist.`,
          },
        };
      }
      state.current = edit.after;
      state.touched = true;
      continue;
    }

    if (!state.touched && edit.before === "" && allowVerifiedCreate && state.inGitRepo && !state.tracked) {
      if (edit.after.replace(/\r\n/g, "\n") === state.current.replace(/\r\n/g, "\n")) {
        state.verifiedCreate = true;
        state.touched = true;
        continue;
      }
    }

    if (edit.before === null || edit.before === "") {
      const hint = state.tracked
        ? `Existing tracked file \`${relPath}\` requires non-empty \`before\` (full file content or an exact unique snippet).`
        : !state.inGitRepo && allowVerifiedCreate && edit.before === ""
          ? `Existing file \`${relPath}\` outside a git repository requires non-empty \`before\` (full file content or an exact unique snippet).`
          : `Existing file \`${relPath}\` requires non-empty \`before\` (full file content or an exact unique snippet).`;
      return {
        ok: false,
        refusal: {
          code: "edit_guard_blocked",
          path: relPath,
          reason: "empty_before",
          hint,
        },
      };
    }

    let needle = edit.before;
    let replacement = edit.after;
    let matches = countOccurrences(state.current, needle);
    if (matches === 0 && state.eol === "\r\n" && !needle.includes("\r\n")) {
      const crlfNeedle = needle.replace(/\n/g, "\r\n");
      const crlfMatches = countOccurrences(state.current, crlfNeedle);
      if (crlfMatches > 0) {
        needle = crlfNeedle;
        replacement = replacement.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n");
        matches = crlfMatches;
      }
    }

    if (matches === 0) {
      return {
        ok: false,
        refusal: {
          code: "edit_guard_blocked",
          path: relPath,
          reason: "before_not_found",
          hint: `Source edit \`before\` snippet did not match current contents of \`${relPath}\`.`,
        },
      };
    }
    if (matches > 1) {
      return {
        ok: false,
        refusal: {
          code: "edit_guard_blocked",
          path: relPath,
          reason: "before_ambiguous",
          matches,
          hint: `Source edit \`before\` snippet matched ${matches} times in \`${relPath}\`; provide a more specific unique snippet.`,
        },
      };
    }

    const idx = state.current.indexOf(needle);
    state.current = state.current.slice(0, idx) + replacement + state.current.slice(idx + needle.length);
    state.touched = true;
  }

  const merged = [...stateByPath.values()]
    .map((s) => {
      const baseline = normalizeBaselineEol(s.headBaseline, s.eol, s.initialDisk);
      return {
        path: s.path,
        before: s.current === null
          ? (baseline ?? s.initialDisk)
          : s.verifiedCreate
            ? null
            : (baseline ?? s.initialDisk),
        after: s.current,
      };
    })
    .sort((a, b) => byCodeUnit(a.path, b.path));
  const verifiedCreatePaths = [...stateByPath.values()]
    .filter((s) => s.verifiedCreate && s.current !== null)
    .map((s) => s.path)
    .sort(byCodeUnit);
  return { ok: true, edits: merged, verifiedCreatePaths };
}

/**
 * Applies validated `source_edits` directly to the working tree under `repoTop`.
 * @param {{ fs: { mkdir: CodegenFsDeps["mkdir"], writeFile: CodegenFsDeps["writeFile"], rm: CodegenFsDeps["rm"] } }} deps
 * @param {string} repoTop
 * @param {readonly SourceEditEntry[]} edits
 * @returns {string[]}
 */
export function applySourceEdits(deps, repoTop, edits) {
  /** @type {string[]} */
  const applied = [];
  for (const edit of edits) {
    if (!isSafeRelativePath(edit.path) || !resolvesInside(repoTop, edit.path)) {
      throw new Error(`Unsafe source edit path: ${edit.path}`);
    }
    const abs = join(repoTop, ...edit.path.split("/"));
    if (edit.after === null) {
      deps.fs.rm(abs, { force: true });
    } else {
      deps.fs.mkdir(dirname(abs), { recursive: true });
      deps.fs.writeFile(abs, edit.after);
    }
    applied.push(edit.path);
  }
  return applied.sort(byCodeUnit);
}

/**
 * Snapshots pre-edit contents of `edits` targets under `repoTop` so source writes can be rolled
 * back if either `applySourceEdits` or a following `writeQa` transaction fails.
 * @param {{ fs: Pick<CodegenFsDeps, "exists" | "readFile"> }} deps
 * @param {string} repoTop
 * @param {readonly SourceEditEntry[]} edits
 * @returns {Array<{ abs: string, existed: boolean, content: string | null }>}
 */
export function snapshotSourceEdits(deps, repoTop, edits) {
  /** @type {Array<{ abs: string, existed: boolean, content: string | null }>} */
  const snapshots = [];
  for (const edit of edits) {
    if (!isSafeRelativePath(edit.path) || !resolvesInside(repoTop, edit.path)) {
      throw new Error(`Unsafe source edit path: ${edit.path}`);
    }
    const abs = join(repoTop, ...edit.path.split("/"));
    const existed = deps.fs.exists(abs);
    snapshots.push({
      abs,
      existed,
      content: existed ? deps.fs.readFile(abs, "utf8") : null,
    });
  }
  return snapshots;
}

/**
 * Restores pre-edit source files in reverse order after a failed write transaction.
 * @param {{ fs: Pick<CodegenFsDeps, "mkdir" | "writeFile" | "rm"> }} deps
 * @param {readonly { abs: string, existed: boolean, content: string | null }[]} snapshots
 */
export function rollbackSourceEdits(deps, snapshots) {
  for (let i = snapshots.length - 1; i >= 0; i--) {
    const snap = snapshots[i];
    try {
      if (!snap.existed) {
        deps.fs.rm(snap.abs, { force: true });
      } else if (snap.content !== null) {
        deps.fs.mkdir(dirname(snap.abs), { recursive: true });
        deps.fs.writeFile(snap.abs, snap.content);
      }
    } catch {
      // Best-effort rollback: preserve original failure cause for caller refusal.
    }
  }
}

/**
 * Resolves stack adapter and checks `stack`, `test_runner`, and `module_paths` configuration. A stack
 * no adapter reads is agent-assisted, and needs the project's own test command.
 * @param {{ resolveAdapter: CodegenDeps["resolveAdapter"] }} deps
 * @param {AutomationProjectConfig} config
 * @param {string} repoTop
 * @returns {ConfiguredStack | { ok: false, refusal: CodegenRefusal }}
 */
export function resolveConfiguredStack(deps, config, repoTop) {
  if (!config.stack || !config.test_runner || config.module_paths.length === 0) {
    return {
      ok: false,
      refusal: {
        code: "stack_unconfigured",
        hint: "Configure `stack`, `test_runner`, and `module_paths` in `.qa/project.md` with `/qa-init`.",
      },
    };
  }
  const stackLabel = `${config.stack.language}/${config.stack.framework}`;
  const resolved = deps.resolveAdapter(config.stack, repoTop);
  const agentAssisted = isAgentAssisted(config, resolved);
  if (agentAssisted) {
    const problem = agentAssistedRunnerProblem(config.test_runner);
    if (problem !== null) {
      return { ok: false, refusal: { code: "stack_unconfigured", stack: stackLabel, runner: config.test_runner.tool, hint: problem } };
    }
    return { ok: true, stack: config.stack, stackLabel, runner: config.test_runner, adapter: null, agentAssisted };
  }
  if (!testRunnerMatchesStack(config.test_runner.tool, config.stack)) {
    return {
      ok: false,
      refusal: {
        code: "stack_unconfigured",
        stack: stackLabel,
        runner: config.test_runner.tool,
        hint: `Configured \`test_runner.tool\` (\`${config.test_runner.tool}\`) does not match stack \`${stackLabel}\`.`,
      },
    };
  }
  if (!resolved.adapter) {
    return {
      ok: false,
      refusal: {
        code: "stack_unconfigured",
        stack: stackLabel,
        ...(resolved.unavailable && { unavailable: resolved.unavailable }),
        hint: resolved.unavailable?.message ?? `No stack adapter available for \`${stackLabel}\`.`,
      },
    };
  }
  return { ok: true, stack: config.stack, stackLabel, runner: config.test_runner, adapter: resolved.adapter, agentAssisted };
}

/**
 * What `codegen` and `adopt` ask the shared Target resolver for, from the project's settings.
 * @param {AutomationProjectConfig} config
 * @param {readonly string[]} features
 * @param {{ target?: string | undefined, port?: number | undefined }} chosen
 * @param {string} [howToPass] how the caller names a target
 * @returns {TargetRequest}
 */
export function codegenTargetRequest(config, features, { target, port }, howToPass) {
  return {
    ...(target !== undefined && { target }),
    ...(port !== undefined && { port }),
    features,
    featureTargets: config.codegen.feature_targets,
    defaultTarget: config.codegen.default_target ?? config.default_target,
    ...(howToPass !== undefined && { howToPass }),
  };
}

/**
 * Selects Case nodes matching explicit `<scope...>` tokens (`tc_<8>`, `rule_<8>`, `<feature>`, or
 * scenario path).
 * @param {WorkingGraph["graph"]} graph
 * @param {readonly string[]} scopeTokens
 * @returns {CaseNode[]}
 */
function selectScopedCases(graph, scopeTokens) {
  const allCases = graph.nodes
    .filter(/** @returns {n is CaseNode} */ (n) => n.kind === "case")
    .sort((a, b) => byCodeUnit(a.id, b.id));
  /** @type {Map<string, CaseNode>} */
  const matched = new Map();

  for (const rawToken of scopeTokens) {
    const token = toPosix(rawToken).replace(/^\.\//, "").replace(/^\.qa\//, "");
    if (CASE_ID.test(token)) {
      const node = lookup(graph, token);
      if (node?.kind === "case") matched.set(node.id, node);
      continue;
    }
    if (RULE_ID.test(token)) {
      for (const c of allCases) {
        if (outbound(graph, c.id).some((e) => e.type !== "dependency" && e.to === token)) {
          matched.set(c.id, c);
        }
      }
      continue;
    }
    for (const c of allCases) {
      if (
        c.feature === token ||
        c.path === token ||
        c.path === `features/${token}`
      ) {
        matched.set(c.id, c);
      }
    }
  }

  return [...matched.values()].sort((a, b) => byCodeUnit(a.id, b.id));
}

/**
 * Compares two `automates` string arrays for exact equality (order-insensitive set equality +
 * ordered match).
 * @param {readonly string[]} a
 * @param {readonly string[]} b
 * @returns {boolean}
 */
function sameAutomates(a, b) {
  if (a.length !== b.length) return false;
  return a.every((v, i) => v === b[i]);
}

/**
 * The table a brief gives a Case's one parameterised test: each row's name, values, outcome and
 * Rules, and what each outcome means. Nothing for a Case that runs once.
 * @param {CaseNode} node
 * @param {number} version
 */
function repeatOf(node, version) {
  const table = repeatTable(node, version);
  return table && {
    repeat: {
      columns: table.columns,
      rows: table.rows.map(({ name, values, outcome, rules }) => ({ name, values, outcome, rules })),
      outcomes: table.outcomes.map(({ name, text }) => ({ name, text })),
    },
  };
}

/**
 * Executes `qa.mjs codegen brief <scope...> [--target <name>] [--port <n>]`.
 * @param {CodegenDeps} deps
 * @param {readonly string[]} args
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runBrief(deps, args, ctx) {
  const scopeTokens = args.map((a) => a.trim()).filter(Boolean);
  if (scopeTokens.length === 0) {
    return refuse("brief", {
      code: "scope_required",
      hint: "Provide at least one scope argument (`tc_<8>`, `rule_<8>`, `<feature>`, or scenario path).",
    });
  }

  const rulesToken = scopeTokens.find((t) => fileKind(toPosix(t).replace(/^\.qa\//, ""))?.kind === "rule");
  if (rulesToken !== undefined) {
    return refuse("brief", {
      code: "scope_required",
      scope: scopeTokens,
      hint: `\`${rulesToken}\` holds Feature Rules, not Test Cases; pass a scenario file (\`features/<feature>/<scenario>.md\`), a \`<feature>\`, a \`tc_<8>\`, or a \`rule_<8>\` instead.`,
    });
  }

  let explicitTarget;
  if (ctx.options.target !== undefined) {
    if (typeof ctx.options.target !== "string" || ctx.options.target.trim() === "") {
      throw usageError("`--target <name>` requires a non-empty target name.", { mode: "codegen", action: "brief" });
    }
    explicitTarget = ctx.options.target.trim();
  }
  const port = readPortOption(ctx.options.port, { mode: "codegen", action: "brief" });

  if (ctx.project.automationKey === null) {
    return refuse("brief", {
      code: "automation_key_invalid",
      hint: "Configured `automation_key_pattern` in `.qa/project.md` failed to compile.",
    });
  }

  const working = deps.loadWorkingGraph(ctx.root, deps.fs);
  if ("refusal" in working) return refuse("brief", working.refusal);

  const projectRawText = readProjectRawText(deps.fs.readFile, ctx.root);
  const config = readAutomationProjectConfig(projectRawText);
  const keyMode = resolveAutomationKeyMode(config.aut_pattern_raw, config.aut_mint_raw);
  if (keyMode.error !== null) {
    return refuse("brief", {
      code: "automation_key_invalid",
      hint: keyMode.error,
    });
  }

  const repoTop = resolveRepoTop(deps.repositoryOf, ctx.root);
  const stackRes = resolveConfiguredStack(deps, config, repoTop);
  if (!stackRes.ok) return refuse("brief", stackRes.refusal);

  const scopedCases = selectScopedCases(working.graph, scopeTokens);
  if (scopedCases.length === 0) {
    return refuse("brief", {
      code: "scope_required",
      scope: scopeTokens,
      hint: `No Test Cases matched scope (${scopeTokens.join(", ")}); specify an existing \`tc_<8>\`, \`rule_<8>\`, \`<feature>\`, or scenario path.`,
    });
  }
  const targetRes = resolveTarget(ctx, codegenTargetRequest(config, scopedCases.map((c) => c.feature), { target: explicitTarget, port }));
  if (!targetRes.ok) return refuse("brief", targetRes.refusal);
  const { target } = targetRes;

  const patterns = keyPatterns({
    autPattern: ctx.project.automationKey,
    autRecipe: config.aut_recipe,
  });
  /** @type {readonly FoundKey[]} */
  let foundKeys = [];
  /** @type {ShallowCodeIndex} */
  let codeIndex = { files: 0, functions: [] };
  if (stackRes.agentAssisted) {
    const known = working.graph.nodes.flatMap((n) => (n.kind === "case" ? n.automates : []));
    foundKeys = readTextKeys(deps, { repoTop, qaRoot: ctx.root, config, project: ctx.project, known }).found;
  } else {
    codeIndex = deps.buildCodeIndex(repoTop, config.module_paths, config.annotation_map, stackRes.adapter, patterns);
  }

  /** @type {Map<string, Array<{ file: string, line: number, name?: string, class?: string }>>} */
  const functionsByKey = new Map();
  /** @type {Set<string>} */
  const existingKeySet = new Set();
  const keyPlaces = [
    ...foundKeys.map(({ key, file, line }) => ({ key, place: { file, line } })),
    ...codeIndex.functions.flatMap((fn) => fn.automationKeys.map(({ key }) => ({ key, place: { file: fn.file, line: fn.line, name: fn.name, class: fn.class } }))),
  ];
  for (const { key, place } of keyPlaces) {
    existingKeySet.add(key);
    let list = functionsByKey.get(key);
    if (!list) {
      list = [];
      functionsByKey.set(key, list);
    }
    list.push(place);
  }

  /** @type {Map<string, Map<string, { rawBlock: string }>>} */
  const rawBlockCache = new Map();
  /** @param {string} relPath @param {string} caseId @returns {string} */
  const getRawBlock = (relPath, caseId) => {
    let map = rawBlockCache.get(relPath);
    if (!map) {
      try {
        const text = deps.fs.readFile(join(ctx.root, ...relPath.split("/")), "utf8");
        map = extractRawCaseBlocks(relPath, text);
      } catch {
        map = new Map();
      }
      rawBlockCache.set(relPath, map);
    }
    return map.get(caseId)?.rawBlock ?? "";
  };

  const { scrubConventions } = createScrubber(deps, ctx.root);
  const conventions = readConventionsTopics(deps, ctx.root, CODEGEN_CONVENTIONS_TOPICS, scrubConventions);

  // A case marked `automation: never` stays manual, so it gets no test.
  const skippedNever = scopedCases.filter((c) => c.automation === "never")
    .map((c) => ({ id: c.id, feature: c.feature, path: c.path, title: c.title }));
  const cases = scopedCases.filter((c) => c.automation !== "never").map((c) => {
    const verifiesIds = outbound(working.graph, c.id, "verifies").map((e) => e.to).sort(byCodeUnit);
    const requiresIds = outbound(working.graph, c.id, "requires").map((e) => e.to).sort(byCodeUnit);
    const observedViaIds = outbound(working.graph, c.id, "observed_via").map((e) => e.to).sort(byCodeUnit);
    const allRuleIds = [...new Set([...verifiesIds, ...requiresIds, ...observedViaIds])].sort(byCodeUnit);
    const rules = allRuleIds.flatMap((id) => {
      const node = lookup(working.graph, id);
      if (node?.kind !== "rule") return [];
      const r = /** @type {RuleNode} */ (node);
      return [{
        id: r.id,
        title: r.title,
        statement: r.statement,
        ...(r.elaboration && { elaboration: r.elaboration }),
      }];
    });
    const matchedAutomations = c.automates.flatMap((key) =>
      (functionsByKey.get(key) ?? []).map((fn) => ({ key, ...fn })),
    );
    return {
      id: c.id,
      feature: c.feature,
      path: c.path,
      title: c.title,
      automates: [...c.automates],
      matched_automations: matchedAutomations,
      verifies: verifiesIds,
      requires: requiresIds,
      observed_via: observedViaIds,
      rules,
      raw_block: getRawBlock(c.path, c.id),
      ...repeatOf(c, ctx.project.version),
    };
  });

  /** @type {Record<string, unknown> | undefined} */
  let recipeBrief;
  if (keyMode.kind === "recipe" && keyMode.recipe !== null) {
    /** @type {Map<string, { prefix: string, file: string, class: string | null }>} */
    const prefixMap = new Map();
    for (const cls of codeIndex.classes ?? []) {
      for (const kp of cls.keyPrefixes) {
        const dedupeKey = `${cls.file}\0${cls.path}\0${kp.key}`;
        if (!prefixMap.has(dedupeKey)) {
          prefixMap.set(dedupeKey, { prefix: kp.key, file: cls.file, class: cls.path });
        }
      }
    }
    for (const hdr of codeIndex.headers ?? []) {
      for (const kp of hdr.keyPrefixes) {
        const dedupeKey = `${hdr.file}\0\0${kp.key}`;
        if (!prefixMap.has(dedupeKey)) {
          prefixMap.set(dedupeKey, { prefix: kp.key, file: hdr.file, class: null });
        }
      }
    }
    const existingKeyPrefixes = [...prefixMap.values()].sort((a, b) =>
      byCodeUnit(a.file, b.file) || byCodeUnit(a.class ?? "", b.class ?? "") || byCodeUnit(a.prefix, b.prefix),
    );
    recipeBrief = {
      prefix_rule: prefixRule(keyMode.recipe),
      prefix_length: [keyMode.recipe.min, keyMode.recipe.max],
      separator: keyMode.recipe.separator,
      length: keyMode.recipe.length,
      case: keyMode.recipe.upper ? "upper" : "lower",
      prefix_carriers: config.annotation_map.automation_key_prefix ?? [],
      existing_key_prefixes: existingKeyPrefixes,
    };
  }

  return {
    exit: 0,
    json: {
      mode: "codegen",
      action: "brief",
      ok: true,
      target: target.slug,
      ...(target.port !== null && { port: target.port }),
      stack: stackRes.stackLabel,
      runner: stackRes.runner.tool,
      ...(stackRes.agentAssisted && {
        ...agentAssistedFacts(stackRes.stack),
        test_command: testCommand(stackRes.runner, target.origin),
      }),
      cases,
      ...(skippedNever.length > 0 && { skipped_never: skippedNever }),
      conventions,
      existing_keys: [...existingKeySet].sort(byCodeUnit),
      ...(recipeBrief !== undefined && { automation_key_mint: recipeBrief }),
    },
  };
}

/**
 * Maps a `block-patch.mjs` `PatchError` into a `CodegenRefusal`.
 * @param {PatchError} error
 * @returns {CodegenRefusal}
 */
function mapCodegenPatchError(error) {
  const code = error.kind === "layout" && CODEGEN_REFUSAL_CODES.includes(error.code)
    ? error.code
    : "write_failed";
  return {
    code,
    hint: error.hint,
    ...(error.field !== undefined && { field: error.field }),
    ...(error.path !== undefined && { path: error.path }),
    ...(error.paths !== undefined && { paths: error.paths }),
    ...(error.id !== undefined && { id: error.id }),
    ...(error.ids !== undefined && { ids: error.ids }),
    ...(error.diagnostics !== undefined && { diagnostics: error.diagnostics }),
  };
}

/**
 * Maps a `writeQaV2` / `verifyExpectHashes` refusal into `CODEGEN_REFUSAL_CODES`.
 * @param {CodegenRefusal} refusal
 * @returns {CodegenRefusal}
 */
function mapCodegenWriteRefusal(refusal) {
  const code = CODEGEN_REFUSAL_CODES.includes(refusal.code) ? refusal.code : "write_failed";
  return { ...refusal, code };
}

/**
 * Validates one staged scenario write (`feature_writes` or compiled `bind_automates`) against
 * `automates:`-only invariance and `checkAutomationKeys`, collecting its `Fragment` and modified
 * `tc_<8>` IDs.
 * @param {{
 *   relPath: string,
 *   existingContent: string,
 *   nextContent: string,
 *   project: Project,
 *   featureWrites: FeatureWriteEntry[],
 *   nextFragments: Fragment[],
 *   boundCases: Set<string>,
 * }} input
 * @returns {CodegenRefusal | null}
 */
function validateAndStageScenarioWrite({
  relPath,
  existingContent,
  nextContent,
  project,
  featureWrites,
  nextFragments,
  boundCases,
}) {
  const existingFragment = parseFile(relPath, existingContent);
  const nextFragment = parseFile(relPath, nextContent);

  const parseErrors = nextFragment.diagnostics.filter((d) => d.severity === "error");
  if (parseErrors.length > 0) {
    return {
      code: "write_failed",
      path: relPath,
      diagnostics: parseErrors,
      hint: LINT_CODES[parseErrors[0].code]?.hint ?? "Invalid scenario file syntax.",
    };
  }

  const existingCanonical = canonicalScenarioWithoutAutomates(relPath, existingContent);
  const nextCanonical = canonicalScenarioWithoutAutomates(relPath, nextContent);
  if (
    existingCanonical.caseIds.length !== nextCanonical.caseIds.length ||
    !existingCanonical.caseIds.every((id, idx) => id === nextCanonical.caseIds[idx]) ||
    existingCanonical.skeleton !== nextCanonical.skeleton
  ) {
    return {
      code: "write_failed",
      path: relPath,
      hint: `\`codegen write\` may modify ONLY \`automates:\` on \`### tc_<8>\` in \`${relPath}\`; \`verifies\`, \`requires\`, \`observed_via\`, \`priority\`, and Case prose must stay untouched.`,
    };
  }

  const autDiagnostics = checkAutomationKeys(nextFragment.nodes, project);
  if (autDiagnostics.length > 0) {
    return {
      code: "automation_key_invalid",
      path: relPath,
      diagnostics: autDiagnostics,
      hint: LINT_CODES[autDiagnostics[0].code]?.hint ?? "Automation key does not match the project's pattern.",
    };
  }

  const existingCases = new Map(
    existingFragment.nodes
      .filter(/** @returns {n is CaseNode} */ (n) => n.kind === "case")
      .map((n) => [n.id, n]),
  );
  for (const node of nextFragment.nodes) {
    if (node.kind !== "case") continue;
    const prev = existingCases.get(node.id);
    if (!prev || !sameAutomates(prev.automates, node.automates)) {
      boundCases.add(node.id);
    }
  }

  nextFragments.push(nextFragment);
  featureWrites.push({ path: relPath, content: nextContent });
  return null;
}

/**
 * Executes `qa.mjs codegen write --input <file>`.
 * @param {CodegenDeps} deps
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runWrite(deps, ctx) {
  const inputOption = ctx.options.input;
  if (typeof inputOption !== "string" || inputOption.trim() === "") {
    throw usageError("`--input <file>` is required and must be a non-empty file path.", {
      mode: "codegen",
      action: "write",
    });
  }

  /** @type {unknown} */
  let payload;
  try {
    payload = JSON.parse(ctx.readInput());
  } catch (error) {
    if (isUsageError(error)) throw error;
    return refuse("write", {
      code: "write_failed",
      hint: "`--input` file must contain valid JSON `{ source_edits?, feature_writes?, bind_automates?, expect_hashes? }`.",
    });
  }

  if (!isPlainObject(payload) || payload.deletes !== undefined) {
    return refuse("write", {
      code: "write_failed",
      hint: "`--input` JSON must be an object `{ source_edits?, feature_writes?, bind_automates?, expect_hashes? }`.",
    });
  }
  for (const key of Object.keys(payload)) {
    if (
      key !== "source_edits" &&
      key !== "feature_writes" &&
      key !== "bind_automates" &&
      key !== "expect_hashes" &&
      key !== "target" &&
      key !== "port"
    ) {
      return refuse("write", {
        code: "write_failed",
        field: key,
        hint: `Unexpected key \`${key}\` in \`codegen write\` input.`,
      });
    }
  }

  if (payload.target !== undefined && (typeof payload.target !== "string" || payload.target.trim() === "")) {
    return refuse("write", {
      code: "write_failed",
      field: "target",
      hint: "`target` must be a non-empty string when provided.",
    });
  }
  const requestedTarget = payload.target?.trim();
  if (payload.port !== undefined && !isPort(payload.port)) {
    return refuse("write", { code: "write_failed", field: "port", hint: PORT_FIELD_HINT });
  }
  const requestedPort = payload.port;

  const sourceEditsRes = parseSourceEditsPayload(payload.source_edits);
  if (!sourceEditsRes.ok) return refuse("write", sourceEditsRes.refusal);
  const sourceEdits = sourceEditsRes.edits;

  if (payload.feature_writes !== undefined && !Array.isArray(payload.feature_writes)) {
    return refuse("write", {
      code: "write_failed",
      field: "feature_writes",
      hint: "`feature_writes` must be an array of `{ path, content }` entries.",
    });
  }
  const rawFeatureWrites = payload.feature_writes ?? [];

  /** @type {NormalizedBindPatch[]} */
  let bindAutomates = [];
  if (payload.bind_automates !== undefined) {
    const bindRes = normalizeBindAutomates(payload.bind_automates);
    if (!bindRes.ok) return refuse("write", mapCodegenPatchError(bindRes.error));
    bindAutomates = bindRes.items;
  }

  const expectRes = normalizeExpectHashes(payload.expect_hashes, { stripQaPrefix: true });
  if (!expectRes.ok) return refuse("write", mapCodegenPatchError(expectRes.error));
  const normalizedExpectHashes = expectRes.expectHashes;

  if (sourceEdits.length === 0 && rawFeatureWrites.length === 0 && bindAutomates.length === 0) {
    return refuse("write", {
      code: "write_failed",
      hint: "Provide at least one entry in `source_edits`, `feature_writes`, or `bind_automates`.",
    });
  }

  if (ctx.project.automationKey === null) {
    return refuse("write", {
      code: "automation_key_invalid",
      hint: "Configured `automation_key_pattern` in `.qa/project.md` failed to compile.",
    });
  }

  const working = deps.loadWorkingGraph(ctx.root, deps.fs);
  if ("refusal" in working) return refuse("write", working.refusal);

  const projectRawText = readProjectRawText(deps.fs.readFile, ctx.root);
  const config = readAutomationProjectConfig(projectRawText);
  const keyMode = resolveAutomationKeyMode(config.aut_pattern_raw, config.aut_mint_raw);
  if (keyMode.error !== null) {
    return refuse("write", {
      code: "automation_key_invalid",
      hint: keyMode.error,
    });
  }

  const repoTop = resolveRepoTop(deps.repositoryOf, ctx.root);
  const { entries: knownSecrets, scrub } = createScrubber(deps, ctx.root);

  /** @type {ConfiguredStack | null} */
  let configuredStack = null;
  if (requestedTarget !== undefined || requestedPort !== undefined) {
    const stackRes = resolveConfiguredStack(deps, config, repoTop);
    if (!stackRes.ok) return refuse("write", stackRes.refusal);
    if (!stackRes.agentAssisted) {
      return refuse("write", {
        code: "write_failed",
        field: requestedTarget !== undefined ? "target" : "port",
        hint: "`target` and `port` are only for an agent-assisted stack, where `codegen write` runs the tests it links.",
      });
    }
    configuredStack = stackRes;
  }
  /** @type {Fragment[]} */
  const nextFragments = [];
  /** The keys a text search looks for as written: those the cases hold and those being linked. */
  const knownKeys = () => [...working.graph.nodes, ...nextFragments.flatMap((f) => f.nodes)].flatMap((n) => (n.kind === "case" ? n.automates : []));
  const textKeys = () => (configuredStack?.agentAssisted
    ? readTextKeys(deps, { repoTop, qaRoot: ctx.root, config, project: working.project, known: knownKeys() })
    : null);

  const resolvedRes = resolveSourceEdits(deps, repoTop, sourceEdits, {
    allowVerifiedCreate: true,
    pinTrackedBaseline: true,
  });
  if (!resolvedRes.ok) return refuse("write", resolvedRes.refusal);
  const resolvedSourceEdits = resolvedRes.edits;
  const verifiedCreatePaths = resolvedRes.verifiedCreatePaths;

  /** @param {ConfiguredStack} stack */
  const guardEdits = (stack) => guardSourceEdits(deps, {
    repoTop,
    config,
    adapter: stack.adapter,
    textKeys: textKeys(),
    project: working.project,
    edits: resolvedSourceEdits,
    knownSecrets,
  });

  if (resolvedSourceEdits.length > 0) {
    const stackRes = resolveConfiguredStack(deps, config, repoTop);
    if (!stackRes.ok) return refuse("write", stackRes.refusal);
    configuredStack = stackRes;
    const guardRefusal = stackRes.agentAssisted ? null : guardEdits(stackRes);
    if (guardRefusal !== null) return refuse("write", guardRefusal);
  }

  /** @type {Set<string>} */
  const seenFeatureLower = new Set();
  /** @type {FeatureWriteEntry[]} */
  const featureWrites = [];
  /** @type {Set<string>} */
  const boundCases = new Set();

  for (let i = 0; i < rawFeatureWrites.length; i++) {
    const rawEntry = rawFeatureWrites[i];
    if (!isPlainObject(rawEntry) || typeof rawEntry.path !== "string" || typeof rawEntry.content !== "string") {
      return refuse("write", {
        code: "write_failed",
        field: `feature_writes[${i}]`,
        hint: "Each `feature_writes` entry must have string `path` and `content`.",
      });
    }
    if (!isSafeRelativePath(rawEntry.path)) {
      return refuse("write", {
        code: "write_failed",
        path: rawEntry.path,
        hint: `Unsafe path \`${rawEntry.path}\`.`,
      });
    }
    const relPath = toPosix(rawEntry.path).replace(/^\.qa\//, "");
    const layout = featurePathRefusal(relPath, { rejectRules: true });
    if (layout) return refuse("write", layout);
    const kind = fileKind(relPath);
    if (!kind || kind.kind !== "case") {
      return refuse("write", {
        code: "write_failed",
        path: relPath,
        hint: `\`codegen write\` may only update scenario files (\`features/<feature>/<scenario>.md\`), got \`${relPath}\`.`,
      });
    }
    const lower = relPath.toLowerCase();
    if (seenFeatureLower.has(lower)) {
      return refuse("write", {
        code: "write_failed",
        path: relPath,
        hint: `Duplicate scenario path \`${relPath}\` in \`feature_writes\`.`,
      });
    }
    seenFeatureLower.add(lower);

    if (!resolvesInside(ctx.root, relPath)) {
      return refuse("write", {
        code: "write_failed",
        path: relPath,
        hint: `Path \`${relPath}\` escapes \`.qa/\`.`,
      });
    }

    const absFeature = join(ctx.root, ...relPath.split("/"));
    if (!deps.fs.exists(absFeature)) {
      return refuse("write", {
        code: "write_failed",
        path: relPath,
        hint: `Scenario file \`${relPath}\` does not exist; create Test Cases via \`/qa-design\` first.`,
      });
    }

    const existingContent = deps.fs.readFile(absFeature, "utf8");
    const stageRefusal = validateAndStageScenarioWrite({
      relPath,
      existingContent,
      nextContent: rawEntry.content,
      project: working.project,
      featureWrites,
      nextFragments,
      boundCases,
    });
    if (stageRefusal !== null) return refuse("write", stageRefusal);
  }

  if (bindAutomates.length > 0) {
    const safeCompiled = compilePatchSafely(
      () =>
        compileBindAutomatesPatches({
          bindAutomates,
          graph: working.graph,
          readText: makeReadQaText(ctx.root, deps.fs),
          wholeFilePaths: featureWrites.map((w) => w.path),
        }),
      "scenario",
    );
    if (!safeCompiled.ok) return refuse("write", safeCompiled.refusal);
    const compileRes = safeCompiled.value;
    if (!compileRes.ok) {
      return refuse("write", mapCodegenPatchError(compileRes.error));
    }
    for (const compiledWrite of compileRes.writes) {
      const absFeature = join(ctx.root, ...compiledWrite.path.split("/"));
      const existingRes = compilePatchSafely(() => deps.fs.readFile(absFeature, "utf8"), "scenario");
      if (!existingRes.ok) return refuse("write", existingRes.refusal);
      const existingContent = existingRes.value;
      const stageRefusal = validateAndStageScenarioWrite({
        relPath: compiledWrite.path,
        existingContent,
        nextContent: compiledWrite.content,
        project: working.project,
        featureWrites,
        nextFragments,
        boundCases,
      });
      if (stageRefusal !== null) return refuse("write", stageRefusal);
    }
  }

  if (featureWrites.length > 0) {
    const modifiedPaths = new Set(featureWrites.map((w) => w.path));
    const lintRes = lintModifiedFeatures(deps.fs, ctx.root, working, modifiedPaths, nextFragments);
    if (!lintRes.ok) return refuse("write", lintRes.refusal);
    const { blocking } = lintRes;
    const rulesMissing = blocking.find((d) => d.code === "feature_rules_missing");
    if (rulesMissing) {
      return refuse("write", {
        code: "feature_rules_missing",
        feature: rulesMissing.ids[0],
        diagnostics: blocking,
        hint: LINT_CODES.feature_rules_missing.hint,
      });
    }
    if (blocking.length > 0) {
      return refuse("write", {
        code: "write_failed",
        diagnostics: blocking,
        hint: LINT_CODES[blocking[0].code]?.hint ?? "Scenario write failed graph lint.",
      });
    }
  }

  // A text search must know the keys being linked to see each of them, so its guard runs only now.
  if (configuredStack?.agentAssisted && resolvedSourceEdits.length > 0) {
    const guardRefusal = guardEdits(configuredStack);
    if (guardRefusal !== null) return refuse("write", guardRefusal);
  }

  if (normalizedExpectHashes !== undefined && Object.keys(normalizedExpectHashes).length > 0) {
    const expectCheck = verifyExpectHashes(ctx.root, normalizedExpectHashes);
    if (!expectCheck.ok) {
      return refuse("write", mapCodegenWriteRefusal(expectCheck.refusal));
    }
  }

  /** @type {Array<{ abs: string, existed: boolean, content: string | null }>} */
  let sourceSnapshots = [];
  /** @type {string[]} */
  let editedSources = [];
  if (resolvedSourceEdits.length > 0) {
    try {
      sourceSnapshots = snapshotSourceEdits(deps, repoTop, resolvedSourceEdits);
      editedSources = applySourceEdits(deps, repoTop, resolvedSourceEdits);
    } catch (err) {
      rollbackSourceEdits(deps, sourceSnapshots);
      const msg = err instanceof Error ? err.message : String(err);
      return refuse("write", {
        code: "write_failed",
        hint: `Failed to write source edits: ${msg}`,
      });
    }
  }

  /** @type {Map<string, Set<string>>} */
  const prevAutomatesByCase = new Map();
  /** @type {Map<string, string>} */
  const caseFileById = new Map();
  for (const n of working.graph.nodes) {
    if (n.kind === "case") {
      prevAutomatesByCase.set(n.id, new Set(n.automates));
      caseFileById.set(n.id, n.path);
    }
  }
  /** @type {Array<{ caseId: string, key: string }>} */
  const newlyBoundEntries = [];
  if (featureWrites.length > 0 && boundCases.size > 0) {
    for (const frag of nextFragments) {
      for (const node of frag.nodes) {
        if (node.kind !== "case" || !boundCases.has(node.id)) continue;
        const prevSet = prevAutomatesByCase.get(node.id) ?? new Set();
        for (const key of node.automates) {
          if (!prevSet.has(key)) newlyBoundEntries.push({ caseId: node.id, key });
        }
      }
    }
  }

  if (newlyBoundEntries.length > 0) {
    if (configuredStack === null) {
      const stackRes = resolveConfiguredStack(deps, config, repoTop);
      if (!stackRes.ok) return refuse("write", stackRes.refusal);
      configuredStack = stackRes;
    }
    if (!configuredStack.agentAssisted && (config.annotation_map.automation_key ?? []).length === 0) {
      rollbackSourceEdits(deps, sourceSnapshots);
      const first = newlyBoundEntries[0];
      return refuse("write", {
        code: "automation_key_invalid",
        case_id: first.caseId,
        key: first.key,
        hint: `Bound automation key \`${first.key}\` on \`${first.caseId}\` cannot be verified in test code. Ensure \`module_paths\` and \`annotation_map\` are configured and omit any leading \`@\` from \`automates:\` and \`automation_key_pattern\`.`,
      });
    }
  }

  /** @type {KeyProof[]} */
  let proofResults = [];
  if (
    (newlyBoundEntries.length > 0 || verifiedCreatePaths.length > 0) &&
    configuredStack !== null &&
    (configuredStack.agentAssisted || (config.annotation_map.automation_key ?? []).length > 0)
  ) {
    try {
      const writtenKeys = textKeys();
      /** @type {Array<{ key: string, file: string }>} */
      const keysInCode = writtenKeys
        ? [...writtenKeys.found]
        : deps.buildCodeIndex(
            repoTop,
            config.module_paths,
            config.annotation_map,
            configuredStack.adapter,
            keyPatterns({ autPattern: working.project.automationKey, autRecipe: config.aut_recipe }),
          ).functions.flatMap((fn) => fn.automationKeys.map(({ key }) => ({ key, file: fn.file })));
      const where = writtenKeys
        ? "the test files under `module_paths`"
        : "test code under `module_paths` / `annotation_map`";
      const indexedKeys = new Set(keysInCode.map(({ key }) => key));
      const inGitRepo = deps.repositoryOf(repoTop) !== null;
      const useCustomGitDeps = hasCustomGitDeps(deps);
      if (verifiedCreatePaths.length > 0) {
        /** @type {Map<string, Set<string>>} */
        const postAutomatesByCase = new Map();
        for (const [caseId, prevSet] of prevAutomatesByCase) {
          postAutomatesByCase.set(caseId, new Set(prevSet));
        }
        for (const frag of nextFragments) {
          for (const node of frag.nodes) {
            if (node.kind === "case") postAutomatesByCase.set(node.id, new Set(node.automates));
          }
        }
        const qaRepo = (inGitRepo && !useCustomGitDeps) ? deps.repositoryOf(ctx.root) : null;
        /** @type {Map<string, Map<string, Set<string>> | null>} */
        const headCaseAutomatesCache = new Map();
        /** @param {string} caseId @returns {Map<string, Set<string>> | null} */
        const readHeadAutomatesForCaseFile = (caseId) => {
          if (!qaRepo) return null;
          const caseFile = caseFileById.get(caseId);
          if (!caseFile) return null;
          if (headCaseAutomatesCache.has(caseFile)) {
            return headCaseAutomatesCache.get(caseFile) ?? null;
          }
          const rawPrefix = qaRepo.prefix
            ? toPosix(qaRepo.prefix).replace(/\r$/g, "").replace(/\/+$/, "")
            : "";
          const gitRelPath = rawPrefix ? `${rawPrefix}/${caseFile}` : caseFile;
          const showRes = runGit(qaRepo.top, ["show", `HEAD:${gitRelPath}`]);
          if (showRes.status !== 0 || typeof showRes.stdout !== "string") {
            headCaseAutomatesCache.set(caseFile, null);
            return null;
          }
          const parsedHead = parseFile(caseFile, showRes.stdout);
          /** @type {Map<string, Set<string>>} */
          const byCase = new Map();
          for (const node of parsedHead.nodes) {
            if (node.kind === "case") byCase.set(node.id, new Set(node.automates));
          }
          headCaseAutomatesCache.set(caseFile, byCase);
          return byCase;
        };
        for (const caseId of [...prevAutomatesByCase.keys()].sort(byCodeUnit)) {
          const prevSet = prevAutomatesByCase.get(caseId) ?? new Set();
          const postSet = postAutomatesByCase.get(caseId) ?? new Set();
          for (const key of [...prevSet].sort(byCodeUnit)) {
            if (postSet.has(key) && !indexedKeys.has(key)) {
              // Allow pre-existing committed `HEAD` `dead_automates` drift on untouched Cases so
              // unrelated brownfield drift does not deadlock new Step 4 verified-create writes.
              if (!boundCases.has(caseId) && readHeadAutomatesForCaseFile(caseId)?.get(caseId)?.has(key)) {
                continue;
              }
              rollbackSourceEdits(deps, sourceSnapshots);
              return refuse("write", {
                code: "edit_guard_blocked",
                reason: "bound_key_missing",
                case_id: caseId,
                key,
                hint: `Verified-create source edit leaves bound automation key \`${key}\` on \`${caseId}\` missing from ${where}.`,
              });
            }
          }
        }
      }
      /** @type {Map<string, Set<string>>} */
      const carrierFilesByKey = new Map();
      for (const { key, file } of keysInCode) {
        let files = carrierFilesByKey.get(key);
        if (!files) {
          files = new Set();
          carrierFilesByKey.set(key, files);
        }
        files.add(file);
      }
      const resolvedPathSet = new Set(resolvedSourceEdits.map((e) => e.path.toLowerCase()));
      const checkTracked = deps.isTracked ?? isTracked;
      const readBaselineFn = deps.readTrackedBaseline ?? readTrackedBaseline;
      /** @type {Set<string>} */
      const verifiedCleanCarriers = new Set();
      if (featureWrites.length > 0 && boundCases.size > 0) {
        for (const frag of nextFragments) {
          for (const node of frag.nodes) {
            if (node.kind !== "case" || !boundCases.has(node.id)) continue;
            const prevSet = prevAutomatesByCase.get(node.id) ?? new Set();
            for (const key of node.automates) {
              if (!prevSet.has(key) && !indexedKeys.has(key)) {
                rollbackSourceEdits(deps, sourceSnapshots);
                return refuse("write", {
                  code: "automation_key_invalid",
                  case_id: node.id,
                  key,
                  hint: `Bound automation key \`${key}\` on \`${node.id}\` was not found in ${where}. ${writtenKeys ? "Add the key to its test first" : "Ensure `annotation_map` is configured"} and omit any leading \`@\` from \`automates:\` and \`automation_key_pattern\`.`,
                });
              }
              if (!prevSet.has(key) && inGitRepo) {
                for (const carrierFile of carrierFilesByKey.get(key) ?? []) {
                  const lowerCarrier = carrierFile.toLowerCase();
                  if (resolvedPathSet.has(lowerCarrier) || verifiedCleanCarriers.has(lowerCarrier)) continue;
                  const probe = useCustomGitDeps
                    ? /** @type {ProbeTrackedResult} */ ({
                      ok: true,
                      tracked: Boolean(checkTracked(repoTop, carrierFile)),
                      submodule: false,
                      caseConflict: null,
                    })
                    : probeTrackedPath(repoTop, carrierFile);
                if (!probe.ok) {
                  rollbackSourceEdits(deps, sourceSnapshots);
                  return refuse("write", {
                    code: "edit_guard_blocked",
                    path: carrierFile,
                    reason: "baseline_unreadable",
                    hint: probe.hint,
                  });
                }
                if (probe.submodule) {
                  rollbackSourceEdits(deps, sourceSnapshots);
                  return refuse("write", {
                    code: "edit_guard_blocked",
                    path: carrierFile,
                    reason: "submodule_unsupported",
                    hint: `Carrier file \`${carrierFile}\` lies inside a git submodule and cannot be verified.`,
                  });
                }
                if (!probe.tracked) {
                  rollbackSourceEdits(deps, sourceSnapshots);
                  return refuse("write", {
                    code: "edit_guard_blocked",
                    path: carrierFile,
                    key,
                    reason: "unverified_carrier",
                    hint: `Untracked carrier file \`${carrierFile}\` for newly bound key \`${key}\` must be verified via \`source_edits\` in \`codegen write\`.`,
                  });
                }
                const baseline = readBaselineFn(repoTop, carrierFile);
                if (baseline === null) {
                  rollbackSourceEdits(deps, sourceSnapshots);
                  return refuse("write", {
                    code: "edit_guard_blocked",
                    path: carrierFile,
                    reason: "baseline_unreadable",
                    hint: `Unable to read git baseline for tracked file \`${carrierFile}\`.`,
                  });
                }
                const diskText = deps.fs.readFile(join(repoTop, ...carrierFile.split("/")), "utf8");
                const diskEol = diskText.includes("\r\n") ? "\r\n" : "\n";
                const normalizedBaseline = normalizeBaselineEol(baseline, diskEol, diskText);
                if (normalizedBaseline !== null && normalizeText(diskText) !== normalizeText(normalizedBaseline)) {
                  const carrierGuard = guardSourceEdits(deps, {
                    repoTop,
                    config,
                    adapter: configuredStack.adapter,
                    textKeys: writtenKeys,
                    project: working.project,
                    edits: [{ path: carrierFile, before: normalizedBaseline, after: diskText }],
                    knownSecrets,
                  });
                  if (carrierGuard !== null) {
                    rollbackSourceEdits(deps, sourceSnapshots);
                    return refuse("write", carrierGuard);
                  }
                }
                  verifiedCleanCarriers.add(lowerCarrier);
                }
              }
            }
          }
        }
      }
      if (writtenKeys && newlyBoundEntries.length > 0) {
        const newKeys = [...new Set(newlyBoundEntries.map(({ key }) => key))].sort(byCodeUnit);
        const linkedFeatures = nextFragments.flatMap((f) => f.nodes).flatMap((n) => (n.kind === "case" && newlyBoundEntries.some((e) => e.caseId === n.id) ? [n.feature] : []));
        const targetRes = resolveTarget(ctx, codegenTargetRequest(config, linkedFeatures, { target: requestedTarget, port: requestedPort }, "`target` in the input"));
        if (!targetRes.ok) {
          rollbackSourceEdits(deps, sourceSnapshots);
          return refuse("write", targetRes.refusal);
        }
        proofResults = proveKeys(deps, {
          selections: selectFoundKeys(newKeys, writtenKeys.found, configuredStack.stack.root).selections,
          runner: configuredStack.runner,
          root: ctx.root,
          repo: repoTop,
          origin: targetRes.target.origin,
          env: ctx.env,
          repeats: 1,
          knownSecrets,
          scrub,
          rowNames: rowNamesByKey(nextFragments.flatMap((f) => f.nodes), ctx.project.version),
        });
        const failed = proofResults.filter((r) => !r.passed);
        if (failed.length > 0) {
          rollbackSourceEdits(deps, sourceSnapshots);
          return refuse("write", {
            code: "proof_failed",
            proof_results: proofResults,
            hint: `Nothing was linked, because a test must pass before its link is added. ${failedProofText(failed)}`,
          });
        }
      }
    } catch (err) {
      rollbackSourceEdits(deps, sourceSnapshots);
      throw err;
    }
  }

  if (featureWrites.length > 0) {
    try {
      const writeRes = deps.fs.writeQa({
        root: ctx.root,
        writes: featureWrites,
        ...(normalizedExpectHashes !== undefined && { expect_hashes: normalizedExpectHashes }),
      });
      if (!writeRes.ok) {
        rollbackSourceEdits(deps, sourceSnapshots);
        return refuse("write", mapCodegenWriteRefusal(writeRes.refusal));
      }
    } catch (err) {
      rollbackSourceEdits(deps, sourceSnapshots);
      const msg = err instanceof Error ? err.message : String(err);
      return refuse("write", {
        code: "write_failed",
        hint: `Failed to write scenario updates: ${msg}`,
      });
    }
  }

  return {
    exit: 0,
    json: {
      mode: "codegen",
      action: "write",
      ok: true,
      edited_sources: editedSources,
      written_features: featureWrites.map((w) => w.path).sort(byCodeUnit),
      bound_cases: [...boundCases].sort(byCodeUnit),
      ...(proofResults.length > 0 && { proof_results: proofResults }),
      ...(configuredStack?.agentAssisted && agentAssistedFacts(configuredStack.stack)),
    },
  };
}

/**
 * The `codegen` mode for `qa.mjs` (`brief`, `write`).
 * @param {CodegenDeps} [deps]
 * @returns {V2Mode}
 */
export function codegenMode(deps = CODEGEN_DEFAULT_DEPS) {
  return {
    usage: "codegen <brief <scope...> [--target <name>] [--port <n>] | write --input <file>>",
    actions: {
      brief: {
        usage: "codegen brief <scope...> [--target <name>] [--port <n>]",
        options: { target: "value", port: "value" },
        positionals: { min: 0, max: Infinity },
        run: (args, ctx) => runBrief(deps, args, ctx),
      },
      write: {
        usage: "codegen write --input <file>",
        options: { input: "value" },
        positionals: { min: 0, max: 0 },
        run: (_args, ctx) => runWrite(deps, ctx),
      },
    },
  };
}
