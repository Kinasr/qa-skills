// @ts-check
// Pure `/qa-publish` tracker write-gateway contract: `.qa/project.md` capability policy
// (`TRACKER_CAPABILITY_KEYS`, `TrackerCapabilities`, `readTrackerProjectConfig`,
// `hasPublishTracker`), outbound `[qa-skills]` comment marker predicates, and remote action
// payload validation (`validatePublishActionsInput`).
// Pure: no FS or process I/O; imports only `PURE_ALLOWED` + `./*.mjs`.
import { createHash } from "node:crypto";
import { isMap, parseYaml } from "../dialect.mjs";
import { splitFile } from "../markdown.mjs";
import { compareFindingsForDisplay } from "./audit-schema.mjs";
import { AUTOMATION_EXECUTION_STATUSES, CASE_EXECUTION_STATUSES } from "./execution-schema.mjs";
import { byCodeUnit } from "./graph.mjs";
import { isValidFeatureSlug, isValidHardenedId } from "./id-rules.mjs";
import { normalizeText } from "./parse.mjs";
import { toPosix } from "./schema.mjs";

/** @import { ExecutionMode } from "./execution-schema.mjs" */
/** @import { BaselineMode, PlanCounts } from "./plan-schema.mjs" */

/**
 * Schema version of `.qa/tracker/published/<kind>-<id>.json` watermarks.
 * @type {1}
 */
export const PUBLISHED_LEDGER_SCHEMA_VERSION = 1;

/**
 * @typedef {"audit" | "plan" | "execution"} PublishedArtifactKind
 */

/**
 * @typedef {"audit_questions" | "audit_findings" | "plan_summary" | "execution_summary"} PublishedBatchKind
 */

/**
 * One published comment batch watermark entry inside `.qa/tracker/published/<kind>-<id>.json`.
 * @typedef {{
 *   target_key: string,
 *   batch_kind: PublishedBatchKind,
 *   item_ids: string[],
 *   item_digests: Record<string, string>,
 *   content_digest: string,
 *   published_at: string,
 * }} PublishedLedgerEntry
 */

/**
 * Parsed `.qa/tracker/published/<kind>-<id>.json` watermark ledger document.
 * @typedef {{
 *   schema_version: 1,
 *   artifact_kind: PublishedArtifactKind,
 *   artifact_id: string,
 *   entries: PublishedLedgerEntry[],
 * }} PublishedLedgerDoc
 */

/**
 * Input shape accepted by `renderPublishedLedger`.
 * @typedef {{
 *   schema_version?: number,
 *   artifact_kind: PublishedArtifactKind,
 *   artifact_id: string,
 *   entries?: readonly PublishedLedgerEntry[],
 * }} PublishedLedgerInput
 */

/**
 * Result of `parsePublishedLedger`.
 * @typedef {{ ok: true, doc: PublishedLedgerDoc } | { ok: false, refusal: TrackerPublishRefusal }} ParsePublishedLedgerResult
 */

/**
 * Result of `renderPublishedLedger`.
 * @typedef {{ ok: true, doc: PublishedLedgerDoc, text: string } | { ok: false, refusal: TrackerPublishRefusal }} RenderPublishedLedgerResult
 */

/**
 * Audit finding input accepted by `computeAuditItemDigest`, `renderAuditQuestionsComment`,
 * `renderAuditFindingsComment`, and `buildAuditCommentBatch`.
 * @typedef {{
 *   id: string,
 *   prefix?: string,
 *   number?: number,
 *   status: string,
 *   priority?: import("./audit-schema.mjs").FindingPriority | null,
 *   summary: string,
 *   implicates?: readonly string[],
 *   body?: string,
 * }} AuditPublishItemInput
 */

/**
 * Computed audit comment batch with per-item digests, pre-footer `core_body`, `content_digest`,
 * and rendered comment body.
 * @typedef {{
 *   batch_kind: "audit_questions" | "audit_findings",
 *   artifact_id: string,
 *   item_ids: string[],
 *   item_digests: Record<string, string>,
 *   items: AuditPublishItemInput[],
 *   core_body: string,
 *   content_digest: string,
 *   rendered_body: string,
 * }} BuiltAuditCommentBatch
 */

/**
 * Input summary accepted by `buildPlanSummaryBatch` and `renderPlanSummaryComment`, supporting
 * both `OpenPlanDoc` (`tasks`) and `ArchivedPlanDoc` (`shipped_tasks`, `rolled_over_tasks`,
 * nullable `baseline`) with optional synthesized `counts` (`null` for `manifest_only`).
 * @typedef {{
 *   status: "open" | "archived",
 *   baseline: BaselineMode | null,
 *   tasks?: readonly string[],
 *   shipped_tasks?: readonly string[],
 *   rolled_over_tasks?: readonly string[],
 *   include_cases: readonly string[],
 *   include_features: readonly string[],
 *   counts?: PlanCounts | null,
 * }} PlanSummaryInput
 */

/**
 * Aggregated case status counts for `renderExecutionSummaryComment`.
 * @typedef {{
 *   total: number,
 *   passed: number,
 *   failed: number,
 *   blocked: number,
 *   incomplete: number,
 *   skipped: number,
 * }} ExecutionCaseCounts
 */

/**
 * Aggregated automation status counts for `renderExecutionSummaryComment`.
 * @typedef {{
 *   total: number,
 *   passed: number,
 *   failed: number,
 *   skipped: number,
 *   flaky: number,
 *   blocked: number,
 *   incomplete: number,
 * }} ExecutionAutomationCounts
 */

/**
 * Input summary accepted by `buildExecutionSummaryBatch` and `renderExecutionSummaryComment`.
 * Accepts either entry arrays (ignoring `note_key` and local paths) or pre-aggregated counts.
 * @typedef {{
 *   target: string,
 *   mode: ExecutionMode,
 *   commit_sha: string,
 *   plan_id?: string | null,
 *   task_id?: string | null,
 *   dirty: boolean,
 *   cases?: readonly { status: string }[] | Partial<ExecutionCaseCounts>,
 *   automations?: readonly { status: string }[] | Partial<ExecutionAutomationCounts>,
 *   results?: readonly string[],
 *   tested_build?: string,
 * }} ExecutionSummaryInput
 */

/**
 * Computed plan or execution summary comment batch with pre-footer `core_body`,
 * `content_digest`, and rendered comment body.
 * @typedef {{
 *   batch_kind: "plan_summary" | "execution_summary",
 *   artifact_id: string,
 *   item_ids: string[],
 *   item_digests: Record<string, string>,
 *   core_body: string,
 *   content_digest: string,
 *   rendered_body: string,
 * }} BuiltSummaryCommentBatch
 */

/**
 * Flat capability policy keys permitted under `tracker:` in `.qa/project.md`.
 * Excluded from `nonEmptyConfigSlice` so policy flags alone never flip `configured: true`.
 * @type {readonly string[]}
 */
export const TRACKER_CAPABILITY_KEYS = Object.freeze([
  "allow_comments",
  "allow_edits",
  "allow_links",
  "allow_transitions",
  "allow_retire",
  "retire_action",
  "retire_label",
  "allowed_edit_fields",
  "allowed_transitions",
]);

/**
 * @typedef {"label" | "archive" | "close"} RetireActionType
 */

/**
 * Resolved tracker capability policy from `.qa/project.md`.
 * @typedef {{
 *   comments: boolean,
 *   edits: boolean,
 *   links: boolean,
 *   transitions: boolean,
 *   retire: boolean,
 *   retire_action: RetireActionType,
 *   retire_label: string | null,
 *   allowed_edit_fields: string[] | null,
 *   allowed_transitions: string[] | null,
 * }} TrackerCapabilities
 */

/**
 * Structured refusal returned by tracker publish schema or policy validation.
 * @typedef {{ code: string, hint: string, [fact: string]: unknown }} TrackerPublishRefusal
 */

/**
 * Parsed `tracker` and `bug_publish` slices plus capability policy from `.qa/project.md`.
 * @typedef {{
 *   configured: boolean,
 *   tracker: Record<string, unknown> | null,
 *   bug_publish: Record<string, unknown> | null,
 *   capabilities: TrackerCapabilities | null,
 *   policy_refusal: TrackerPublishRefusal | null,
 * }} TrackerProjectConfig
 */

/**
 * @typedef {"comment" | "edit" | "link" | "transition" | "retire"} PublishActionType
 */

/**
 * @typedef {"outward" | "inward"} PublishLinkDirection
 */

/**
 * @typedef {string | number | boolean | string[] | null} EditFieldValue
 */

