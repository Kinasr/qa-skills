// @ts-check
// Pure v2 `.qa/executions/<run-id>.md` data contract (Wave 4 PR 3):
// run ID grammar, frontmatter key sets, automation/case execution status enums, path predicates,
// and execution/proof refusal codes. Pure: no I/O.
import { isValidHardenedId } from "./id-rules.mjs";
import { CASE_ID } from "./keys.mjs";
import { toPosix } from "./schema.mjs";

/**
 * Refusal produced by execution schema, parsing, or proof merge checks.
 * @typedef {{ code: string, hint: string, [fact: string]: unknown }} ExecutionRefusal
 */

/** @typedef {"auto" | "browser" | "api"} ExecutionMode */
/** @typedef {"passed" | "failed" | "skipped" | "flaky" | "blocked"} AutomationExecutionStatus */
/** @typedef {"passed" | "failed" | "blocked" | "incomplete" | "skipped"} CaseExecutionStatus */
/** @typedef {"Automations" | "Cases"} ExecutionSection */

/**
 * One automation run recorded under `## Automations` (heading `###` with `@` automation key).
 * @typedef {{
 *   key: string,
 *   status: AutomationExecutionStatus,
 *   finished_at: string,
 *   diagnostics: string[],
 * }} ExecutionAutomationEntry
 */

/**
 * One manual test case result recorded under `## Cases` (`### tc_<8>`).
 * @typedef {{
 *   id: string,
 *   status: CaseExecutionStatus,
 *   finished_at: string,
 *   note_key: string | null,
 *   seen: string | null,
 *   actual: string | null,
 * }} ExecutionCaseEntry
 */

/**
 * Parsed `.qa/executions/<run-id>.md` document.
 * @typedef {{
 *   run_id: string,
 *   commit_sha: string,
 *   finished_at: string,
 *   target: string,
 *   mode: ExecutionMode,
 *   dirty: boolean,
 *   plan_id: string | null,
 *   task_id?: string | null,
 *   local_override?: boolean,
 *   automations: ExecutionAutomationEntry[],
 *   cases: ExecutionCaseEntry[],
 * }} ExecutionDoc
 */

/** @type {RegExp} */
export const FULL_COMMIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

/**
 * Maximum character length enforced on `seen` and `actual` by `execute record`.
 * @type {number}
 */
export const EXECUTION_TEXT_MAX = 2000;

/** @type {readonly ExecutionMode[]} */
export const EXECUTION_MODES = Object.freeze(["auto", "browser", "api"]);

/** @type {readonly AutomationExecutionStatus[]} */
export const AUTOMATION_EXECUTION_STATUSES = Object.freeze([
  "passed",
  "failed",
  "skipped",
  "flaky",
  "blocked",
]);

/** @type {readonly CaseExecutionStatus[]} */
export const CASE_EXECUTION_STATUSES = Object.freeze([
  "passed",
  "failed",
  "blocked",
  "incomplete",
  "skipped",
]);

/** @type {readonly string[]} */
export const REQUIRED_EXECUTION_FRONTMATTER_KEYS = Object.freeze([
  "run_id",
  "commit_sha",
  "finished_at",
  "target",
  "mode",
  "dirty",
]);

/** @type {readonly string[]} */
export const OPTIONAL_EXECUTION_FRONTMATTER_KEYS = Object.freeze([
  "plan_id",
  "task_id",
  "local_override",
]);

/** @type {readonly string[]} */
export const ALL_EXECUTION_FRONTMATTER_KEYS = Object.freeze([
  ...REQUIRED_EXECUTION_FRONTMATTER_KEYS,
  ...OPTIONAL_EXECUTION_FRONTMATTER_KEYS,
]);

/** @type {readonly ExecutionSection[]} */
export const EXECUTION_SECTIONS = Object.freeze(["Automations", "Cases"]);

/** @type {readonly string[]} */
export const EXECUTION_REFUSAL_CODES = Object.freeze([
  "invalid_run_id",
  "execution_invalid_frontmatter",
  "execution_invalid_body",
  "execution_invalid_entry",
  "execution_dirty_tree",
  "proof_commit_mismatch",
  "proof_empty",
  "proof_invalid",
]);

/**
 * Whether `runId` satisfies the hardened `.qa/executions/<run-id>.md` identifier grammar.
 * @param {unknown} runId
 * @returns {runId is string}
 */
export function isValidRunId(runId) {
  return isValidHardenedId(runId);
}

/**
 * Whether `sha` is a full 40- or 64-character hex commit SHA.
 * @param {unknown} sha
 * @returns {sha is string}
 */
export function isFullCommitSha(sha) {
  return typeof sha === "string" && FULL_COMMIT_SHA.test(sha);
}

/**
 * Whether `mode` is a valid execution mode (`auto | browser | api`).
 * @param {unknown} mode
 * @returns {mode is ExecutionMode}
 */
export function isValidExecutionMode(mode) {
  return typeof mode === "string" && /** @type {readonly string[]} */ (EXECUTION_MODES).includes(mode);
}

/**
 * Whether `status` is a valid automation status in `.qa/executions/<run-id>.md`.
 * @param {unknown} status
 * @returns {status is AutomationExecutionStatus}
 */
export function isValidAutomationExecutionStatus(status) {
  return typeof status === "string" && /** @type {readonly string[]} */ (AUTOMATION_EXECUTION_STATUSES).includes(status);
}

/**
 * Whether `status` is a valid case status in `.qa/executions/<run-id>.md`.
 * @param {unknown} status
 * @returns {status is CaseExecutionStatus}
 */
export function isValidCaseExecutionStatus(status) {
  return typeof status === "string" && /** @type {readonly string[]} */ (CASE_EXECUTION_STATUSES).includes(status);
}

/**
 * Whether `caseId` matches `tc_<8>`.
 * @param {unknown} caseId
 * @returns {caseId is string}
 */
export function isValidExecutionCaseId(caseId) {
  return typeof caseId === "string" && CASE_ID.test(caseId);
}

/**
 * Whether `relPath` (relative to `.qa/`) is an immutable execution record `executions/<run-id>.md`.
 * @param {string} relPath
 * @returns {boolean}
 */
export function isExecutionPath(relPath) {
  const match = toPosix(relPath).match(/^executions\/([^/]+)\.md$/);
  return match !== null && isValidRunId(match[1]);
}
