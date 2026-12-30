// @ts-check
// Pure schema, digest computation, canonical parser/renderer, candidate verdict resolver,
// and deterministic merge helper for `.qa/impact/verdicts.json`. Zero I/O.
import { createHash } from "node:crypto";
import { byCodeUnit, inbound, lookup, outbound } from "./graph.mjs";
import { CASE_ID, RULE_ID } from "./keys.mjs";
import { canonicalText, normalizeText } from "./parse.mjs";

/** @import { Graph } from "./graph.mjs" */
/** @import { Annotations, ImpactResult } from "./impact.mjs" */

/** @type {"impact/verdicts.json"} */
export const IMPACT_VERDICTS_PATH = "impact/verdicts.json";

/** @type {readonly string[]} */
export const IMPACT_VERDICTS_REFUSAL_CODES = Object.freeze(["impact_verdicts_invalid"]);

const CONTROL_CHARS = /[\r\n\u0000-\u001f\u007f\u2028\u2029]/;
const CONTROL_CHARS_GLOBAL = /[\r\n\u0000-\u001f\u007f\u2028\u2029]+/g;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const COMMIT_HEX = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

const TOP_LEVEL_KEYS = Object.freeze(["format_version", "verdicts"]);
const ENTRY_KEYS = Object.freeze([
  "case",
  "verdict",
  "reason",
  "case_edges_digest",
  "trigger_rules",
  "base_ref",
  "base_commit",
]);
const TRIGGER_RULE_KEYS = Object.freeze(["rule", "base_digest", "target_digest"]);

/**
 * @typedef {"confirmed" | "dismissed"} ImpactVerdict
 * @typedef {{ rule: string, base_digest: string, target_digest: string }} TriggerRuleDigest
 * @typedef {{
 *   case: string,
 *   verdict: ImpactVerdict,
 *   reason: string,
 *   case_edges_digest: string,
 *   trigger_rules: TriggerRuleDigest[],
 *   base_ref: string,
 *   base_commit: string,
 * }} ImpactVerdictEntry
 * @typedef {{ format_version: 1, verdicts: ImpactVerdictEntry[] }} ImpactVerdictsDoc
 * @typedef {{ code: string, path: string, hint: string, [fact: string]: unknown }} ImpactVerdictsRefusal
 * @typedef {{ ok: true, doc: ImpactVerdictsDoc } | { ok: false, refusal: ImpactVerdictsRefusal }} ParseImpactVerdictsResult
 * @typedef {{ ok: true, text: string } | { ok: false, refusal: ImpactVerdictsRefusal }} RenderImpactVerdictsResult
 */

/**
 * Checks whether `relPath` is the canonical persisted impact verdicts path.
 * @param {string} relPath
 * @returns {boolean}
 */
export function isImpactVerdictsPath(relPath) {
  return relPath === IMPACT_VERDICTS_PATH;
}

/**
 * Computes the canonical SHA-256 digest of a Rule (statement, elaboration, feature, sorted
 * `depends_on`), or `"removed"` when absent. Excludes `title` to match `rule-compare.mjs` (R8).
 * @param {Graph} graph
 * @param {string} ruleId
 * @returns {string}
 */
