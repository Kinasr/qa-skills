// @ts-check
// The v2 Wave 3b release plan and proof data contract: plan statuses, frontmatter key sets,
// path predicates, risk/disposition/priority-filter enums, `PLAN_REFUSAL_CODES`, `countPlanCases`,
// `filterPlanCases`, `sortAndCountPlanCases`, and `validateProofPayload`. Pure: no I/O.
import { byCodeUnit } from "./graph.mjs";
import { isValidHardenedId } from "./id-rules.mjs";
import { CASE_ID } from "./keys.mjs";
import { CASE_PRIORITY_VALUES, toPosix } from "./schema.mjs";
import { SOURCE_REPO_REFUSAL_CODES } from "./schema-guard.mjs";

/** @import { CasePriority, ImpactAction } from "./schema.mjs" */

/**
 * A refusal produced by plan schema, parsing, synthesis, proof, or close checks.
 * @typedef {{ code: string, hint: string, [fact: string]: unknown }} PlanRefusal
 */

/** @typedef {"open" | "archived"} PlanStatus */
/** @typedef {"high" | "medium" | "baseline"} RiskTier */
/** @typedef {"manual_required" | "automated_conditional" | "verified_skip"} Disposition */
/** @typedef {"impact" | "audit_impact" | "explicit_include" | "baseline_p0"} InclusionSource */
/** @typedef {"all" | "automated" | "impacted" | "none"} BaselineMode */
/** @typedef {CasePriority | "unclassified"} PriorityFilterValue */
/** @typedef {"passed" | "failed" | "skipped" | "flaky" | "blocked"} AutomationProofStatus */
/** @typedef {"passed" | "failed" | "blocked"} CaseProofStatus */

/**
 * One synthesized release plan Test Case row (`plan cases` v2 contract).
 * @typedef {{
 *   id: string,
 *   feature: string,
 *   path: string,
 *   priority: CasePriority | null,
 *   risk_tier: RiskTier,
 *   disposition: Disposition,
 *   inclusion_sources: InclusionSource[],
 *   actions: ImpactAction[],
 *   min_hop: number | null,
 *   collision: boolean,
 *   collision_reasons: string[],
 *   automates: string[],
 *   source_tasks: string[],
 *   proof_rejection_reasons: string[],
 * }} PlanCaseRow
 */

/**
 * Orthogonal risk tier, disposition, and static priority counts for a release plan.
 * @typedef {{
 *   total: number,
 *   by_disposition: { manual_required: number, automated_conditional: number, verified_skip: number },
 *   by_risk_tier: { high: number, medium: number, baseline: number },
 *   by_priority: { P0: number, P1: number, P2: number, P3: number, unclassified: number },
 *   unautomated_baseline_p0: number,
 * }} PlanCounts
 */

/**
 * Minimal structural row shape required by `countPlanCases`.
 * @typedef {{
 *   disposition: Disposition,
 *   risk_tier: RiskTier,
 *   priority: CasePriority | null,
 * }} CountablePlanCaseRow
 */

/**
 * Minimal structural row shape required by `sortAndCountPlanCases`.
 * @typedef {{
 *   id: string,
 *   disposition: Disposition,
 *   risk_tier: RiskTier,
 *   priority: CasePriority | null,
 *   min_hop?: number | null,
 * }} SortablePlanCaseRow
 */

/**
 * Minimal structural row shape required by `filterPlanCases`.
 * @typedef {{
 *   id: string,
 *   feature: string,
 *   risk_tier: RiskTier,
 *   disposition: Disposition,
 *   priority: CasePriority | null,
 * }} FilterablePlanCaseRow
 */

/**
 * Warning emitted by `filterPlanCases` when `--priority` excludes unclassified Test Cases.
 * @typedef {{
 *   code: "unclassified_cases_excluded",
 *   count: number,
 *   case_ids: string[],
 *   hint: string,
 * }} UnclassifiedCasesExcludedWarning
 */

/**
 * Active `.qa/plans/<release-id>.md` open release manifest.
 * @typedef {{
 *   release_id: string,
 *   status: "open",
 *   base_ref: string | null,
 *   baseline: BaselineMode,
 *   tasks: string[],
 *   include_cases: string[],
 *   include_features: string[],
 *   notes: string[],
 *   warnings?: string[],
 * }} OpenPlanDoc
 */

