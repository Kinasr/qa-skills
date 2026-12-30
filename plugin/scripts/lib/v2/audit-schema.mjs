// @ts-check
// The v2 Wave 3a/3b `.qa/audits/<TASK-ID>.md` data contract: task ID grammar, 4-state lifecycle,
// finding prefixes and allowed status tokens, frontmatter key sets, `Implicates:` target validation,
// and exported `AUDIT_REFUSAL_CODES`. Pure: no I/O.
import { HARDENED_ID_REGEX, isValidFeatureSlug, isValidHardenedId } from "./id-rules.mjs";
import { byCodeUnit } from "./graph.mjs";
import { CASE_ID, RULE_ID } from "./keys.mjs";
import { toPosix } from "./schema.mjs";
import {
  RESERVED_SOURCE_REPO_SLUGS,
  SOURCE_REPO_REFUSAL_CODES,
  SOURCE_REPO_SLUG_RE,
} from "./schema-guard.mjs";

/**
 * A refusal produced by audit schema, parsing, or engine checks.
 * @typedef {{ code: string, hint: string, [fact: string]: unknown }} AuditRefusal
 */

/** @typedef {"open" | "clean" | "settled" | "archived"} AuditStatus */
/** @typedef {"open" | "clean" | "settled"} ActiveAuditStatus */
/** @typedef {"C" | "G" | "W" | "Q"} FindingPrefix */
/** @typedef {"Conflict" | "Gap" | "White-Box Risk" | "Question"} FindingLabel */
/** @typedef {"Verified" | "Findings" | "Impact" | "Observed Facts" | "Decisions"} AuditSection */
/** @typedef {"P0" | "P1" | "P2" | "P3"} FindingPriority */
/** @typedef {"settled" | "matches"} RuleTokenKind */
/** @typedef {"direct_change" | "cross_feature_regression" | "sanity_check"} ImpactTier */
/** @typedef {"audited" | "partial" | "pending" | "unconfigured" | "not_applicable"} AuditCodeStatus */
/** @typedef {"prompt" | "spec" | "code" | "probe"} AuditTier */
/** @typedef {"audited" | "external_diff" | "pending" | "empty_diff" | "unavailable"} AuditSourceStatus */

/**
 * Derived `## Impact` counts (`total_active`, per-tier active counts, and `dismissed` tombstones).
 * @typedef {{
 *   total_active: number,
 *   direct_change: number,
 *   cross_feature_regression: number,
 *   sanity_check: number,
 *   dismissed: number,
 * }} ImpactSummary
 */

/**
 * One finding or verified item still awaiting Rule settlement.
 * @typedef {{ id: string, kind: "finding" | "verified", prefix: FindingPrefix | "V", status: string }} PendingSettlementItem
 */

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

/** @type {string} */
export const VERIFIED_PREFIX = "V";

/** @type {RegExp} */
export const VERIFIED_ID = /^V-(\d{2,})$/;

/** @type {readonly ImpactTier[]} */
export const IMPACT_TIERS = Object.freeze(["direct_change", "cross_feature_regression", "sanity_check"]);

/** @type {RegExp} */
export const IMPACT_ID = /^I-(\d{2,})$/;

/** @type {readonly FindingPriority[]} */
export const FINDING_PRIORITIES = Object.freeze(["P0", "P1", "P2", "P3"]);

/**
 * Fixed `V-xx` status tokens; `matches:rule_<8>[,...]` and `settled:rule_<8>[,...]` are the
 * parameterized forms validated by `isValidVerifiedToken`.
 * @type {readonly string[]}
 */
export const ALLOWED_VERIFIED_TOKENS = Object.freeze(["pending-rule", "invalidated"]);

/** @type {Readonly<Record<FindingPrefix, readonly string[]>>} */
export const ALLOWED_STATUS_TOKENS = Object.freeze({
  C: Object.freeze(["open", "resolved", "resolved:no-rule"]),
  G: Object.freeze(["open", "resolved", "resolved:no-rule"]),
  W: Object.freeze(["open", "resolved:promote-to-rule", "resolved:defect", "resolved:defect-fixed", "resolved:test-hint"]),
  Q: Object.freeze(["open", "resolved", "resolved:no-rule", "deferred"]),
});

/** @type {RegExp} */
export const IMPLICATES_FEATURE = /^feature:[a-z0-9][a-z0-9-]*$/;

