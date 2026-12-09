// @ts-check
// Automation generation `codegen` mode engine for `qa.mjs`:
// `codegen brief <scope...> [--target <name>]` resolves target, stack/runner, matching
// `@AutomationKey`s via `../code-index.mjs` + `../stack.mjs`, Case claims, and conventions;
// `codegen write --input <file>` guards test source edits via `../edit-guard.mjs` +
// `../secret-scan.mjs`, enforces `automates:`-only updates on `### tc_<8>` blocks, validates
// automation keys + touched-scope graph lint, and writes `.qa/features/` via `writeQaV2`.
// Uniform `noGitCommit`: zero `pr.mjs` / `pr-git.mjs` / `--pr` / `commitViaCli` usage.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { buildCodeIndex, keyPatterns } from "../code-index.mjs";
import { scrubText, stripUrlQueries } from "../credentials.mjs";
import { isMap, parseYaml } from "../dialect.mjs";
import { checkEdits } from "../edit-guard.mjs";
import { withTrimmedSecrets } from "../execution-guard.mjs";
import { repositoryOf } from "../git.mjs";
import { loadKnownSecrets } from "../header-credential.mjs";
import { parseMintRecipe } from "../keys.mjs";
import { splitFile } from "../markdown.mjs";
import { isSafeRelativePath, resolvesInside } from "../paths.mjs";
import { defaultRunnerConfig } from "../runners/descriptors.mjs";
import { addedCredential } from "../secret-scan.mjs";
import { resolveAdapter, testRunnerMatchesStack } from "../stack.mjs";
import { isUsageError, usageError } from "./args.mjs";
import { readConventionsTopics } from "./design.mjs";
import { lintModifiedFeatures } from "./feature.mjs";
import { byCodeUnit, lookup, outbound } from "./graph.mjs";
import { loadWorkingGraph } from "./graph-index.mjs";
import { CASE_ID, RULE_ID } from "./keys.mjs";
import { normalizeText, parseFile } from "./parse.mjs";
import { extractRawCaseBlocks } from "./proof-verify.mjs";
import { LINT_CODES, PASSTHROUGH_WRITE_CODES, featurePathRefusal, fileKind, toPosix } from "./schema.mjs";
import { checkAutomationKeys } from "./schema-guard.mjs";
import { canonicalScenarioWithoutAutomates } from "./tracker-schema.mjs";
import { writeQaV2 } from "./write-qa.mjs";

/** @import { CodeIndex, KeyPatterns } from "../code-index.mjs" */
/** @import { ConventionsSection, ConventionsTopic } from "../conventions-parse.mjs" */
/** @import { KnownSecretInput } from "../credentials.mjs" */
/** @import { GuardEdit, GuardRefusal } from "../edit-guard.mjs" */
/** @import { MintRecipe } from "../keys.mjs" */
/** @import { TestRunner } from "../runners/descriptors.mjs" */
/** @import { ScannedEdit } from "../secret-scan.mjs" */
/** @import { StackAdapter } from "../stack.mjs" */
/** @import { IndexDeps, WorkingGraph } from "./graph-index.mjs" */
/** @import { V2Context, V2Mode, V2Result } from "./modes.mjs" */
/** @import { CaseNode, Fragment, RuleNode } from "./parse.mjs" */
/** @import { Project } from "./schema-guard.mjs" */

/**
 * Refusal codes owned by `codegen` mode.
 * @type {readonly string[]}
 */
