// @ts-check
// Schema-gated Feature writer `feature` mode for `qa.mjs` (`/qa-deep-dive` Direct Mode, Wave 3a).
// Validates `.qa/`-relative `{ writes, deletes }` payloads through `validateRuleWrites` and commits
// atomically via `writeQaV2` without touching v1 modules.
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isSafeRelativePath, resolvesInside } from "../paths.mjs";
import { isUsageError, usageError } from "./args.mjs";
import {
  compilePatchSafely,
  compileRulePatches,
  normalizeExpectHashes,
  normalizeRetireRules,
  normalizeUpsertRules,
} from "./block-patch.mjs";
import { buildGraph, byCodeUnit, byDiagnostic } from "./graph.mjs";
import { loadWorkingGraph, scanWorkingFeatureFiles } from "./graph-index.mjs";
import { lintGraph } from "./graph-lint.mjs";
import { parseFile } from "./parse.mjs";
import { validateRuleWrites } from "./rule-check.mjs";
import { featurePathRefusal, fileKind, inGraph, toPosix } from "./schema.mjs";
import { writeQaV2 } from "./write-qa.mjs";

/** @import { NormalizedRulePatch, PatchError, ReadQaText } from "./block-patch.mjs" */
/** @import { Diagnostic, Fragment } from "./parse.mjs" */
/** @import { Graph } from "./graph.mjs" */
/** @import { V2Context, V2Mode, V2Result } from "./modes.mjs" */
/** @import { Project } from "./schema-guard.mjs" */

/** @type {ReadonlySet<string>} */
const FEATURE_WRITE_KEYS = new Set(["writes", "deletes", "upsert_rules", "retire", "expect_hashes"]);

/**
 * Refusal codes owned by `feature` mode.
 * @type {readonly string[]}
 */
export const FEATURE_REFUSAL_CODES = Object.freeze([
  "invalid_input",
  "graph_rule_error",
  "path_not_allowed",
  "duplicate_path",
  "path_traversal",
  "legacy_feature_layout",
  "invalid_rules_filename",
  "feature_rules_missing",
  "secret_detected",
  "concurrent_modification",
]);

/**
 * A structured refusal returned by `feature` operations.
 * @typedef {{ code: string, hint: string, [fact: string]: unknown }} FeatureRefusal
 */

/**
 * One `.qa/`-relative file write entry.
 * @typedef {{ path: string, content: string }} GraphWriteEntry
 */

/**
 * Shallow `.qa/` write result at the `feature` dependency seam.
 * @typedef {{ ok: true, written: string[], deleted: string[] } | { ok: false, refusal: FeatureRefusal }} FeatureWriteResult
 */

/**
 * File-system and transactional writer dependencies for `featureMode`.
 * @typedef {{
 *   readFile: (path: string, encoding: "utf8") => string,
 *   readdir: (path: string, options: { withFileTypes: true }) => Array<{ name: string, isFile(): boolean, isDirectory(): boolean, isSymbolicLink?(): boolean }>,
 *   lstatSync?: (path: string) => { isSymbolicLink(): boolean },
 *   writeQa: (input: { root: string, writes: readonly GraphWriteEntry[], deletes?: readonly string[], expect_hashes?: Readonly<Record<string, string | null>> }) => FeatureWriteResult,
 * }} FeatureFsDeps
 */

/**
 * Injectable dependencies for `featureMode`.
 * @typedef {{
 *   fs: FeatureFsDeps,
 *   loadWorkingGraph: typeof loadWorkingGraph,
 * }} FeatureDeps
 */

/** @type {FeatureDeps} */
export const FEATURE_DEFAULT_DEPS = {
  fs: {
    readFile: readFileSync,
    readdir: readdirSync,
    lstatSync,
    writeQa: writeQaV2,
  },
  loadWorkingGraph,
};

/**
 * Builds an exit-1 JSON refusal for `feature` mode.
 * @param {FeatureRefusal} refusal
 * @returns {V2Result}
 */
function refuse(refusal) {
  return { exit: 1, json: { mode: "feature", ok: false, refusals: [refusal] } };
}

/**
 * Validates and normalizes `.qa/`-relative graph `{ writes, deletes }` entries (`inGraph` only).
 * @param {string} root
 * @param {unknown} rawWrites
 * @param {unknown} rawDeletes
 * @param {boolean} allowDeletes
 * @returns {{ ok: true, writes: GraphWriteEntry[], deletes: string[] } | { ok: false, refusal: FeatureRefusal }}
 */