/** @type {readonly AuditCodeStatus[]} */
export const AUDIT_CODE_STATUSES = Object.freeze(["audited", "partial", "pending", "unconfigured", "not_applicable"]);

/** @type {readonly AuditTier[]} */
export const AUDIT_TIERS = Object.freeze(["prompt", "spec", "code", "probe"]);

/** @type {readonly AuditSourceStatus[]} */
export const AUDIT_SOURCE_STATUSES = Object.freeze(["audited", "external_diff", "pending", "empty_diff", "unavailable"]);

/** @type {RegExp} */
export const SOURCE_REPO_SLUG = SOURCE_REPO_SLUG_RE;

const RESERVED_AUDIT_COMMIT_SLUGS = new Set(
  [...RESERVED_SOURCE_REPO_SLUGS].filter((slug) => slug !== "default"),
);

/** @type {RegExp} */
export const GIT_SHA40 = /^[0-9a-f]{40}$/;

/** @type {readonly string[]} */
export const REQUIRED_KEYS = Object.freeze(["task_id", "status", "head_sha", "input_digests"]);

/** @type {readonly string[]} */
export const NULLABLE_SCALAR_KEYS = Object.freeze(["ticket_updated_at", "code_status"]);

/** @type {readonly string[]} */
export const OPTIONAL_LIST_KEYS = Object.freeze([
  "features_touched",
  "rules_touched",
  "code_touched",
  "source_commits",
  "tiers_audited",
  "source_statuses",
]);

/** @type {readonly string[]} */
export const ALL_FRONTMATTER_KEYS = Object.freeze([
  ...REQUIRED_KEYS,
  ...NULLABLE_SCALAR_KEYS,
  ...OPTIONAL_LIST_KEYS,
]);

/** @type {readonly AuditSection[]} */
export const AUDIT_SECTIONS = Object.freeze(["Verified", "Findings", "Impact", "Observed Facts", "Decisions"]);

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
  "audit_pending_code_cannot_settle",
  "rules_drift_unreviewed",
  "unsettled_rule_edit",
  "ambiguous_repo_path",
  "concurrent_modification",
  ...SOURCE_REPO_REFUSAL_CODES,
]);

const SETTLED_PREFIX = "settled:";
const MATCHES_PREFIX = "matches:";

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
 * @param {string} token
 * @param {string} prefix
 * @returns {string[]}
 */
function ruleIdsAfter(token, prefix) {
  if (typeof token !== "string" || !token.startsWith(prefix)) return [];
  const ids = token.slice(prefix.length).split(",");
  if (ids.length === 0 || !ids.every((id) => RULE_ID.test(id))) return [];
  return ids;
}

/**
 * Extracts every `<rule_id>` from a `[settled:rule_a,rule_b]` status token, or `[]` otherwise.
 * @param {string} token
 * @returns {string[]}
 */
export function settledRuleIds(token) {
  return ruleIdsAfter(token, SETTLED_PREFIX);
}

/**
 * Extracts every `<rule_id>` from a `[matches:rule_a,rule_b]` status token, or `[]` otherwise.
 * @param {string} token
 * @returns {string[]}
 */
export function matchedRuleIds(token) {
  return ruleIdsAfter(token, MATCHES_PREFIX);
}

/**
 * Formats a canonical `settled:` / `matches:` token: Rule IDs deduplicated and `byCodeUnit`-sorted.
 * Returns `""` when `ruleIds` is empty.
 * @param {RuleTokenKind} kind
 * @param {readonly string[]} ruleIds
 * @returns {string}
 */
export function formatRuleToken(kind, ruleIds) {
  const ids = [...new Set(ruleIds)].sort(byCodeUnit);
  if (ids.length === 0) return "";
  return `${kind}:${ids.join(",")}`;
}

/**
 * Extracts `<rule_id>` from a single-Rule `[settled:rule_<8>]` token, or `null` otherwise
 * (including multi-Rule tokens; use `settledRuleIds` for those).
 * @param {string} token
 * @returns {string | null}
 */
export function settledRuleId(token) {
  const ids = settledRuleIds(token);
  return ids.length === 1 ? ids[0] : null;
}

/**
 * Whether `token` is allowed on findings with `prefix`.
 * `C`/`G` allow `open | resolved | resolved:no-rule | settled:rule_<8>[,...]`;
 * `Q` also allows `deferred`;
 * `W` requires `open | resolved:promote-to-rule | resolved:defect | resolved:defect-fixed | resolved:test-hint | settled:rule_<8>[,...]`
 * (bare `resolved` is forbidden on `W`, and `deferred` is restricted to `Q`).
 * @param {FindingPrefix} prefix
 * @param {string} token
 * @returns {boolean}
 */
