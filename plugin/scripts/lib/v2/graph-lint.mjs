// @ts-check
// Graph lint (Technical Plan §3, ADR-0079): the relational checks over a whole graph, with the
// parser's local diagnostics and the project-level checks passed through. It never blocks a write
// or a `graph` command; only `impact` refuses on some of its codes (R1). Pure.
import { byCodeUnit, byDiagnostic, findCycles, inbound, lookup } from "./graph.mjs";
import { diagnostic } from "./parse.mjs";
import { LINT_CODES, P0_INFLATION_MAX_RATIO, P0_INFLATION_MIN_SUITE, effectiveP0MaxCount, featureRulesPath } from "./schema.mjs";
import { checkAutomationKeys, checkCaseFields } from "./schema-guard.mjs";

/** @import { Graph } from "./graph.mjs" */
/** @import { Diagnostic } from "./parse.mjs" */
/** @import { Project } from "./schema-guard.mjs" */

/**
 * Every diagnostic for the graph, sorted: the graph's own (parser and `id_duplicate`), the
 * project's, `automation_key_malformed` (only when the pattern compiled), the versioned case
 * fields and tables, `ref_unresolved`,
 * `depends_cycle` and `rule_uncovered`.
 * @param {Graph} g
 * @param {Project} project
 * @returns {Diagnostic[]}
 */
export function lintGraph(g, project) {
  const diagnostics = [
    ...g.diagnostics,
    ...project.diagnostics,
    ...checkAutomationKeys(g.nodes, project),
    ...checkCaseFields(g.nodes, project),
    ...unresolved(g),
    ...cycles(g),
    ...uncovered(g),
    ...missingFeatureRules(g),
    ...checkP0Inflation(g, project),
  ];
  const seen = new Set();
  return diagnostics.sort(byDiagnostic).filter((d) => {
    const key = JSON.stringify([d.code, d.path, d.line, d.ids, d.related]);
    return seen.has(key) ? false : (seen.add(key), true);
  });
}

/**
 * Each edge whose target does not exist, anchored at the node that declared it: the case for its
 * own edges, the dependent Rule for a `dependency` edge. `ids` is the declaring node, then the
 * missing ID.
 * @param {Graph} g
 * @returns {Diagnostic[]}
 */
function unresolved(g) {
  /** @type {Diagnostic[]} */
  const out = [];
  for (const e of g.edges) {
    const [declarer, target] = e.type === "dependency" ? [e.to, e.from] : [e.from, e.to];
    const node = lookup(g, declarer);
    if (node && !lookup(g, target)) out.push(diagnostic("ref_unresolved", node.path, node.line, [declarer, target]));
  }
  return out;
}

/**
 * One `depends_cycle` per cycle, anchored at the member that comes first by `(path, line)`, with
 * every member in `ids` and the other members' locations in `related`.
 * @param {Graph} g
 * @returns {Diagnostic[]}
 */
function cycles(g) {
  return findCycles(g).flatMap((members) => {
    const nodes = members.map((id) => lookup(g, id)).filter((n) => n !== null)
      .sort((a, b) => byCodeUnit(a.path, b.path) || a.line - b.line);
    if (!nodes.length) return [];
    const [first, ...rest] = nodes;
    return [diagnostic("depends_cycle", first.path, first.line, members, rest.map((n) => `${n.path}:${n.line}`))];
  });
}

/**
 * Each Rule no case verifies.
 * @param {Graph} g
 * @returns {Diagnostic[]}
 */
function uncovered(g) {
  return g.nodes.filter((n) => n.kind === "rule" && !inbound(g, n.id, "verifies").length)
    .map((n) => diagnostic("rule_uncovered", n.path, n.line, [n.id]));
}

/**
 * Each Feature with scenario files but no `rules.md`, anchored at the missing `rules.md`, with the
 * Feature's case locations in `related`. A present `rules.md` with no Rules is not missing.
 * @param {Graph} g
 * @returns {Diagnostic[]}
 */
function missingFeatureRules(g) {
  const ruleFeatures = new Set(g.rule_features ?? []);
  return (g.case_features ?? []).filter((slug) => !ruleFeatures.has(slug)).sort(byCodeUnit).map((slug) => {
    const prefix = `features/${slug}/`;
    const related = g.nodes.filter((n) => n.kind === "case" && n.path.startsWith(prefix))
      .map((n) => `${n.path}:${n.line}`).sort(byCodeUnit);
    return diagnostic("feature_rules_missing", featureRulesPath(slug), 1, [slug], related);
  });
}

/**
 * Emits a soft `p0_baseline_inflated` warning anchored on `project.md:1` when `P0` Test Cases
 * exceed the effective count threshold or exceed the ratio threshold in suites of at least `P0_INFLATION_MIN_SUITE`.
 * @param {Graph} g
 * @param {Project | { p0InflationMaxCount?: number | null } | null} [project]
 * @returns {Diagnostic[]}
 */
export function checkP0Inflation(g, project = null) {
  /** @type {string[]} */
  const p0Ids = [];
  let totalCases = 0;
  for (const n of g.nodes) {
    if (n.kind !== "case") continue;
    totalCases++;
    if (n.priority === "P0") p0Ids.push(n.id);
  }
  p0Ids.sort(byCodeUnit);
  const maxCount = effectiveP0MaxCount(totalCases, project?.p0InflationMaxCount ?? null);
  if (
    p0Ids.length > maxCount ||
    (totalCases >= P0_INFLATION_MIN_SUITE && p0Ids.length / totalCases > P0_INFLATION_MAX_RATIO)
  ) {
    return [diagnostic("p0_baseline_inflated", "project.md", 1, p0Ids)];
  }
  return [];
}