export function normalizeGraphChangeset(root, rawWrites, rawDeletes, allowDeletes) {
  if (!Array.isArray(rawWrites)) {
    return { ok: false, refusal: { code: "invalid_input", field: "writes", hint: "`writes` must be an array of `{ path, content }` objects." } };
  }
  if (allowDeletes && rawDeletes !== undefined && !Array.isArray(rawDeletes)) {
    return { ok: false, refusal: { code: "invalid_input", field: "deletes", hint: "`deletes` must be an array of `.qa/`-relative paths." } };
  }

  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {GraphWriteEntry[]} */
  const writes = [];
  /** @type {string[]} */
  const deletes = [];

  for (const entry of rawWrites) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry) || typeof entry.path !== "string" || typeof entry.content !== "string") {
      return { ok: false, refusal: { code: "invalid_input", field: "writes", hint: "Each entry in `writes` must have string `path` and `content`." } };
    }
    const checked = checkGraphRelPath(root, entry.path, seen);
    if (!checked.ok) return checked;
    if (fileKind(checked.relPath)?.kind === "case") {
      return {
        ok: false,
        refusal: {
          code: "path_not_allowed",
          path: checked.relPath,
          hint: `Path \`${checked.relPath}\` is not allowed in \`writes\`; scenario files must be written via \`/qa-design\`, while \`writes\` here accepts only \`features/<f>/rules.md\`.`,
        },
      };
    }
    writes.push({ path: checked.relPath, content: entry.content });
  }

  if (allowDeletes && Array.isArray(rawDeletes)) {
    for (const rawPath of rawDeletes) {
      if (typeof rawPath !== "string") {
        return { ok: false, refusal: { code: "invalid_input", field: "deletes", hint: "Each entry in `deletes` must be a string path." } };
      }
      const checked = checkGraphRelPath(root, rawPath, seen);
      if (!checked.ok) return checked;
      deletes.push(checked.relPath);
    }
  }

  return { ok: true, writes, deletes };
}

/**
 * Validates one `.qa/`-relative graph path for safety, `inGraph` allowlist, duplicates, and containment.
 * @param {string} root
 * @param {string} rawPath
 * @param {Set<string>} seen
 * @returns {{ ok: true, relPath: string } | { ok: false, refusal: FeatureRefusal }}
 */
function checkGraphRelPath(root, rawPath, seen) {
  if (!isSafeRelativePath(rawPath)) {
    return { ok: false, refusal: { code: "path_traversal", path: rawPath, hint: `Unsafe path \`${rawPath}\`.` } };
  }
  const relPath = toPosix(rawPath);
  const layout = featurePathRefusal(relPath);
  if (layout) return { ok: false, refusal: layout };
  if (!inGraph(relPath)) {
    return {
      ok: false,
      refusal: {
        code: "path_not_allowed",
        path: relPath,
        hint: `Path \`${relPath}\` is not allowed; \`writes\` accepts only \`.qa/\`-relative \`features/<f>/rules.md\` (and \`deletes\` accepts \`features/<f>/rules.md\` or \`features/<f>/<scenario>.md\`).`,
      },
    };
  }
  const key = relPath.toLowerCase();
  if (seen.has(key)) {
    return { ok: false, refusal: { code: "duplicate_path", path: relPath, hint: `Duplicate path \`${relPath}\` in changeset.` } };
  }
  seen.add(key);
  if (!resolvesInside(root, relPath)) {
    return { ok: false, refusal: { code: "path_traversal", path: relPath, hint: `Path \`${relPath}\` resolves outside \`.qa/\`.` } };
  }
  return { ok: true, relPath };
}

/**
 * Reads and parses all existing `features/` files under `qaRoot` except those in `excludePaths`.
 * An excluded path with no exact-case file also excludes its case variant (the file a
 * case-insensitive file system would overwrite); otherwise only the exact path is excluded. A layout refusal from the working-tree scan is returned as
 * `{ ok: false, refusal }`; unreadable entries are left for `loadWorkingGraph` to report.
 * @param {string} qaRoot
 * @param {Pick<FeatureFsDeps, "readFile" | "readdir" | "lstatSync">} fs
 * @param {ReadonlySet<string>} excludePaths
 * @returns {{ ok: true, fragments: Fragment[] } | { ok: false, refusal: FeatureRefusal }}
 */
export function collectUntouchedFragments(qaRoot, fs, excludePaths) {
  const scan = scanWorkingFeatureFiles(qaRoot, fs);
  if (!scan.ok) return scan;
  const onDisk = new Set(scan.files);
  const aliases = new Set([...excludePaths].filter((p) => !onDisk.has(p)).map((p) => p.toLowerCase()));
  /** @type {Fragment[]} */
  const fragments = [];
  for (const relPath of scan.files) {
    if (excludePaths.has(relPath) || aliases.has(relPath.toLowerCase())) continue;
    try {
      const text = fs.readFile(join(qaRoot, ...relPath.split("/")), "utf8");
      fragments.push(parseFile(relPath, text));
    } catch {
      // Unreadable existing files are surfaced by `loadWorkingGraph`.
    }
  }
  return { ok: true, fragments };
}