/**
 * Archived `.qa/audits/archive/<release-id>/plan.md` release snapshot record.
 * `head_sha` and `proof_commit_sha` pin the QA/automation repository (`qaRepo`), whereas
 * archived `<release-id>/<TASK-ID>.md` `source_commits` pin SUT source repository(ies).
 * @typedef {{
 *   release_id: string,
 *   status: "archived",
 *   closed_at: string,
 *   head_sha: string | null,
 *   base_ref: string | null,
 *   base_commit: string | null,
 *   baseline: BaselineMode | null,
 *   shipped_tasks: string[],
 *   rolled_over_tasks: string[],
 *   include_cases: string[],
 *   include_features: string[],
 *   proof_commit_sha: string | null,
 *   risk_acceptance_reason: string | null,
 *   body?: string,
 * }} ArchivedPlanDoc
 */

/**
 * One automation run outcome inside a `--proof <file>` JSON payload.
 * @typedef {{
 *   key: string,
 *   status: AutomationProofStatus,
 * }} AutomationProofEntry
 */

/**
 * One test case outcome inside a `--proof <file>` JSON payload.
 * @typedef {{
 *   id: string,
 *   status: CaseProofStatus,
 * }} CaseProofEntry
 */

/**
 * Validated `--proof <file>` payload pinned to a QA/automation repository commit SHA.
 * @typedef {{
 *   commit_sha: string,
 *   automations: AutomationProofEntry[],
 *   cases: CaseProofEntry[],
 * }} ProofPayload
 */

/**
 * Result of `validateProofPayload`.
 * @typedef {{ ok: true, proof: ProofPayload } | { ok: false, refusal: PlanRefusal }} ValidateProofResult
 */

/** @type {readonly PlanStatus[]} */
export const PLAN_STATUSES = Object.freeze(["open", "archived"]);

/** @type {readonly string[]} */
export const OPEN_PLAN_FRONTMATTER_KEYS = Object.freeze([
  "release_id",
  "status",
  "base_ref",
  "tasks",
  "include_cases",
  "include_features",
]);

/** @type {readonly string[]} */
export const OPTIONAL_PLAN_FRONTMATTER_KEYS = Object.freeze(["baseline"]);

/** @type {readonly string[]} */
export const ARCHIVED_PLAN_FRONTMATTER_KEYS = Object.freeze([
  "release_id",
  "status",
  "closed_at",
  "head_sha",
  "base_ref",
  "base_commit",
  "shipped_tasks",
  "rolled_over_tasks",
  "include_cases",
  "include_features",
  "proof_commit_sha",
  "risk_acceptance_reason",
]);

/** @type {readonly RiskTier[]} */
export const RISK_TIERS = Object.freeze(["high", "medium", "baseline"]);

/** @type {readonly Disposition[]} */
export const DISPOSITIONS = Object.freeze([
  "manual_required",
  "automated_conditional",
  "verified_skip",
]);

/** @type {readonly InclusionSource[]} */
export const INCLUSION_SOURCES = Object.freeze([
  "impact",
  "audit_impact",
  "explicit_include",
  "baseline_p0",
]);

/** @type {readonly BaselineMode[]} */
export const BASELINE_MODES = Object.freeze([
  "all",
  "automated",
  "impacted",
  "none",
]);

/** @type {readonly PriorityFilterValue[]} */
export const PRIORITY_FILTER_VALUES = Object.freeze([
  ...CASE_PRIORITY_VALUES,
  "unclassified",
]);

/** @type {readonly AutomationProofStatus[]} */
export const AUTOMATION_PROOF_STATUSES = Object.freeze([
  "passed",
  "failed",
  "skipped",
  "flaky",
  "blocked",
]);

/** @type {readonly CaseProofStatus[]} */
export const CASE_PROOF_STATUSES = Object.freeze([
  "passed",
  "failed",
  "blocked",
]);

/** @type {readonly string[]} */
export const PLAN_REFUSAL_CODES = Object.freeze([
  "invalid_release_id",
  "invalid_task_id",
  "plan_exists",
  "plan_not_found",
  "plan_invalid_frontmatter",
  "plan_invalid_body",
  "plan_archived",
  "release_already_archived",
  "audit_not_found",
  "audit_already_archived",
  "audit_archived_immutable",
  "audit_invalid_frontmatter",
  "audit_invalid_finding",
  "audit_invalid_token",
  "case_not_found",
  "feature_not_found",
  "task_not_in_plan",
  "no_shipped_tasks",
  "task_referenced_by_other_plan",
  "shipped_task_unsettled",
  "shipped_task_has_open_risks",
  "shipped_task_has_unfixed_defect",
  "shipped_task_has_pending_promotion",
  "shipped_task_code_audit_pending",
  "accept_risk_reason_required",
  "archive_exists",
  "archive_immutable",
  "graph_incomplete",
  "base_ref_unavailable",
  "base_schema_mismatch",
  "proof_unreadable",
  "proof_invalid",
  "proof_not_pinned",
  "snapshot_refused",
  "impact_verdicts_invalid",
  "qa_missing",
  "schema_v1_unsupported",
  "schema_upgrade_required",
  "schema_malformed",
  "schema_newer",
  "legacy_feature_layout",
  "invalid_rules_filename",
  "feature_rules_missing",
  "not_a_git_repo",
  "unborn_head",
  "invalid_input",
  "path_traversal",
  "path_not_allowed",
  "duplicate_path",
  "write_failed",
  ...SOURCE_REPO_REFUSAL_CODES,
]);

