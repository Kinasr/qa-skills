// @ts-check
// The v2 `.qa/` grammar (ADR-0077, ADR-0078): the schema version, the graph-membership allowlist,
// the keys each block may carry, the actions each case edge maps to, and every check code. Pure:
// no I/O. Technical Plan §1 of docs/designs/v2-wave1-schema-index-impact.md is the source.

/** @type {8} */
export const SCHEMA_VERSION = 8;

/** The files that become graph nodes, relative to `.qa/` with `/` separators. */
/** @type {readonly string[]} */
export const GRAPH_ALLOWLIST = Object.freeze(["features/*.md", "features/*/*.md"]);

/**
 * Converts `\` to `/`, so a path typed on Windows compares the same as the stored form.
 * @param {string} relPath
 * @returns {string}
 */
export const toPosix = (relPath) => relPath.replace(/\\/g, "/");

/**
 * Whether `relPath` (relative to `.qa/`) is a Rules file or a scenario file.
 * @param {string} relPath
 * @returns {boolean}
 */
export function inGraph(relPath) {
  return fileKind(relPath) !== null;
}

/**
 * Which kind of block a graph file holds, with its Feature: `features/<f>.md` holds Rules,
 * `features/<f>/<scenario>.md` holds cases. `null` for any other path.
 * @param {string} relPath
 * @returns {{ kind: "rule" | "case", feature: string } | null}
 */
export function fileKind(relPath) {
  const path = toPosix(relPath);
  const rules = path.match(/^features\/([^/]+)\.md$/);
  if (rules) return { kind: "rule", feature: rules[1] };
  const cases = path.match(/^features\/([^/]+)\/[^/]+\.md$/);
  if (cases) return { kind: "case", feature: cases[1] };
  return null;
}

/**
 * One metadata key: every v2 key is a block list of strings. `target` is the node kind its items
 * name, or `null` when the items are not node IDs (`automates`).
 * @typedef {{ required: boolean, target: "rule" | null, edge: "dependency" | "verifies" | "requires" | "observed_via" | null }} KeySpec
 */

/** @type {Readonly<Record<string, KeySpec>>} */
export const RULE_KEYS = Object.freeze({
  depends_on: { required: false, target: "rule", edge: "dependency" },
});

/** @type {Readonly<Record<string, KeySpec>>} */
export const CASE_KEYS = Object.freeze({
  verifies: { required: true, target: "rule", edge: "verifies" },
  requires: { required: false, target: "rule", edge: "requires" },
  observed_via: { required: false, target: "rule", edge: "observed_via" },
  automates: { required: false, target: null, edge: null },
});

// The v1 Feature and case keys v2 does not use. `review` is absent on purpose: it is an unknown key
// until the publish-gating work adds it (D6).
/** @type {ReadonlySet<string>} */
export const V1_KEYS = new Set([
  "tracker", "tracker_formerly", "automatable", "manual", "level", "roles", "tags", "covers", "relies_on",
  "mirror", "mirror_fields", "mirror_field_targets", "review_by", "finding", "formerly", "generated", "sources",
  "suite_key", "watermark", "watermark_digest", "coverage_digest", "repairs", "retired",
]);

/** @typedef {"logic_regression" | "setup_review" | "assertion_review"} ImpactAction */

/** @type {Readonly<{ verifies: ImpactAction, requires: ImpactAction, observed_via: ImpactAction }>} */
export const EDGE_ACTION = Object.freeze({ verifies: "logic_regression", requires: "setup_review", observed_via: "assertion_review" });

/**
 * A check code: its severity, where it runs (`local` in the parser, `project` where `project.md`
 * is known, `relational` over the whole graph), and the hint printed when it refuses.
 * @typedef {{ severity: "error" | "warning" | "info", layer: "local" | "project" | "relational", hint: string }} LintCode
 */

/** @type {Readonly<Record<string, LintCode>>} */
export const LINT_CODES = Object.freeze({
  metadata_invalid: { severity: "error", layer: "local", hint: "Fix the fenced yaml block: block lists and plain or quoted values only, with no comments." },
  key_missing: { severity: "error", layer: "local", hint: "Add the missing yaml block or key; every case needs at least one `verifies` Rule." },
  key_unknown: { severity: "error", layer: "local", hint: "Remove the key; v2 Rules take only `depends_on`, and cases `verifies`, `requires`, `observed_via` and `automates`." },
  v1_key_present: { severity: "error", layer: "local", hint: "Remove the v1 key; v2 does not use it." },
  id_malformed: { severity: "error", layer: "local", hint: "Start the heading with a minted ID: `rule_` or `tc_` plus 8 characters from the ID alphabet." },
  id_duplicate_in_file: { severity: "error", layer: "local", hint: "Give the second block its own minted ID." },
  list_flow_array: { severity: "error", layer: "local", hint: "Write the list as a block list, one `- item` per line." },
  value_type_invalid: { severity: "error", layer: "local", hint: "Write the value as a block list of non-empty strings." },
  edge_target_malformed: { severity: "error", layer: "local", hint: "Point the edge at a Rule ID (`rule_` plus 8 characters)." },
  block_kind_mismatch: { severity: "error", layer: "local", hint: "Rules go in `features/<feature>.md`, cases in `features/<feature>/<scenario>.md`." },
  statement_missing: { severity: "error", layer: "local", hint: "Write the Rule's statement as the first paragraph after its yaml block." },
  automation_key_pattern_invalid: { severity: "error", layer: "project", hint: "Fix `automation_key_pattern` in project.md: it must be a regex that compiles." },
  automation_key_malformed: { severity: "error", layer: "project", hint: "Use an automation key that matches the project's automation-key pattern." },
  id_duplicate: { severity: "error", layer: "relational", hint: "Give one of the blocks its own minted ID." },
  ref_unresolved: { severity: "error", layer: "relational", hint: "Point the edge at a Rule that exists, or add the Rule." },
  depends_cycle: { severity: "warning", layer: "relational", hint: "Break the cycle unless the Rules really depend on each other." },
  rule_uncovered: { severity: "info", layer: "relational", hint: "Add a case that verifies the Rule." },
});