export function isValidFindingToken(prefix, token) {
  if (!isFindingPrefix(prefix) || typeof token !== "string") return false;
  if (ALLOWED_STATUS_TOKENS[prefix].includes(token)) return true;
  return settledRuleIds(token).length > 0;
}

/**
 * Whether `token` is a valid `V-xx` status token: `pending-rule`, `invalidated`,
 * `matches:rule_<8>[,...]`, or `settled:rule_<8>[,...]`.
 * @param {unknown} token
 * @returns {token is string}
 */
export function isValidVerifiedToken(token) {
  if (typeof token !== "string") return false;
  if (ALLOWED_VERIFIED_TOKENS.includes(token)) return true;
  return settledRuleIds(token).length > 0 || matchedRuleIds(token).length > 0;
}

/**
 * Whether `value` is one of `P0 | P1 | P2 | P3`.
 * @param {unknown} value
 * @returns {value is FindingPriority}
 */
export function isValidFindingPriority(value) {
  return typeof value === "string" && /** @type {readonly string[]} */ (FINDING_PRIORITIES).includes(value);
}

/**
 * Whether `tier` is one of `direct_change | cross_feature_regression | sanity_check`.
 * @param {unknown} tier
 * @returns {tier is ImpactTier}
 */
export function isValidImpactTier(tier) {
  return typeof tier === "string" && /** @type {readonly string[]} */ (IMPACT_TIERS).includes(tier);
}

/**
 * Whether `slug` is a valid audit `source_commits` / `source_statuses` / `code_touched` slug:
 * matches `/^[a-z0-9][a-z0-9-]{0,39}$/` and rejects reserved keywords (`"qa"`, `"repo"`,
 * `"committed"`, `"range"`, `"external"`), while allowing `"default"` for legacy fallback.
 * @param {unknown} slug
 * @returns {slug is string}
 */
export function isSourceCommitSlug(slug) {
  return typeof slug === "string" && SOURCE_REPO_SLUG_RE.test(slug) && !RESERVED_AUDIT_COMMIT_SLUGS.has(slug);
}

/**
 * Whether `status` is one of `audited | partial | pending | unconfigured | not_applicable`.
 * @param {unknown} status
 * @returns {status is AuditCodeStatus}
 */
export function isValidAuditCodeStatus(status) {
  return typeof status === "string" && /** @type {readonly string[]} */ (AUDIT_CODE_STATUSES).includes(status);
}

/**
 * Whether `tier` is one of `prompt | spec | code | probe`.
 * @param {unknown} tier
 * @returns {tier is AuditTier}
 */
export function isValidAuditTier(tier) {
  return typeof tier === "string" && /** @type {readonly string[]} */ (AUDIT_TIERS).includes(tier);
}

/**
 * Whether `status` is one of `audited | external_diff | pending | empty_diff | unavailable`.
 * @param {unknown} status
 * @returns {status is AuditSourceStatus}
 */
export function isValidAuditSourceStatus(status) {
  return typeof status === "string" && /** @type {readonly string[]} */ (AUDIT_SOURCE_STATUSES).includes(status);
}

/** @type {Readonly<Record<string, number>>} */
const PREFIX_DISK_ORDER = Object.freeze({ C: 0, G: 1, W: 2, Q: 3, V: 4 });

/**
 * Parses `<prefix>-<number>` into its parts, or `null`.
 * @param {string} id
 * @returns {{ prefix: string, number: number } | null}
 */
function parseItemId(id) {
  const m = typeof id === "string" ? id.match(/^([CGWQV])-(\d+)$/) : null;
  return m ? { prefix: m[1], number: Number(m[2]) } : null;
}

/**
 * @param {{ id?: string, prefix?: string, number?: number }} item
 * @returns {{ prefix: string, number: number }}
 */
function itemKey(item) {
  const parsed = item.id === undefined ? null : parseItemId(item.id);
  return {
    prefix: item.prefix ?? parsed?.prefix ?? "",
    number: item.number ?? parsed?.number ?? 0,
  };
}