const FULL_COMMIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

/**
 * Whether `releaseId` satisfies the hardened `.qa/plans/<release-id>.md` identifier grammar.
 * @param {unknown} releaseId
 * @returns {releaseId is string}
 */
export function isValidReleaseId(releaseId) {
  return isValidHardenedId(releaseId);
}

/**
 * Whether `status` is a valid plan lifecycle status (`open | archived`).
 * @param {unknown} status
 * @returns {status is PlanStatus}
 */
export function isValidPlanStatus(status) {
  return typeof status === "string" && /** @type {readonly string[]} */ (PLAN_STATUSES).includes(status);
}

/**
 * Whether `mode` is a valid release plan automatic `P0` baseline mode (`all | automated | impacted | none`).
 * @param {unknown} mode
 * @returns {mode is BaselineMode}
 */
export function isValidBaselineMode(mode) {
  return typeof mode === "string" && /** @type {readonly string[]} */ (BASELINE_MODES).includes(mode);
}

/**
 * Whether `relPath` (relative to `.qa/`) is an open plan file `plans/<release-id>.md`.
 * @param {string} relPath
 * @returns {boolean}
 */
export function isOpenPlanPath(relPath) {
  const match = toPosix(relPath).match(/^plans\/([^/]+)\.md$/);
  return match !== null && isValidReleaseId(match[1]);
}

/**
 * Whether `relPath` (relative to `.qa/`) is an archived plan file `audits/archive/<release-id>/plan.md`.
 * @param {string} relPath
 * @returns {boolean}
 */
export function isArchivedPlanPath(relPath) {
  const match = toPosix(relPath).match(/^audits\/archive\/([^/]+)\/plan\.md$/);
  return match !== null && isValidReleaseId(match[1]);
}

/**
 * Whether `relPath` (relative to `.qa/`) sits beneath `audits/archive/`.
 * @param {string} relPath
 * @returns {boolean}
 */
export function isArchivePath(relPath) {
  return /^audits\/archive\//.test(toPosix(relPath));
}

/** @type {Readonly<Record<Disposition, number>>} */
const DISPOSITION_RANK = Object.freeze({
  manual_required: 0,
  automated_conditional: 1,
  verified_skip: 2,
});

/** @type {Readonly<Record<RiskTier, number>>} */
const RISK_TIER_RANK = Object.freeze({
  high: 0,
  medium: 1,
  baseline: 2,
});

/** @type {Readonly<Record<CasePriority, number>>} */
const STATIC_PRIORITY_RANK = Object.freeze({
  P0: 0,
  P1: 1,
  P2: 2,
  P3: 3,
});

/**
 * Normalizes a `--priority` filter token (`p0`–`p3` -> `P0`–`P3`, case-insensitive `unclassified` -> `"unclassified"`).
 * Returns `null` when `raw` is invalid.
 * @param {unknown} raw
 * @returns {PriorityFilterValue | null}
 */
export function normalizePriorityFilter(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const upper = trimmed.toUpperCase();
  if (upper === "UNCLASSIFIED") return "unclassified";
  if (/** @type {readonly string[]} */ (CASE_PRIORITY_VALUES).includes(upper)) {
    return /** @type {CasePriority} */ (upper);
  }
  return null;
}

/**
 * Computes orthogonal risk tier, disposition, and static priority counts for plan case rows.
 * @param {readonly CountablePlanCaseRow[]} rows
 * @param {number} [unautomatedBaselineP0]
 * @returns {PlanCounts}
 */
export function countPlanCases(rows, unautomatedBaselineP0 = 0) {
  /** @type {PlanCounts} */
  const counts = {
    total: rows.length,
    by_disposition: { manual_required: 0, automated_conditional: 0, verified_skip: 0 },
    by_risk_tier: { high: 0, medium: 0, baseline: 0 },
    by_priority: { P0: 0, P1: 0, P2: 0, P3: 0, unclassified: 0 },
    unautomated_baseline_p0: unautomatedBaselineP0,
  };

  for (const c of rows) {
    if (Object.hasOwn(counts.by_disposition, c.disposition)) {
      counts.by_disposition[c.disposition]++;
    }
    if (Object.hasOwn(counts.by_risk_tier, c.risk_tier)) {
      counts.by_risk_tier[c.risk_tier]++;
    }
    if (c.priority !== null && Object.hasOwn(counts.by_priority, c.priority)) {
      counts.by_priority[c.priority]++;
    } else {
      counts.by_priority.unclassified++;
    }
  }

  return counts;
}