/**
 * Merges `nextFragments` over untouched fragments under `qaRoot`, rebuilds the graph, and returns
 * sorted error-severity diagnostics affecting or referencing `modifiedPaths`.
 * @param {Pick<FeatureFsDeps, "readFile" | "readdir" | "lstatSync">} fs
 * @param {string} qaRoot
 * @param {{ project: Project }} working
 * @param {ReadonlySet<string>} modifiedPaths
 * @param {readonly Fragment[]} nextFragments
 * @returns {{ ok: true, graph: Graph, blocking: Diagnostic[] } | { ok: false, refusal: FeatureRefusal }}
 */
export function lintModifiedFeatures(fs, qaRoot, working, modifiedPaths, nextFragments) {
  const untouched = collectUntouchedFragments(qaRoot, fs, modifiedPaths);
  if (!untouched.ok) return untouched;
  const graph = buildGraph([...untouched.fragments, ...nextFragments]);
  const blocking = lintGraph(graph, working.project)
    .filter((d) => {
      if (d.severity !== "error") return false;
      if (modifiedPaths.has(d.path)) return true;
      if (d.code === "feature_rules_missing" && [...modifiedPaths].some((p) => p.startsWith(`features/${d.ids[0]}/`))) return true;
      return d.related.some((loc) => modifiedPaths.has(loc.replace(/:\d+$/, "")));
    })
    .sort(byDiagnostic);
  return { ok: true, graph, blocking };
}

/**
 * Maps a `block-patch.mjs` `PatchError` to a `FeatureRefusal` per the command refusal mapping table.
 * @param {PatchError} error
 * @returns {FeatureRefusal}
 */
export function mapRulePatchError(error) {
  /** @type {string} */
  let code;
  if (error.kind === "layout") {
    code = error.code;
  } else if (error.kind === "dual_write") {
    code = "duplicate_path";
  } else if (error.kind === "conflict" || error.kind === "render_error") {
    code = "graph_rule_error";
  } else {
    code = "invalid_input";
  }
  return {
    code,
    hint: error.hint,
    ...(error.field !== undefined && { field: error.field }),
    ...(error.path !== undefined && { path: error.path }),
    ...(error.paths !== undefined && { paths: error.paths }),
    ...(error.id !== undefined && { id: error.id }),
    ...(error.ids !== undefined && { ids: error.ids }),
    ...(error.diagnostics !== undefined && { errors: error.diagnostics }),
  };
}

/**
 * Creates a `ReadQaText` callback wrapping `fs.readFile` and catching `ENOENT`.
 * @param {string} root
 * @param {Pick<FeatureFsDeps, "readFile">} fs
 * @returns {ReadQaText}
 */
export function makeReadQaText(root, fs) {
  return (relPath) => {
    try {
      return fs.readFile(join(root, ...relPath.split("/")), "utf8");
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        return null;
      }
      throw error;
    }
  };
}

/**
 * Validates `expect_hashes`, `upsert_rules`, and `retire` inputs shared by `feature write` and `audit settle`.
 * @param {unknown} rawExpectHashes
 * @param {unknown} rawUpsertRules
 * @param {unknown} rawRetire
 * @returns {{
 *   ok: true,
 *   expectHashes: Record<string, string | null> | undefined,
 *   upsertRules: NormalizedRulePatch[],
 *   retireIds: string[],
 * } | { ok: false, refusal: FeatureRefusal }}
 */
export function normalizeRulePatchFields(rawExpectHashes, rawUpsertRules, rawRetire) {
  const expectRes = normalizeExpectHashes(rawExpectHashes);
  if (!expectRes.ok) return { ok: false, refusal: mapRulePatchError(expectRes.error) };

  /** @type {NormalizedRulePatch[]} */
  let upsertRules = [];
  if (rawUpsertRules !== undefined) {
    const upRes = normalizeUpsertRules(rawUpsertRules);
    if (!upRes.ok) return { ok: false, refusal: mapRulePatchError(upRes.error) };
    upsertRules = upRes.items;
  }

  /** @type {string[]} */
  let retireIds = [];
  if (rawRetire !== undefined) {
    const retRes = normalizeRetireRules(rawRetire, new Set(upsertRules.map((u) => u.id)));
    if (!retRes.ok) return { ok: false, refusal: mapRulePatchError(retRes.error) };
    retireIds = retRes.ids;
  }

  return { ok: true, expectHashes: expectRes.expectHashes, upsertRules, retireIds };
}