/**
 * @typedef {{
 *   field: string,
 *   before: EditFieldValue,
 *   after: EditFieldValue,
 * }} ValidatedEditField
 */

/**
 * @typedef {{
 *   type: "comment",
 *   target_key: string,
 *   body: string,
 *   remote_revision: string | null,
 * }} ValidatedCommentAction
 */

/**
 * @typedef {{
 *   type: "edit",
 *   target_key: string,
 *   fields: ValidatedEditField[],
 *   remote_revision: string | null,
 * }} ValidatedEditAction
 */

/**
 * @typedef {{
 *   type: "link",
 *   target_key: string,
 *   link_type: string,
 *   direction: PublishLinkDirection,
 *   target_to: string,
 *   remote_revision: string | null,
 * }} ValidatedLinkAction
 */

/**
 * @typedef {{
 *   type: "transition",
 *   target_key: string,
 *   to_status: string,
 *   from_status: string | null,
 *   remote_revision: string | null,
 * }} ValidatedTransitionAction
 */

/**
 * @typedef {{
 *   type: "retire",
 *   target_key: string,
 *   feature: string,
 *   retire_action: RetireActionType,
 *   retire_label: string | null,
 *   remote_revision: string | null,
 * }} ValidatedRetireAction
 */

/**
 * @typedef {ValidatedCommentAction
 *   | ValidatedEditAction
 *   | ValidatedLinkAction
 *   | ValidatedTransitionAction
 *   | ValidatedRetireAction} ValidatedPublishAction
 */

/**
 * Supported remote write action types for `/qa-publish`.
 * @type {readonly PublishActionType[]}
 */
export const PUBLISH_ACTION_TYPES = Object.freeze(["comment", "edit", "link", "transition", "retire"]);

/**
 * Permanently forbidden remote action types.
 * @type {readonly string[]}
 */
export const FORBIDDEN_PUBLISH_ACTIONS = Object.freeze(["delete"]);

/**
 * Normalized field names (`normalizeFieldName`) permanently blocked from `edit` actions.
 * @type {ReadonlySet<string>}
 */
export const DESTRUCTIVE_EDIT_FIELDS = new Set(["id", "key", "project", "issuetype", "type", "deleted"]);

/**
 * Normalized field names (`normalizeFieldName`) blocked from `edit` actions and routed to `transition`.
 * @type {ReadonlySet<string>}
 */
export const WORKFLOW_EDIT_FIELDS = new Set(["status", "state", "resolution"]);

/**
 * Checks whether a normalized edit field name (`normalizeFieldName`) represents a destructive
 * identity, container, type, or soft-delete field (including common tracker aliases such as
 * `projectId`, `teamId`, `issueTypeId`, `archived`, and `trashed`).
 * @param {string} norm
 * @returns {boolean}
 */
export function isDestructiveEditField(norm) {
  return (
    DESTRUCTIVE_EDIT_FIELDS.has(norm) ||
    /^(?:project|issuetype|team)(?:id|key|name)?$/.test(norm) ||
    /^(?:is)?(?:archiv|trash|delet)(?:ed|e|ing)?$/.test(norm)
  );
}

/**
 * Checks whether a normalized edit field name (`normalizeFieldName`) represents a workflow
 * transition field (including common tracker aliases such as `statusId`, `stateId`,
 * `state_reason`, `workflowState`).
 * @param {string} norm
 * @returns {boolean}
 */
export function isWorkflowEditField(norm) {
  return (
    WORKFLOW_EDIT_FIELDS.has(norm) ||
    /^(?:status|state|resolution|workflowstate)(?:id|name|key|reason|category)?$/.test(norm)
  );
}

/**
 * Supported issue link directions relative to `target_key`.
 * @type {readonly PublishLinkDirection[]}
 */
export const LINK_DIRECTIONS = Object.freeze(["outward", "inward"]);

/**
 * Allowed remote Test Case retirement modes.
 * @type {readonly RetireActionType[]}
 */
export const RETIRE_ACTIONS = Object.freeze(["label", "archive", "close"]);

/**
 * Header pattern matching `/qa-publish` outbound QA artifact comments (tolerating Markdown backslash escapes).
 * @type {RegExp}
 */
export const QA_SKILLS_COMMENT_HEADER_RE =
  /^\s*\\?\[qa-skills\\?\]\s+(?:Parked questions|Audit findings|Release plan summary|Verification summary):/;

/**
 * Trailing provenance footer pattern for `/qa-publish` outbound QA artifact comments.
 * @type {RegExp}
 */
export const QA_SKILLS_COMMENT_FOOTER_RE =
  /\\?\[qa-skills:(audit|plan|execution):([A-Za-z0-9._-]+):(questions|findings|summary):([0-9a-f]{8})\\?\]\s*$/;

const TRACKER_CAPABILITY_KEY_SET = new Set(TRACKER_CAPABILITY_KEYS);
const CONTROL_CHARS = /[\u0000-\u001f\u007f\u2028\u2029]/;
const SHA256_HEX = /^[0-9a-f]{64}$/i;
const PUBLISHED_ARTIFACT_KINDS = Object.freeze(["audit", "plan", "execution"]);
/** @type {Readonly<Record<PublishedBatchKind, PublishedArtifactKind>>} */
const BATCH_KIND_ARTIFACT = Object.freeze({
  audit_questions: "audit",
  audit_findings: "audit",
  plan_summary: "plan",
  execution_summary: "execution",
});
const LEDGER_TOP_KEYS = Object.freeze(["schema_version", "artifact_kind", "artifact_id", "entries"]);
const LEDGER_ENTRY_KEYS = Object.freeze([
  "target_key",
  "batch_kind",
  "item_ids",
  "item_digests",
  "content_digest",
  "published_at",
]);

/**
 * Checks whether a value is a plain non-array object.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Checks whether a value is a non-empty single-line string without control characters.
 * @param {unknown} value
 * @returns {value is string}
 */
function isNonEmptySingleLine(value) {
  return typeof value === "string" && value.trim().length > 0 && !CONTROL_CHARS.test(value);
}

/**
 * @param {string} code
 * @param {string} hint
 * @param {Record<string, unknown>} [extra]
 * @returns {{ ok: false, refusal: TrackerPublishRefusal }}
 */
function fail(code, hint, extra = {}) {
  return { ok: false, refusal: { code, ...extra, hint } };
}

/**
 * Normalizes an issue field name case- and separator-insensitively (`trim`, lowercase, strip
 * whitespace, `_`, and `-`).
 * @param {string} name
 * @returns {string}
 */
export function normalizeFieldName(name) {
  return name.trim().toLowerCase().replace(/[\s_-]+/g, "");
}

/**
 * Whether `body` is a `/qa-publish` outbound QA artifact comment carrying both a recognized
 * `[qa-skills]` header and trailing provenance footer.
 * @param {unknown} body
 * @returns {boolean}
 */
export function isQaSkillsOutboundComment(body) {
  if (typeof body !== "string") return false;
  return QA_SKILLS_COMMENT_HEADER_RE.test(body) && QA_SKILLS_COMMENT_FOOTER_RE.test(body);
}

/**
 * Extracts `{ kind, id }` from a `.qa/`-relative `tracker/published/<kind>-<id>.json` path,
 * or returns `null` when the path does not match.
 * @param {string} relPath
 * @returns {{ kind: PublishedArtifactKind, id: string } | null}
 */
export function publishedLedgerPartsFromPath(relPath) {
  if (typeof relPath !== "string") return null;
  const match = toPosix(relPath).match(/^tracker\/published\/(audit|plan|execution)-([^/]+)\.json$/);
  if (!match) return null;
  const kind = /** @type {PublishedArtifactKind} */ (match[1]);
  const id = match[2];
  return isValidHardenedId(id) ? { kind, id } : null;
}

/**
 * Whether `relPath` (relative to `.qa/`) is a valid sharded published-artifact watermark path
 * `tracker/published/<kind>-<id>.json`. Always outside `inGraph()`.
 * @param {string} relPath
 * @returns {boolean}
 */
export function isPublishedLedgerPath(relPath) {
  return publishedLedgerPartsFromPath(relPath) !== null;
}

/**
 * Normalizes and sorts a `PublishedLedgerEntry` copy.
 * @param {PublishedLedgerEntry} entry
 * @returns {PublishedLedgerEntry}
 */