export const CODEGEN_REFUSAL_CODES = Object.freeze([...new Set([
  "scope_required",
  "target_required",
  "target_unknown",
  "stack_unconfigured",
  "automation_key_invalid",
  "edit_guard_blocked",
  "secret_detected",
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
 *   aut_recipe: MintRecipe | null,
 *   aut_recipe_error: string | null,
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
 *   writeQa: (input: { root: string, writes: readonly FeatureWriteEntry[], deletes?: readonly string[] }) => CodegenWriteResult,
 * }} CodegenFsDeps
 */

/**
 * Shallow stack resolution result at the `codegen`/`codefix` dependency seam (within type-depth budget).
 * @typedef {{
 *   adapter: unknown,
 *   version: string | null,
 *   unavailable: { message?: string } | null,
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
 * }} ShallowCodeIndex
 */

/**
 * Injectable dependencies for `codegenMode`.
 * @typedef {{
 *   fs: CodegenFsDeps,
 *   repositoryOf: (dir: string) => { top: string, prefix: string } | null,
 *   loadKnownSecrets: (root: string) => { entries: KnownSecretInput[], headerNames: string[] },
 *   scrubText: (text: unknown, entries?: readonly KnownSecretInput[], headerNames?: readonly string[]) => string,
 *   loadWorkingGraph: typeof loadWorkingGraph,
 *   resolveAdapter: (stack: ProjectStackConfig | null, repo: string) => ShallowResolvedStack,
 *   buildCodeIndex: (repo: string, modulePaths: readonly string[], annotationMap: Record<string, string[]>, adapter: unknown, patterns: KeyPatterns) => ShallowCodeIndex,
 *   checkEdits: (input: ShallowGuardInput) => ShallowGuardResult,
 *   addedCredential: (edits: readonly ScannedEdit[], knownSecrets?: readonly KnownSecretInput[]) => { path: string, at_line: number } | null,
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
  checkEdits: (input) =>
    checkEdits(/** @type {import("../edit-guard.mjs").GuardInput} */ (input)),
  addedCredential,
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
    aut_recipe: null,
    aut_recipe_error: null,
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

  if (d.automation_key_mint !== undefined) {
    const recipeRes = parseMintRecipe(d.automation_key_mint);
    if ("recipe" in recipeRes && recipeRes.recipe) {
      empty.aut_recipe = recipeRes.recipe;
    } else if ("error" in recipeRes && recipeRes.error) {
      empty.aut_recipe_error = recipeRes.error;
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
 * Safely creates a text scrubber backed by `loadKnownSecrets` + `scrubText` + `stripUrlQueries`,
 * and returns the loaded `entries`.
 * @param {{
 *   loadKnownSecrets: (root: string) => { entries: KnownSecretInput[], headerNames: string[] },
 *   scrubText: (text: unknown, entries?: readonly KnownSecretInput[], headerNames?: readonly string[]) => string,
 * }} deps
 * @param {string} qaRoot
 * @returns {{ entries: KnownSecretInput[], scrub: (text: unknown) => string }}
 */
export function createScrubber(deps, qaRoot) {
  /** @type {{ entries: KnownSecretInput[], headerNames: string[] }} */
  let bundle = { entries: [], headerNames: [] };
  try {
    bundle = deps.loadKnownSecrets(qaRoot);
  } catch {
    // Fall back to baseline 7-pattern and auth-header scrubbing when `.qa/auth` is absent.
  }
  const entries = withTrimmedSecrets(bundle.entries);
  return {
    entries,
    scrub: (text) => stripUrlQueries(deps.scrubText(text ?? "", entries, bundle.headerNames)),
  };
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
 * Runs `addedCredential` (secret scan) and `checkEdits` (scope + identity edit guard) on
 * `source_edits`. Returns `null` when all edits pass, or a structured refusal.
 * @param {{
 *   addedCredential: CodegenDeps["addedCredential"],
 *   checkEdits: CodegenDeps["checkEdits"],
 * }} deps
 * @param {{
 *   repoTop: string,
 *   config: AutomationProjectConfig,
 *   adapter: unknown,
 *   project: Project,
 *   edits: readonly SourceEditEntry[],
 *   knownSecrets: readonly KnownSecretInput[],
 * }} input
 * @returns {CodegenRefusal | null}
 */
export function guardSourceEdits(deps, { repoTop, config, adapter, project, edits, knownSecrets }) {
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
  });
  if (!guard.ok) {
    const first = guard.refusals[0];
    return {
      code: "edit_guard_blocked",
      refusals: guard.refusals,
      ...(first?.path && { path: first.path }),
      hint: first
        ? `Edit guard blocked \`${first.path ?? "source edit"}\` (${first.code}${first.what ? `: ${first.what}` : ""}).`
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
 * Resolves `source_edits` entries against the working tree, supporting both full-file and unique
 * minimal-snippet edits (sequentially chained per file, preserving CRLF EOL), and fails closed
 * on missing/ambiguous `before` matches or empty `before` on existing files.
 * @param {{ fs: Pick<CodegenFsDeps, "exists" | "readFile"> }} deps
 * @param {string} repoTop
 * @param {readonly SourceEditEntry[]} edits
 * @returns {{ ok: true, edits: SourceEditEntry[] } | { ok: false, refusal: CodegenRefusal }}
 */
export function resolveSourceEdits(deps, repoTop, edits) {
  if (edits.length === 0) return { ok: true, edits: [] };

  /** @type {Map<string, { path: string, initialDisk: string | null, current: string | null, eol: "\r\n" | "\n" }>} */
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

    const relPath = toPosix(edit.path).replace(/^\.\//, "");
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
      const abs = join(repoTop, ...relPath.split("/"));
      const existed = deps.fs.exists(abs);
      const initialDisk = existed ? deps.fs.readFile(abs, "utf8") : null;
      const eol = initialDisk !== null && initialDisk.includes("\r\n") ? "\r\n" : "\n";
      state = { path: relPath, initialDisk, current: initialDisk, eol };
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
      continue;
    }

    if (edit.before === null || edit.before === "") {
      return {
        ok: false,
        refusal: {
          code: "edit_guard_blocked",
          path: relPath,
          reason: "empty_before",
          hint: `Existing file \`${relPath}\` requires non-empty \`before\` (full file content or an exact unique snippet).`,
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
  }

  const merged = [...stateByPath.values()]
    .map((s) => ({ path: s.path, before: s.initialDisk, after: s.current }))
    .sort((a, b) => byCodeUnit(a.path, b.path));
  return { ok: true, edits: merged };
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
 * Resolves stack adapter and checks `stack`, `test_runner`, and `module_paths` configuration.
 * @param {{ resolveAdapter: CodegenDeps["resolveAdapter"] }} deps
 * @param {AutomationProjectConfig} config
 * @param {string} repoTop
 * @returns {{ ok: true, stackLabel: string, runnerTool: string, adapter: unknown } | { ok: false, refusal: CodegenRefusal }}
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
  if (!testRunnerMatchesStack(config.test_runner.tool, config.stack)) {
    return {
      ok: false,
      refusal: {
        code: "stack_unconfigured",
        stack: `${config.stack.language}/${config.stack.framework}`,
        runner: config.test_runner.tool,
        hint: `Configured \`test_runner.tool\` (\`${config.test_runner.tool}\`) does not match stack \`${config.stack.language}/${config.stack.framework}\`.`,
      },
    };
  }
  const resolved = deps.resolveAdapter(config.stack, repoTop);
  if (!resolved.adapter) {
    return {
      ok: false,
      refusal: {
        code: "stack_unconfigured",
        stack: `${config.stack.language}/${config.stack.framework}`,
        ...(resolved.unavailable && { unavailable: resolved.unavailable }),
        hint: resolved.unavailable?.message ?? `No stack adapter available for \`${config.stack.language}/${config.stack.framework}\`.`,
      },
    };
  }
  return {
    ok: true,
    stackLabel: `${config.stack.language}/${config.stack.framework}`,
    runnerTool: config.test_runner.tool,
    adapter: resolved.adapter,
  };
}

/**
 * Resolves target slug for `codegen brief`.
 * @param {V2Context} ctx
 * @param {AutomationProjectConfig} config
 * @param {readonly string[]} features
 * @param {string | undefined} explicitTarget
 * @returns {{ ok: true, slug: string, origin: string } | { ok: false, refusal: CodegenRefusal }}
 */
function resolveCodegenTarget(ctx, config, features, explicitTarget) {
  const targets = ctx.project.targets;
  const known = Object.keys(targets).sort(byCodeUnit);

  if (explicitTarget !== undefined) {
    if (!Object.hasOwn(targets, explicitTarget)) {
      return {
        ok: false,
        refusal: {
          code: "target_unknown",
          target: explicitTarget,
          known_targets: known,
          hint: `Unknown target \`${explicitTarget}\`; configured targets: ${known.length ? known.join(", ") : "none"}.`,
        },
      };
    }
    return { ok: true, slug: explicitTarget, origin: new URL(targets[explicitTarget]).origin };
  }

  /** @type {Set<string>} */
  const mapped = new Set();
  for (const feat of new Set(features)) {
    const t = config.codegen.feature_targets[feat];
    if (t !== undefined) {
      if (!Object.hasOwn(targets, t)) {
        return {
          ok: false,
          refusal: {
            code: "target_unknown",
            target: t,
            feature: feat,
            known_targets: known,
            hint: `Feature target \`${t}\` for \`${feat}\` is not configured in \`.qa/project.md\`.`,
          },
        };
      }
      mapped.add(t);
    }
  }
  if (mapped.size > 1) {
    return {
      ok: false,
      refusal: {
        code: "target_required",
        targets: [...mapped].sort(byCodeUnit),
        hint: `Scoped features span multiple targets (${[...mapped].sort(byCodeUnit).join(", ")}); pass \`--target <name>\`.`,
      },
    };
  }
  if (mapped.size === 1) {
    const [only] = mapped;
    return { ok: true, slug: only, origin: new URL(targets[only]).origin };
  }

  const def = config.codegen.default_target ?? config.default_target;
  if (def !== null) {
    if (!Object.hasOwn(targets, def)) {
      return {
        ok: false,
        refusal: {
          code: "target_unknown",
          target: def,
          known_targets: known,
          hint: `Configured default target \`${def}\` is not in \`targets\`.`,
        },
      };
    }
    return { ok: true, slug: def, origin: new URL(targets[def]).origin };
  }

  if (known.length === 1) {
    return { ok: true, slug: known[0], origin: new URL(targets[known[0]]).origin };
  }

  return {
    ok: false,
    refusal: {
      code: "target_required",
      known_targets: known,
      hint: known.length === 0
        ? "No `targets` are configured in `.qa/project.md`; configure one with `/qa-init`."
        : `Multiple targets are configured (${known.join(", ")}); pass \`--target <name>\`.`,
    },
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
 * Executes `qa.mjs codegen brief <scope...> [--target <name>]`.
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
  if (config.aut_recipe_error !== null) {
    return refuse("brief", {
      code: "automation_key_invalid",
      hint: config.aut_recipe_error,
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
  const targetRes = resolveCodegenTarget(
    ctx,
    config,
    scopedCases.map((c) => c.feature),
    explicitTarget,
  );
  if (!targetRes.ok) return refuse("brief", targetRes.refusal);

  const patterns = keyPatterns({
    autPattern: ctx.project.automationKey,
    autRecipe: config.aut_recipe,
  });
  const codeIndex = deps.buildCodeIndex(
    repoTop,
    config.module_paths,
    config.annotation_map,
    stackRes.adapter,
    patterns,
  );

  /** @type {Map<string, Array<{ file: string, line: number, name: string, class: string }>>} */
  const functionsByKey = new Map();
  /** @type {Set<string>} */
  const existingKeySet = new Set();
  for (const fn of codeIndex.functions) {
    for (const k of fn.automationKeys) {
      existingKeySet.add(k.key);
      let list = functionsByKey.get(k.key);
      if (!list) {
        list = [];
        functionsByKey.set(k.key, list);
      }
      list.push({ file: fn.file, line: fn.line, name: fn.name, class: fn.class });
    }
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

  const { scrub } = createScrubber(deps, ctx.root);
  const conventions = readConventionsTopics(deps, ctx.root, CODEGEN_CONVENTIONS_TOPICS, scrub);

  const cases = scopedCases.map((c) => {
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
    };
  });

  return {
    exit: 0,
    json: {
      mode: "codegen",
      action: "brief",
      ok: true,
      target: targetRes.slug,
      stack: stackRes.stackLabel,
      runner: stackRes.runnerTool,
      cases,
      conventions,
      existing_keys: [...existingKeySet].sort(byCodeUnit),
    },
  };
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
      hint: "`--input` file must contain valid JSON `{ source_edits?, feature_writes }`.",
    });
  }

  if (!isPlainObject(payload) || payload.deletes !== undefined) {
    return refuse("write", {
      code: "write_failed",
      hint: "`--input` JSON must be an object `{ source_edits?, feature_writes }`.",
    });
  }
  for (const key of Object.keys(payload)) {
    if (key !== "source_edits" && key !== "feature_writes") {
      return refuse("write", {
        code: "write_failed",
        field: key,
        hint: `Unexpected key \`${key}\` in \`codegen write\` input.`,
      });
    }
  }

  const sourceEditsRes = parseSourceEditsPayload(payload.source_edits);
  if (!sourceEditsRes.ok) return refuse("write", sourceEditsRes.refusal);
  const sourceEdits = sourceEditsRes.edits;

  if (!Array.isArray(payload.feature_writes)) {
    return refuse("write", {
      code: "write_failed",
      field: "feature_writes",
      hint: "`feature_writes` must be an array of `{ path, content }` entries.",
    });
  }
  if (sourceEdits.length === 0 && payload.feature_writes.length === 0) {
    return refuse("write", {
      code: "write_failed",
      hint: "Provide at least one entry in `source_edits` or `feature_writes`.",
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
  if (config.aut_recipe_error !== null) {
    return refuse("write", {
      code: "automation_key_invalid",
      hint: config.aut_recipe_error,
    });
  }

  const repoTop = resolveRepoTop(deps.repositoryOf, ctx.root);
  const { entries: knownSecrets } = createScrubber(deps, ctx.root);

  const resolvedRes = resolveSourceEdits(deps, repoTop, sourceEdits);
  if (!resolvedRes.ok) return refuse("write", resolvedRes.refusal);
  const resolvedSourceEdits = resolvedRes.edits;

  if (resolvedSourceEdits.length > 0) {
    const stackRes = resolveConfiguredStack(deps, config, repoTop);
    if (!stackRes.ok) return refuse("write", stackRes.refusal);
    const guardRefusal = guardSourceEdits(deps, {
      repoTop,
      config,
      adapter: stackRes.adapter,
      project: working.project,
      edits: resolvedSourceEdits,
      knownSecrets,
    });
    if (guardRefusal !== null) return refuse("write", guardRefusal);
  }

  /** @type {Set<string>} */
  const seenFeatureLower = new Set();
  /** @type {FeatureWriteEntry[]} */
  const featureWrites = [];
  /** @type {Fragment[]} */
  const nextFragments = [];
  /** @type {Set<string>} */
  const boundCases = new Set();

  for (let i = 0; i < payload.feature_writes.length; i++) {
    const rawEntry = payload.feature_writes[i];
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
    const existingFragment = parseFile(relPath, existingContent);
    const nextFragment = parseFile(relPath, rawEntry.content);

    const parseErrors = nextFragment.diagnostics.filter((d) => d.severity === "error");
    if (parseErrors.length > 0) {
      return refuse("write", {
        code: "write_failed",
        path: relPath,
        diagnostics: parseErrors,
        hint: LINT_CODES[parseErrors[0].code]?.hint ?? "Invalid scenario file syntax.",
      });
    }

    const existingCanonical = canonicalScenarioWithoutAutomates(relPath, existingContent);
    const nextCanonical = canonicalScenarioWithoutAutomates(relPath, rawEntry.content);
    if (
      existingCanonical.caseIds.length !== nextCanonical.caseIds.length ||
      !existingCanonical.caseIds.every((id, idx) => id === nextCanonical.caseIds[idx]) ||
      existingCanonical.skeleton !== nextCanonical.skeleton
    ) {
      return refuse("write", {
        code: "write_failed",
        path: relPath,
        hint: `\`codegen write\` may modify ONLY \`automates:\` on \`### tc_<8>\` in \`${relPath}\`; \`verifies\`, \`requires\`, \`observed_via\`, \`priority\`, and Case prose must stay untouched.`,
      });
    }

    const autDiagnostics = checkAutomationKeys(nextFragment.nodes, working.project);
    if (autDiagnostics.length > 0) {
      return refuse("write", {
        code: "automation_key_invalid",
        path: relPath,
        diagnostics: autDiagnostics,
        hint: LINT_CODES[autDiagnostics[0].code]?.hint ?? "Automation key does not match the project's pattern.",
      });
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
    featureWrites.push({ path: relPath, content: rawEntry.content });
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

  if (
    featureWrites.length > 0 &&
    boundCases.size > 0 &&
    config.stack &&
    config.module_paths.length > 0 &&
    (config.annotation_map.automation_key ?? []).length > 0
  ) {
    try {
      const stackLoaded = deps.resolveAdapter(config.stack, repoTop);
      if (stackLoaded.adapter) {
        const patterns = keyPatterns({
          autPattern: working.project.automationKey,
          autRecipe: config.aut_recipe,
        });
        const codeIndex = deps.buildCodeIndex(
          repoTop,
          config.module_paths,
          config.annotation_map,
          stackLoaded.adapter,
          patterns,
        );
        const indexedKeys = new Set(codeIndex.functions.flatMap((fn) => fn.automationKeys.map((k) => k.key)));
        /** @type {Map<string, Set<string>>} */
        const prevAutomatesByCase = new Map();
        for (const n of working.graph.nodes) {
          if (n.kind === "case") prevAutomatesByCase.set(n.id, new Set(n.automates));
        }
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
                  hint: `Bound automation key \`${key}\` on \`${node.id}\` was not found in test code under \`module_paths\` / \`annotation_map\`. Ensure \`annotation_map\` is configured and omit any leading \`@\` from \`automates:\` and \`automation_key_pattern\`.`,
                });
              }
            }
          }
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
      });
      if (!writeRes.ok) {
        rollbackSourceEdits(deps, sourceSnapshots);
        const code = CODEGEN_REFUSAL_CODES.includes(writeRes.refusal.code)
          ? writeRes.refusal.code
          : "write_failed";
        return refuse("write", { ...writeRes.refusal, code });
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
    usage: "codegen <brief <scope...> [--target <name>] | write --input <file>>",
    actions: {
      brief: {
        usage: "codegen brief <scope...> [--target <name>]",
        options: { target: "value" },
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