/**
 * Executes `qa.mjs feature write --input <file>`.
 * @param {FeatureDeps} deps
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runWrite(deps, ctx) {
  const inputOption = ctx.options.input;
  if (typeof inputOption !== "string" || inputOption.trim() === "") {
    throw usageError("`--input <file>` is required and must be a non-empty file path.", {
      mode: "feature",
      action: "write",
    });
  }

  /** @type {unknown} */
  let payload;
  try {
    payload = JSON.parse(ctx.readInput());
  } catch (error) {
    if (isUsageError(error)) throw error;
    return refuse({ code: "invalid_input", hint: "`--input` file must contain valid JSON." });
  }

  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return refuse({
      code: "invalid_input",
      hint: "`--input` JSON must be an object `{ writes?, deletes?, upsert_rules?, retire?, expect_hashes? }`.",
    });
  }

  const record = /** @type {Record<string, unknown>} */ (payload);
  for (const key of Object.keys(record)) {
    if (!FEATURE_WRITE_KEYS.has(key)) {
      return refuse({
        code: "invalid_input",
        field: key,
        hint: `Unknown field \`${key}\` in \`feature write\` payload; allowed keys are \`writes\`, \`deletes\`, \`upsert_rules\`, \`retire\`, \`expect_hashes\`.`,
      });
    }
  }

  const checked = normalizeGraphChangeset(ctx.root, record.writes ?? [], record.deletes, true);
  if (!checked.ok) return refuse(checked.refusal);

  const patches = normalizeRulePatchFields(record.expect_hashes, record.upsert_rules, record.retire);
  if (!patches.ok) return refuse(patches.refusal);

  const totalOps =
    checked.writes.length + checked.deletes.length + patches.upsertRules.length + patches.retireIds.length;
  if (totalOps === 0) {
    return refuse({
      code: "invalid_input",
      hint: "`feature write` requires at least one operation in `writes`, `deletes`, `upsert_rules`, or `retire`.",
    });
  }

  const working = deps.loadWorkingGraph(ctx.root, deps.fs);
  if ("refusal" in working) return refuse(working.refusal);

  /** @type {GraphWriteEntry[]} */
  let allWrites = [...checked.writes];
  if (patches.upsertRules.length > 0 || patches.retireIds.length > 0) {
    const safeCompiled = compilePatchSafely(
      () =>
        compileRulePatches({
          upsertRules: patches.upsertRules,
          retireIds: patches.retireIds,
          graph: working.graph,
          readText: makeReadQaText(ctx.root, deps.fs),
          wholeFilePaths: [...checked.writes.map((w) => w.path), ...checked.deletes],
        }),
      "Rules",
    );
    if (!safeCompiled.ok) return refuse(safeCompiled.refusal);
    const compiled = safeCompiled.value;
    if (!compiled.ok) return refuse(mapRulePatchError(compiled.error));
    allWrites = [...allWrites, ...compiled.writes];
  }

  const modifiedRelPaths = [...allWrites.map((w) => w.path), ...checked.deletes];
  const untouched = collectUntouchedFragments(ctx.root, deps.fs, new Set(modifiedRelPaths));
  if (!untouched.ok) return refuse(untouched.refusal);
  const untouchedFragments = untouched.fragments;
  const nextFragments = allWrites.map((w) => parseFile(w.path, w.content));

  const ruleCheck = validateRuleWrites({
    nextFragments,
    untouchedFragments,
    project: working.project,
    modifiedRelPaths,
    settlementRuleIds: [],
  });
  if (!ruleCheck.ok) {
    return refuse({
      code: "graph_rule_error",
      errors: ruleCheck.blockingErrors,
      hint: ruleCheck.blockingErrors[0]?.hint ?? "Fix Rule graph errors before writing.",
    });
  }

  const writeRes = deps.fs.writeQa({
    root: ctx.root,
    writes: allWrites,
    deletes: checked.deletes,
    ...(patches.expectHashes !== undefined && { expect_hashes: patches.expectHashes }),
  });
  if (!writeRes.ok) return refuse(writeRes.refusal);

  return {
    exit: 0,
    json: {
      mode: "feature",
      ok: true,
      written: writeRes.written,
      deleted: writeRes.deleted,
      lint_diagnostics: ruleCheck.diagnostics,
    },
  };
}

/**
 * The `feature` mode for `qa.mjs` (`write`).
 * @param {FeatureDeps} [deps]
 * @returns {V2Mode}
 */
export function featureMode(deps = FEATURE_DEFAULT_DEPS) {
  return {
    usage: "feature write --input <file>",
    actions: {
      write: {
        usage: "feature write --input <file>",
        options: { input: "value" },
        positionals: { min: 0, max: 0 },
        run: (_args, ctx) => runWrite(deps, ctx),
      },
    },
  };
}