export function computeRuleDigest(graph, ruleId) {
  const node = lookup(graph, ruleId);
  if (node?.kind !== "rule") return "removed";
  const dependsOn = [...new Set(inbound(graph, node.id, "dependency").map((e) => e.from))].sort(byCodeUnit);
  const canonical = JSON.stringify({
    id: node.id,
    feature: node.feature,
    statement: canonicalText(node.statement),
    elaboration: canonicalText(node.elaboration),
    depends_on: dependsOn,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

/**
 * Computes the canonical SHA-256 digest of a Case's inbound-rule edges (`verifies`, `requires`,
 * `observed_via`), or `"removed"` when absent.
 * @param {Graph} graph
 * @param {string} caseId
 * @returns {string}
 */
export function computeCaseEdgesDigest(graph, caseId) {
  const node = lookup(graph, caseId);
  if (node?.kind !== "case") return "removed";
  /** @param {"verifies" | "requires" | "observed_via"} edgeType */
  const edgesOf = (edgeType) => [...new Set(outbound(graph, node.id, edgeType).map((e) => e.to))].sort(byCodeUnit);
  const canonical = JSON.stringify({
    id: node.id,
    verifies: edgesOf("verifies"),
    requires: edgesOf("requires"),
    observed_via: edgesOf("observed_via"),
  });
  return createHash("sha256").update(canonical).digest("hex");
}

/**
 * Whether a stored verdict still applies to `targetGraph`: `fresh`; `stale` when the case's edges
 * or a recorded trigger Rule changed since, or a Rule now reaches the case that the verdict never
 * weighed; `require_base` when there is no base graph to compare with, or `baseCommit` is given and
 * the verdict was recorded against another commit. The one rule release plans and `drift` share.
 * @param {ImpactVerdictEntry} entry
 * @param {{ baseGraph: Graph | null, targetGraph: Graph, baseCommit?: string | null, changedTriggers?: ReadonlySet<string> }} against
 *   `changedTriggers`: the changed Rules that reach the case today.
 * @returns {"fresh" | "stale" | "require_base"}
 */
export function impactVerdictStatus(entry, { baseGraph, targetGraph, baseCommit = null, changedTriggers = new Set() }) {
  if (baseGraph === null || (baseCommit !== null && entry.base_commit !== baseCommit)) return "require_base";
  if (computeCaseEdgesDigest(targetGraph, entry.case) !== entry.case_edges_digest) return "stale";
  const rulesMatch = entry.trigger_rules.every((tr) => (
    computeRuleDigest(baseGraph, tr.rule) === tr.base_digest
    && computeRuleDigest(targetGraph, tr.rule) === tr.target_digest
    && tr.base_digest !== tr.target_digest
  ));
  if (!rulesMatch) return "stale";
  const recorded = new Set(entry.trigger_rules.map((tr) => tr.rule));
  return [...changedTriggers].some((rule) => !recorded.has(rule)) ? "stale" : "fresh";
}

/**
 * @param {string} hint
 * @param {Record<string, unknown>} [facts]
 * @returns {{ ok: false, refusal: ImpactVerdictsRefusal }}
 */
function failVerdicts(hint, facts = {}) {
  return {
    ok: false,
    refusal: {
      code: "impact_verdicts_invalid",
      path: IMPACT_VERDICTS_PATH,
      hint,
      ...facts,
    },
  };
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {Record<string, unknown>} obj
 * @param {readonly string[]} allowedKeys
 * @returns {string | null}
 */
function findUnexpectedKey(obj, allowedKeys) {
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.includes(key)) return key;
  }
  return null;
}

/**
 * @param {unknown} digest
 * @returns {boolean}
 */
function isRuleDigestToken(digest) {
  return typeof digest === "string" && (digest === "removed" || SHA256_HEX.test(digest));
}

/**
 * Sanitizes text into a trimmed single-line string and applies secret scrubbing.
 * @param {unknown} text
 * @param {(s: string) => string} scrub
 * @returns {string}
 */
function sanitizeReasonOrRef(text, scrub) {
  const clean = String(text ?? "").replace(CONTROL_CHARS_GLOBAL, " ").replace(/\s+/g, " ").trim();
  return scrub(clean).replace(CONTROL_CHARS_GLOBAL, " ").replace(/\s+/g, " ").trim();
}

/**
 * Validates and canonicalizes an `ImpactVerdictsDoc` object.
 * @param {unknown} raw
 * @returns {ParseImpactVerdictsResult}
 */
function validateImpactVerdictsObject(raw) {
  if (!isPlainObject(raw)) {
    return failVerdicts("`.qa/impact/verdicts.json` must be a JSON object.");
  }
  const badTopKey = findUnexpectedKey(raw, TOP_LEVEL_KEYS);
  if (badTopKey !== null) {
    return failVerdicts(`Unexpected key \`${badTopKey}\` in \`.qa/impact/verdicts.json\`.`, { field: badTopKey });
  }
  if (raw.format_version !== 1) {
    return failVerdicts("`.qa/impact/verdicts.json` `format_version` must be `1`.", {
      field: "format_version",
      value: raw.format_version,
    });
  }
  if (!Array.isArray(raw.verdicts)) {
    return failVerdicts("`.qa/impact/verdicts.json` `verdicts` must be an array.", { field: "verdicts" });
  }

  /** @type {Set<string>} */
  const seenCases = new Set();
  /** @type {ImpactVerdictEntry[]} */
  const canonicalEntries = [];

  for (let i = 0; i < raw.verdicts.length; i++) {
    const entry = raw.verdicts[i];
    if (!isPlainObject(entry)) {
      return failVerdicts(`Verdict entry at index ${i} must be an object.`, { index: i });
    }
    const badEntryKey = findUnexpectedKey(entry, ENTRY_KEYS);
    if (badEntryKey !== null) {
      return failVerdicts(`Unexpected key \`${badEntryKey}\` in verdict entry ${i}.`, { index: i, field: badEntryKey });
    }
    if (typeof entry.case !== "string" || !CASE_ID.test(entry.case)) {
      return failVerdicts(`Invalid \`case\` ID in verdict entry ${i}.`, { index: i, field: "case", value: entry.case });
    }
    if (seenCases.has(entry.case)) {
      return failVerdicts(`Duplicate verdict entry for \`${entry.case}\`.`, { case_id: entry.case });
    }
    seenCases.add(entry.case);

    if (entry.verdict !== "confirmed" && entry.verdict !== "dismissed") {
      return failVerdicts(`Verdict for \`${entry.case}\` must be \`confirmed\` or \`dismissed\`.`, {
        case_id: entry.case,
        field: "verdict",
        value: entry.verdict,
      });
    }
    if (typeof entry.reason !== "string" || CONTROL_CHARS.test(entry.reason)) {
      return failVerdicts(`Verdict \`reason\` for \`${entry.case}\` must be a single-line string.`, {
        case_id: entry.case,
        field: "reason",
      });
    }
    const trimmedReason = entry.reason.trim();
    if (entry.verdict === "dismissed" && trimmedReason.length === 0) {
      return failVerdicts(`Dismissed verdict for \`${entry.case}\` must include a non-empty \`reason\`.`, {
        case_id: entry.case,
        field: "reason",
      });
    }
    if (typeof entry.case_edges_digest !== "string" || !SHA256_HEX.test(entry.case_edges_digest)) {
      return failVerdicts(`Invalid \`case_edges_digest\` for \`${entry.case}\`.`, {
        case_id: entry.case,
        field: "case_edges_digest",
      });
    }
    if (!Array.isArray(entry.trigger_rules) || entry.trigger_rules.length === 0) {
      return failVerdicts(`Verdict for \`${entry.case}\` must list at least one \`trigger_rules\` entry.`, {
        case_id: entry.case,
        field: "trigger_rules",
      });
    }

    /** @type {Set<string>} */
    const seenRules = new Set();
    /** @type {TriggerRuleDigest[]} */
    const triggerRules = [];
    for (let j = 0; j < entry.trigger_rules.length; j++) {
      const tr = entry.trigger_rules[j];
      if (!isPlainObject(tr)) {
        return failVerdicts(`Trigger rule entry ${j} for \`${entry.case}\` must be an object.`, {
          case_id: entry.case,
          index: j,
        });
      }
      const badTrKey = findUnexpectedKey(tr, TRIGGER_RULE_KEYS);
      if (badTrKey !== null) {
        return failVerdicts(`Unexpected key \`${badTrKey}\` in trigger rule for \`${entry.case}\`.`, {
          case_id: entry.case,
          field: badTrKey,
        });
      }
      if (typeof tr.rule !== "string" || !RULE_ID.test(tr.rule)) {
        return failVerdicts(`Invalid trigger \`rule\` ID for \`${entry.case}\`.`, {
          case_id: entry.case,
          field: "rule",
          value: tr.rule,
        });
      }
      if (seenRules.has(tr.rule)) {
        return failVerdicts(`Duplicate trigger rule \`${tr.rule}\` for \`${entry.case}\`.`, {
          case_id: entry.case,
          rule_id: tr.rule,
        });
      }
      seenRules.add(tr.rule);
      if (!isRuleDigestToken(tr.base_digest) || !isRuleDigestToken(tr.target_digest)) {
        return failVerdicts(`Invalid \`base_digest\` or \`target_digest\` for \`${entry.case}\` / \`${tr.rule}\`.`, {
          case_id: entry.case,
          rule_id: tr.rule,
        });
      }
      triggerRules.push({
        rule: tr.rule,
        base_digest: /** @type {string} */ (tr.base_digest),
        target_digest: /** @type {string} */ (tr.target_digest),
      });
    }

    if (typeof entry.base_ref !== "string" || CONTROL_CHARS.test(entry.base_ref) || entry.base_ref.trim().length === 0) {
      return failVerdicts(`Invalid \`base_ref\` for \`${entry.case}\`.`, { case_id: entry.case, field: "base_ref" });
    }
    if (typeof entry.base_commit !== "string" || !COMMIT_HEX.test(entry.base_commit)) {
      return failVerdicts(`Invalid \`base_commit\` for \`${entry.case}\`.`, {
        case_id: entry.case,
        field: "base_commit",
      });
    }

    triggerRules.sort((a, b) => byCodeUnit(a.rule, b.rule));
    canonicalEntries.push({
      case: entry.case,
      verdict: entry.verdict,
      reason: trimmedReason,
      case_edges_digest: entry.case_edges_digest,
      trigger_rules: triggerRules,
      base_ref: entry.base_ref.trim(),
      base_commit: entry.base_commit.toLowerCase(),
    });
  }

  canonicalEntries.sort((a, b) => byCodeUnit(a.case, b.case));
  return { ok: true, doc: { format_version: 1, verdicts: canonicalEntries } };
}

/**
 * Parses and validates `.qa/impact/verdicts.json` text (stripping optional UTF-8 BOM).
 * @param {string} text
 * @returns {ParseImpactVerdictsResult}
 */
export function parseImpactVerdicts(text) {
  if (typeof text !== "string") {
    return failVerdicts("`.qa/impact/verdicts.json` contents must be a string.");
  }
  let parsed;
  try {
    parsed = JSON.parse(normalizeText(text));
  } catch {
    return failVerdicts("`.qa/impact/verdicts.json` is not valid JSON.");
  }
  return validateImpactVerdictsObject(parsed);
}

/**
 * Validates and renders an `ImpactVerdictsDoc` as canonical deterministic JSON.
 * @param {ImpactVerdictsDoc} doc
 * @returns {RenderImpactVerdictsResult}
 */
export function renderImpactVerdicts(doc) {
  const checked = validateImpactVerdictsObject(doc);
  if (!checked.ok) return checked;
  return { ok: true, text: `${JSON.stringify(checked.doc, null, 2)}\n` };
}

/**
 * Resolves effective per-candidate verdicts (`confirmed` | `dismissed`) and pins Rule & Case
 * edge digests against `baseGraph` and `result.target`.
 * @param {ImpactResult} result
 * @param {Graph} baseGraph
 * @param {Annotations} annotations
 * @param {{ baseRef: string, baseCommit: string, scrub: (text: string) => string }} meta
 * @returns {ImpactVerdictEntry[]}
 */
export function resolveCandidateVerdicts(result, baseGraph, annotations, { baseRef, baseCommit, scrub }) {
  /** @type {Map<string, { verdict: ImpactVerdict, reason: string }>} */
  const ruleVerdicts = new Map();
  for (const entry of annotations.rules) {
    if (entry.verdict === "confirmed" || entry.verdict === "dismissed") {
      ruleVerdicts.set(entry.rule, {
        verdict: entry.verdict,
        reason: sanitizeReasonOrRef(entry.reason ?? "", scrub),
      });
    }
  }

  /** @type {Map<string, { verdict: ImpactVerdict, reason: string }>} */
  const caseVerdicts = new Map();
  for (const entry of annotations.cases) {
    if (entry.verdict === "confirmed" || entry.verdict === "dismissed") {
      caseVerdicts.set(entry.case, {
        verdict: entry.verdict,
        reason: sanitizeReasonOrRef(entry.reason ?? "", scrub),
      });
    }
  }

  const cleanBaseRef = sanitizeReasonOrRef(baseRef, scrub);
  const cleanBaseCommit = baseCommit.trim().toLowerCase();

  /** @type {ImpactVerdictEntry[]} */
  const out = [];
  for (const cand of result.candidates) {
    const triggerRuleIds = [...new Set(cand.reasons.map((r) => r.trigger_rule))].sort(byCodeUnit);
    const caseAnn = caseVerdicts.get(cand.case);
    /** @type {ImpactVerdict} */
    let verdict;
    /** @type {string} */
    let reason;

    if (caseAnn !== undefined) {
      verdict = caseAnn.verdict;
      reason = caseAnn.reason;
    } else {
      const ruleRows = triggerRuleIds.map((id) => ruleVerdicts.get(id)).filter((r) => r !== undefined);
      const hasConfirmed = ruleRows.some((r) => r.verdict === "confirmed");
      verdict = hasConfirmed ? "confirmed" : "dismissed";
      const relevant = hasConfirmed ? ruleRows.filter((r) => r.verdict === "confirmed") : ruleRows;
      /** @type {string[]} */
      const reasons = [];
      for (const row of relevant) {
        if (row.reason && !reasons.includes(row.reason)) reasons.push(row.reason);
      }
      reason = reasons.join("; ");
    }

    out.push({
      case: cand.case,
      verdict,
      reason,
      case_edges_digest: computeCaseEdgesDigest(result.target, cand.case),
      trigger_rules: triggerRuleIds.map((rule) => ({
        rule,
        base_digest: computeRuleDigest(baseGraph, rule),
        target_digest: computeRuleDigest(result.target, rule),
      })),
      base_ref: cleanBaseRef,
      base_commit: cleanBaseCommit,
    });
  }

  return out.sort((a, b) => byCodeUnit(a.case, b.case));
}

/**
 * Merges incoming verdicts into `existingDoc`, retaining only existing entries whose Case edges and
 * target Rule digests remain fresh against `targetGraph` and re-scrubbing strings.
 * @param {ImpactVerdictsDoc | null} existingDoc
 * @param {readonly ImpactVerdictEntry[]} incomingEntries
 * @param {Graph} targetGraph
 * @param {(text: string) => string} scrub
 * @returns {ImpactVerdictsDoc}
 */
export function mergeImpactVerdicts(existingDoc, incomingEntries, targetGraph, scrub) {
  /** @type {Map<string, ImpactVerdictEntry>} */
  const merged = new Map();

  if (existingDoc !== null) {
    for (const prev of existingDoc.verdicts) {
      if (lookup(targetGraph, prev.case)?.kind !== "case") continue;
      if (computeCaseEdgesDigest(targetGraph, prev.case) !== prev.case_edges_digest) continue;
      const rulesFresh = prev.trigger_rules.every(
        (tr) => computeRuleDigest(targetGraph, tr.rule) === tr.target_digest,
      );
      if (!rulesFresh) continue;
      merged.set(prev.case, {
        ...prev,
        reason: sanitizeReasonOrRef(prev.reason, scrub),
        base_ref: sanitizeReasonOrRef(prev.base_ref, scrub),
      });
    }
  }

  for (const entry of incomingEntries) {
    merged.set(entry.case, {
      ...entry,
      reason: sanitizeReasonOrRef(entry.reason, scrub),
      base_ref: sanitizeReasonOrRef(entry.base_ref, scrub),
      trigger_rules: [...entry.trigger_rules].sort((a, b) => byCodeUnit(a.rule, b.rule)),
    });
  }

  return {
    format_version: 1,
    verdicts: [...merged.values()].sort((a, b) => byCodeUnit(a.case, b.case)),
  };
}
