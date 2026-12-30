// @ts-check
// Pure `.qa/tracker/<feature>.json` sidecar contract and canonical `published_digest` engine.
// Validates `<feature>` via `isValidFeatureSlug`, sorts keys canonically via `byCodeUnit`, stays
// outside `inGraph()`, and strips block or flow `automates:` lines before SHA-256 hashing.
// Pure: no FS I/O; imports only `PURE_ALLOWED` + `./*.mjs`.
import { createHash } from "node:crypto";
import { byCodeUnit } from "./graph.mjs";
import { isValidFeatureSlug } from "./id-rules.mjs";
import { CASE_ID } from "./keys.mjs";
import { normalizeText } from "./parse.mjs";
import { extractRawCaseBlocks } from "./proof-verify.mjs";
import { stripCaseYamlKeys, toPosix } from "./schema.mjs";

/**
 * Schema version of `.qa/tracker/<feature>.json` sidecars.
 * @type {1}
 */
export const TRACKER_SCHEMA_VERSION = 1;

/**
 * Refusal produced by tracker sidecar validation or serialization.
 * @typedef {{ code: string, hint: string, [fact: string]: unknown }} TrackerSchemaRefusal
 */

/**
 * One Test Case entry inside `.qa/tracker/<feature>.json`.
 * @typedef {{
 *   tracker_key: string,
 *   former_keys: string[],
 *   published_digest: string,
 * }} TrackerCaseEntry
 */

/**
 * Parsed `.qa/tracker/<feature>.json` sidecar document.
 * @typedef {{
 *   schema_version: 1,
 *   feature: string,
 *   suite_key: string | null,
 *   cases: Record<string, TrackerCaseEntry>,
 *   retired_keys: string[],
 *   remote_retired_keys?: string[],
 * }} TrackerSidecarDoc
 */

/**
 * Input shape accepted by `renderTrackerSidecar` and `canonicalizeTrackerSidecar`.
 * @typedef {{
 *   schema_version?: number,
 *   feature: string,
 *   suite_key?: string | null,
 *   cases?: Readonly<Record<string, {
 *     tracker_key: string,
 *     former_keys?: readonly string[],
 *     published_digest: string,
 *   }>>,
 *   retired_keys?: readonly string[],
 *   remote_retired_keys?: readonly string[],
 * }} TrackerSidecarInput
 */

/**
 * Result of `parseTrackerSidecar`.
 * @typedef {{ ok: true, doc: TrackerSidecarDoc } | { ok: false, refusal: TrackerSchemaRefusal }} ParseTrackerSidecarResult
 */

/**
 * Result of `renderTrackerSidecar`.
 * @typedef {{ ok: true, doc: TrackerSidecarDoc, text: string } | { ok: false, refusal: TrackerSchemaRefusal }} RenderTrackerSidecarResult
 */

const SHA256_HEX = /^[0-9a-f]{64}$/i;
const CONTROL_CHARS = /[\u0000-\u001f\u007f\u2028\u2029]/;
const TOP_KEYS = Object.freeze([
  "schema_version",
  "feature",
  "suite_key",
  "cases",
  "retired_keys",
  "remote_retired_keys",
]);
const CASE_ENTRY_KEYS = Object.freeze(["tracker_key", "former_keys", "published_digest"]);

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
 * @returns {{ ok: false, refusal: TrackerSchemaRefusal }}
 */
function fail(code, hint, extra = {}) {
  return { ok: false, refusal: { code, ...extra, hint } };
}

/**
 * Extracts `<feature>` from a `.qa/`-relative `tracker/<feature>.json` path if `<feature>` is a
 * valid feature slug (`isValidFeatureSlug`), or returns `null`.
 * @param {string} relPath
 * @returns {string | null}
 */
export function trackerFeatureFromPath(relPath) {
  if (typeof relPath !== "string") return null;
  const match = toPosix(relPath).match(/^tracker\/([^/]+)\.json$/);
  if (!match) return null;
  return isValidFeatureSlug(match[1]) ? match[1] : null;
}

/**
 * Whether `relPath` (relative to `.qa/`) is a valid sharded tracker sidecar path
 * `tracker/<feature>.json`. Always outside `inGraph()`.
 * @param {string} relPath
 * @returns {boolean}
 */
