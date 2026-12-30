// @ts-check
// The v2 `.qa/` grammar (ADR-0077, ADR-0078): the schema version, the graph-membership allowlist,
// the keys each block may carry, the actions each case edge maps to, and every check code. Pure:
// no I/O. Technical Plan §1 of docs/designs/v2-wave1-schema-index-impact.md is the source.

import { createHash } from "node:crypto";
import { normalizeText } from "../markdown.mjs";

/** @type {9} */
export const MIN_V2_SCHEMA_VERSION = 9;

/** @type {11} */
export const SCHEMA_VERSION = 11;

/**
 * The lowest `schema_version` that holds each field or feature a project may not have yet. A write
 * needs the version of what it writes, not the newest one.
 */
export const FIELD_MIN_VERSIONS = Object.freeze({
  priority: /** @type {const} */ (10),
  automation: /** @type {const} */ (11),
  repeat_table: /** @type {const} */ (11),
  row_results: /** @type {const} */ (11),
});

/** @typedef {keyof typeof FIELD_MIN_VERSIONS} VersionedField */

// The command that moves a schema_version 9 or 10 project to the newest version.
export const MIGRATE_COMMAND = "node plugin/scripts/qa.mjs init migrate";

/** The one value of a case's `automation:` field: the case stays manual. */
export const CASE_AUTOMATION_VALUES = Object.freeze(["never"]);

/** @typedef {"P0" | "P1" | "P2" | "P3"} CasePriority */

/** @type {readonly CasePriority[]} */
export const CASE_PRIORITY_VALUES = Object.freeze(["P0", "P1", "P2", "P3"]);

/** @type {Readonly<Record<CasePriority, string>>} */
export const DEFAULT_PRIORITY_RUBRIC = Object.freeze({
  P0: "Release-blocking critical-path journey (core end-to-end happy path or revenue/data-loss blocker); automatically included in Release Plan baselines.",
  P1: "Major functionality (high-impact path, permissions/security, data integrity invariant, or major failure mode; default tier for security checks unless overridden).",
  P2: "Normal coverage (standard edge case, boundary condition, validation error, or secondary validation).",
  P3: "Minor coverage (rare corner case, cosmetic UI check, or low-impact fallback).",
});

/** @type {number} */
export const P0_INFLATION_MAX_COUNT = 20;

/** @type {number} */
export const P0_INFLATION_MAX_RATIO = 0.25;

/** @type {number} */
export const P0_INFLATION_MIN_SUITE = 20;

/** @type {number} */
export const P0_INFLATION_SCALED_RATIO = 0.05;

/**
 * Effective maximum P0 Test Case count before `p0_baseline_inflated` warns:
 * uses `configuredMaxCount` when a positive safe integer is configured in `.qa/project.md`,
 * otherwise scales proportionally as `max(20, floor(totalCases * 0.05))`.
 * @param {number} totalCases
 * @param {number | null} [configuredMaxCount]
 * @returns {number}
 */
export function effectiveP0MaxCount(totalCases, configuredMaxCount = null) {
  if (typeof configuredMaxCount === "number" && Number.isSafeInteger(configuredMaxCount) && configuredMaxCount >= 1) {
    return configuredMaxCount;
  }
  return Math.max(P0_INFLATION_MAX_COUNT, Math.floor(totalCases * P0_INFLATION_SCALED_RATIO));
}

/** The files that become graph nodes, relative to `.qa/` with `/` separators. */
/** @type {readonly string[]} */
export const GRAPH_ALLOWLIST = Object.freeze(["features/*/*.md"]);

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
 * How a `.qa/`-relative path sits in the Feature folder layout: `graph` for `features/<f>/rules.md`
 * (`rule`) and `features/<f>/<scenario>.md` (`case`); `legacy_layout` for a `.md` file directly
 * under `features/` (any case); `invalid_rules_filename` for a depth-2 `rules.md` spelled in any
 * case but exact lowercase; `outside` for everything else.
 * @typedef {{ status: "legacy_layout", path: string }
 *   | { status: "invalid_rules_filename", feature: string, path: string }
 *   | { status: "graph", kind: "rule" | "case", feature: string, path: string }
 *   | { status: "outside", path: string }} FeaturePathClass
 */