function cloneCanonicalLedgerEntry(entry) {
  /** @type {Record<string, string>} */
  const itemDigests = {};
  for (const id of Object.keys(entry.item_digests).sort(byCodeUnit)) {
    itemDigests[id] = entry.item_digests[id].toLowerCase();
  }
  return {
    target_key: entry.target_key.trim(),
    batch_kind: entry.batch_kind,
    item_ids: [...new Set(entry.item_ids.map((id) => id.trim()))].sort(byCodeUnit),
    item_digests: itemDigests,
    content_digest: entry.content_digest.toLowerCase(),
    published_at: entry.published_at.trim(),
  };
}

/**
 * Deduplicates and canonically sorts `PublishedLedgerEntry` items by
 * `(target_key, batch_kind, content_digest)`, letting later entries in `newEntries` update
 * `published_at` for an identical batch key without dropping prior entries.
 * @param {readonly PublishedLedgerEntry[]} existingEntries
 * @param {readonly PublishedLedgerEntry[]} newEntries
 * @returns {PublishedLedgerEntry[]}
 */
export function mergePublishedLedgerEntries(existingEntries, newEntries) {
  /** @type {Map<string, PublishedLedgerEntry>} */
  const byKey = new Map();
  for (const entry of existingEntries) {
    const normalized = cloneCanonicalLedgerEntry(entry);
    byKey.set(`${normalized.target_key}\0${normalized.batch_kind}\0${normalized.content_digest}`, normalized);
  }
  for (const entry of newEntries) {
    const normalized = cloneCanonicalLedgerEntry(entry);
    byKey.set(`${normalized.target_key}\0${normalized.batch_kind}\0${normalized.content_digest}`, normalized);
  }
  return [...byKey.values()].sort(
    (a, b) =>
      byCodeUnit(a.target_key, b.target_key) ||
      byCodeUnit(a.batch_kind, b.batch_kind) ||
      byCodeUnit(a.content_digest, b.content_digest),
  );
}

/**
 * Validates one raw entry inside `PublishedLedgerDoc.entries`.
 * @param {unknown} raw
 * @param {number} index
 * @param {PublishedArtifactKind} artifactKind
 * @returns {{ ok: true, entry: PublishedLedgerEntry } | { ok: false, refusal: TrackerPublishRefusal }}
 */
function validateLedgerEntry(raw, index, artifactKind) {
  if (!isPlainObject(raw)) {
    return fail("tracker_invalid", `Published ledger \`entries[${index}]\` must be an object.`, {
      field: `entries[${index}]`,
    });
  }
  for (const key of Object.keys(raw)) {
    if (!LEDGER_ENTRY_KEYS.includes(key)) {
      return fail("tracker_invalid", `Unexpected key \`${key}\` in \`entries[${index}]\`.`, {
        field: `entries[${index}].${key}`,
      });
    }
  }
  if (!isNonEmptySingleLine(raw.target_key)) {
    return fail("tracker_invalid", `\`entries[${index}].target_key\` must be a non-empty single-line string.`, {
      field: `entries[${index}].target_key`,
    });
  }
  if (typeof raw.batch_kind !== "string" || !Object.hasOwn(BATCH_KIND_ARTIFACT, raw.batch_kind)) {
    return fail("tracker_invalid", `Invalid \`entries[${index}].batch_kind\`: \`${String(raw.batch_kind)}\`.`, {
      field: `entries[${index}].batch_kind`,
    });
  }
  const batchKind = /** @type {PublishedBatchKind} */ (raw.batch_kind);
  if (BATCH_KIND_ARTIFACT[batchKind] !== artifactKind) {
    return fail(
      "tracker_invalid",
      `\`entries[${index}].batch_kind\` (\`${batchKind}\`) does not match \`artifact_kind\` (\`${artifactKind}\`).`,
      { field: `entries[${index}].batch_kind` },
    );
  }
  if (!Array.isArray(raw.item_ids)) {
    return fail("tracker_invalid", `\`entries[${index}].item_ids\` must be an array of strings.`, {
      field: `entries[${index}].item_ids`,
    });
  }
  /** @type {Set<string>} */
  const idSet = new Set();
  for (let j = 0; j < raw.item_ids.length; j++) {
    const id = raw.item_ids[j];
    if (!isNonEmptySingleLine(id)) {
      return fail("tracker_invalid", `\`entries[${index}].item_ids[${j}]\` must be a non-empty single-line string.`, {
        field: `entries[${index}].item_ids[${j}]`,
      });
    }
    idSet.add(id.trim());
  }
  if (!isPlainObject(raw.item_digests)) {
    return fail("tracker_invalid", `\`entries[${index}].item_digests\` must be an object of SHA-256 digests.`, {
      field: `entries[${index}].item_digests`,
    });
  }
  /** @type {Record<string, string>} */
  const itemDigests = {};
  for (const key of Object.keys(raw.item_digests).sort(byCodeUnit)) {
    if (!isNonEmptySingleLine(key)) {
      return fail("tracker_invalid", `\`entries[${index}].item_digests\` contains an invalid item ID key.`, {
        field: `entries[${index}].item_digests`,
      });
    }
    const val = raw.item_digests[key];
    if (typeof val !== "string" || !SHA256_HEX.test(val)) {
      return fail(
        "tracker_invalid",
        `\`entries[${index}].item_digests.${key}\` must be a 64-character SHA-256 hex digest.`,
        { field: `entries[${index}].item_digests.${key}` },
      );
    }
    itemDigests[key.trim()] = val.toLowerCase();
  }
  if (typeof raw.content_digest !== "string" || !SHA256_HEX.test(raw.content_digest)) {
    return fail(
      "tracker_invalid",
      `\`entries[${index}].content_digest\` must be a 64-character SHA-256 hex digest.`,
      { field: `entries[${index}].content_digest` },
    );
  }
  if (!isNonEmptySingleLine(raw.published_at)) {
    return fail("tracker_invalid", `\`entries[${index}].published_at\` must be a non-empty single-line timestamp.`, {
      field: `entries[${index}].published_at`,
    });
  }
  return {
    ok: true,
    entry: {
      target_key: raw.target_key.trim(),
      batch_kind: batchKind,
      item_ids: [...idSet].sort(byCodeUnit),
      item_digests: itemDigests,
      content_digest: raw.content_digest.toLowerCase(),
      published_at: raw.published_at.trim(),
    },
  };
}

/**
 * Validates and canonicalizes an unknown value into a `PublishedLedgerDoc`.
 * @param {unknown} raw
 * @returns {ParsePublishedLedgerResult}
 */
function validatePublishedLedgerObject(raw) {
  if (!isPlainObject(raw)) {
    return fail("tracker_invalid", "Published ledger must be a JSON object.");
  }
  for (const key of Object.keys(raw)) {
    if (!LEDGER_TOP_KEYS.includes(key)) {
      return fail("tracker_invalid", `Unexpected key \`${key}\` in published ledger.`, { field: key });
    }
  }
  if (raw.schema_version !== PUBLISHED_LEDGER_SCHEMA_VERSION) {
    return fail(
      "tracker_invalid",
      `Published ledger \`schema_version\` must be ${PUBLISHED_LEDGER_SCHEMA_VERSION}.`,
      { field: "schema_version", actual: raw.schema_version },
    );
  }
  if (
    typeof raw.artifact_kind !== "string" ||
    !/** @type {readonly string[]} */ (PUBLISHED_ARTIFACT_KINDS).includes(raw.artifact_kind)
  ) {
    return fail(
      "tracker_invalid",
      `Published ledger \`artifact_kind\` must be one of ${PUBLISHED_ARTIFACT_KINDS.join(", ")}.`,
      { field: "artifact_kind", actual: raw.artifact_kind },
    );
  }
  const artifactKind = /** @type {PublishedArtifactKind} */ (raw.artifact_kind);
  if (!isValidHardenedId(raw.artifact_id)) {
    return fail("tracker_invalid", `Published ledger \`artifact_id\` (\`${String(raw.artifact_id)}\`) is invalid.`, {
      field: "artifact_id",
      artifact_id: raw.artifact_id,
    });
  }
  if (!Array.isArray(raw.entries)) {
    return fail("tracker_invalid", "Published ledger `entries` must be an array.", { field: "entries" });
  }
  /** @type {PublishedLedgerEntry[]} */
  const validatedEntries = [];
  for (let i = 0; i < raw.entries.length; i++) {
    const entryRes = validateLedgerEntry(raw.entries[i], i, artifactKind);
    if (!entryRes.ok) return entryRes;
    validatedEntries.push(entryRes.entry);
  }
  return {
    ok: true,
    doc: {
      schema_version: PUBLISHED_LEDGER_SCHEMA_VERSION,
      artifact_kind: artifactKind,
      artifact_id: raw.artifact_id,
      entries: mergePublishedLedgerEntries([], validatedEntries),
    },
  };
}