export function isTrackerPath(relPath) {
  return trackerFeatureFromPath(relPath) !== null;
}

/**
 * Strips any block or flow `automates:` lines from a `### tc_<8>` raw block's YAML fence and
 * collapses resulting consecutive blank lines inside the YAML block. Preserves headings,
 * `verifies`, `requires`, `observed_via`, `priority`, and Case prose verbatim.
 * @param {string} rawBlock
 * @returns {string}
 */
export function stripAutomatesFromRawBlock(rawBlock) {
  return stripCaseYamlKeys(rawBlock, ["automates"]);
}

/**
 * Computes the canonical SHA-256 `published_digest` hex string for a single `### tc_<8>` raw
 * block extracted via `extractRawCaseBlocks`, invariant across `automates:` and `priority:` edits.
 * @param {string} rawBlock
 * @returns {string}
 */
export function computePublishedDigest(rawBlock) {
  const stripped = stripCaseYamlKeys(rawBlock, ["automates", "priority", "automation"]);
  return createHash("sha256").update(stripped, "utf8").digest("hex");
}

/**
 * Extracts `{ feature, digest, rawBlock }` for every `### tc_<8>` block in a scenario file
 * (`features/<feature>/<scenario>.md`).
 * @param {string} relPath
 * @param {string} text
 * @returns {Map<string, { feature: string, digest: string, rawBlock: string }>}
 */
export function extractCasePublishedDigests(relPath, text) {
  const blocks = extractRawCaseBlocks(relPath, text);
  /** @type {Map<string, { feature: string, digest: string, rawBlock: string }>} */
  const out = new Map();
  for (const [id, block] of blocks) {
    out.set(id, {
      feature: block.feature,
      digest: computePublishedDigest(block.rawBlock),
      rawBlock: block.rawBlock,
    });
  }
  return out;
}

/**
 * Validates and normalizes an array of non-empty single-line tracker keys, deduplicated and sorted
 * via `byCodeUnit`.
 * @param {unknown} raw
 * @param {string} field
 * @returns {{ ok: true, keys: string[] } | { ok: false, refusal: TrackerSchemaRefusal }}
 */
function normalizeKeyArray(raw, field) {
  if (!Array.isArray(raw)) {
    return fail("tracker_invalid", `Tracker \`${field}\` must be an array of strings.`, { field });
  }
  /** @type {Set<string>} */
  const set = new Set();
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!isNonEmptySingleLine(item)) {
      return fail("tracker_invalid", `Tracker \`${field}[${i}]\` must be a non-empty single-line string.`, {
        field: `${field}[${i}]`,
      });
    }
    set.add(item.trim());
  }
  return { ok: true, keys: [...set].sort(byCodeUnit) };
}

/**
 * Validates and canonicalizes an unknown value into a `TrackerSidecarDoc` with `cases`,
 * `former_keys`, and `retired_keys` sorted canonically via `byCodeUnit`.
 * @param {unknown} raw
 * @returns {ParseTrackerSidecarResult}
 */
