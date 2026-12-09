// @ts-check
// Graph lint (Technical Plan §3, ADR-0079): the relational checks over a whole graph, with the
// parser's local diagnostics and the project-level checks passed through. It never blocks a write
// or a `graph` command; only `impact` refuses on some of its codes (R1). Pure.
import { byCodeUnit, byDiagnostic, findCycles, inbound, lookup } from "./graph.mjs";
import { diagnostic } from "./parse.mjs";
import { P0_INFLATION_MAX_COUNT, P0_INFLATION_MAX_RATIO, P0_INFLATION_MIN_SUITE, featureRulesPath } from "./schema.mjs";
import { checkAutomationKeys } from "./schema-guard.mjs";

/** @import { Graph } from "./graph.mjs" */
/** @import { Diagnostic } from "./parse.mjs" */
/** @import { Project } from "./schema-guard.mjs" */

/**
 * Every diagnostic for the graph, sorted: the graph's own (parser and `id_duplicate`), the
 * project's, `automation_key_malformed` (only when the pattern compiled), `ref_unresolved`,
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
    ...unresolved(g),
    ...cycles(g),
    ...uncovered(g),
    ...missingFeatureRules(g),
    ...checkP0Inflation(g),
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
 * exceed the count threshold or exceed the ratio threshold in suites of at least `P0_INFLATION_MIN_SUITE`.
 * @param {Graph} g
 * @returns {Diagnostic[]}
 */
export function checkP0Inflation(g) {
  /** @type {string[]} */
  const p0Ids = [];
  let totalCases = 0;
  for (const n of g.nodes) {
    if (n.kind !== "case") continue;
    totalCases++;
    if (n.priority === "P0") p0Ids.push(n.id);
  }
  p0Ids.sort(byCodeUnit);
  if (
    p0Ids.length > P0_INFLATION_MAX_COUNT ||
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