/**
 * Parses and validates a `.qa/tracker/published/<kind>-<id>.json` JSON string.
 * @param {string} text
 * @returns {ParsePublishedLedgerResult}
 */
export function parsePublishedLedger(text) {
  if (typeof text !== "string") {
    return fail("tracker_invalid", "Published ledger contents must be a string.");
  }
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(normalizeText(text));
  } catch {
    return fail("tracker_invalid", "Published ledger must contain valid JSON.");
  }
  return validatePublishedLedgerObject(parsed);
}

/**
 * Validates and formats a `.qa/tracker/published/<kind>-<id>.json` document with canonical
 * entry deduplication, sorting, and deterministic 2-space JSON formatting.
 * @param {PublishedLedgerInput} input
 * @returns {RenderPublishedLedgerResult}
 */
export function renderPublishedLedger(input) {
  if (!isPlainObject(input)) {
    return fail("tracker_invalid", "Published ledger input must be an object.");
  }
  const normalizedInput = {
    schema_version: input.schema_version ?? PUBLISHED_LEDGER_SCHEMA_VERSION,
    artifact_kind: input.artifact_kind,
    artifact_id: input.artifact_id,
    entries: input.entries ?? [],
  };
  const checked = validatePublishedLedgerObject(normalizedInput);
  if (!checked.ok) return checked;
  return {
    ok: true,
    doc: checked.doc,
    text: `${JSON.stringify(checked.doc, null, 2)}\n`,
  };
}

/**
 * Computes a deterministic SHA-256 hex digest for an audit finding/question hashing only the fields
 * behind the outbound comment line (`id`, `prefix`, `priority`, `summary`, and sorted
 * `implicates` for non-question findings) and excluding volatile `status` and unrendered `body`.
 * @param {{
 *   id: string,
 *   prefix?: string,
 *   priority?: string | null,
 *   summary: string,
 *   implicates?: readonly string[],
 *   body?: string,
 * }} item
 * @returns {string}
 */
export function computeAuditItemDigest({ id, prefix, priority, summary, implicates }) {
  const inferredPrefix =
    typeof prefix === "string" && prefix.trim() !== ""
      ? prefix.trim()
      : typeof id === "string" && id.includes("-")
        ? id.slice(0, id.indexOf("-")).trim()
        : "";
  const renderedImplicates =
    inferredPrefix !== "Q" && Array.isArray(implicates)
      ? [...new Set(implicates.map((s) => String(s).trim()).filter(Boolean))].sort(byCodeUnit)
      : [];
  const canonicalPayload = {
    id: String(id ?? "").trim(),
    implicates: renderedImplicates,
    prefix: inferredPrefix,
    priority: priority ?? null,
    summary: normalizeText(String(summary ?? "")).trim(),
  };
  return createHash("sha256").update(JSON.stringify(canonicalPayload), "utf8").digest("hex");
}

/**
 * Computes a target-agnostic, pre-footer SHA-256 hex digest over a normalized comment batch.
 * @param {{
 *   batch_kind: PublishedBatchKind,
 *   artifact_id: string,
 *   item_ids: readonly string[],
 *   core_body: string,
 * }} input
 * @returns {string}
 */
export function computeCommentBatchDigest({ batch_kind, artifact_id, item_ids, core_body }) {
  const canonicalPayload = {
    artifact_id: String(artifact_id ?? "").trim(),
    batch_kind,
    core_body: normalizeText(String(core_body ?? "")).trim(),
    item_ids: [...new Set((item_ids ?? []).map((id) => String(id).trim()).filter(Boolean))].sort(byCodeUnit),
  };
  return createHash("sha256").update(JSON.stringify(canonicalPayload), "utf8").digest("hex");
}

/**
 * Infers finding prefix (`C | G | W | Q`) from explicit `prefix` or `id`.
 * @param {{ id: string, prefix?: string }} item
 * @returns {string}
 */
function resolveAuditItemPrefix(item) {
  if (typeof item.prefix === "string" && item.prefix.trim() !== "") return item.prefix.trim();
  const dash = typeof item.id === "string" ? item.id.indexOf("-") : -1;
  return dash > 0 ? item.id.slice(0, dash).trim() : "";
}

/**
 * Labels a comment line's Finding Priority so it cannot be read as the ticket's or a Test Case's;
 * empty when unprioritized. Item digests hash the `priority` field, not this text, so rewording it
 * leaves recorded posts recognized.
 * @param {AuditPublishItemInput["priority"]} priority
 * @returns {string}
 */
function formatFindingPriority(priority) {
  return priority ? ` (Finding Priority ${priority})` : "";
}

/**
 * Formats one question line (`- **Q-01** (Finding Priority P1) \`[open]\`: <summary>`).
 * @param {AuditPublishItemInput} item
 * @returns {string}
 */
function formatQuestionLine(item) {
  const summary = normalizeText(item.summary).trim();
  return `- **${item.id}**${formatFindingPriority(item.priority)} \`[${item.status}]\`: ${summary}`;
}

/**
 * Formats one finding line
 * (`- **C-01** (Finding Priority P0) \`[open]\`: <summary> (Implicates: \`rule_aaaaaaaa\`)`).
 * @param {AuditPublishItemInput} item
 * @returns {string}
 */
function formatFindingLine(item) {
  const summary = normalizeText(item.summary).trim();
  const implicates = Array.isArray(item.implicates)
    ? [...new Set(item.implicates.map((s) => s.trim()).filter(Boolean))].sort(byCodeUnit)
    : [];
  const implicateSuffix =
    implicates.length > 0 ? ` (Implicates: ${implicates.map((t) => `\`${t}\``).join(", ")})` : "";
  return `- **${item.id}**${formatFindingPriority(item.priority)} \`[${item.status}]\`: ${summary}${implicateSuffix}`;
}

/**
 * Builds an audit comment batch (`audit_questions` or `audit_findings`) with sorted items,
 * per-item digests, pre-footer `core_body`, `content_digest`, and full `rendered_body`, or
 * returns `null` when zero eligible items remain.
 * @param {{
 *   task_id: string,
 *   batch_kind: "audit_questions" | "audit_findings",
 *   items: readonly AuditPublishItemInput[],
 * }} input
 * @returns {BuiltAuditCommentBatch | null}
 */
export function buildAuditCommentBatch({ task_id, batch_kind, items }) {
  const taskId = String(task_id ?? "").trim();
  const isQuestions = batch_kind === "audit_questions";
  const eligible = items.filter((item) => {
    const prefix = resolveAuditItemPrefix(item);
    if (isQuestions) {
      return prefix === "Q" && (item.status === "open" || item.status === "deferred");
    }
    return (prefix === "C" || prefix === "G" || prefix === "W") && item.status === "open";
  });
  if (eligible.length === 0) return null;

  const sorted = [...eligible].sort((a, b) =>
    compareFindingsForDisplay(
      {
        id: a.id,
        prefix: resolveAuditItemPrefix(a),
        ...(a.number !== undefined && { number: a.number }),
        priority: a.priority ?? null,
        status: a.status,
      },
      {
        id: b.id,
        prefix: resolveAuditItemPrefix(b),
        ...(b.number !== undefined && { number: b.number }),
        priority: b.priority ?? null,
        status: b.status,
      },
    ),
  );

  const itemIds = sorted.map((it) => it.id).sort(byCodeUnit);
  /** @type {Record<string, string>} */
  const itemDigests = {};
  for (const id of itemIds) {
    const item = /** @type {AuditPublishItemInput} */ (sorted.find((it) => it.id === id));
    itemDigests[id] = computeAuditItemDigest({
      id: item.id,
      prefix: resolveAuditItemPrefix(item),
      priority: item.priority ?? null,
      summary: item.summary,
      implicates: item.implicates,
      body: item.body,
    });
  }

  const header = isQuestions
    ? `[qa-skills] Parked questions: (${taskId})`
    : `[qa-skills] Audit findings: (${taskId})`;
  const lines = sorted.map(isQuestions ? formatQuestionLine : formatFindingLine);
  const coreBody = [header, "", ...lines].join("\n");
  const contentDigest = computeCommentBatchDigest({
    batch_kind,
    artifact_id: taskId,
    item_ids: itemIds,
    core_body: coreBody,
  });
  const subkind = isQuestions ? "questions" : "findings";
  const footer = `[qa-skills:audit:${taskId}:${subkind}:${contentDigest.slice(0, 8)}]`;

  return {
    batch_kind,
    artifact_id: taskId,
    item_ids: itemIds,
    item_digests: itemDigests,
    items: sorted,
    core_body: coreBody,
    content_digest: contentDigest,
    rendered_body: `${coreBody}\n\n${footer}`,
  };
}

