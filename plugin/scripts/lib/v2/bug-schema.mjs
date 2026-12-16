// @ts-check
// Pure v2 `.qa/bugs/<bg_8>.md` data contract (Wave 4 PR 3):
// bug ID grammar (`bg_<8>`), status enum, frontmatter key set, fixed Markdown section headings,
// and `.qa/bugs/<bg_8>.md` path predicates. Pure: no I/O.
import { isValidFeatureSlug } from "./id-rules.mjs";
import { BUG_ID, CASE_ID } from "./keys.mjs";
import { toPosix } from "./schema.mjs";

/**
 * Refusal produced by bug schema, parsing, or engine checks.
 * @typedef {{ code: string, hint: string, [fact: string]: unknown }} BugRefusal
 */

/** @typedef {"draft" | "published"} BugStatus */
/** @typedef {"source" | "qa"} BugCommitRepo */
/** @typedef {"Summary" | "Steps / Context" | "Expected vs. Actual" | "Observed Facts"} BugSection */

/**
 * Parsed `.qa/bugs/<bg_8>.md` document.
 * @typedef {{
 *   id: string,
 *   status: BugStatus,
 *   provenance: string,
 *   case: string | null,
 *   features: string[],
 *   commit_sha: string | null,
 *   commit_repo: BugCommitRepo | null,
 *   source_commits: string[],
 *   tracker_key: string | null,
 *   summary: string,
 *   steps_context: string,
 *   expected_vs_actual: string,
 *   observed_facts: string[],
 * }} BugDoc
 */

/** @type {readonly BugStatus[]} */
export const BUG_STATUSES = Object.freeze(["draft", "published"]);

/** @type {readonly BugCommitRepo[]} */
export const BUG_COMMIT_REPOS = Object.freeze(["source", "qa"]);

/** @type {readonly string[]} */
export const BUG_REQUIRED_KEYS = Object.freeze([
  "id",
  "status",
  "provenance",
  "case",
  "features",
  "commit_sha",
  "tracker_key",
]);

/** @type {readonly string[]} */
export const BUG_NULLABLE_SCALAR_KEYS = Object.freeze(["commit_repo"]);

/** @type {readonly string[]} */
export const BUG_OPTIONAL_LIST_KEYS = Object.freeze(["source_commits"]);

/** @type {readonly string[]} */
export const BUG_FRONTMATTER_KEYS = Object.freeze([
  ...BUG_REQUIRED_KEYS,
  ...BUG_NULLABLE_SCALAR_KEYS,
  ...BUG_OPTIONAL_LIST_KEYS,
]);

/** @type {readonly BugSection[]} */
export const BUG_SECTIONS = Object.freeze([
  "Summary",
  "Steps / Context",
  "Expected vs. Actual",
  "Observed Facts",
]);

/**
 * Whether `id` satisfies the `BUG_ID` (`bg_<8>`) grammar.
 * @param {unknown} id
 * @returns {id is string}
 */
export function isValidBugId(id) {
  return typeof id === "string" && BUG_ID.test(id);
}

/**
 * Whether `status` is a valid bug lifecycle status (`draft | published`).
 * @param {unknown} status
 * @returns {status is BugStatus}
 */
export function isValidBugStatus(status) {
  return typeof status === "string" && /** @type {readonly string[]} */ (BUG_STATUSES).includes(status);
}

/**
 * Whether `caseId` is `null` or matches `tc_<8>`.
 * @param {unknown} caseId
 * @returns {caseId is string | null}
 */
export function isValidBugCaseId(caseId) {
  return caseId === null || (typeof caseId === "string" && CASE_ID.test(caseId));
}

/**
 * Whether `feature` is a valid v2 Feature slug.
 * @param {unknown} feature
 * @returns {feature is string}
 */
export function isValidBugFeature(feature) {
  return isValidFeatureSlug(feature);
}

/**
 * Whether `value` is a valid bug `commit_repo` tag (`"source" | "qa"`).
 * @param {unknown} value
 * @returns {value is BugCommitRepo}
 */
export function isValidBugCommitRepo(value) {
  return typeof value === "string" && /** @type {readonly string[]} */ (BUG_COMMIT_REPOS).includes(value);
}

/**
 * Whether `relPath` (relative to `.qa/`) is a bug file `bugs/<bg_8>.md`.
 * @param {string} relPath
 * @returns {boolean}
 */
export function isBugPath(relPath) {
  const match = toPosix(relPath).match(/^bugs\/([^/]+)\.md$/);
  return match !== null && BUG_ID.test(match[1]);
}
