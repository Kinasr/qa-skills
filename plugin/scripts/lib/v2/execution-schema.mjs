// @ts-check
// Pure v2 `.qa/executions/<run-id>.md` data contract (Wave 4 PR 3):
// run ID grammar, frontmatter key sets, automation/case execution status enums, path predicates,
// and execution/proof refusal codes. Pure: no I/O.
import { INSTANCE_FRONTMATTER_KEYS } from "./execution-instance.mjs";
import { isValidHardenedId } from "./id-rules.mjs";
import { CASE_ID } from "./keys.mjs";
import { toPosix } from "./schema.mjs";

/**
 * Refusal produced by execution schema, parsing, or proof merge checks.
 * @typedef {{ code: string, hint: string, [fact: string]: unknown }} ExecutionRefusal
 */

/** @import { ExecutionInstance } from "./execution-instance.mjs" */
/** @typedef {"auto" | "browser" | "api"} ExecutionMode */
/** @typedef {"passed" | "failed" | "skipped" | "flaky" | "blocked" | "incomplete"} AutomationExecutionStatus `incomplete`: it never ran, so it has no result. */
/** @typedef {Exclude<AutomationExecutionStatus, "incomplete">} AutomationResultStatus */
/** @typedef {"passed" | "failed" | "blocked" | "incomplete" | "skipped"} CaseExecutionStatus */
/** @typedef {"Automations" | "Cases"} ExecutionSection */

/**
 * The result of one "Repeat for" row of a case in a Tester run, keyed by the row's name
 * (schema_version 11). A text it doesn't have is `null`, and left out of the file.
 * @typedef {{ name: string, status: CaseExecutionStatus, note_key: string | null, expected: string | null, seen: string | null, actual: string | null }} ExecutionCaseRow
 */

/**
 * One response a Tester mocked in a Case: the endpoint's pattern, the status it answered with, and
 * whether the Case or the Conventions named the endpoint (`mocked-routes.mjs`, ADR-0096).
 * @typedef {{ pattern: string, status: number, named: boolean }} ExecutionMock
 */

/**
 * The result of one row of a parameterised Automation, keyed by the row's name (schema_version 11).
 * @typedef {{ name: string, status: AutomationResultStatus, diagnostics: string[] }} ExecutionAutomationRow
 */

/**
 * One automation run recorded under `## Automations` (heading `###` with `@` automation key).
 * `rows_not_reported` marks a "Repeat for" test that named no rows, so it has this one result.
 * @typedef {{
 *   key: string,
 *   status: AutomationExecutionStatus,
 *   finished_at: string,
 *   diagnostics: string[],
 *   rows?: ExecutionAutomationRow[],
 *   rows_not_reported?: boolean,
 * }} ExecutionAutomationEntry
 */

/**
 * One manual test case result recorded under `## Cases` (`### tc_<8>`). `case_digest` is the digest of
 * the Case's text when the Run was planned (`case-digest.mjs`). `actions` counts the Tester's
 * commands that worked, mocks aside. `expected` is the Expected-result paragraph that did not hold,
 * `seen` what the Tester saw, `actual` why the case is blocked, and `evidence` its facts. `routes`
 * holds the mocks of the whole Case, since nothing says which row one was for, and is empty when there
 * were none. It is absent when what the Tester did can't be read. A record made before ADR-0096 has no
 * `case_digest`, `actions`, `expected`, `evidence` or `routes`: they are absent, never guessed.
 * @typedef {{
 *   id: string,
 *   status: CaseExecutionStatus,
 *   finished_at: string,
 *   case_digest?: string,
 *   actions?: number,
 *   note_key: string | null,
 *   expected?: string | null,
 *   seen: string | null,
 *   actual: string | null,
 *   evidence?: string | null,
 *   routes?: ExecutionMock[],
 *   rows?: ExecutionCaseRow[],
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
 *   instance?: ExecutionInstance,
 *   automations: ExecutionAutomationEntry[],
 *   cases: ExecutionCaseEntry[],
 * }} ExecutionDoc
 */

/** @type {RegExp} */
export const FULL_COMMIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

/**
 * The most characters one text of a Tester's report may have, counted as it is saved.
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
  "incomplete",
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
  ...INSTANCE_FRONTMATTER_KEYS,
]);

/** @type {readonly string[]} */
export const ALL_EXECUTION_FRONTMATTER_KEYS = Object.freeze([
  ...REQUIRED_EXECUTION_FRONTMATTER_KEYS,
  ...OPTIONAL_EXECUTION_FRONTMATTER_KEYS,
]);

/**
 * The fields of a case and of an Automation in a record, and of one of their mocks and rows, as written.
 * @type {readonly string[]}
 */
export const EXECUTION_CASE_KEYS = Object.freeze(["status", "finished_at", "case_digest", "actions", "note_key", "expected", "seen", "actual", "evidence", "routes", "rows"]);
/** @type {readonly string[]} */
export const EXECUTION_MOCK_KEYS = Object.freeze(["pattern", "status", "named"]);
/** @type {readonly string[]} */
export const EXECUTION_CASE_ROW_KEYS = Object.freeze(["name", "status", "note_key", "expected", "seen", "actual"]);
/** @type {readonly string[]} */
export const EXECUTION_AUTOMATION_KEYS = Object.freeze(["status", "finished_at", "diagnostics", "rows", "rows_not_reported"]);
/** @type {readonly string[]} */
export const EXECUTION_AUTOMATION_ROW_KEYS = Object.freeze(["name", "status", "diagnostics"]);

/** @type {readonly ExecutionSection[]} */
export const EXECUTION_SECTIONS = Object.freeze(["Automations", "Cases"]);

/** @type {readonly string[]} */
export const EXECUTION_REFUSAL_CODES = Object.freeze([
  "invalid_run_id",
  "execution_invalid_frontmatter",
  "execution_invalid_body",
  "execution_invalid_entry",
  "execution_dirty_tree",
  "execution_other_instance",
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
 * Whether `status` is a result an Automation can have, so not `incomplete`: a row has one too.
 * @param {unknown} status
 * @returns {status is AutomationResultStatus}
 */
export function isAutomationResultStatus(status) {
  return status !== "incomplete" && isValidAutomationExecutionStatus(status);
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