/**
 * Filters plan case rows by `--priority`, `--risk`, `--disposition`, and `--feature` while
 * preserving input order and reporting unclassified cases excluded by `--priority`.
 * @template {FilterablePlanCaseRow} T
 * @param {{
 *   cases: readonly T[],
 *   priorityFilters?: readonly PriorityFilterValue[],
 *   riskFilters?: readonly RiskTier[],
 *   dispositionFilters?: readonly Disposition[],
 *   featureFilters?: readonly string[],
 * }} input
 * @returns {{
 *   cases: T[],
 *   excludedUnclassifiedIds: string[],
 *   unclassifiedWarning: UnclassifiedCasesExcludedWarning | null,
 * }}
 */
export function filterPlanCases({
  cases,
  priorityFilters = [],
  riskFilters = [],
  dispositionFilters = [],
  featureFilters = [],
}) {
  const rSet = new Set(riskFilters);
  const dSet = new Set(dispositionFilters);
  const fSet = new Set(featureFilters);
  const pSet = new Set(priorityFilters);

  const prePriorityCases = cases.filter((c) => {
    if (rSet.size > 0 && !rSet.has(c.risk_tier)) return false;
    if (dSet.size > 0 && !dSet.has(c.disposition)) return false;
    if (fSet.size > 0 && !fSet.has(c.feature)) return false;
    return true;
  });

  /** @type {string[]} */
  const excludedUnclassifiedIds = [];
  const filteredCases = pSet.size === 0
    ? prePriorityCases
    : prePriorityCases.filter((c) => {
        if (c.priority === null) {
          if (pSet.has("unclassified")) return true;
          excludedUnclassifiedIds.push(c.id);
          return false;
        }
        return pSet.has(c.priority);
      });

  excludedUnclassifiedIds.sort(byCodeUnit);
  /** @type {UnclassifiedCasesExcludedWarning | null} */
  const unclassifiedWarning = excludedUnclassifiedIds.length > 0
    ? {
        code: "unclassified_cases_excluded",
        count: excludedUnclassifiedIds.length,
        case_ids: excludedUnclassifiedIds,
        hint: `${excludedUnclassifiedIds.length} unclassified Test Case(s) have no static priority and were excluded by \`--priority\`. Classify them via \`/qa-design\` or pass \`--priority unclassified\`.`,
      }
    : null;

  return {
    cases: filteredCases,
    excludedUnclassifiedIds,
    unclassifiedWarning,
  };
}

/**
 * Sorts plan case rows deterministically (`disposition` -> `risk_tier` -> static `priority` ->
 * `min_hop ?? Infinity` -> `byCodeUnit(id)`) and computes orthogonal `PlanCounts`.
 * @template {SortablePlanCaseRow} T
 * @param {readonly T[]} rows
 * @param {number} [unautomatedBaselineP0]
 * @returns {{ cases: T[], counts: PlanCounts }}
 */
export function sortAndCountPlanCases(rows, unautomatedBaselineP0 = 0) {
  const cases = [...rows].sort((a, b) => {
    const dispDiff = (DISPOSITION_RANK[a.disposition] ?? 99) - (DISPOSITION_RANK[b.disposition] ?? 99);
    if (dispDiff !== 0) return dispDiff;
    const riskDiff = (RISK_TIER_RANK[a.risk_tier] ?? 99) - (RISK_TIER_RANK[b.risk_tier] ?? 99);
    if (riskDiff !== 0) return riskDiff;
    const prioA = a.priority !== null ? (STATIC_PRIORITY_RANK[a.priority] ?? 99) : 99;
    const prioB = b.priority !== null ? (STATIC_PRIORITY_RANK[b.priority] ?? 99) : 99;
    if (prioA !== prioB) return prioA - prioB;
    const hopA = a.min_hop ?? Number.POSITIVE_INFINITY;
    const hopB = b.min_hop ?? Number.POSITIVE_INFINITY;
    if (hopA !== hopB) return hopA - hopB;
    return byCodeUnit(a.id, b.id);
  });

  return { cases, counts: countPlanCases(cases, unautomatedBaselineP0) };
}

