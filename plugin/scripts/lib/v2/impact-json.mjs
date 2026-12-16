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