/**
 * Renders the `[qa-skills] Parked questions: (<TASK-ID>)` outbound comment for `open | deferred`
 * `Q-xx` items sorted via `compareFindingsForDisplay`, or `null` when empty.
 * @param {{ task_id: string, items: readonly AuditPublishItemInput[] }} input
 * @returns {string | null}
 */
export function renderAuditQuestionsComment({ task_id, items }) {
  return buildAuditCommentBatch({ task_id, batch_kind: "audit_questions", items })?.rendered_body ?? null;
}

/**
 * Renders the `[qa-skills] Audit findings: (<TASK-ID>)` outbound comment for `open`
 * `C/G/W-xx` items sorted via `compareFindingsForDisplay`, or `null` when empty.
 * @param {{ task_id: string, items: readonly AuditPublishItemInput[] }} input
 * @returns {string | null}
 */
export function renderAuditFindingsComment({ task_id, items }) {
  return buildAuditCommentBatch({ task_id, batch_kind: "audit_findings", items })?.rendered_body ?? null;
}

/**
 * Formats a sorted list of identifiers or `"none"` when empty.
 * @param {readonly string[] | undefined} list
 * @returns {string}
 */
function formatSummaryList(list) {
  const sorted = [...new Set((list ?? []).map((s) => String(s).trim()).filter(Boolean))].sort(byCodeUnit);
  return sorted.length > 0 ? sorted.join(", ") : "none";
}

/**
 * Builds a release plan summary comment batch (`plan_summary`) for either an open or archived
 * release plan, including `Counts`, `Risk Tiers`, and `Priorities` lines when `counts !== null`.
 * @param {{ release_id: string, plan_summary: PlanSummaryInput }} input
 * @returns {BuiltSummaryCommentBatch}
 */
export function buildPlanSummaryBatch({ release_id, plan_summary }) {
  const releaseId = String(release_id ?? "").trim();
  const status = plan_summary.status === "archived" ? "archived" : "open";
  const baselineText = plan_summary.baseline ?? "none (legacy)";
  const lines = [`- Status: ${status}`, `- Baseline: ${baselineText}`];

  if (status === "archived") {
    lines.push(`- Shipped Tasks: ${formatSummaryList(plan_summary.shipped_tasks)}`);
    lines.push(`- Rolled-Over Tasks: ${formatSummaryList(plan_summary.rolled_over_tasks)}`);
  } else {
    lines.push(`- Tasks: ${formatSummaryList(plan_summary.tasks)}`);
  }
  lines.push(`- Include Cases: ${formatSummaryList(plan_summary.include_cases)}`);
  lines.push(`- Include Features: ${formatSummaryList(plan_summary.include_features)}`);

  const counts = plan_summary.counts ?? null;
  if (counts !== null) {
    lines.push(
      `- Counts: total=${counts.total}, manual_required=${counts.by_disposition.manual_required}, automated_conditional=${counts.by_disposition.automated_conditional}, verified_skip=${counts.by_disposition.verified_skip}, unautomated_baseline_p0=${counts.unautomated_baseline_p0}`,
    );
    lines.push(
      `- Risk Tiers: high=${counts.by_risk_tier.high}, medium=${counts.by_risk_tier.medium}, baseline=${counts.by_risk_tier.baseline}`,
    );
    lines.push(
      `- Priorities: P0=${counts.by_priority.P0}, P1=${counts.by_priority.P1}, P2=${counts.by_priority.P2}, P3=${counts.by_priority.P3}, unclassified=${counts.by_priority.unclassified}`,
    );
  }

  const coreBody = [`[qa-skills] Release plan summary: (${releaseId})`, "", ...lines].join("\n");
  const contentDigest = computeCommentBatchDigest({
    batch_kind: "plan_summary",
    artifact_id: releaseId,
    item_ids: [],
    core_body: coreBody,
  });
  const footer = `[qa-skills:plan:${releaseId}:summary:${contentDigest.slice(0, 8)}]`;

  return {
    batch_kind: "plan_summary",
    artifact_id: releaseId,
    item_ids: [],
    item_digests: {},
    core_body: coreBody,
    content_digest: contentDigest,
    rendered_body: `${coreBody}\n\n${footer}`,
  };
}

/**
 * Renders the `[qa-skills] Release plan summary: (<release-id>)` outbound comment for an open or
 * archived release plan with trailing `[qa-skills:plan:<release-id>:summary:<digest8>]` footer.
 * @param {{ release_id: string, plan_summary: PlanSummaryInput }} input
 * @returns {string}
 */
export function renderPlanSummaryComment({ release_id, plan_summary }) {
  return buildPlanSummaryBatch({ release_id, plan_summary }).rendered_body;
}

/**
 * Tallies execution status counts across either raw entry arrays or pre-aggregated count maps.
 * @param {readonly { status: string }[] | Record<string, unknown> | undefined} source
 * @param {readonly string[]} statuses
 * @returns {Record<string, number>}
 */
function tallyExecutionStatuses(source, statuses) {
  /** @type {Record<string, number>} */
  const counts = { total: 0 };
  for (const st of statuses) counts[st] = 0;

  if (Array.isArray(source)) {
    counts.total = source.length;
    for (const entry of source) {
      if (entry && typeof entry.status === "string" && Object.hasOwn(counts, entry.status)) {
        counts[entry.status]++;
      }
    }
    return counts;
  }

  if (isPlainObject(source)) {
    let sum = 0;
    for (const st of statuses) {
      const val = source[st];
      const n = typeof val === "number" && Number.isInteger(val) && val >= 0 ? val : 0;
      counts[st] = n;
      sum += n;
    }
    counts.total = typeof source.total === "number" && Number.isInteger(source.total) && source.total >= 0 ? source.total : sum;
  }
  return counts;
}

/**
 * Builds an execution verification summary comment batch (`execution_summary`) while omitting
 * sensitive `note_key` values and local paths.
 * @param {{ run_id: string, exec_summary: ExecutionSummaryInput }} input
 * @returns {BuiltSummaryCommentBatch}
 */
export function buildExecutionSummaryBatch({ run_id, exec_summary }) {
  const runId = String(run_id ?? "").trim();
  const target = normalizeText(String(exec_summary.target ?? "")).replace(/[\r\n]+/g, " ").trim();
  const mode = normalizeText(String(exec_summary.mode ?? "")).replace(/[\r\n]+/g, " ").trim();
  const commitSha = normalizeText(String(exec_summary.commit_sha ?? "")).replace(/[\r\n]+/g, " ").trim();
  const planId = exec_summary.plan_id ?? null;
  const taskId = exec_summary.task_id ?? null;
  const dirty = Boolean(exec_summary.dirty);

  const caseCounts = tallyExecutionStatuses(exec_summary.cases, CASE_EXECUTION_STATUSES);
  const autoCounts = tallyExecutionStatuses(exec_summary.automations, AUTOMATION_EXECUTION_STATUSES);

  // On another Target instance the pinned commit is not the build that was tested, so it says whose it is.
  const tested = exec_summary.tested_build === undefined ? null : normalizeText(exec_summary.tested_build).replace(/[\r\n]+/g, " ").trim();

  const lines = [
    `- Target: ${target}`,
    `- Mode: ${mode}`,
    ...(tested === null ? [] : [`- Build: ${tested}`]),
    `- ${tested === null ? "Commit" : "Commit of the tests"}: ${commitSha}`,
    `- Plan: ${planId ?? "none"}`,
    `- Task: ${taskId ?? "none"}`,
    `- ${tested === null ? "Tree Dirty" : "Tree of the tests Dirty"}: ${dirty ? "true" : "false"}`,
    `- Cases: total=${caseCounts.total}, passed=${caseCounts.passed}, failed=${caseCounts.failed}, blocked=${caseCounts.blocked}, incomplete=${caseCounts.incomplete}, skipped=${caseCounts.skipped}`,
    `- Automations: total=${autoCounts.total}, passed=${autoCounts.passed}, failed=${autoCounts.failed}, skipped=${autoCounts.skipped}, flaky=${autoCounts.flaky}, blocked=${autoCounts.blocked}${autoCounts.incomplete > 0 ? `, incomplete=${autoCounts.incomplete}` : ""}`,
    ...(exec_summary.results ?? []).map((line) => `- Result: ${normalizeText(line).replace(/[\r\n]+/g, " ").trim()}`),
  ];

  const coreBody = [`[qa-skills] Verification summary: (${runId})`, "", ...lines].join("\n");
  const contentDigest = computeCommentBatchDigest({
    batch_kind: "execution_summary",
    artifact_id: runId,
    item_ids: [],
    core_body: coreBody,
  });
  const footer = `[qa-skills:execution:${runId}:summary:${contentDigest.slice(0, 8)}]`;

  return {
    batch_kind: "execution_summary",
    artifact_id: runId,
    item_ids: [],
    item_digests: {},
    core_body: coreBody,
    content_digest: contentDigest,
    rendered_body: `${coreBody}\n\n${footer}`,
  };
}