/**
 * Validates a parsed `--proof <file>` JSON payload fail-closed.
 * Enforces a full 40- or 64-character hex `commit_sha`, separate status enums for `automations`
 * and `cases`, valid `CASE_ID` keys, duplicate rejection, and a non-empty union of entries.
 * @param {unknown} raw
 * @returns {ValidateProofResult}
 */
export function validateProofPayload(raw) {
  if (!isPlainObject(raw)) {
    return invalidProof("Proof payload must be a JSON object.");
  }

  if (typeof raw.commit_sha !== "string" || !FULL_COMMIT_SHA.test(raw.commit_sha)) {
    return invalidProof("Proof `commit_sha` must be a full 40- or 64-character hex commit SHA (symbolic refs are rejected).", {
      field: "commit_sha",
    });
  }
  const commit_sha = raw.commit_sha.toLowerCase();

  /** @type {AutomationProofEntry[]} */
  const automations = [];
  if (raw.automations !== undefined) {
    if (!Array.isArray(raw.automations)) {
      return invalidProof("Proof `automations` must be an array when provided.", { field: "automations" });
    }
    /** @type {Set<string>} */
    const seenKeys = new Set();
    for (let i = 0; i < raw.automations.length; i++) {
      const entry = raw.automations[i];
      if (!isPlainObject(entry)) {
        return invalidProof(`Proof \`automations[${i}]\` must be an object.`, { field: "automations", index: i });
      }
      if (typeof entry.key !== "string" || entry.key.trim().length === 0) {
        return invalidProof(`Proof \`automations[${i}].key\` must be a non-empty string.`, { field: "automations", index: i });
      }
      if (!isAutomationProofStatus(entry.status)) {
        return invalidProof(
          `Proof \`automations[${i}].status\` must be one of ${AUTOMATION_PROOF_STATUSES.join(", ")}.`,
          { field: "automations", index: i, key: entry.key, status: entry.status },
        );
      }
      if (seenKeys.has(entry.key)) {
        return invalidProof(`Duplicate automation key \`${entry.key}\` in proof payload.`, {
          field: "automations",
          key: entry.key,
        });
      }
      seenKeys.add(entry.key);
      automations.push({ key: entry.key, status: entry.status });
    }
  }

  /** @type {CaseProofEntry[]} */
  const cases = [];
  if (raw.cases !== undefined) {
    if (!Array.isArray(raw.cases)) {
      return invalidProof("Proof `cases` must be an array when provided.", { field: "cases" });
    }
    /** @type {Set<string>} */
    const seenIds = new Set();
    for (let i = 0; i < raw.cases.length; i++) {
      const entry = raw.cases[i];
      if (!isPlainObject(entry)) {
        return invalidProof(`Proof \`cases[${i}]\` must be an object.`, { field: "cases", index: i });
      }
      if (typeof entry.id !== "string" || !CASE_ID.test(entry.id)) {
        return invalidProof(`Proof \`cases[${i}].id\` must match \`tc_<8>\`.`, { field: "cases", index: i, id: entry.id });
      }
      if (!isCaseProofStatus(entry.status)) {
        return invalidProof(
          `Proof \`cases[${i}].status\` must be one of ${CASE_PROOF_STATUSES.join(", ")}.`,
          { field: "cases", index: i, id: entry.id, status: entry.status },
        );
      }
      if (seenIds.has(entry.id)) {
        return invalidProof(`Duplicate case ID \`${entry.id}\` in proof payload.`, {
          field: "cases",
          id: entry.id,
        });
      }
      seenIds.add(entry.id);
      cases.push({ id: entry.id, status: entry.status });
    }
  }

  if (automations.length === 0 && cases.length === 0) {
    return invalidProof("Proof payload must include at least one automation or case result.");
  }

  return {
    ok: true,
    proof: {
      commit_sha,
      automations,
      cases,
    },
  };
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {value is AutomationProofStatus}
 */
function isAutomationProofStatus(value) {
  return typeof value === "string" && /** @type {readonly string[]} */ (AUTOMATION_PROOF_STATUSES).includes(value);
}

/**
 * @param {unknown} value
 * @returns {value is CaseProofStatus}
 */
function isCaseProofStatus(value) {
  return typeof value === "string" && /** @type {readonly string[]} */ (CASE_PROOF_STATUSES).includes(value);
}

/**
 * @param {string} hint
 * @param {Record<string, unknown>} [extra]
 * @returns {{ ok: false, refusal: PlanRefusal }}
 */
function invalidProof(hint, extra = {}) {
  return {
    ok: false,
    refusal: { code: "proof_invalid", ...extra, hint },
  };
}
