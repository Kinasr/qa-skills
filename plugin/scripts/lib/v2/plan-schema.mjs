// @ts-check
// The v2 Wave 3b release plan and proof data contract: plan statuses, frontmatter key sets,
// path predicates, risk/disposition/priority enums, `PLAN_REFUSAL_CODES`, and `validateProofPayload`.
// Pure: no I/O.
import { isValidHardenedId } from "./id-rules.mjs";
import { CASE_ID } from "./keys.mjs";
import { toPosix } from "./schema.mjs";

/**
 * A refusal produced by plan schema, parsing, synthesis, proof, or close checks.
 * @typedef {{ code: string, hint: string, [fact: string]: unknown }} PlanRefusal
 */

/** @typedef {"open" | "archived"} PlanStatus */
/** @typedef {"P0" | "P1"} RiskTier */
/** @typedef {"manual_required" | "automated_conditional" | "verified_skip"} Disposition */
/** @typedef {"P0" | "P1" | "P2"} Priority */
/** @typedef {"passed" | "failed" | "skipped" | "flaky" | "blocked"} AutomationProofStatus */
/** @typedef {"passed" | "failed" | "blocked"} CaseProofStatus */

/**
 * Active `.qa/plans/<release-id>.md` open release manifest.
 * @typedef {{
 *   release_id: string,
 *   status: "open",
 *   base_ref: string | null,
 *   tasks: string[],
 *   include_cases: string[],
 *   include_features: string[],
 *   notes: string[],
 * }} OpenPlanDoc
 */

/**
 * Archived `.qa/audits/archive/<release-id>/plan.md` release snapshot record.
 * @typedef {{
 *   release_id: string,
 *   status: "archived",
 *   closed_at: string,
 *   head_sha: string | null,
 *   base_ref: string | null,
 *   base_commit: string | null,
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
 * Validated `--proof <file>` payload pinned to a commit SHA.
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
export const RISK_TIERS = Object.freeze(["P0", "P1"]);

/** @type {readonly Disposition[]} */
export const DISPOSITIONS = Object.freeze([
  "manual_required",
  "automated_conditional",
  "verified_skip",
]);

/** @type {readonly Priority[]} */
export const PRIORITIES = Object.freeze(["P0", "P1", "P2"]);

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
  "accept_risk_reason_required",
  "archive_exists",
  "archive_immutable",
  "graph_incomplete",
  "base_ref_unavailable",
  "proof_unreadable",
  "proof_invalid",
  "proof_not_pinned",
  "snapshot_refused",
  "qa_missing",
  "schema_v1_unsupported",
  "schema_malformed",
  "schema_newer",
  "not_a_git_repo",
  "unborn_head",
  "invalid_input",
  "path_traversal",
  "path_not_allowed",
  "duplicate_path",
  "write_failed",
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