/**
 * Renders the `[qa-skills] Verification summary: (<run-id>)` outbound comment with trailing
 * `[qa-skills:execution:<run-id>:summary:<digest8>]` footer, never exposing `note_key` or paths.
 * @param {{ run_id: string, exec_summary: ExecutionSummaryInput }} input
 * @returns {string}
 */
export function renderExecutionSummaryComment({ run_id, exec_summary }) {
  return buildExecutionSummaryBatch({ run_id, exec_summary }).rendered_body;
}

/**
 * Returns default safe `TrackerCapabilities` when external tracker publishing is configured.
 * @returns {TrackerCapabilities}
 */
function defaultTrackerCapabilities() {
  return {
    comments: true,
    edits: false,
    links: false,
    transitions: false,
    retire: false,
    retire_action: "label",
    retire_label: null,
    allowed_edit_fields: null,
    allowed_transitions: null,
  };
}

/**
 * Validates an optional allowlist of non-empty single-line strings (`string[] | null | undefined`).
 * @param {unknown} rawVal
 * @param {string} fieldName
 * @returns {{ ok: true, list: string[] | null } | { ok: false, refusal: TrackerPublishRefusal }}
 */
function parseOptionalStringList(rawVal, fieldName) {
  if (rawVal === undefined || rawVal === null) {
    return { ok: true, list: null };
  }
  if (!Array.isArray(rawVal)) {
    return fail("tracker_policy_invalid", `\`tracker.${fieldName}\` must be a list of strings or \`null\`.`, {
      field: fieldName,
    });
  }
  /** @type {string[]} */
  const out = [];
  for (let i = 0; i < rawVal.length; i++) {
    const item = rawVal[i];
    if (!isNonEmptySingleLine(item)) {
      return fail(
        "tracker_policy_invalid",
        `\`tracker.${fieldName}[${i}]\` must be a non-empty single-line string without control characters.`,
        { field: `${fieldName}[${i}]` },
      );
    }
    out.push(item.trim());
  }
  return { ok: true, list: out };
}

/**
 * Validates and resolves flat capability policy keys under `tracker:` in `.qa/project.md`.
 * Unknown identity/mapping keys (`provider`, `project`, `case_type`, `bug_type`, `suite_key`, etc.)
 * are ignored.
 * @param {unknown} trackerMap
 * @returns {{ ok: true, capabilities: TrackerCapabilities } | { ok: false, refusal: TrackerPublishRefusal }}
 */
export function parseTrackerCapabilities(trackerMap) {
  const defaults = defaultTrackerCapabilities();
  if (trackerMap === undefined || trackerMap === null) {
    return { ok: true, capabilities: defaults };
  }
  if (!isMap(trackerMap)) {
    return fail("tracker_policy_invalid", "`tracker` in `.qa/project.md` must be a flat YAML map.", {
      field: "tracker",
    });
  }

  /** @type {Array<[string, keyof Pick<TrackerCapabilities, "comments" | "edits" | "links" | "transitions" | "retire">]>} */
  const boolPairs = [
    ["allow_comments", "comments"],
    ["allow_edits", "edits"],
    ["allow_links", "links"],
    ["allow_transitions", "transitions"],
    ["allow_retire", "retire"],
  ];

  for (const [yamlKey, capKey] of boolPairs) {
    if (!Object.hasOwn(trackerMap, yamlKey) || trackerMap[yamlKey] === undefined) continue;
    const raw = trackerMap[yamlKey];
    if (typeof raw !== "boolean") {
      return fail("tracker_policy_invalid", `\`tracker.${yamlKey}\` must be a boolean (\`true\` or \`false\`).`, {
        field: yamlKey,
        actual: raw,
      });
    }
    defaults[capKey] = raw;
  }

  if (Object.hasOwn(trackerMap, "retire_action") && trackerMap.retire_action !== undefined) {
    const rawAction = trackerMap.retire_action;
    if (rawAction === "delete") {
      return fail(
        "tracker_policy_invalid",
        "`tracker.retire_action` cannot be `delete`; allowed values are `label`, `archive`, or `close`.",
        { field: "retire_action", actual: rawAction },
      );
    }
    if (typeof rawAction !== "string" || !/** @type {readonly string[]} */ (RETIRE_ACTIONS).includes(rawAction)) {
      return fail(
        "tracker_policy_invalid",
        "`tracker.retire_action` must be one of `label`, `archive`, or `close`.",
        { field: "retire_action", actual: rawAction },
      );
    }
    defaults.retire_action = /** @type {RetireActionType} */ (rawAction);
  }

  if (Object.hasOwn(trackerMap, "retire_label") && trackerMap.retire_label !== undefined) {
    const rawLabel = trackerMap.retire_label;
    if (rawLabel === null) {
      defaults.retire_label = null;
    } else if (!isNonEmptySingleLine(rawLabel)) {
      return fail(
        "tracker_policy_invalid",
        "`tracker.retire_label` must be `null` or a non-empty single-line string without control characters.",
        { field: "retire_label" },
      );
    } else {
      defaults.retire_label = rawLabel.trim();
    }
  }

  if (defaults.retire === true && defaults.retire_action === "label" && defaults.retire_label === null) {
    return fail(
      "tracker_policy_invalid",
      "`tracker.retire_label` is required when `allow_retire: true` and `retire_action` is `label`.",
      { field: "retire_label" },
    );
  }

  const editFieldsRes = parseOptionalStringList(trackerMap.allowed_edit_fields, "allowed_edit_fields");
  if (!editFieldsRes.ok) return editFieldsRes;
  defaults.allowed_edit_fields = editFieldsRes.list;

  const transitionsRes = parseOptionalStringList(trackerMap.allowed_transitions, "allowed_transitions");
  if (!transitionsRes.ok) return transitionsRes;
  defaults.allowed_transitions = transitionsRes.list;

  return { ok: true, capabilities: defaults };
}

/**
 * Checks whether a YAML map carries at least one non-empty string or array setting (excluding
 * `excludedKeys`) and is not explicitly disabled (`enabled: false`).
 * @param {unknown} rawMap
 * @param {ReadonlySet<string> | null} [excludedKeys]
 * @returns {Record<string, unknown> | null}
 */
function nonEmptyConfigSlice(rawMap, excludedKeys = null) {
  if (!isMap(rawMap)) return null;
  if (rawMap.enabled === false) return null;
  const hasValue = Object.entries(rawMap).some(([k, v]) => {
    if (excludedKeys !== null && excludedKeys.has(k)) return false;
    if (typeof v === "string") return v.trim().length > 0;
    if (Array.isArray(v)) return v.length > 0;
    return false;
  });
  return hasValue ? { ...rawMap } : null;
}

/**
 * Parses `tracker` and `bug_publish` configuration slices plus capability policy from
 * `.qa/project.md` raw text.
 * @param {string | null | undefined} projectRawText
 * @returns {TrackerProjectConfig}
 */
export function readTrackerProjectConfig(projectRawText) {
  /** @type {TrackerProjectConfig} */
  const empty = {
    configured: false,
    tracker: null,
    bug_publish: null,
    capabilities: null,
    policy_refusal: null,
  };
  if (typeof projectRawText !== "string" || projectRawText.trim() === "") return empty;

  const doc = splitFile(normalizeText(projectRawText));
  if (!doc.frontmatter) return empty;
  const parsed = parseYaml(doc.frontmatter.text, doc.frontmatter.firstLine);
  if (parsed.errors.length > 0 || !isMap(parsed.data)) return empty;

  const rawTracker = parsed.data.tracker;
  const tracker = nonEmptyConfigSlice(rawTracker, TRACKER_CAPABILITY_KEY_SET);
  const bugPublish = nonEmptyConfigSlice(parsed.data.bug_publish);
  const configured = tracker !== null || bugPublish !== null;

  if (rawTracker !== undefined) {
    const capRes = parseTrackerCapabilities(rawTracker);
    if (!capRes.ok) {
      return {
        configured,
        tracker,
        bug_publish: bugPublish,
        capabilities: null,
        policy_refusal: capRes.refusal,
      };
    }
    return {
      configured,
      tracker,
      bug_publish: bugPublish,
      capabilities: configured ? capRes.capabilities : null,
      policy_refusal: null,
    };
  }

  return {
    configured,
    tracker,
    bug_publish: bugPublish,
    capabilities: configured ? defaultTrackerCapabilities() : null,
    policy_refusal: null,
  };
}