/**
 * Classifies a `.qa/`-relative path (pure; a backslash is read as `/`, a leading `./` is dropped).
 * @param {string} relPath
 * @returns {FeaturePathClass}
 */
export function classifyFeaturePath(relPath) {
  const path = toPosix(relPath).replace(/^\.\//, "");
  const parts = path.split("/");
  if (parts[0] !== "features" || parts.some((p) => p === "")) return { status: "outside", path };
  if (parts.length === 2 && parts[1].toLowerCase().endsWith(".md")) return { status: "legacy_layout", path };
  if (parts.length !== 3) return { status: "outside", path };
  const [, feature, name] = parts;
  if (name === "rules.md") return { status: "graph", kind: "rule", feature, path };
  if (name.toLowerCase() === "rules.md") return { status: "invalid_rules_filename", feature, path };
  if (name.endsWith(".md")) return { status: "graph", kind: "case", feature, path };
  return { status: "outside", path };
}

/**
 * The refusal a path earns from the layout rules, or `null`. `legacy_feature_layout` and
 * `invalid_rules_filename` always refuse; `reserved_rules_filename` only with `rejectRules`
 * (scenario writers, which never write `rules.md`).
 * @param {string} relPath
 * @param {{ rejectRules?: boolean }} [options]
 * @returns {{ code: string, path: string, paths: string[], hint: string } | null}
 */
export function featurePathRefusal(relPath, options = {}) {
  const c = classifyFeaturePath(relPath);
  if (c.status === "legacy_layout") {
    return { code: "legacy_feature_layout", path: c.path, paths: [c.path], hint: "Move the file to `features/<feature>/rules.md` (schema_version 9 keeps each Feature in its own folder)." };
  }
  if (c.status === "invalid_rules_filename") {
    return { code: "invalid_rules_filename", path: c.path, paths: [c.path], hint: "Rename the file to lowercase `rules.md`; the name is reserved for Feature Rules in any case." };
  }
  if (options.rejectRules && c.status === "graph" && c.kind === "rule") {
    return { code: "reserved_rules_filename", path: c.path, paths: [c.path], hint: "`rules.md` holds Feature Rules, not Test Cases; write scenarios to `features/<feature>/<scenario>.md`." };
  }
  return null;
}

/**
 * The path of a Feature's Rules file, relative to `.qa/`.
 * @param {string} feature
 * @returns {string}
 */
export const featureRulesPath = (feature) => `features/${feature}/rules.md`;

/**
 * Which kind of block a graph file holds, with its Feature: `features/<f>/rules.md` holds Rules,
 * `features/<f>/<scenario>.md` holds cases. `null` for any other path.
 * @param {string} relPath
 * @returns {{ kind: "rule" | "case", feature: string } | null}
 */
export function fileKind(relPath) {
  const c = classifyFeaturePath(relPath);
  return c.status === "graph" ? { kind: c.kind, feature: c.feature } : null;
}

/** Refusals that fire on schema or layout before any graph work. */
/** @type {readonly string[]} */
export const SCHEMA_AND_LAYOUT_REFUSAL_CODES = Object.freeze([
  "qa_missing", "schema_v1_unsupported", "schema_upgrade_required", "schema_malformed", "schema_newer",
  "legacy_feature_layout", "invalid_rules_filename",
]);

/** Refusals a write mode passes through verbatim beside its own codes. */
/** @type {readonly string[]} */
export const PASSTHROUGH_WRITE_CODES = Object.freeze([
  ...SCHEMA_AND_LAYOUT_REFUSAL_CODES,
  "path_traversal",
  "path_case_collision",
  "concurrent_modification",
]);

/**
 * Computes the raw 64-character lowercase hex SHA-256 digest of string or Buffer content.
 * @param {string | Buffer} content
 * @returns {string}
 */
export function computeContentHash(content) {
  return createHash("sha256").update(content).digest("hex");
}

/**
 * One metadata key: a block list of strings or a closed scalar enum. `target` is the node kind its
 * items name, or `null` when the items are not node IDs (`automates`, `priority`, `automation`).
 * @typedef {{ required: boolean, kind: "list" | "scalar", values?: readonly string[], target: "rule" | null, edge: "dependency" | "verifies" | "requires" | "observed_via" | null }} KeySpec
 */

/** @type {Readonly<Record<string, KeySpec>>} */
export const RULE_KEYS = Object.freeze({
  depends_on: { required: false, kind: "list", target: "rule", edge: "dependency" },
});

/** @type {Readonly<Record<string, KeySpec>>} */
export const CASE_KEYS = Object.freeze({
  verifies: { required: true, kind: "list", target: "rule", edge: "verifies" },
  requires: { required: false, kind: "list", target: "rule", edge: "requires" },
  observed_via: { required: false, kind: "list", target: "rule", edge: "observed_via" },
  automates: { required: false, kind: "list", target: null, edge: null },
  priority: { required: false, kind: "scalar", values: CASE_PRIORITY_VALUES, target: null, edge: null },
  automation: { required: false, kind: "scalar", values: CASE_AUTOMATION_VALUES, target: null, edge: null },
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
  key_unknown: { severity: "error", layer: "local", hint: "Remove the key; v2 Rules take only `depends_on`, and cases `verifies`, `requires`, `observed_via`, `automates`, `priority` and `automation`." },
  v1_key_present: { severity: "error", layer: "local", hint: "Remove the v1 key; v2 does not use it." },
  id_malformed: { severity: "error", layer: "local", hint: "Start the heading with a minted ID: `rule_` or `tc_` plus 8 characters from the ID alphabet." },
  id_duplicate_in_file: { severity: "error", layer: "local", hint: "Give the second block its own minted ID." },
  list_flow_array: { severity: "error", layer: "local", hint: "Write the list as a block list, one `- item` per line." },
  value_type_invalid: { severity: "error", layer: "local", hint: "Write the value as a block list of non-empty strings." },
  edge_target_malformed: { severity: "error", layer: "local", hint: "Point the edge at a Rule ID (`rule_` plus 8 characters)." },
  block_kind_mismatch: { severity: "error", layer: "local", hint: "Rules go in `features/<feature>/rules.md`, cases in `features/<feature>/<scenario>.md`; `rules.md` (any case) is reserved for Feature Rules." },
  statement_missing: { severity: "error", layer: "local", hint: "Write the Rule's statement as the first paragraph after its yaml block." },
  statement_multiple: { severity: "error", layer: "local", hint: "Keep the Rule's statement to one paragraph: join the paragraphs, move the rest under `#### Elaboration`, or split it into another Rule." },
  automation_key_pattern_invalid: { severity: "error", layer: "project", hint: "Fix `automation_key_pattern` in project.md: it must be a regex that compiles." },
  automation_key_malformed: { severity: "error", layer: "project", hint: "Use an automation key that matches the project's automation-key pattern." },
  id_duplicate: { severity: "error", layer: "relational", hint: "Give one of the blocks its own minted ID." },
  ref_unresolved: { severity: "error", layer: "relational", hint: "Point the edge at a Rule that exists, or add the Rule." },
  depends_cycle: { severity: "warning", layer: "relational", hint: "Break the cycle unless the Rules really depend on each other." },
  feature_rules_missing: { severity: "error", layer: "relational", hint: "Add `features/<feature>/rules.md` via `/qa-deep-dive <feature>` or remove the orphaned scenario files." },
  rule_uncovered: { severity: "info", layer: "relational", hint: "Add a case that verifies the Rule." },
  case_priority_missing: { severity: "warning", layer: "local", hint: "Classify this Test Case with `priority: P0 | P1 | P2 | P3` via `/qa-design`." },
  case_priority_invalid: { severity: "error", layer: "local", hint: "Set `priority` to one uppercase scalar value: P0, P1, P2, or P3." },
  p0_baseline_inflated: { severity: "warning", layer: "relational", hint: "Keep P0 scarce for release-blocking critical paths; promote secondary paths to P1 via `/qa-design`." },
  case_automation_invalid: { severity: "error", layer: "local", hint: "`automation` takes one value, `never`; remove the field while the case still waits for a test." },
  case_automation_conflict: { severity: "error", layer: "local", hint: "A case marked `automation: never` stays manual, so no test can be linked to it. Remove `automation:` or `automates:`." },
  case_automation_unsupported: { severity: "error", layer: "project", hint: `\`automation: never\` needs schema_version ${FIELD_MIN_VERSIONS.automation}. Run \`${MIGRATE_COMMAND}\` to move the project, or remove the field.` },
  case_repeat_table_invalid: { severity: "error", layer: "project", hint: "A `**Repeat for.**` section holds one table: a header row of unique, non-empty column names, a `---` row, and at least one row with as many cells as the header." },
  case_repeat_row_name_invalid: { severity: "error", layer: "project", hint: "The first column names each row: fill it in and keep every name different." },
  case_repeat_column_unknown: { severity: "error", layer: "project", hint: "Point `<Name>` at a column of the `**Repeat for.**` table, or add that column." },
  case_repeat_outcome_undefined: { severity: "error", layer: "project", hint: "Give every `Expected` cell an outcome, and define each one once under Expected result as `- <outcome>: <what happens>`." },
  case_repeat_outcome_duplicate: { severity: "error", layer: "project", hint: "Define each outcome once under Expected result." },
  case_repeat_outcome_uniform: { severity: "error", layer: "project", hint: "Every row has the same outcome: remove the `Expected` column and state the result under Expected result." },
  case_repeat_rule_unverified: { severity: "error", layer: "project", hint: "Each Rule in the `Rule` column must be in the case's `verifies`." },
});

/**
 * Strips any top-level YAML keys in `keys` (including indented continuation lines) from a
 * `### tc_<8>` raw block's leading YAML fence and unconditionally collapses adjacent/leading/trailing
 * blank lines inside the YAML fence. Preserves headings, remaining keys, and Case prose verbatim.
 * @param {string} rawBlock
 * @param {readonly string[]} keys
 * @returns {string}
 */
export function stripCaseYamlKeys(rawBlock, keys) {
  const lines = normalizeText(rawBlock).replace(/\n+$/, "").split("\n");
  let idx = 1;
  while (idx < lines.length && lines[idx].trim() === "") idx++;
  if (idx >= lines.length || !/^```yaml\s*$/.test(lines[idx])) {
    return lines.join("\n");
  }
  const open = idx;
  let close = open + 1;
  while (close < lines.length && !/^```\s*$/.test(lines[close])) close++;
  if (close >= lines.length) {
    return lines.join("\n");
  }

  const keySet = new Set(keys);
  const yamlLines = lines.slice(open + 1, close);
  /** @type {string[]} */
  const filtered = [];
  let skipping = false;

  for (const line of yamlLines) {
    const topKeyMatch = /^([A-Za-z_][A-Za-z0-9_-]*):(?:\s|$)/.exec(line);
    if (topKeyMatch) {
      skipping = keySet.has(topKeyMatch[1]);
      if (!skipping) {
        filtered.push(line);
      }
      continue;
    }
    if (skipping) {
      if (line.trim() === "" || /^\s+/.test(line)) {
        continue;
      }
      skipping = false;
    }
    filtered.push(line);
  }

  // Collapse consecutive blank lines inside the YAML fence and trim leading/trailing blank lines.
  /** @type {string[]} */
  const collapsed = [];
  for (const line of filtered) {
    const isBlank = line.trim() === "";
    if (isBlank && (collapsed.length === 0 || collapsed[collapsed.length - 1] === "")) {
      continue;
    }
    collapsed.push(isBlank ? "" : line);
  }
  while (collapsed.length > 0 && collapsed[collapsed.length - 1] === "") {
    collapsed.pop();
  }

  return [...lines.slice(0, open + 1), ...collapsed, ...lines.slice(close)].join("\n");
}