export function validateTrackerSidecarObject(raw) {
  if (!isPlainObject(raw)) {
    return fail("tracker_invalid", "Tracker sidecar must be a JSON object.");
  }
  for (const key of Object.keys(raw)) {
    if (!TOP_KEYS.includes(key)) {
      return fail("tracker_invalid", `Unexpected key \`${key}\` in tracker sidecar.`, { field: key });
    }
  }
  if (raw.schema_version !== TRACKER_SCHEMA_VERSION) {
    return fail(
      "tracker_invalid",
      `Tracker sidecar \`schema_version\` must be ${TRACKER_SCHEMA_VERSION}.`,
      { field: "schema_version", actual: raw.schema_version },
    );
  }
  if (!isValidFeatureSlug(raw.feature)) {
    return fail("tracker_invalid", `Tracker \`feature\` slug \`${String(raw.feature)}\` is invalid.`, {
      field: "feature",
      feature: raw.feature,
    });
  }

  /** @type {string | null} */
  let suiteKey = null;
  if (raw.suite_key !== undefined && raw.suite_key !== null) {
    if (!isNonEmptySingleLine(raw.suite_key)) {
      return fail("tracker_invalid", "Tracker `suite_key` must be `null` or a non-empty single-line string.", {
        field: "suite_key",
      });
    }
    suiteKey = raw.suite_key.trim();
  } else if (raw.suite_key === undefined) {
    return fail("tracker_invalid", "Tracker sidecar requires `suite_key` (`string | null`).", {
      field: "suite_key",
    });
  }

  if (!isPlainObject(raw.cases)) {
    return fail("tracker_invalid", "Tracker `cases` must be an object keyed by `tc_<8>`.", {
      field: "cases",
    });
  }

  const retiredRes = normalizeKeyArray(raw.retired_keys, "retired_keys");
  if (!retiredRes.ok) return retiredRes;

  /** @type {string[]} */
  let remoteRetiredKeys = [];
  if (raw.remote_retired_keys !== undefined) {
    const remoteRetiredRes = normalizeKeyArray(raw.remote_retired_keys, "remote_retired_keys");
    if (!remoteRetiredRes.ok) return remoteRetiredRes;
    remoteRetiredKeys = remoteRetiredRes.keys;
  }

  /** @type {Record<string, TrackerCaseEntry>} */
  const cases = {};
  /** @type {Map<string, string>} */
  const activeKeyOwners = new Map();
  const caseIds = Object.keys(raw.cases).sort(byCodeUnit);
  for (const caseId of caseIds) {
    if (!CASE_ID.test(caseId)) {
      return fail("tracker_invalid", `Tracker \`cases\` key \`${caseId}\` must match \`tc_<8>\`.`, {
        field: `cases.${caseId}`,
        case_id: caseId,
      });
    }
    const entry = raw.cases[caseId];
    if (!isPlainObject(entry)) {
      return fail("tracker_invalid", `Tracker entry \`cases.${caseId}\` must be an object.`, {
        field: `cases.${caseId}`,
        case_id: caseId,
      });
    }
    for (const key of Object.keys(entry)) {
      if (!CASE_ENTRY_KEYS.includes(key)) {
        return fail("tracker_invalid", `Unexpected key \`${key}\` in \`cases.${caseId}\`.`, {
          field: `cases.${caseId}.${key}`,
          case_id: caseId,
        });
      }
    }
    if (!isNonEmptySingleLine(entry.tracker_key)) {
      return fail("tracker_invalid", `\`cases.${caseId}.tracker_key\` must be a non-empty single-line string.`, {
        field: `cases.${caseId}.tracker_key`,
        case_id: caseId,
      });
    }
    const formerRes = normalizeKeyArray(entry.former_keys, `cases.${caseId}.former_keys`);
    if (!formerRes.ok) return formerRes;

    if (typeof entry.published_digest !== "string" || !SHA256_HEX.test(entry.published_digest)) {
      return fail(
        "tracker_invalid",
        `\`cases.${caseId}.published_digest\` must be a 64-character SHA-256 hex digest.`,
        { field: `cases.${caseId}.published_digest`, case_id: caseId },
      );
    }

    const trimmedKey = entry.tracker_key.trim();
    if (!activeKeyOwners.has(trimmedKey)) {
      activeKeyOwners.set(trimmedKey, caseId);
    }
    cases[caseId] = {
      tracker_key: trimmedKey,
      former_keys: formerRes.keys,
      published_digest: entry.published_digest.toLowerCase(),
    };
  }

  const retiredSet = new Set(retiredRes.keys);
  for (const key of remoteRetiredKeys) {
    if (!retiredSet.has(key)) {
      return fail(
        "tracker_invalid",
        `Tracker \`remote_retired_keys\` entry \`${key}\` must appear in \`retired_keys\`.`,
        { field: "remote_retired_keys", tracker_key: key },
      );
    }
    const ownerCaseId = activeKeyOwners.get(key);
    if (ownerCaseId !== undefined) {
      return fail(
        "tracker_invalid",
        `Tracker \`remote_retired_keys\` entry \`${key}\` collides with active \`cases.${ownerCaseId}.tracker_key\`.`,
        { field: "remote_retired_keys", tracker_key: key, case_id: ownerCaseId },
      );
    }
  }

  return {
    ok: true,
    doc: {
      schema_version: TRACKER_SCHEMA_VERSION,
      feature: raw.feature,
      suite_key: suiteKey,
      cases,
      retired_keys: retiredRes.keys,
      remote_retired_keys: remoteRetiredKeys,
    },
  };
}