/**
 * Single authoritative predicate answering whether external tracker publishing is configured
 * in `.qa/project.md` (`tracker` or `bug_publish` slice, excluding capability-only keys).
 * @param {string | TrackerProjectConfig | { data?: { tracker?: unknown, bug_publish?: unknown } } | null | undefined} input
 * @returns {boolean}
 */
export function hasPublishTracker(input) {
  if (typeof input === "string" || input === null || input === undefined) {
    return readTrackerProjectConfig(input).configured;
  }
  if (typeof input === "object" && !Array.isArray(input)) {
    if ("configured" in input && typeof input.configured === "boolean") {
      return input.configured;
    }
    if ("data" in input && isPlainObject(input.data)) {
      return (
        nonEmptyConfigSlice(input.data.tracker, TRACKER_CAPABILITY_KEY_SET) !== null ||
        nonEmptyConfigSlice(input.data.bug_publish) !== null
      );
    }
  }
  return false;
}

/**
 * Checks whether a value is a valid `edit` field value (`string | number | boolean | string[] | null`).
 * @param {unknown} value
 * @returns {value is EditFieldValue}
 */
function isValidEditFieldValue(value) {
  if (value === null || typeof value === "boolean") return true;
  if (typeof value === "string") return !value.includes("\0");
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((item) => typeof item === "string" && !item.includes("\0"));
  return false;
}

/**
 * Deeply compares two `EditFieldValue` values to reject no-op edits.
 * @param {EditFieldValue} a
 * @param {EditFieldValue} b
 * @returns {boolean}
 */
function deepEqualFieldValue(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, idx) => v === b[idx]);
  }
  return false;
}

/**
 * Validates optional `remote_revision` on an action (`string | number | null | undefined`).
 * @param {unknown} raw
 * @param {number} actionIndex
 * @returns {{ ok: true, value: string | null } | { ok: false, refusal: TrackerPublishRefusal }}
 */
function parseRemoteRevision(raw, actionIndex) {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return { ok: true, value: String(raw) };
  }
  if (isNonEmptySingleLine(raw)) {
    return { ok: true, value: raw.trim() };
  }
  return fail(
    "publish_invalid_payload",
    "`remote_revision` must be `null` or a non-empty single-line string.",
    { action_index: actionIndex, field: `actions[${actionIndex}].remote_revision` },
  );
}

/**
 * Validates a `publish validate` `{ actions: [...] }` payload against resolved `TrackerCapabilities`.
 * @param {unknown} payload
 * @param {TrackerCapabilities} capabilities
 * @returns {{ ok: true, actions: ValidatedPublishAction[] } | { ok: false, refusal: TrackerPublishRefusal }}
 */
