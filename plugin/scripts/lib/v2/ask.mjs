// @ts-check
// Read-only `ask` mode engine for `qa.mjs` (Wave 4 PR 1): queries `loadWorkingGraph` via
// `graph-search.mjs` (`search`, `tokenize`) and `graph-lint.mjs` (`lintGraph`) with optional
// `--feature <slug>` scoping and `--limit <n>` truncation (default 25).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isUsageError, usageError } from "./args.mjs";
import { lookup } from "./graph.mjs";
import { loadWorkingGraph } from "./graph-index.mjs";
import { lintGraph } from "./graph-lint.mjs";
import { search, tokenize } from "./graph-search.mjs";
import { isValidFeatureSlug } from "./id-rules.mjs";

/** @import { IndexDeps } from "./graph-index.mjs" */
/** @import { V2Context, V2Mode, V2Result } from "./modes.mjs" */

/**
 * Refusal codes owned by `ask` mode.
 * @type {readonly string[]}
 */
export const ASK_REFUSAL_CODES = Object.freeze([
  "ask_empty_query",
  "feature_unknown",
]);

/**
 * Structured refusal returned by `ask` operations.
 * @typedef {{ code: string, hint: string, [fact: string]: unknown }} AskRefusal
 */

/**
 * File-system dependencies for `askMode`.
 * @typedef {IndexDeps & {
 *   exists: (path: string) => boolean,
 * }} AskFsDeps
 */

/**
 * Injectable dependencies for `askMode`.
 * @typedef {{
 *   fs: AskFsDeps,
 *   loadWorkingGraph: typeof loadWorkingGraph,
 * }} AskDeps
 */

const DEFAULT_ASK_LIMIT = 25;

/** @type {AskDeps} */
export const ASK_DEFAULT_DEPS = {
  fs: {
    exists: existsSync,
    readFile: readFileSync,
    readdir: readdirSync,
  },
  loadWorkingGraph,
};

/**
 * Builds an exit-1 JSON refusal for `ask` mode.
 * @param {AskRefusal} refusal
 * @returns {V2Result}
 */
function refuse(refusal) {
  return { exit: 1, json: { mode: "ask", ok: false, refusals: [refusal] } };
}

/**
 * Parses optional `--limit <n>` as a positive integer, defaulting to `25`.
 * @param {unknown} rawLimit
 * @returns {number}
 */
function parseLimit(rawLimit) {
  if (rawLimit === undefined) return DEFAULT_ASK_LIMIT;
  const str = String(rawLimit).trim();
  if (!/^[1-9]\d*$/.test(str)) {
    throw usageError("`--limit` takes a positive whole number.", { mode: "ask", limit: rawLimit });
  }
  const n = Number(str);
  if (!Number.isSafeInteger(n) || n < 1) {
    throw usageError("`--limit` takes a positive whole number.", { mode: "ask", limit: rawLimit });
  }
  return n;
}

/**
 * Executes `qa.mjs ask <query...> [--feature <slug>] [--limit <n>]`.
 * @param {AskDeps} deps
 * @param {readonly string[]} args
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runAsk(deps, args, ctx) {
  const query = args.join(" ").trim();
  if (query.length === 0 || tokenize(query).length === 0) {
    return refuse({
      code: "ask_empty_query",
      query,
      hint: "Provide at least one letter or digit search token in `<query...>`.",
    });
  }

  const limit = parseLimit(ctx.options.limit);

  /** @type {string | null} */
  let feature = null;
  if (ctx.options.feature !== undefined) {
    if (typeof ctx.options.feature !== "string" || ctx.options.feature.trim() === "") {
      throw usageError("`--feature <slug>` requires a non-empty feature slug.", { mode: "ask" });
    }
    feature = ctx.options.feature.trim();
    if (!isValidFeatureSlug(feature)) {
      return refuse({
        code: "feature_unknown",
        feature,
        hint: `Unknown or invalid feature slug \`${feature}\`.`,
      });
    }
  }

  const working = deps.loadWorkingGraph(ctx.root, deps.fs);
  if ("refusal" in working) return refuse(working.refusal);

  if (feature !== null) {
    const inGraphNodes = working.graph.nodes.some((n) => n.feature === feature);
    const onDisk =
      deps.fs.exists(join(ctx.root, "features", `${feature}.md`)) ||
      deps.fs.exists(join(ctx.root, "features", feature));
    if (!inGraphNodes && !onDisk) {
      return refuse({
        code: "feature_unknown",
        feature,
        hint: `Feature \`${feature}\` was not found under \`.qa/features/\`.`,
      });
    }
  }

  const allMatches = search(working.graph, query);
  const scopedMatches = feature === null ? allMatches : allMatches.filter((m) => m.feature === feature);
  const totalMatches = scopedMatches.length;
  const sliced = scopedMatches.slice(0, limit).map((m) => {
    const node = lookup(working.graph, m.id);
    return {
      id: m.id,
      kind: m.kind,
      feature: m.feature,
      path: m.path,
      matched_fields: m.matched_fields,
      title: node?.title ?? "",
      ...(node?.kind === "rule" && {
        statement: node.statement,
        ...(node.elaboration && { elaboration: node.elaboration }),
      }),
    };
  });

  const allDiagnostics = lintGraph(working.graph, working.project);
  const diagnostics = feature === null
    ? allDiagnostics
    : allDiagnostics.filter(
        (d) =>
          d.path === `features/${feature}.md` ||
          d.path.startsWith(`features/${feature}/`) ||
          d.ids.some((id) => lookup(working.graph, id)?.feature === feature),
      );

  return {
    exit: 0,
    json: {
      mode: "ask",
      ok: true,
      query,
      total_matches: totalMatches,
      matches: sliced,
      diagnostics,
    },
  };
}

/**
 * The `ask` mode for `qa.mjs` (`ask <query...> [--feature <slug>] [--limit <n>]`).
 * @param {AskDeps} [deps]
 * @returns {V2Mode}
 */
export function askMode(deps = ASK_DEFAULT_DEPS) {
  return {
    usage: "ask <query...> [--feature <slug>] [--limit <n>]",
    options: { feature: "value", limit: "value" },
    positionals: { min: 1, max: Infinity },
    run(args, ctx) {
      try {
        return runAsk(deps, args, ctx);
      } catch (err) {
        if (isUsageError(err)) throw err;
        throw err;
      }
    },
  };
}
