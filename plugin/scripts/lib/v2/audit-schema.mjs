// @ts-check
// The v2 Wave 3a/3b `.qa/audits/<TASK-ID>.md` data contract: task ID grammar, 4-state lifecycle,
// finding prefixes and allowed status tokens, frontmatter key sets, `Implicates:` target validation,
// and exported `AUDIT_REFUSAL_CODES`. Pure: no I/O.
import { HARDENED_ID_REGEX, isValidHardenedId } from "./id-rules.mjs";
import { RULE_ID } from "./keys.mjs";
import { toPosix } from "./schema.mjs";

/**
 * A refusal produced by audit schema, parsing, or engine checks.
 * @typedef {{ code: string, hint: string, [fact: string]: unknown }} AuditRefusal
 */

/** @typedef {"open" | "clean" | "settled" | "archived"} AuditStatus */
/** @typedef {"open" | "clean" | "settled"} ActiveAuditStatus */
/** @typedef {"C" | "G" | "W" | "Q"} FindingPrefix */
/** @typedef {"Conflict" | "Gap" | "White-Box Risk" | "Question"} FindingLabel */
/** @typedef {"Findings" | "Observed Facts" | "Decisions"} AuditSection */

/** @type {RegExp} */
export const TASK_ID = HARDENED_ID_REGEX;

/** @type {readonly AuditStatus[]} */
export const AUDIT_STATUSES = Object.freeze(["open", "clean", "settled", "archived"]);

/** @type {readonly ActiveAuditStatus[]} */
export const ACTIVE_AUDIT_STATUSES = Object.freeze(["open", "clean", "settled"]);

/** @type {readonly FindingPrefix[]} */
export const FINDING_PREFIXES = Object.freeze(["C", "G", "W", "Q"]);

/** @type {Readonly<Record<FindingPrefix, FindingLabel>>} */
export const FINDING_LABELS = Object.freeze({
  C: "Conflict",
  G: "Gap",
  W: "White-Box Risk",
  Q: "Question",
});

/** @type {RegExp} */
export const FINDING_ID = /^(C|G|W|Q)-(\d{2,})$/;

/** @type {Readonly<Record<FindingPrefix, readonly string[]>>} */
export const ALLOWED_STATUS_TOKENS = Object.freeze({
  C: Object.freeze(["open", "resolved"]),
  G: Object.freeze(["open", "resolved"]),
  W: Object.freeze(["open", "resolved:promote-to-rule", "resolved:defect", "resolved:defect-fixed", "resolved:test-hint"]),
  Q: Object.freeze(["open", "resolved", "deferred"]),
});

/** @type {RegExp} */
export const IMPLICATES_FEATURE = /^feature:[a-z0-9][a-z0-9-]*$/;

/** @type {readonly string[]} */
export const REQUIRED_KEYS = Object.freeze(["task_id", "status", "head_sha", "input_digests"]);

/** @type {readonly string[]} */
export const NULLABLE_SCALAR_KEYS = Object.freeze(["ticket_updated_at"]);

/** @type {readonly string[]} */
export const OPTIONAL_LIST_KEYS = Object.freeze(["features_touched", "rules_touched", "code_touched"]);

/** @type {readonly string[]} */
export const ALL_FRONTMATTER_KEYS = Object.freeze([
  ...REQUIRED_KEYS,
  ...NULLABLE_SCALAR_KEYS,
  ...OPTIONAL_LIST_KEYS,
]);

/** @type {readonly AuditSection[]} */
export const AUDIT_SECTIONS = Object.freeze(["Findings", "Observed Facts", "Decisions"]);

/** @type {readonly string[]} */
export const AUDIT_REFUSAL_CODES = Object.freeze([
  "invalid_task_id",
  "audit_exists",
  "audit_not_found",
  "audit_invalid_frontmatter",
  "audit_invalid_finding",
  "audit_invalid_token",
  "conflict_blocks_settlement",
  "settlement_rule_missing",
  "settlement_invalid_finding",
  "graph_rule_error",
  "invalid_input",
  "not_a_git_repo",
  "unborn_head",
  "base_ref_required",
  "empty_diff",
  "file_outside_repo",
  "path_traversal",
  "path_not_allowed",
  "duplicate_path",
  "audit_already_archived",
  "audit_archived_immutable",
  "audit_archive_ambiguous",
  "snapshot_refused",
  "archive_exists",
  "archive_immutable",
]);

const SETTLED_PREFIX = "settled:";