export function validatePublishActionsInput(payload, capabilities) {
  if (!isPlainObject(capabilities)) {
    return fail("tracker_policy_invalid", "Resolved tracker capability policy is required.");
  }
  if (!isPlainObject(payload)) {
    return fail("publish_invalid_payload", "`--input` JSON must be an object `{ actions: [...] }`.");
  }
  for (const key of Object.keys(payload)) {
    if (key !== "actions") {
      return fail("publish_invalid_payload", `Unexpected key \`${key}\` in \`publish validate\` input.`, {
        field: key,
      });
    }
  }
  if (!Array.isArray(payload.actions) || payload.actions.length === 0) {
    return fail("publish_invalid_payload", "`actions` must be a non-empty array of remote write actions.", {
      field: "actions",
    });
  }

  /** @type {ValidatedPublishAction[]} */
  const validated = [];

  for (let i = 0; i < payload.actions.length; i++) {
    const raw = payload.actions[i];
    if (!isPlainObject(raw)) {
      return fail("publish_invalid_payload", `Each entry in \`actions\` must be an object (index ${i}).`, {
        action_index: i,
        field: `actions[${i}]`,
      });
    }
    if (typeof raw.type !== "string" || raw.type.trim() === "") {
      return fail("publish_invalid_payload", `Action at index ${i} must specify a string \`type\`.`, {
        action_index: i,
        field: `actions[${i}].type`,
      });
    }
    const actionType = raw.type.trim();
    if (FORBIDDEN_PUBLISH_ACTIONS.includes(actionType)) {
      return fail(
        "destructive_action_forbidden",
        `Action type \`${actionType}\` is permanently forbidden by the tracker write gateway.`,
        { action_index: i, action_type: actionType },
      );
    }
    if (!/** @type {readonly string[]} */ (PUBLISH_ACTION_TYPES).includes(actionType)) {
      return fail(
        "publish_invalid_payload",
        `Unsupported action type \`${actionType}\`; expected one of ${PUBLISH_ACTION_TYPES.join(", ")}.`,
        { action_index: i, field: `actions[${i}].type`, action_type: actionType },
      );
    }

    if (!isNonEmptySingleLine(raw.target_key)) {
      return fail(
        "publish_invalid_payload",
        `Action at index ${i} requires a non-empty single-line \`target_key\`.`,
        { action_index: i, field: `actions[${i}].target_key` },
      );
    }
    const targetKey = raw.target_key.trim();

    const revRes = parseRemoteRevision(raw.remote_revision, i);
    if (!revRes.ok) return revRes;
    const remoteRevision = revRes.value;

    if (actionType === "comment") {
      if (typeof raw.body !== "string" || raw.body.trim().length === 0 || raw.body.includes("\0")) {
        return fail("publish_invalid_payload", `Comment action at index ${i} requires a non-empty \`body\` string.`, {
          action_index: i,
          field: `actions[${i}].body`,
        });
      }
      if (!capabilities.comments) {
        return fail("capability_disabled", "Tracker `comments` capability is disabled in `.qa/project.md`.", {
          action_index: i,
          capability: "comments",
        });
      }
      validated.push({
        type: "comment",
        target_key: targetKey,
        body: normalizeText(raw.body),
        remote_revision: remoteRevision,
      });
      continue;
    }

    if (actionType === "edit") {
      if (!Array.isArray(raw.fields) || raw.fields.length === 0) {
        return fail("publish_invalid_payload", `Edit action at index ${i} requires a non-empty \`fields\` array.`, {
          action_index: i,
          field: `actions[${i}].fields`,
        });
      }

      /** @type {ValidatedEditField[]} */
      const parsedFields = [];
      /** @type {Set<string>} */
      const seenNormalizedFields = new Set();
      for (let j = 0; j < raw.fields.length; j++) {
        const entry = raw.fields[j];
        if (!isPlainObject(entry)) {
          return fail("publish_invalid_payload", `\`actions[${i}].fields[${j}]\` must be an object.`, {
            action_index: i,
            field: `actions[${i}].fields[${j}]`,
          });
        }
        if (!isNonEmptySingleLine(entry.field)) {
          return fail(
            "publish_invalid_payload",
            `\`actions[${i}].fields[${j}].field\` must be a non-empty single-line string.`,
            { action_index: i, field: `actions[${i}].fields[${j}].field` },
          );
        }
        if (!Object.hasOwn(entry, "before") || entry.before === undefined || !isValidEditFieldValue(entry.before)) {
          return fail(
            "publish_invalid_payload",
            `Edit field \`${entry.field.trim()}\` requires an explicit \`before\` value (\`string | number | boolean | string[] | null\`; use \`null\` when currently unset).`,
            { action_index: i, field: entry.field.trim() },
          );
        }
        if (!Object.hasOwn(entry, "after") || entry.after === undefined || !isValidEditFieldValue(entry.after)) {
          return fail(
            "publish_invalid_payload",
            `Edit field \`${entry.field.trim()}\` requires an explicit \`after\` value (\`string | number | boolean | string[] | null\`).`,
            { action_index: i, field: entry.field.trim() },
          );
        }

        const fieldName = entry.field.trim();
        const norm = normalizeFieldName(fieldName);
        if (isDestructiveEditField(norm)) {
          return fail(
            "destructive_action_forbidden",
            `Field \`${fieldName}\` is permanently forbidden from remote edits.`,
            { action_index: i, field: fieldName },
          );
        }
        if (isWorkflowEditField(norm)) {
          return fail(
            "field_not_allowed",
            `Workflow field \`${fieldName}\` cannot be changed via \`edit\`; use a \`transition\` action instead.`,
            { action_index: i, field: fieldName },
          );
        }
        if (seenNormalizedFields.has(norm)) {
          return fail(
            "publish_invalid_payload",
            `Duplicate field \`${fieldName}\` in \`edit\` action at index ${i}.`,
            { action_index: i, field: fieldName },
          );
        }
        seenNormalizedFields.add(norm);

        parsedFields.push({
          field: fieldName,
          before: Array.isArray(entry.before) ? [...entry.before] : entry.before,
          after: Array.isArray(entry.after) ? [...entry.after] : entry.after,
        });
      }

      if (!capabilities.edits) {
        return fail("capability_disabled", "Tracker `edits` capability is disabled in `.qa/project.md` (`allow_edits: true` required).", {
          action_index: i,
          capability: "edits",
        });
      }

      if (capabilities.allowed_edit_fields !== null) {
        const allowed = new Set(capabilities.allowed_edit_fields.map((f) => normalizeFieldName(f)));
        for (const f of parsedFields) {
          if (!allowed.has(normalizeFieldName(f.field))) {
            return fail(
              "field_not_allowed",
              `Field \`${f.field}\` is not in \`tracker.allowed_edit_fields\`.`,
              { action_index: i, field: f.field, allowed_edit_fields: capabilities.allowed_edit_fields },
            );
          }
        }
      }

      for (const f of parsedFields) {
        if (deepEqualFieldValue(f.before, f.after)) {
          return fail(
            "publish_invalid_payload",
            `Edit field \`${f.field}\` has identical \`before\` and \`after\` values (no-op).`,
            { action_index: i, field: f.field },
          );
        }
      }

      validated.push({
        type: "edit",
        target_key: targetKey,
        fields: parsedFields,
        remote_revision: remoteRevision,
      });
      continue;
    }

    if (actionType === "link") {
      if (!isNonEmptySingleLine(raw.link_type)) {
        return fail("publish_invalid_payload", `Link action at index ${i} requires a non-empty single-line \`link_type\`.`, {
          action_index: i,
          field: `actions[${i}].link_type`,
        });
      }
      if (!isNonEmptySingleLine(raw.target_to)) {
        return fail("publish_invalid_payload", `Link action at index ${i} requires a non-empty single-line \`target_to\`.`, {
          action_index: i,
          field: `actions[${i}].target_to`,
        });
      }
      if (typeof raw.direction !== "string" || !/** @type {readonly string[]} */ (LINK_DIRECTIONS).includes(raw.direction)) {
        return fail(
          "publish_invalid_payload",
          `Link action at index ${i} requires \`direction\` to be \`outward\` or \`inward\`.`,
          { action_index: i, field: `actions[${i}].direction` },
        );
      }
      if (!capabilities.links) {
        return fail("capability_disabled", "Tracker `links` capability is disabled in `.qa/project.md` (`allow_links: true` required).", {
          action_index: i,
          capability: "links",
        });
      }
      validated.push({
        type: "link",
        target_key: targetKey,
        link_type: raw.link_type.trim(),
        direction: /** @type {PublishLinkDirection} */ (raw.direction),
        target_to: raw.target_to.trim(),
        remote_revision: remoteRevision,
      });
      continue;
    }

    if (actionType === "transition") {
      if (!isNonEmptySingleLine(raw.to_status)) {
        return fail("publish_invalid_payload", `Transition action at index ${i} requires a non-empty single-line \`to_status\`.`, {
          action_index: i,
          field: `actions[${i}].to_status`,
        });
      }
      /** @type {string | null} */
      let fromStatus = null;
      if (raw.from_status !== undefined && raw.from_status !== null) {
        if (!isNonEmptySingleLine(raw.from_status)) {
          return fail(
            "publish_invalid_payload",
            `Transition \`from_status\` at index ${i} must be \`null\` or a non-empty single-line string.`,
            { action_index: i, field: `actions[${i}].from_status` },
          );
        }
        fromStatus = raw.from_status.trim();
      }
      if (!capabilities.transitions) {
        return fail(
          "capability_disabled",
          "Tracker `transitions` capability is disabled in `.qa/project.md` (`allow_transitions: true` required).",
          { action_index: i, capability: "transitions" },
        );
      }
      const toStatus = raw.to_status.trim();
      if (capabilities.allowed_transitions !== null) {
        const allowed = new Set(capabilities.allowed_transitions.map((t) => t.trim().toLowerCase()));
        if (!allowed.has(toStatus.toLowerCase())) {
          return fail(
            "transition_not_allowed",
            `Target status \`${toStatus}\` is not in \`tracker.allowed_transitions\`.`,
            { action_index: i, to_status: toStatus, allowed_transitions: capabilities.allowed_transitions },
          );
        }
      }
      if (fromStatus !== null && fromStatus.toLowerCase() === toStatus.toLowerCase()) {
        return fail(
          "publish_invalid_payload",
          `Transition \`from_status\` and \`to_status\` are both \`${toStatus}\` (no-op).`,
          { action_index: i, to_status: toStatus },
        );
      }
      validated.push({
        type: "transition",
        target_key: targetKey,
        to_status: toStatus,
        from_status: fromStatus,
        remote_revision: remoteRevision,
      });
      continue;
    }

    // actionType === "retire"
    if (!isValidFeatureSlug(raw.feature)) {
      return fail("publish_invalid_payload", `Retire action at index ${i} requires a valid \`feature\` slug.`, {
        action_index: i,
        field: `actions[${i}].feature`,
      });
    }
    if (raw.retire_action === "delete") {
      return fail(
        "destructive_action_forbidden",
        "Remote Test Case retirement cannot use `delete`.",
        { action_index: i, field: `actions[${i}].retire_action`, retire_action: "delete" },
      );
    }
    if (typeof raw.retire_action !== "string" || !/** @type {readonly string[]} */ (RETIRE_ACTIONS).includes(raw.retire_action)) {
      return fail(
        "publish_invalid_payload",
        `Retire action at index ${i} requires \`retire_action\` to be \`label\`, \`archive\`, or \`close\`.`,
        { action_index: i, field: `actions[${i}].retire_action` },
      );
    }
    /** @type {string | null} */
    let retireLabel = null;
    if (raw.retire_label !== undefined && raw.retire_label !== null) {
      if (!isNonEmptySingleLine(raw.retire_label)) {
        return fail(
          "publish_invalid_payload",
          `Retire \`retire_label\` at index ${i} must be \`null\` or a non-empty single-line string.`,
          { action_index: i, field: `actions[${i}].retire_label` },
        );
      }
      retireLabel = raw.retire_label.trim();
    }
    if (!capabilities.retire) {
      return fail(
        "capability_disabled",
        "Tracker `retire` capability is disabled in `.qa/project.md` (`allow_retire: true` required).",
        { action_index: i, capability: "retire" },
      );
    }
    if (raw.retire_action !== capabilities.retire_action) {
      return fail(
        "publish_invalid_payload",
        `Retire action \`${raw.retire_action}\` does not match configured \`tracker.retire_action\` (\`${capabilities.retire_action}\`).`,
        {
          action_index: i,
          field: "retire_action",
          expected: capabilities.retire_action,
          actual: raw.retire_action,
        },
      );
    }
    if (capabilities.retire_action === "label" && retireLabel !== capabilities.retire_label) {
      return fail(
        "publish_invalid_payload",
        `Retire label \`${String(retireLabel)}\` does not match configured \`tracker.retire_label\` (\`${String(capabilities.retire_label)}\`).`,
        {
          action_index: i,
          field: "retire_label",
          expected: capabilities.retire_label,
          actual: retireLabel,
        },
      );
    }
    if (capabilities.retire_action !== "label" && retireLabel !== null) {
      return fail(
        "publish_invalid_payload",
        `\`retire_label\` must be \`null\` or omitted when \`retire_action\` is \`${capabilities.retire_action}\`.`,
        { action_index: i, field: "retire_label" },
      );
    }
    validated.push({
      type: "retire",
      target_key: targetKey,
      feature: raw.feature,
      retire_action: /** @type {RetireActionType} */ (raw.retire_action),
      retire_label: retireLabel,
      remote_revision: remoteRevision,
    });
  }

  return { ok: true, actions: validated };
}
