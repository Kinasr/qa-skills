// @ts-check
// The v2 impact output contract (Technical Plan §4 and §5, ADR-0081): the contract version, the
// list of refusal codes, and the JSON shapes of `impact run`, `impact explain` and
// `impact check-annotations`. Pure. Downstream tickets depend on these shapes and on the golden
// snapshots under tests/v2/fixtures/impact/, not on how impact is computed.

/** @import { ImpactResult, PreparedRun } from "./impact.mjs" */

/** @type {1} */
export const CONTRACT_VERSION = 1;

// Every refusal any v2 command gives, from the Technical Plan §5 refusal table. `check` also
// refuses with the local-check codes in LINT_CODES.
/** @type {readonly string[]} */
export const REFUSAL_CODES = Object.freeze([
  "usage_error",
  "qa_missing",
  "schema_v1_unsupported",
  "schema_upgrade_required",
  "schema_malformed",
  "schema_newer",
  "legacy_feature_layout",
  "invalid_rules_filename",
  "path_traversal",
  "base_ref_unavailable",
  "base_schema_mismatch",
  "target_ref_unavailable",
  "graph_incomplete",
  "dir_unavailable",
  "annotations_unreadable",
  "annotations_invalid",
  "proposed_unreadable",
  "proposed_invalid",
  "impact_verdicts_invalid",
]);

/**
 * The fields a golden snapshot stores: everything that depends on the two trees alone.
 * @param {ImpactResult} result
 */
export function resultFields(result) {
  const { changed_rules, candidates, by_action, uncovered_affected_rules, warnings, counts } = result;
  return { changed_rules, candidates, by_action, uncovered_affected_rules, warnings, counts };
}

/**
 * The `impact run` object, `mode` and `ok` first. The second argument carries the echoed refs,
 * the working tree's provenance (`null` for a ref target) and the run folder.
 * @param {ImpactResult} result
 * @param {{ base: PreparedRun["base"], target: PreparedRun["target"], index: PreparedRun["index"], dir: string }} echo
 */
export function toJson(result, { base, target, index, dir }) {
  return { mode: "impact", ok: true, contract_version: CONTRACT_VERSION, base, target, index, ...resultFields(result), dir };
}

/**
 * Counts impacted cases per primary action across the full unpaginated result.
 * @param {ImpactResult["by_action"]} byAction
 * @returns {{ logic_regression: number, setup_review: number, assertion_review: number }}
 */
export function byActionCounts(byAction) {
  return {
    logic_regression: byAction.logic_regression.length,
    setup_review: byAction.setup_review.length,
    assertion_review: byAction.assertion_review.length,
  };
}

/**
 * The `impact run --summary-only` object: aggregate counts and run folder without `changed_rules`,
 * `candidates`, `by_action`, `uncovered_affected_rules`, or `warnings` lists.
 * @param {ImpactResult} result
 * @param {{ base: PreparedRun["base"], target: PreparedRun["target"], index: PreparedRun["index"], dir: string }} echo
 * @returns {{
 *   mode: "impact",
 *   ok: true,
 *   contract_version: 1,
 *   base: PreparedRun["base"],
 *   target: PreparedRun["target"],
 *   index: PreparedRun["index"],
 *   summary_only: true,
 *   counts: ImpactResult["counts"],
 *   by_action_counts: { logic_regression: number, setup_review: number, assertion_review: number },
 *   changed_rules_count: number,
 *   uncovered_affected_rules_count: number,
 *   warnings_count: number,
 *   dir: string,
 * }}
 */
export function toSummaryJson(result, { base, target, index, dir }) {
  return {
    mode: "impact",
    ok: true,
    contract_version: CONTRACT_VERSION,
    base,
    target,
    index,
    summary_only: true,
    counts: result.counts,
    by_action_counts: byActionCounts(result.by_action),
    changed_rules_count: result.changed_rules.length,
    uncovered_affected_rules_count: result.uncovered_affected_rules.length,
    warnings_count: result.warnings.length,
    dir,
  };
}

/**
 * The paginated `impact run` object (`--limit` / `--offset`): slices `candidates`, scopes
 * `by_action` to the returned page, and preserves full `changed_rules`,
 * `uncovered_affected_rules`, `warnings`, `counts`, and `by_action_counts`.
 * @param {ImpactResult} result
 * @param {{ base: PreparedRun["base"], target: PreparedRun["target"], index: PreparedRun["index"], dir: string }} echo
 * @param {{ offset: number, limit?: number }} page
 * @returns {{
 *   mode: "impact",
 *   ok: true,
 *   contract_version: 1,
 *   base: PreparedRun["base"],
 *   target: PreparedRun["target"],
 *   index: PreparedRun["index"],
 *   changed_rules: ImpactResult["changed_rules"],
 *   candidates: ImpactResult["candidates"],
 *   by_action: ImpactResult["by_action"],
 *   by_action_counts: { logic_regression: number, setup_review: number, assertion_review: number },
 *   uncovered_affected_rules: ImpactResult["uncovered_affected_rules"],
 *   warnings: ImpactResult["warnings"],
 *   counts: ImpactResult["counts"],
 *   total_candidates: number,
 *   offset: number,
 *   limit?: number,
 *   has_more: boolean,
 *   dir: string,
 * }}
 */
export function toPagedJson(result, { base, target, index, dir }, { offset, limit }) {
  const pagedCandidates = limit !== undefined ? result.candidates.slice(offset, offset + limit) : result.candidates.slice(offset);
  const pagedCaseSet = new Set(pagedCandidates.map((c) => c.case));
  const pagedByAction = {
    logic_regression: result.by_action.logic_regression.filter((id) => pagedCaseSet.has(id)),
    setup_review: result.by_action.setup_review.filter((id) => pagedCaseSet.has(id)),
    assertion_review: result.by_action.assertion_review.filter((id) => pagedCaseSet.has(id)),
  };
  return {
    mode: "impact",
    ok: true,
    contract_version: CONTRACT_VERSION,
    base,
    target,
    index,
    changed_rules: result.changed_rules,
    candidates: pagedCandidates,
    by_action: pagedByAction,
    by_action_counts: byActionCounts(result.by_action),
    uncovered_affected_rules: result.uncovered_affected_rules,
    warnings: result.warnings,
    counts: result.counts,
    total_candidates: result.candidates.length,
    offset,
    ...(limit !== undefined && { limit }),
    has_more: offset + pagedCandidates.length < result.candidates.length,
    dir,
  };
}

/**
 * The `impact explain` object.
 * @param {{ case: string, reasons: unknown[], why?: string }} explained
 */
export function toExplainJson(explained) {
  return { mode: "impact", ok: true, ...explained };
}

/**
 * The `impact check-annotations` success object: both values are counts, plus optional persistence details.
 * @param {{
 *   candidates: number,
 *   rules_checked: number,
 *   persisted?: true,
 *   verdicts_path?: string,
 *   persisted_dismissed?: number,
 *   persisted_confirmed?: number,
 * }} counts
 */
export function toCheckJson({
  candidates,
  rules_checked,
  persisted,
  verdicts_path,
  persisted_dismissed,
  persisted_confirmed,
}) {
  return {
    mode: "impact",
    ok: true,
    candidates,
    rules_checked,
    ...(persisted === true && {
      persisted: true,
      verdicts_path,
      persisted_dismissed,
      persisted_confirmed,
    }),
  };
}