/**
 * How many diagnostics there are of each severity.
 * @param {readonly Diagnostic[]} diagnostics
 * @returns {{ error: number, warning: number, info: number }}
 */
export function countBySeverity(diagnostics) {
  const counts = { error: 0, warning: 0, info: 0 };
  for (const d of diagnostics) counts[d.severity]++;
  return counts;
}

/** Aggregate-ID diagnostics whose `d.ids` list is bounded independently of item count. */
const AGGREGATE_ID_CODES = new Set(["p0_baseline_inflated"]);

/**
 * Filters `diagnostics` to `feature` (returning a shallow copy unchanged when `feature === null`).
 * For `project.md`-anchored aggregate diagnostics (`AGGREGATE_ID_CODES`), projects `d.ids` to
 * nodes belonging to `feature` so cross-feature IDs never leak into a scoped response.
 * @param {Graph} g
 * @param {readonly Diagnostic[]} diagnostics
 * @param {string | null} feature
 * @returns {Diagnostic[]}
 */
export function scopeDiagnosticsToFeature(g, diagnostics, feature) {
  if (feature === null) return [...diagnostics];
  const prefix = `features/${feature}/`;
  /** @type {Diagnostic[]} */
  const out = [];
  for (const d of diagnostics) {
    if (d.path === "project.md" && AGGREGATE_ID_CODES.has(d.code)) {
      const scopedIds = d.ids.filter((id) => lookup(g, id)?.feature === feature);
      if (scopedIds.length > 0) out.push({ ...d, ids: scopedIds });
      continue;
    }
    if (d.path.startsWith(prefix) || d.ids.some((id) => lookup(g, id)?.feature === feature)) {
      out.push(d);
    }
  }
  return out;
}

/**
 * Summary of diagnostics omitted or ID-capped for one `warning` or `info` code.
 * `LINT_CODES` guarantees fixed severity per code.
 * @typedef {{
 *   code: string,
 *   severity: "warning" | "info",
 *   total: number,
 *   omitted: number,
 *   hint: string,
 *   ids_total?: number,
 *   ids_omitted?: number,
 * }} OmittedDiagnosticSummary
 */

/**
 * Capped diagnostic list paired with per-code omission summaries.
 * @typedef {{ diagnostics: Diagnostic[], omitted: OmittedDiagnosticSummary[] }} CappedDiagnostics
 */

/**
 * Caps `warning` and `info` diagnostics to at most `perCode` items per diagnostic code while
 * keeping all `error` diagnostics uncapped. For allowlisted aggregate-ID `warning`/`info` codes
 * (`AGGREGATE_ID_CODES`), also caps `d.ids` to `maxIds` and records `ids_total`/`ids_omitted`
 * independently of item counts `total`/`omitted`. Preserves input order for retained items and
 * reports omitted summaries sorted by `code`. `LINT_CODES` guarantees fixed severity per code.
 * @param {readonly Diagnostic[]} list
 * @param {{ perCode?: number, maxIds?: number }} [options]
 * @returns {CappedDiagnostics}
 */
export function capDiagnostics(list, { perCode = 5, maxIds = 5 } = {}) {
  const itemLimit = Number.isInteger(perCode) && perCode >= 0 ? perCode : 5;
  const idLimit = Number.isInteger(maxIds) && maxIds >= 0 ? maxIds : 5;
  /** @type {Diagnostic[]} */
  const diagnostics = [];
  /** @type {Map<string, { severity: "warning" | "info", total: number, kept: number, idsTotal: number, idsOmitted: number }>} */
  const byCode = new Map();

  for (const d of list) {
    if (d.severity === "error") {
      diagnostics.push(d);
      continue;
    }
    let state = byCode.get(d.code);
    if (!state) {
      state = { severity: d.severity, total: 0, kept: 0, idsTotal: 0, idsOmitted: 0 };
      byCode.set(d.code, state);
    }
    state.total += 1;
    if (state.kept >= itemLimit) continue;
    state.kept += 1;
    if (AGGREGATE_ID_CODES.has(d.code) && d.ids.length > idLimit) {
      state.idsTotal += d.ids.length;
      state.idsOmitted += d.ids.length - idLimit;
      diagnostics.push({ ...d, ids: d.ids.slice(0, idLimit) });
    } else {
      diagnostics.push(d);
    }
  }

  /** @type {OmittedDiagnosticSummary[]} */
  const omitted = [];
  for (const [code, state] of byCode) {
    const omittedItems = state.total - state.kept;
    if (omittedItems > 0 || state.idsOmitted > 0) {
      omitted.push({
        code,
        severity: state.severity,
        total: state.total,
        omitted: omittedItems,
        hint: LINT_CODES[code]?.hint ?? "",
        ...(state.idsOmitted > 0 && { ids_total: state.idsTotal, ids_omitted: state.idsOmitted }),
      });
    }
  }
  omitted.sort((a, b) => byCodeUnit(a.code, b.code));
  return { diagnostics, omitted };
}