/**
 * Parses and validates a `.qa/tracker/<feature>.json` JSON string.
 * @param {string} text
 * @returns {ParseTrackerSidecarResult}
 */
export function parseTrackerSidecar(text) {
  if (typeof text !== "string") {
    return fail("tracker_invalid", "Tracker sidecar contents must be a string.");
  }
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(normalizeText(text));
  } catch {
    return fail("tracker_invalid", "Tracker sidecar must contain valid JSON.");
  }
  return validateTrackerSidecarObject(parsed);
}

/**
 * Validates and formats a `.qa/tracker/<feature>.json` document with canonical `byCodeUnit` key
 * ordering and deterministic 2-space JSON formatting.
 * @param {TrackerSidecarInput} input
 * @returns {RenderTrackerSidecarResult}
 */
export function renderTrackerSidecar(input) {
  if (!isPlainObject(input)) {
    return fail("tracker_invalid", "Tracker sidecar input must be an object.");
  }
  const normalizedInput = {
    schema_version: input.schema_version ?? TRACKER_SCHEMA_VERSION,
    feature: input.feature,
    suite_key: input.suite_key === undefined ? null : input.suite_key,
    cases: input.cases ?? {},
    retired_keys: input.retired_keys ?? [],
    ...(input.remote_retired_keys !== undefined && { remote_retired_keys: input.remote_retired_keys }),
  };
  const checked = validateTrackerSidecarObject(normalizedInput);
  if (!checked.ok) return checked;
  // Omit `remote_retired_keys` from serialized JSON when empty so existing sidecars stay byte-identical.
  const serializable =
    (checked.doc.remote_retired_keys?.length ?? 0) > 0
      ? checked.doc
      : {
          schema_version: checked.doc.schema_version,
          feature: checked.doc.feature,
          suite_key: checked.doc.suite_key,
          cases: checked.doc.cases,
          retired_keys: checked.doc.retired_keys,
        };
  return {
    ok: true,
    doc: checked.doc,
    text: `${JSON.stringify(serializable, null, 2)}\n`,
  };
}

/**
 * Replaces every `### tc_<8>` block in `text` with its `automates:`-stripped equivalent so
 * callers can verify no other Case field, heading, or prose changed.
 * @param {string} relPath
 * @param {string} text
 * @returns {{ skeleton: string, caseIds: string[] }}
 */
export function canonicalScenarioWithoutAutomates(relPath, text) {
  const normalized = normalizeText(text).replace(/\n+$/, "");
  const blocks = extractRawCaseBlocks(relPath, normalized);
  const caseIds = [...blocks.keys()];
  let skeleton = normalized;
  for (const [, block] of [...blocks.entries()].reverse()) {
    const idx = skeleton.lastIndexOf(block.rawBlock);
    if (idx >= 0) {
      skeleton =
        skeleton.slice(0, idx) +
        stripAutomatesFromRawBlock(block.rawBlock) +
        skeleton.slice(idx + block.rawBlock.length);
    }
  }
  return { skeleton, caseIds };
}

/**
 * Detects whether any active `tracker_key` is claimed by more than one Case across `sidecars`
 * (checked in canonical `byCodeUnit` feature and Case ID order).
 * @param {ReadonlyMap<string, TrackerSidecarDoc>} sidecars
 * @returns {{ tracker_key: string, cases: [{ feature: string, case_id: string }, { feature: string, case_id: string }] } | null}
 */
export function findActiveTrackerKeyConflict(sidecars) {
  /** @type {Map<string, { feature: string, case_id: string }>} */
  const activeOwners = new Map();
  for (const feat of [...sidecars.keys()].sort(byCodeUnit)) {
    const doc = /** @type {TrackerSidecarDoc} */ (sidecars.get(feat));
    for (const caseId of Object.keys(doc.cases).sort(byCodeUnit)) {
      const key = doc.cases[caseId].tracker_key;
      const owner = activeOwners.get(key);
      if (owner) {
        return {
          tracker_key: key,
          cases: [owner, { feature: feat, case_id: caseId }],
        };
      }
      activeOwners.set(key, { feature: feat, case_id: caseId });
    }
  }
  return null;
}
