// @ts-check
// Pure Rule-level settlement and Feature-write validator (Wave 3a).
// Blocks only on local errors in `nextFragments`, missing `settlementRuleIds` and `matchedRuleIds`, and `id_duplicate`
// or Rule-level (`rule_` declarer) `ref_unresolved` inside `modifiedRelPaths`. Explicitly exempts
// downstream Test Case `ref_unresolved`, `automation_key_malformed`, `depends_cycle`,
// `rule_uncovered`, and pre-existing unrelated errors so Rule retirements never deadlock.
import { buildGraph, lookup } from "./graph.mjs";
import { lintGraph } from "./graph-lint.mjs";
import { RULE_ID } from "./keys.mjs";
import { LINT_CODES, toPosix } from "./schema.mjs";

/** @import { Graph } from "./graph.mjs" */
/** @import { Diagnostic, Fragment } from "./parse.mjs" */
/** @import { Project } from "./schema-guard.mjs" */

/**
 * Inputs to `validateRuleWrites`.
 * @typedef {{
 *   nextFragments: readonly Fragment[],
 *   untouchedFragments: readonly Fragment[],
 *   project: Project,
 *   modifiedRelPaths: readonly string[],
 *   settlementRuleIds?: readonly string[],
 *   matchedRuleIds?: readonly string[],
 * }} RuleWriteCheckInput
 */

/**
 * A blocking error surfaced by `validateRuleWrites`.
 * @typedef {{
 *   code: string,
 *   path: string,
 *   line: number,
 *   ids: string[],
 *   related: string[],
 *   hint: string,
 * }} RuleWriteBlockingError
 */

/**
 * Result of `validateRuleWrites`: blocking errors plus full post-write informational diagnostics.
 * @typedef {{
 *   ok: boolean,
 *   graph: Graph,
 *   blockingErrors: RuleWriteBlockingError[],
 *   missingSettlementRules: string[],
 *   missingMatchedRules: string[],
 *   diagnostics: Diagnostic[],
 * }} RuleWriteCheckResult
 */

/**
 * Validates proposed Rule writes / settlements against the merged post-write graph.
 * @param {RuleWriteCheckInput} input
 * @returns {RuleWriteCheckResult}
 */
export function validateRuleWrites({
  nextFragments,
  untouchedFragments,
  project,
  modifiedRelPaths,
  settlementRuleIds = [],
  matchedRuleIds = [],
}) {
  const modifiedSet = new Set(modifiedRelPaths.map((p) => toPosix(p)));
  const graph = buildGraph([...untouchedFragments, ...nextFragments]);
  const diagnostics = lintGraph(graph, project);

  /** @type {RuleWriteBlockingError[]} */
  const blockingErrors = [];
  /** @type {string[]} */
  const missingSettlementRules = [];
  /** @type {string[]} */
  const missingMatchedRules = [];

  for (const ruleId of settlementRuleIds) {
    const node = lookup(graph, ruleId);
    if (!node || node.kind !== "rule") {
      missingSettlementRules.push(ruleId);
      blockingErrors.push({
        code: "settlement_rule_missing",
        path: "",
        line: 0,
        ids: [ruleId],
        related: [],
        hint: `Settled Rule \`${ruleId}\` does not exist in the resulting graph.`,
      });
    }
  }

  for (const ruleId of matchedRuleIds) {
    if (settlementRuleIds.includes(ruleId)) continue;
    const node = lookup(graph, ruleId);
    if (!node || node.kind !== "rule") {
      missingMatchedRules.push(ruleId);
      blockingErrors.push({
        code: "settlement_rule_missing",
        path: "",
        line: 0,
        ids: [ruleId],
        related: [],
        hint: `Rule \`${ruleId}\` is referenced by a \`V-xx [matches:...]\` item and no longer exists; mark the broken \`V-xx\` \`[invalidated]\` via \`audit reconcile\` first.`,
      });
    }
  }

  for (const d of diagnostics) {
    if (d.severity !== "error") continue;
    if (d.code === "automation_key_malformed") continue;

    const layer = LINT_CODES[d.code]?.layer;
    if (layer === "local" && modifiedSet.has(d.path)) {
      blockingErrors.push(toBlockingError(d));
      continue;
    }

    if (d.code === "feature_rules_missing") {
      const prefix = `features/${d.ids[0]}/`;
      if (touchesModified(d, modifiedSet) || [...modifiedSet].some((p) => p.startsWith(prefix))) blockingErrors.push(toBlockingError(d));
      continue;
    }

    if (d.code === "id_duplicate" && touchesModified(d, modifiedSet)) {
      blockingErrors.push(toBlockingError(d));
      continue;
    }

    if (d.code === "ref_unresolved" && RULE_ID.test(d.ids[0] ?? "") && modifiedSet.has(d.path)) {
      blockingErrors.push(toBlockingError(d));
    }
  }

  return {
    ok: blockingErrors.length === 0,
    graph,
    blockingErrors,
    missingSettlementRules,
    missingMatchedRules,
    diagnostics,
  };
}

/**
 * Whether a diagnostic touches any path in `modifiedSet` (primary or related).
 * @param {Diagnostic} d
 * @param {ReadonlySet<string>} modifiedSet
 * @returns {boolean}
 */
function touchesModified(d, modifiedSet) {
  if (modifiedSet.has(d.path)) return true;
  return d.related.some((loc) => modifiedSet.has(loc.replace(/:\d+$/, "")));
}

/**
 * @param {Diagnostic} d
 * @returns {RuleWriteBlockingError}
 */
function toBlockingError(d) {
  return {
    code: d.code,
    path: d.path,
    line: d.line,
    ids: [...d.ids],
    related: [...d.related],
    hint: LINT_CODES[d.code]?.hint ?? "Fix the Rule graph error before writing.",
  };
}