/**
 * Canonical on-disk order for `## Findings`: prefix `C -> G -> W -> Q`, then numeric ID.
 * @param {{ id?: string, prefix?: string, number?: number }} a
 * @param {{ id?: string, prefix?: string, number?: number }} b
 * @returns {number}
 */
export function compareFindingsForDisk(a, b) {
  const ka = itemKey(a);
  const kb = itemKey(b);
  const pa = PREFIX_DISK_ORDER[ka.prefix] ?? 99;
  const pb = PREFIX_DISK_ORDER[kb.prefix] ?? 99;
  if (pa !== pb) return pa - pb;
  return ka.number - kb.number;
}

/**
 * @param {string | null | undefined} priority
 * @returns {number}
 */
function priorityRank(priority) {
  const idx = priority == null ? -1 : /** @type {readonly string[]} */ (FINDING_PRIORITIES).indexOf(priority);
  return idx === -1 ? FINDING_PRIORITIES.length : idx;
}

/**
 * @param {string} status
 * @returns {number}
 */
function statusTier(status) {
  if (status === "open") return 0;
  if (status === "deferred") return 2;
  if (status === "invalidated" || status.startsWith("settled:") || status.startsWith("matches:")) return 3;
  return 1;
}

/**
 * Human-facing order: priority `P0 -> P3 -> null`, then status tier
 * (`open` < `resolved*`/`pending-rule` < `deferred` < `settled*`/`invalidated`/`matches*`),
 * then prefix `C -> G -> W -> Q -> V` (parsed from `id` when `prefix` is absent), then numeric ID
 * (from `number`, or parsed from `id`), then `task_id` for cross-task lists.
 * @param {{ id?: string, prefix?: string, number?: number, priority?: FindingPriority | null, status: string, task_id?: string }} a
 * @param {{ id?: string, prefix?: string, number?: number, priority?: FindingPriority | null, status: string, task_id?: string }} b
 * @returns {number}
 */
export function compareFindingsForDisplay(a, b) {
  const byPriority = priorityRank(a.priority) - priorityRank(b.priority);
  if (byPriority !== 0) return byPriority;
  const byStatus = statusTier(a.status) - statusTier(b.status);
  if (byStatus !== 0) return byStatus;
  const ka = itemKey(a);
  const kb = itemKey(b);
  const byPrefix = (PREFIX_DISK_ORDER[ka.prefix] ?? 99) - (PREFIX_DISK_ORDER[kb.prefix] ?? 99);
  if (byPrefix !== 0) return byPrefix;
  if (ka.number !== kb.number) return ka.number - kb.number;
  return byCodeUnit(a.task_id ?? "", b.task_id ?? "");
}

/**
 * Items awaiting Rule settlement: `V-xx [pending-rule]`, `W-xx [resolved:promote-to-rule]`, and bare
 * `[resolved]` `C/G/Q`, sorted `V -> C -> G -> W -> Q` then numeric ID.
 * @param {readonly { id: string, prefix: FindingPrefix, number: number, status: string }[]} findings
 * @param {readonly { id: string, number: number, status: string }[]} verified
 * @returns {PendingSettlementItem[]}
 */
export function derivePendingSettlements(findings, verified) {
  /** @type {PendingSettlementItem[]} */
  const items = [];
  for (const v of verified) {
    if (v.status === "pending-rule") items.push({ id: v.id, kind: "verified", prefix: "V", status: v.status });
  }
  for (const f of findings) {
    const pending = f.prefix === "W" ? f.status === "resolved:promote-to-rule" : f.status === "resolved";
    if (pending) items.push({ id: f.id, kind: "finding", prefix: f.prefix, status: f.status });
  }
  /** @type {Readonly<Record<string, number>>} */
  const order = { V: 0, C: 1, G: 2, W: 3, Q: 4 };
  return items.sort((a, b) => {
    const byPrefix = order[a.prefix] - order[b.prefix];
    if (byPrefix !== 0) return byPrefix;
    return itemKey(a).number - itemKey(b).number;
  });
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
 * Syntax-only validator for `Affects:` pointers (`feature:<slug>`, `rule_<8>`, or `tc_<8>`).
 * Never checks graph existence so unmodeled features can be recorded.
 * @param {unknown} target
 * @returns {target is string}
 */
export function isValidImpactTarget(target) {
  if (typeof target !== "string") return false;
  if (target.startsWith("feature:")) {
    return isValidFeatureSlug(target.slice("feature:".length));
  }
  return RULE_ID.test(target) || CASE_ID.test(target);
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