/**
 * Whether `taskId` satisfies the hardened `.qa/audits/<TASK-ID>.md` identifier grammar.
 * @param {unknown} taskId
 * @returns {taskId is string}
 */
export function isValidTaskId(taskId) {
  return isValidHardenedId(taskId);
}

/**
 * Whether `status` is one of the audit lifecycle statuses (`open | clean | settled | archived`).
 * @param {unknown} status
 * @returns {status is AuditStatus}
 */
export function isValidAuditStatus(status) {
  return typeof status === "string" && /** @type {readonly string[]} */ (AUDIT_STATUSES).includes(status);
}

/**
 * Whether `prefix` is one of the four finding prefixes (`C | G | W | Q`).
 * @param {unknown} prefix
 * @returns {prefix is FindingPrefix}
 */
export function isFindingPrefix(prefix) {
  return typeof prefix === "string" && /** @type {readonly string[]} */ (FINDING_PREFIXES).includes(prefix);
}

/**
 * Extracts `<rule_id>` from a `[settled:rule_<8>]` status token, or `null` otherwise.
 * @param {string} token
 * @returns {string | null}
 */
export function settledRuleId(token) {
  if (!token.startsWith(SETTLED_PREFIX)) return null;
  const ruleId = token.slice(SETTLED_PREFIX.length);
  return RULE_ID.test(ruleId) ? ruleId : null;
}

/**
 * Whether `token` is allowed on findings with `prefix`.
 * `C`/`G` allow `open | resolved | settled:rule_<8>`;
 * `Q` also allows `deferred`;
 * `W` requires `open | resolved:promote-to-rule | resolved:defect | resolved:defect-fixed | resolved:test-hint | settled:rule_<8>`
 * (bare `resolved` is forbidden on `W`, and `deferred` is restricted to `Q`).
 * @param {FindingPrefix} prefix
 * @param {string} token
 * @returns {boolean}
 */
export function isValidFindingToken(prefix, token) {
  if (!isFindingPrefix(prefix) || typeof token !== "string") return false;
  if (ALLOWED_STATUS_TOKENS[prefix].includes(token)) return true;
  return settledRuleId(token) !== null;
}

/**
 * Whether `target` is a valid `Implicates:` target (`rule_<8>` or `feature:<slug>`).
 * @param {unknown} target
 * @returns {target is string}
 */
export function isValidImplicateTarget(target) {
  return typeof target === "string" && (RULE_ID.test(target) || IMPLICATES_FEATURE.test(target));
}

/**
 * @param {ReadonlySet<string> | readonly string[]} collection
 * @param {string} value
 * @returns {boolean}
 */
function hasMember(collection, value) {
  return Array.isArray(collection)
    ? collection.includes(value)
    : /** @type {ReadonlySet<string>} */ (collection).has(value);
}

/**
 * Whether a `C-xx` finding's `implicates` targets match a Test Case or its Rule neighborhood.
 * Empty `implicates` fails closed (`true`).
 * @param {{ implicates: readonly string[] }} finding
 * @param {string} caseFeature
 * @param {ReadonlySet<string> | readonly string[]} neighborhoodRuleIds
 * @param {ReadonlySet<string> | readonly string[]} neighborhoodRuleFeatures
 * @returns {boolean}
 */
export function implicatesMatchesCase(finding, caseFeature, neighborhoodRuleIds, neighborhoodRuleFeatures) {
  if (finding.implicates.length === 0) return true;
  for (const target of finding.implicates) {
    if (target.startsWith("feature:")) {
      const slug = target.slice("feature:".length);
      if (slug === caseFeature || hasMember(neighborhoodRuleFeatures, slug)) return true;
    } else if (hasMember(neighborhoodRuleIds, target)) {
      return true;
    }
  }
  return false;
}

/**
 * Whether `relPath` (relative to `.qa/`) is an active audit file `audits/<TASK-ID>.md`.
 * @param {string} relPath
 * @returns {boolean}
 */
export function isAuditPath(relPath) {
  const match = toPosix(relPath).match(/^audits\/([^/]+)\.md$/);
  return match !== null && isValidTaskId(match[1]);
}

/**
 * Whether `relPath` (relative to `.qa/`) is an archived audit file `audits/archive/<release-id>/<TASK-ID>.md`.
 * @param {string} relPath
 * @returns {boolean}
 */
export function isArchivedAuditPath(relPath) {
  const match = toPosix(relPath).match(/^audits\/archive\/([^/]+)\/([^/]+)\.md$/);
  return match !== null && isValidHardenedId(match[1]) && isValidHardenedId(match[2]);
}
