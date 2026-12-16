// @ts-check
// Pure `.qa/audits/<TASK-ID>.md` parser and canonical serializer (Wave 3a).
// Reuses `dialect.mjs:parseYaml`, `render.mjs:quote`, `markdown.mjs:splitFile`, and
// `parse.mjs:normalizeText`. No I/O.
import { LINE_BREAK, parseYaml } from "../dialect.mjs";
import { splitFile } from "../markdown.mjs";
import { quote } from "../render.mjs";
import { byCodeUnit } from "./graph.mjs";
import { normalizeText } from "./parse.mjs";
import { toPosix } from "./schema.mjs";
import {
  ALL_FRONTMATTER_KEYS,
  AUDIT_CODE_STATUSES,
  AUDIT_SECTIONS,
  AUDIT_SOURCE_STATUSES,
  AUDIT_TIERS,
  FINDING_ID,
  FINDING_LABELS,
  FINDING_PREFIXES,
  FINDING_PRIORITIES,
  GIT_SHA40,
  IMPACT_ID,
  NULLABLE_SCALAR_KEYS,
  OPTIONAL_LIST_KEYS,
  REQUIRED_KEYS,
  VERIFIED_ID,
  compareFindingsForDisk,
  formatRuleToken,
  isFindingPrefix,
  isValidAuditCodeStatus,
  isValidAuditSourceStatus,
  isValidAuditStatus,
  isValidAuditTier,
  isValidFindingPriority,
  isValidFindingToken,
  isValidImpactTarget,
  isValidImpactTier,
  isValidImplicateTarget,
  isSourceCommitSlug,
  isValidTaskId,
  isValidVerifiedToken,
  matchedRuleIds,
  settledRuleIds,
} from "./audit-schema.mjs";

/** @import { AuditCodeStatus, AuditRefusal, AuditSection, AuditStatus, AuditTier, FindingPrefix, FindingPriority, ImpactSummary, ImpactTier } from "./audit-schema.mjs" */

/**
 * Derived open risk counts (total and per finding prefix).
 * @typedef {{
 *   total: number,
 *   C: number,
 *   G: number,
 *   W: number,
 *   Q: number,
 * }} AuditSummary
 */

/**
 * One structured finding parsed from `## Findings`.
 * @typedef {{
 *   id: string,
 *   prefix: FindingPrefix,
 *   number: number,
 *   label: string,
 *   status: string,
 *   priority: FindingPriority | null,
 *   summary: string,
 *   implicates: string[],
 *   body: string,
 *   line: number,
 * }} AuditFinding
 */

/**
 * One `V-xx` verified behavior parsed from `## Verified`.
 * @typedef {{
 *   id: string,
 *   number: number,
 *   status: string,
 *   summary: string,
 *   body: string,
 *   line: number,
 * }} AuditVerifiedItem
 */

/**
 * Input shape accepted by `renderAudit` when constructing verified items programmatically.
 * @typedef {{
 *   id: string,
 *   number?: number,
 *   status: string,
 *   summary: string,
 *   body?: string,
 *   line?: number,
 * }} AuditVerifiedItemInput
 */

/**
 * Input shape accepted by `renderAudit` when constructing findings programmatically.
 * @typedef {{
 *   id: string,
 *   prefix?: FindingPrefix,
 *   number?: number,
 *   label?: string,
 *   status: string,
 *   priority?: FindingPriority | null,
 *   summary: string,
 *   implicates?: readonly string[],
 *   body?: string,
 *   line?: number,
 * }} AuditFindingInput
 */

/**
 * One `I-xx` impact entry parsed from `## Impact`.
 * @typedef {{
 *   id: string,
 *   number: number,
 *   tier: ImpactTier,
 *   dismissed: boolean,
 *   affects: string[],
 *   summary: string,
 *   body: string,
 *   line: number,
 * }} AuditImpactItem
 */

/**
 * Input shape accepted by `renderAudit` when constructing impact items programmatically.
 * @typedef {{
 *   id: string,
 *   number?: number,
 *   tier: ImpactTier,
 *   dismissed?: boolean,
 *   affects?: readonly string[],
 *   summary: string,
 *   body?: string,
 *   line?: number,
 * }} AuditImpactItemInput
 */

/**
 * Parsed `.qa/audits/<TASK-ID>.md` document.
 * @typedef {{
 *   task_id: string,
 *   status: AuditStatus,
 *   head_sha: string | null,
 *   ticket_updated_at: string | null,
 *   code_status: AuditCodeStatus | null,
 *   features_touched: string[],
 *   rules_touched: string[],
 *   code_touched: string[],
 *   source_commits: string[],
 *   tiers_audited: AuditTier[],
 *   source_statuses: string[],
 *   input_digests: string[],
 *   verified: AuditVerifiedItem[],
 *   findings: AuditFinding[],
 *   impacts: AuditImpactItem[],
 *   observed_facts: string[],
 *   decisions: string[],
 *   open_risks: AuditSummary,
 *   impact_summary: ImpactSummary,
 * }} AuditDoc
 */

/**
 * Input shape accepted by `renderAudit`.
 * @typedef {{
 *   task_id: string,
 *   status: AuditStatus,
 *   head_sha: string | null,
 *   ticket_updated_at?: string | null,
 *   code_status?: AuditCodeStatus | null,
 *   features_touched?: readonly string[],
 *   rules_touched?: readonly string[],
 *   code_touched?: readonly string[],
 *   source_commits?: readonly string[],
 *   tiers_audited?: readonly AuditTier[],
 *   source_statuses?: readonly string[],
 *   input_digests: readonly string[],
 *   verified?: readonly AuditVerifiedItemInput[],
 *   findings?: readonly AuditFindingInput[],
 *   impacts?: readonly AuditImpactItemInput[],
 *   observed_facts?: readonly string[],
 *   decisions?: readonly string[],
 * }} AuditDocInput
 */

/**
 * Result of `parseAudit`.
 * @typedef {{ ok: true, doc: AuditDoc } | { ok: false, refusal: AuditRefusal }} ParseAuditResult
 */

/**
 * Result of `renderAudit`.
 * @typedef {{ ok: true, text: string } | { ok: false, refusal: AuditRefusal }} RenderAuditResult
 */

const CONTROL_CHARS = /[\u0000-\u001f\u007f\u2028\u2029]/;
const FINDING_HEADING = /^([CGWQ])-(\d{2,})\s+\(([^)]+)\)\s+\[([^\]]+)\](?:\s+(.*))?$/;
const VERIFIED_HEADING = /^V-(\d{2,})\s+\(([^)]+)\)\s+\[([^\]]+)\](?:\s+(.*))?$/;
const IMPACT_HEADING = /^I-(\d{2,})\s+\(([^)]+)\)\s+\[([^\]]+)\](?:\s+(.*))?$/;
const STATUS_BRACKET = /^\[([^\]]+)\](?:\s+(.*))?$/;
const LEADING_BRACKET = /^\[([^\]]*)\](?:\s+(.*))?$/;
const PRIORITY_SHAPED = /^[Pp]\d+$/;
const VERIFIED_LABEL = "Verified";
const IMPACT_LABEL = "Impact";
const IMPLICATES_LINE = /^Implicates:(.*)$/;
const AFFECTS_LINE = /^Affects:(.*)$/;
const OMIT_WHEN_EMPTY_FRONTMATTER_KEYS = new Set(["code_status", "source_commits", "tiers_audited", "source_statuses"]);

/**
 * Derives `open_risks` counts (`total` and per prefix) mechanically from findings.
 * Only `[open]` findings count toward `open_risks`.
 * @param {readonly { prefix: FindingPrefix, status: string }[]} findings
 * @returns {AuditSummary}
 */
export function deriveOpenRisks(findings) {
  /** @type {AuditSummary} */
  const summary = { total: 0, C: 0, G: 0, W: 0, Q: 0 };
  for (const f of findings) {
    if (f.status === "open" && isFindingPrefix(f.prefix)) {
      summary[f.prefix]++;
      summary.total++;
    }
  }
  return summary;
}

/**
 * Computes the next monotonic finding ID for `prefix` (`max(existing) + 1`, never recycled).
 * @param {readonly { prefix: FindingPrefix, number: number }[]} findings
 * @param {FindingPrefix} prefix
 * @returns {string}
 */
export function nextFindingId(findings, prefix) {
  let max = 0;
  for (const f of findings) {
    if (f.prefix === prefix && f.number > max) max = f.number;
  }
  return `${prefix}-${String(max + 1).padStart(2, "0")}`;
}

/**
 * Computes the next monotonic `V-xx` ID (`max(existing) + 1`, never recycled).
 * @param {readonly { number: number }[]} verified
 * @returns {string}
 */
export function nextVerifiedId(verified) {
  let max = 0;
  for (const v of verified) {
    if (v.number > max) max = v.number;
  }
  return `V-${String(max + 1).padStart(2, "0")}`;
}

/**
 * Derives `impact_summary` counts (`total_active`, per-tier active counts, and `dismissed` tombstones).
 * @param {readonly { tier: ImpactTier, dismissed?: boolean }[]} impacts
 * @returns {ImpactSummary}
 */
export function deriveImpactSummary(impacts) {
  /** @type {ImpactSummary} */
  const summary = {
    total_active: 0,
    direct_change: 0,
    cross_feature_regression: 0,
    sanity_check: 0,
    dismissed: 0,
  };
  for (const item of impacts) {
    if (item.dismissed) {
      summary.dismissed++;
      continue;
    }
    if (isValidImpactTier(item.tier)) {
      summary[item.tier]++;
      summary.total_active++;
    }
  }
  return summary;
}

/**
 * Computes the next monotonic `I-xx` ID (`max(existing) + 1`, never recycled).
 * @param {readonly { number: number }[]} impacts
 * @returns {string}
 */
export function nextImpactId(impacts) {
  let max = 0;
  for (const item of impacts) {
    if (item.number > max) max = item.number;
  }
  return `I-${String(max + 1).padStart(2, "0")}`;
}

/**
 * Clones `doc` and runs `scrub` strictly on prose: `findings[].summary`, `findings[].body`,
 * `verified[].summary`, `verified[].body`, `impacts[].summary`, `impacts[].body`, `observed_facts`,
 * and `decisions`. Schema-constrained identifiers and enums (`task_id`, `status`, `id`, `prefix`,
 * `label`, `priority`, `tier`, `dismissed`, `implicates`, `affects`, status tokens) are never passed to `scrub`.
 * @template {AuditDocInput} T
 * @param {T} doc
 * @param {(value: unknown) => string} scrub
 * @returns {T}
 */
export function scrubAuditDoc(doc, scrub) {
  /** @type {AuditDocInput} */
  const next = { ...doc };
  if (doc.findings !== undefined) {
    next.findings = doc.findings.map((f) => ({
      ...f,
      summary: scrub(f.summary),
      ...(f.body !== undefined && { body: scrub(f.body) }),
      ...(f.implicates !== undefined && { implicates: [...f.implicates] }),
    }));
  }
  if (doc.verified !== undefined) {
    next.verified = doc.verified.map((v) => ({
      ...v,
      summary: scrub(v.summary),
      ...(v.body !== undefined && { body: scrub(v.body) }),
    }));
  }
  if (doc.impacts !== undefined) {
    next.impacts = doc.impacts.map((item) => ({
      ...item,
      summary: scrub(item.summary),
      ...(item.body !== undefined && { body: scrub(item.body) }),
      ...(item.affects !== undefined && { affects: [...item.affects] }),
    }));
  }
  if (doc.observed_facts !== undefined) next.observed_facts = doc.observed_facts.map((x) => scrub(x));
  if (doc.decisions !== undefined) next.decisions = doc.decisions.map((x) => scrub(x));
  // The spread-clone preserves every extra field of the concrete `T`, so narrowing back is sound.
  return /** @type {T} */ (next);
}

/**
 * @param {string} rawPath
 * @returns {string}
 */
function normalizeBareCodePath(rawPath) {
  return toPosix(rawPath).replace(/^(?:\.\/)+/, "");
}

/**
 * Normalizes a `code_touched` path to POSIX slashes and strips repeated leading `./` prefixes,
 * preserving valid `<slug>:` repo prefixes when present.
 * @overload
 * @param {string} rawPath
 * @returns {string}
 */
/**
 * @overload
 * @param {string} rawPath
 * @param {ReadonlySet<string> | readonly string[]} [knownSlugs]
 * @returns {string}
 */
/**
 * @param {string} rawPath
 * @param {ReadonlySet<string> | readonly string[]} [knownSlugs]
 * @returns {string}
 */
export function normalizeTouchedCodePath(rawPath, knownSlugs) {
  // Array.prototype.map passes `(item, index, array)` so ignore non-collection arguments at runtime.
  const hasKnownSlugs = Array.isArray(knownSlugs) ||
    (typeof knownSlugs === "object" && knownSlugs !== null && "has" in knownSlugs && typeof knownSlugs.has === "function");
  const colonIdx = rawPath.indexOf(":");
  if (colonIdx > 0) {
    const slug = rawPath.slice(0, colonIdx);
    const rest = rawPath.slice(colonIdx + 1);
    const isUrl = rest.startsWith("//");
    const isWindowsDrive = /^[a-zA-Z]$/.test(slug) && /^[\\/]/.test(rest);
    const slugKnown = !hasKnownSlugs || (
      Array.isArray(knownSlugs)
        ? knownSlugs.includes(slug)
        : /** @type {ReadonlySet<string>} */ (knownSlugs).has(slug)
    );
    if (isSourceCommitSlug(slug) && slugKnown && !isUrl && !isWindowsDrive && rest.length > 0) {
      return `${slug}:${normalizeBareCodePath(rest)}`;
    }
  }
  return normalizeBareCodePath(rawPath);
}

/**
 * Parses and validates an `.qa/audits/<TASK-ID>.md` document.
 * @param {string} text
 * @param {{ allowArchived?: boolean }} [options]
 * @returns {ParseAuditResult}
 */
export function parseAudit(text, options = { allowArchived: false }) {
  if (typeof text !== "string") {
    return fail("audit_invalid_frontmatter", "Audit file contents must be a string.");
  }
  const normalized = normalizeText(text);
  const lines = normalized.split("\n");
  const split = splitFile(normalized);

  if (split.errors.some((e) => e.code === "conflict_marker")) {
    return fail("audit_invalid_frontmatter", "Resolve git conflict markers before reading the audit file.");
  }
  if (!split.frontmatter) {
    return fail("audit_invalid_frontmatter", "Audit file must start with a closed `---` YAML frontmatter block.", { line: 1 });
  }

  const parsedYaml = parseYaml(split.frontmatter.text, split.frontmatter.firstLine);
  if (parsedYaml.errors.length > 0) {
    const err = parsedYaml.errors[0];
    return fail("audit_invalid_frontmatter", `Invalid audit frontmatter: ${err.message}`, { line: err.line });
  }

  const fm = validateFrontmatter(parsedYaml.data, parsedYaml.keyLines, options);
  if ("refusal" in fm) return { ok: false, refusal: fm.refusal };

  const bodyResult = parseBody(lines, split.frontmatter.endLine, split.elements);
  if ("refusal" in bodyResult) return { ok: false, refusal: bodyResult.refusal };

  const open_risks = deriveOpenRisks(bodyResult.findings);
  const impact_summary = deriveImpactSummary(bodyResult.impacts);
  return {
    ok: true,
    doc: {
      ...fm.frontmatter,
      ...bodyResult,
      open_risks,
      impact_summary,
    },
  };
}

/**
 * Validates and renders an audit document into canonical YAML frontmatter and fixed body sections.
 * @param {AuditDocInput} doc
 * @returns {RenderAuditResult}
 */
export function renderAudit(doc) {
  if (!doc || typeof doc !== "object") {
    return fail("audit_invalid_frontmatter", "Audit document must be an object.");
  }

  const fmRes = renderFrontmatter(doc);
  if ("refusal" in fmRes) return { ok: false, refusal: fmRes.refusal };

  const verifiedRes = validateAndNormalizeVerified(doc.verified ?? []);
  if ("refusal" in verifiedRes) return { ok: false, refusal: verifiedRes.refusal };

  const findingsRes = validateAndNormalizeFindings(doc.findings ?? []);
  if ("refusal" in findingsRes) return { ok: false, refusal: findingsRes.refusal };

  const impactsRes = validateAndNormalizeImpacts(doc.impacts ?? []);
  if ("refusal" in impactsRes) return { ok: false, refusal: impactsRes.refusal };

  const factsRes = normalizeListSection(doc.observed_facts ?? [], "observed_facts");
  if ("refusal" in factsRes) return { ok: false, refusal: factsRes.refusal };

  const decisionsRes = normalizeListSection(doc.decisions ?? [], "decisions");
  if ("refusal" in decisionsRes) return { ok: false, refusal: decisionsRes.refusal };

  /** @type {string[]} */
  const parts = [fmRes.text];
  if (verifiedRes.verified.length > 0) {
    parts.push("", "## Verified");
    for (const v of verifiedRes.verified) {
      parts.push("", `### ${v.id} (${VERIFIED_LABEL}) [${v.status}] ${v.summary}`);
      if (v.body.length > 0) parts.push("", v.body);
    }
  }
  parts.push("", "## Findings");
  for (const f of findingsRes.findings) {
    const priority = f.priority === null ? "" : `[${f.priority}] `;
    parts.push("", `### ${f.id} (${f.label}) ${priority}[${f.status}] ${f.summary}`);
    if (f.implicates.length > 0) {
      parts.push(`Implicates: ${f.implicates.join(", ")}`);
    }
    if (f.body.length > 0) {
      parts.push("", f.body);
    }
  }

  if (impactsRes.impacts.length > 0) {
    parts.push("", "## Impact");
    for (const item of impactsRes.impacts) {
      const dismissed = item.dismissed ? "[dismissed] " : "";
      parts.push("", `### ${item.id} (${IMPACT_LABEL}) [${item.tier}] ${dismissed}${item.summary}`);
      if (item.affects.length > 0) {
        parts.push(`Affects: ${item.affects.join(", ")}`);
      }
      if (item.body.length > 0) {
        parts.push("", item.body);
      }
    }
  }

  parts.push("", "## Observed Facts");
  if (factsRes.items.length > 0) {
    parts.push("");
    for (const fact of factsRes.items) parts.push(`- ${fact}`);
  }

  parts.push("", "## Decisions");
  if (decisionsRes.items.length > 0) {
    parts.push("");
    for (const decision of decisionsRes.items) parts.push(`- ${decision}`);
  }

  return { ok: true, text: `${parts.join("\n")}\n` };
}

/**
 * @param {Record<string, unknown>} data
 * @param {Record<string, number>} keyLines
 * @param {{ allowArchived?: boolean }} [options]
 * @returns {{
 *   frontmatter: {
 *     task_id: string,
 *     status: AuditStatus,
 *     head_sha: string | null,
 *     ticket_updated_at: string | null,
 *     code_status: AuditCodeStatus | null,
 *     features_touched: string[],
 *     rules_touched: string[],
 *     code_touched: string[],
 *     source_commits: string[],
 *     tiers_audited: AuditTier[],
 *     source_statuses: string[],
 *     input_digests: string[],
 *   }
 * } | { refusal: AuditRefusal }}
 */
function validateFrontmatter(data, keyLines, options = { allowArchived: false }) {
  for (const key of Object.keys(data)) {
    if (!ALL_FRONTMATTER_KEYS.includes(key)) {
      return {
        refusal: makeRefusal("audit_invalid_frontmatter", `Unexpected frontmatter key \`${key}\`.`, {
          field: key,
          line: keyLines[key] ?? 2,
        }),
      };
    }
  }
  for (const key of REQUIRED_KEYS) {
    if (!Object.hasOwn(data, key)) {
      return { refusal: makeRefusal("audit_invalid_frontmatter", `Missing required frontmatter key \`${key}\`.`, { field: key }) };
    }
  }

  const taskId = data.task_id;
  if (typeof taskId !== "string" || !isValidTaskId(taskId)) {
    return {
      refusal: makeRefusal("audit_invalid_frontmatter", "`task_id` must be a quoted string matching TASK_ID.", {
        field: "task_id",
        value: taskId,
        line: keyLines.task_id ?? 2,
      }),
    };
  }

  const status = data.status;
  if (status === "archived" && options.allowArchived !== true) {
    return {
      refusal: makeRefusal("audit_archived_immutable", "Archived audit files (`status: \"archived\"`) are immutable and cannot be loaded as active audits.", {
        field: "status",
        value: status,
        line: keyLines.status ?? 2,
      }),
    };
  }
  if (!isValidAuditStatus(status)) {
    return {
      refusal: makeRefusal("audit_invalid_frontmatter", "`status` must be `open`, `clean`, `settled`, or `archived`.", {
        field: "status",
        value: status,
        line: keyLines.status ?? 2,
      }),
    };
  }

  const headSha = data.head_sha;
  if (headSha !== null && (typeof headSha !== "string" || headSha.length === 0)) {
    return {
      refusal: makeRefusal("audit_invalid_frontmatter", "`head_sha` must be a non-empty string or `null`.", {
        field: "head_sha",
        line: keyLines.head_sha ?? 2,
      }),
    };
  }

  const ticketUpdatedAt = Object.hasOwn(data, "ticket_updated_at") ? data.ticket_updated_at : null;
  if (ticketUpdatedAt !== null && (typeof ticketUpdatedAt !== "string" || ticketUpdatedAt.length === 0)) {
    return {
      refusal: makeRefusal("audit_invalid_frontmatter", "`ticket_updated_at` must be a non-empty string or `null`.", {
        field: "ticket_updated_at",
        line: keyLines.ticket_updated_at ?? 2,
      }),
    };
  }

  const codeStatus = Object.hasOwn(data, "code_status") ? data.code_status : null;
  if (codeStatus !== null && !isValidAuditCodeStatus(codeStatus)) {
    return {
      refusal: makeRefusal(
        "audit_invalid_frontmatter",
        `\`code_status\` must be one of ${AUDIT_CODE_STATUSES.join(", ")} or \`null\`.`,
        {
          field: "code_status",
          value: codeStatus,
          line: keyLines.code_status ?? 2,
        },
      ),
    };
  }

  const inputDigests = validateStringList(data.input_digests, "input_digests", keyLines.input_digests);
  if ("refusal" in inputDigests) return inputDigests;

  const featuresTouched = Object.hasOwn(data, "features_touched")
    ? validateStringList(data.features_touched, "features_touched", keyLines.features_touched)
    : { items: [] };
  if ("refusal" in featuresTouched) return featuresTouched;

  const rulesTouched = Object.hasOwn(data, "rules_touched")
    ? validateStringList(data.rules_touched, "rules_touched", keyLines.rules_touched)
    : { items: [] };
  if ("refusal" in rulesTouched) return rulesTouched;

  const codeTouched = Object.hasOwn(data, "code_touched")
    ? validateStringList(data.code_touched, "code_touched", keyLines.code_touched)
    : { items: [] };
  if ("refusal" in codeTouched) return codeTouched;

  const sourceCommits = Object.hasOwn(data, "source_commits")
    ? validateAndNormalizeSourceCommits(data.source_commits, keyLines.source_commits)
    : { items: [] };
  if ("refusal" in sourceCommits) return sourceCommits;

  const tiersAudited = Object.hasOwn(data, "tiers_audited")
    ? validateAndNormalizeTiersAudited(data.tiers_audited, keyLines.tiers_audited)
    : { items: /** @type {AuditTier[]} */ ([]) };
  if ("refusal" in tiersAudited) return tiersAudited;

  const sourceStatuses = Object.hasOwn(data, "source_statuses")
    ? validateAndNormalizeSourceStatuses(data.source_statuses, keyLines.source_statuses)
    : { items: [] };
  if ("refusal" in sourceStatuses) return sourceStatuses;

  return {
    frontmatter: {
      task_id: taskId,
      status,
      head_sha: headSha,
      ticket_updated_at: ticketUpdatedAt,
      code_status: codeStatus,
      features_touched: featuresTouched.items,
      rules_touched: rulesTouched.items,
      code_touched: codeTouched.items,
      source_commits: sourceCommits.items,
      tiers_audited: tiersAudited.items,
      source_statuses: sourceStatuses.items,
      input_digests: inputDigests.items,
    },
  };
}

/**
 * @param {unknown} value
 * @param {string} field
 * @param {number | undefined} line
 * @returns {{ items: string[] } | { refusal: AuditRefusal }}
 */
function validateStringList(value, field, line) {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && item.length > 0)) {
    return {
      refusal: makeRefusal("audit_invalid_frontmatter", `\`${field}\` must be a list of non-empty strings.`, {
        field,
        ...(line !== undefined && { line }),
      }),
    };
  }
  return { items: [...value] };
}

/**
 * Parses and validates `<slug>=<value>` list entries with unique slugs, returning `byCodeUnit`-sorted canonical strings.
 * @param {unknown} value
 * @param {string} field
 * @param {number | undefined} line
 * @param {(rhs: string) => string | null} normalizeRhs
 * @param {string} rhsHint
 * @param {string} [refusalCode]
 * @returns {{ items: string[] } | { refusal: AuditRefusal }}
 */
function validateKeyedRepoEntries(value, field, line, normalizeRhs, rhsHint, refusalCode = "audit_invalid_frontmatter") {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && item.length > 0)) {
    return {
      refusal: makeRefusal(refusalCode, `\`${field}\` must be a list of \`<slug>=${rhsHint}\` strings.`, {
        field,
        ...(line !== undefined && { line }),
      }),
    };
  }
  /** @type {Set<string>} */
  const seenSlugs = new Set();
  /** @type {string[]} */
  const items = [];
  for (const raw of value) {
    const eqIdx = raw.indexOf("=");
    if (eqIdx <= 0) {
      return {
        refusal: makeRefusal(refusalCode, `Invalid entry \`${raw}\` in \`${field}\`: expected \`<slug>=${rhsHint}\`.`, {
          field,
          value: raw,
          ...(line !== undefined && { line }),
        }),
      };
    }
    const slug = raw.slice(0, eqIdx);
    const rhsRaw = raw.slice(eqIdx + 1);
    if (!isSourceCommitSlug(slug)) {
      return {
        refusal: makeRefusal(refusalCode, `Invalid source repo slug \`${slug}\` in \`${field}\`.`, {
          field,
          slug,
          ...(line !== undefined && { line }),
        }),
      };
    }
    const rhs = normalizeRhs(rhsRaw);
    if (rhs === null) {
      return {
        refusal: makeRefusal(refusalCode, `Invalid value \`${rhsRaw}\` for slug \`${slug}\` in \`${field}\` (expected ${rhsHint}).`, {
          field,
          slug,
          value: rhsRaw,
          ...(line !== undefined && { line }),
        }),
      };
    }
    if (seenSlugs.has(slug)) {
      return {
        refusal: makeRefusal(refusalCode, `Duplicate slug \`${slug}\` in \`${field}\`.`, {
          field,
          slug,
          ...(line !== undefined && { line }),
        }),
      };
    }
    seenSlugs.add(slug);
    items.push(`${slug}=${rhs}`);
  }
  items.sort(byCodeUnit);
  return { items };
}

/**
 * Validates and normalizes `<slug>=<40-hex-sha>` `source_commits` entries, rejecting invalid or
 * duplicate slugs, lowercasing SHAs, and sorting canonically with `byCodeUnit`.
 * @param {unknown} value
 * @param {number | undefined} [line]
 * @param {string} [refusalCode]
 * @returns {{ items: string[] } | { refusal: AuditRefusal }}
 */
export function validateAndNormalizeSourceCommits(value, line, refusalCode = "audit_invalid_frontmatter") {
  return validateKeyedRepoEntries(
    value,
    "source_commits",
    line,
    (rhs) => {
      const lower = rhs.toLowerCase();
      return GIT_SHA40.test(lower) ? lower : null;
    },
    "<40-hex-sha>",
    refusalCode,
  );
}

/**
 * @param {unknown} value
 * @param {number | undefined} line
 * @returns {{ items: string[] } | { refusal: AuditRefusal }}
 */
function validateAndNormalizeSourceStatuses(value, line) {
  return validateKeyedRepoEntries(
    value,
    "source_statuses",
    line,
    (rhs) => (isValidAuditSourceStatus(rhs) ? rhs : null),
    AUDIT_SOURCE_STATUSES.join(" | "),
  );
}

/**
 * @param {unknown} value
 * @param {number | undefined} line
 * @returns {{ items: AuditTier[] } | { refusal: AuditRefusal }}
 */
function validateAndNormalizeTiersAudited(value, line) {
  if (!Array.isArray(value)) {
    return {
      refusal: makeRefusal("audit_invalid_frontmatter", "`tiers_audited` must be a list of audit tier names.", {
        field: "tiers_audited",
        ...(line !== undefined && { line }),
      }),
    };
  }
  /** @type {Set<AuditTier>} */
  const seen = new Set();
  for (const item of value) {
    if (!isValidAuditTier(item)) {
      return {
        refusal: makeRefusal(
          "audit_invalid_frontmatter",
          `Invalid tier \`${String(item)}\` in \`tiers_audited\` (expected one of ${AUDIT_TIERS.join(", ")}).`,
          {
            field: "tiers_audited",
            value: item,
            ...(line !== undefined && { line }),
          },
        ),
      };
    }
    seen.add(item);
  }
  return { items: AUDIT_TIERS.filter((tier) => seen.has(tier)) };
}

/**
 * @param {readonly string[]} lines
 * @param {number} bodyStartLine 1-based line of closing `---`
 * @param {readonly import("../markdown.mjs").MarkdownElement[]} elements
 * @returns {{ verified: AuditVerifiedItem[], findings: AuditFinding[], impacts: AuditImpactItem[], observed_facts: string[], decisions: string[] } | { refusal: AuditRefusal }}
 */
function parseBody(lines, bodyStartLine, elements) {
  /** @type {Array<{ section: AuditSection, headingLine: number, contentStartIdx: number, endIdx: number }>} */
  const sections = [];
  /** @type {Set<AuditSection>} */
  const seenSections = new Set();
  /** @type {import("../markdown.mjs").MarkdownHeadingElement[]} */
  const findingHeadings = [];
  /** @type {import("../markdown.mjs").MarkdownHeadingElement[]} */
  const verifiedHeadings = [];
  /** @type {import("../markdown.mjs").MarkdownHeadingElement[]} */
  const impactHeadings = [];

  for (const el of elements) {
    if (el.kind !== "heading") continue;
    if (el.level === 1) {
      return {
        refusal: makeRefusal("audit_invalid_finding", "Level-1 `#` headings are not allowed in audit files.", { line: el.line }),
      };
    }
    if (el.level === 2) {
      if (!isAuditSection(el.text)) {
        return {
          refusal: makeRefusal("audit_invalid_finding", `Section \`## ${el.text}\` is not allowed in audit files.`, {
            section: el.text,
            line: el.line,
          }),
        };
      }
      if (seenSections.has(el.text)) {
        return {
          refusal: makeRefusal("audit_invalid_finding", `Duplicate section \`## ${el.text}\`.`, {
            section: el.text,
            line: el.line,
          }),
        };
      }
      seenSections.add(el.text);
      if (sections.length > 0) sections[sections.length - 1].endIdx = el.line - 1;
      sections.push({ section: el.text, headingLine: el.line, contentStartIdx: el.line, endIdx: lines.length });
      continue;
    }
    if (el.level === 3) {
      const currentSection = sections.length > 0 ? sections[sections.length - 1].section : null;
      if (currentSection !== "Findings" && currentSection !== "Verified" && currentSection !== "Impact") {
        return {
          refusal: makeRefusal("audit_invalid_finding", "`###` headings are only allowed inside `## Verified`, `## Findings`, and `## Impact`.", { line: el.line }),
        };
      }
      if (currentSection === "Verified") verifiedHeadings.push(el);
      else if (currentSection === "Findings") findingHeadings.push(el);
      else impactHeadings.push(el);
    }
  }

  const preambleEnd = sections.length > 0 ? sections[0].headingLine - 1 : lines.length;
  for (let i = bodyStartLine; i < preambleEnd; i++) {
    if (lines[i].trim() !== "") {
      return {
        refusal: makeRefusal("audit_invalid_finding", "Body content before the first `##` section is not allowed.", { line: i + 1 }),
      };
    }
  }

  /** @type {AuditVerifiedItem[]} */
  let verified = [];
  /** @type {AuditFinding[]} */
  let findings = [];
  /** @type {AuditImpactItem[]} */
  let impacts = [];
  /** @type {string[]} */
  let observed_facts = [];
  /** @type {string[]} */
  let decisions = [];

  for (const sec of sections) {
    if (sec.section === "Verified") {
      const parsedVerified = parseVerifiedSection(lines, sec.contentStartIdx, sec.endIdx, verifiedHeadings);
      if ("refusal" in parsedVerified) return parsedVerified;
      verified = parsedVerified.verified;
    } else if (sec.section === "Findings") {
      const parsedFindings = parseFindingsSection(lines, sec.contentStartIdx, sec.endIdx, findingHeadings);
      if ("refusal" in parsedFindings) return parsedFindings;
      findings = parsedFindings.findings;
    } else if (sec.section === "Impact") {
      const parsedImpact = parseImpactSection(lines, sec.contentStartIdx, sec.endIdx, impactHeadings);
      if ("refusal" in parsedImpact) return parsedImpact;
      impacts = parsedImpact.impacts;
    } else if (sec.section === "Observed Facts") {
      observed_facts = parseBulletLines(lines, sec.contentStartIdx, sec.endIdx);
    } else if (sec.section === "Decisions") {
      decisions = parseBulletLines(lines, sec.contentStartIdx, sec.endIdx);
    }
  }

  return { verified, findings, impacts, observed_facts, decisions };
}

/**
 * @param {readonly string[]} lines
 * @param {number} sectionStartIdx
 * @param {number} sectionEndIdx
 * @param {readonly import("../markdown.mjs").MarkdownHeadingElement[]} headings
 * @returns {{ findings: AuditFinding[] } | { refusal: AuditRefusal }}
 */
function parseFindingsSection(lines, sectionStartIdx, sectionEndIdx, headings) {
  const firstHeadingIdx = headings.length > 0 ? headings[0].line - 1 : sectionEndIdx;
  for (let i = sectionStartIdx; i < firstHeadingIdx; i++) {
    if (lines[i].trim() !== "") {
      return {
        refusal: makeRefusal("audit_invalid_finding", "Prose before the first finding heading in `## Findings` is not allowed.", { line: i + 1 }),
      };
    }
  }

  /** @type {AuditFinding[]} */
  const findings = [];
  /** @type {Set<string>} */
  const seenIds = new Set();
  /** @type {Record<FindingPrefix, number>} */
  const lastNumber = { C: 0, G: 0, W: 0, Q: 0 };

  for (let idx = 0; idx < headings.length; idx++) {
    const el = headings[idx];
    const endIdx = idx + 1 < headings.length ? headings[idx + 1].line - 1 : sectionEndIdx;
    const match = el.text.match(FINDING_HEADING);
    if (!match) {
      return {
        refusal: makeRefusal("audit_invalid_finding", `Malformed finding heading: \`${el.text}\`.`, { line: el.line }),
      };
    }
    const prefix = match[1];
    if (!isFindingPrefix(prefix)) {
      return {
        refusal: makeRefusal("audit_invalid_finding", `Unknown finding prefix \`${prefix}\`.`, { line: el.line }),
      };
    }
    const num = Number(match[2]);
    if (!Number.isInteger(num) || num < 1) {
      return {
        refusal: makeRefusal("audit_invalid_finding", `Finding number must be >= 01 in \`${prefix}-${match[2]}\`.`, { line: el.line }),
      };
    }
    const id = `${prefix}-${match[2]}`;
    const label = match[3];
    if (FINDING_LABELS[prefix] !== label) {
      return {
        refusal: makeRefusal("audit_invalid_finding", `Expected label \`(${FINDING_LABELS[prefix]})\` for \`${id}\`.`, {
          id,
          label,
          line: el.line,
        }),
      };
    }
    /** @type {FindingPriority | null} */
    let priority = null;
    let token = match[4];
    let rest = match[5] ?? "";
    if (isValidFindingPriority(token)) {
      priority = token;
      const second = rest.match(STATUS_BRACKET);
      if (!second) {
        return {
          refusal: makeRefusal("audit_invalid_token", `Priority \`[${token}]\` on \`${id}\` must be followed by a \`[<status>]\` token.`, {
            id,
            prefix,
            token,
            line: el.line,
          }),
        };
      }
      token = second[1];
      rest = second[2] ?? "";
    } else if (!isValidFindingToken(prefix, token) && PRIORITY_SHAPED.test(token)) {
      return {
        refusal: makeRefusal("audit_invalid_token", `Priority token \`[${token}]\` on \`${id}\` must be one of ${FINDING_PRIORITIES.join(", ")}.`, {
          id,
          prefix,
          token,
          line: el.line,
        }),
      };
    }
    const summary = rest.trim();
    if (!isValidFindingToken(prefix, token)) {
      return {
        refusal: makeRefusal("audit_invalid_token", `Status token \`[${token}]\` is not allowed on \`${id}\`.`, {
          id,
          prefix,
          token,
          line: el.line,
        }),
      };
    }
    if (summary.length === 0) {
      return {
        refusal: makeRefusal("audit_invalid_finding", `Finding \`${id}\` must have a non-empty summary.`, { id, line: el.line }),
      };
    }
    if (seenIds.has(id)) {
      return {
        refusal: makeRefusal("audit_invalid_finding", `Duplicate finding ID \`${id}\`.`, { id, line: el.line }),
      };
    }
    if (num <= lastNumber[prefix]) {
      return {
        refusal: makeRefusal("audit_invalid_finding", `Non-monotonic finding ID \`${id}\`: expected > ${lastNumber[prefix]}.`, {
          id,
          line: el.line,
        }),
      };
    }
    seenIds.add(id);
    lastNumber[prefix] = num;

    /** @type {string[]} */
    let implicates = [];
    let bodyFrom = el.line; // 0-based index of line immediately following `el.line` (1-based)
    if (bodyFrom < endIdx) {
      const impMatch = lines[bodyFrom].match(IMPLICATES_LINE);
      if (impMatch) {
        if (prefix !== "C") {
          return {
            refusal: makeRefusal("audit_invalid_finding", `\`Implicates:\` is only valid beneath \`### C-xx\` headings, not \`${id}\`.`, {
              id,
              line: bodyFrom + 1,
            }),
          };
        }
        const raw = impMatch[1].trim();
        if (raw.length === 0) {
          return {
            refusal: makeRefusal("audit_invalid_finding", "`Implicates:` must list at least one `rule_<8>` or `feature:<slug>` target.", {
              id,
              line: bodyFrom + 1,
            }),
          };
        }
        const targets = raw.split(",").map((s) => s.trim());
        if (targets.some((t) => !isValidImplicateTarget(t))) {
          return {
            refusal: makeRefusal("audit_invalid_finding", `Malformed \`Implicates:\` target on \`${id}\`.`, {
              id,
              line: bodyFrom + 1,
            }),
          };
        }
        implicates = [...new Set(targets)];
        bodyFrom++;
      } else if (AFFECTS_LINE.test(lines[bodyFrom])) {
        return {
          refusal: makeRefusal("audit_invalid_finding", `\`Affects:\` is only valid beneath \`### I-xx\` headings, not \`${id}\`.`, {
            id,
            line: bodyFrom + 1,
          }),
        };
      }
    }

    const body = lines.slice(bodyFrom, endIdx).join("\n").trim();
    findings.push({ id, prefix, number: num, label, status: token, priority, summary, implicates, body, line: el.line });
  }

  return { findings };
}

/**
 * @param {readonly string[]} lines
 * @param {number} sectionStartIdx
 * @param {number} sectionEndIdx
 * @param {readonly import("../markdown.mjs").MarkdownHeadingElement[]} headings
 * @returns {{ verified: AuditVerifiedItem[] } | { refusal: AuditRefusal }}
 */
function parseVerifiedSection(lines, sectionStartIdx, sectionEndIdx, headings) {
  const firstHeadingIdx = headings.length > 0 ? headings[0].line - 1 : sectionEndIdx;
  for (let i = sectionStartIdx; i < firstHeadingIdx; i++) {
    if (lines[i].trim() !== "") {
      return {
        refusal: makeRefusal("audit_invalid_finding", "Prose before the first verified heading in `## Verified` is not allowed.", { line: i + 1 }),
      };
    }
  }

  /** @type {AuditVerifiedItem[]} */
  const verified = [];
  /** @type {Set<string>} */
  const seenIds = new Set();
  let lastNumber = 0;

  for (let idx = 0; idx < headings.length; idx++) {
    const el = headings[idx];
    const endIdx = idx + 1 < headings.length ? headings[idx + 1].line - 1 : sectionEndIdx;
    const match = el.text.match(VERIFIED_HEADING);
    if (!match) {
      return {
        refusal: makeRefusal("audit_invalid_finding", `Malformed verified heading: \`${el.text}\`.`, { line: el.line }),
      };
    }
    const num = Number(match[1]);
    const id = `V-${match[1]}`;
    if (!Number.isInteger(num) || num < 1) {
      return { refusal: makeRefusal("audit_invalid_finding", `Verified number must be >= 01 in \`${id}\`.`, { id, line: el.line }) };
    }
    if (match[2] !== VERIFIED_LABEL) {
      return {
        refusal: makeRefusal("audit_invalid_finding", `Expected label \`(${VERIFIED_LABEL})\` for \`${id}\`.`, { id, label: match[2], line: el.line }),
      };
    }
    const token = match[3];
    if (isValidFindingPriority(token) || PRIORITY_SHAPED.test(token)) {
      return {
        refusal: makeRefusal("audit_invalid_token", `Priority brackets are not allowed on \`${id}\`.`, { id, token, line: el.line }),
      };
    }
    const tokenRes = checkVerifiedToken(id, token);
    if (tokenRes !== null) return { refusal: { ...tokenRes, line: el.line } };
    const summary = (match[4] ?? "").trim();
    if (summary.length === 0) {
      return { refusal: makeRefusal("audit_invalid_finding", `Verified item \`${id}\` must have a non-empty summary.`, { id, line: el.line }) };
    }
    if (seenIds.has(id)) {
      return { refusal: makeRefusal("audit_invalid_finding", `Duplicate verified ID \`${id}\`.`, { id, line: el.line }) };
    }
    if (num <= lastNumber) {
      return {
        refusal: makeRefusal("audit_invalid_finding", `Non-monotonic verified ID \`${id}\`: expected > ${lastNumber}.`, { id, line: el.line }),
      };
    }
    seenIds.add(id);
    lastNumber = num;

    const bodyFrom = el.line;
    if (bodyFrom < endIdx && IMPLICATES_LINE.test(lines[bodyFrom])) {
      return {
        refusal: makeRefusal("audit_invalid_finding", `\`Implicates:\` is only valid beneath \`### C-xx\` headings, not \`${id}\`.`, {
          id,
          line: bodyFrom + 1,
        }),
      };
    }
    if (bodyFrom < endIdx && AFFECTS_LINE.test(lines[bodyFrom])) {
      return {
        refusal: makeRefusal("audit_invalid_finding", `\`Affects:\` is only valid beneath \`### I-xx\` headings, not \`${id}\`.`, {
          id,
          line: bodyFrom + 1,
        }),
      };
    }
    const body = lines.slice(bodyFrom, endIdx).join("\n").trim();
    verified.push({ id, number: num, status: token, summary, body, line: el.line });
  }

  return { verified };
}

/**
 * Whether a leading `[tag]` after `[<tier>]` (and optional `[dismissed]`) looks like an
 * audit priority, status, verified, or empty/unknown lowercase token rather than a summary prefix
 * like `[API]` or `[UI]`.
 * @param {string} tag
 * @returns {boolean}
 */
function isDisallowedImpactTokenTag(tag) {
  const trimmed = tag.trim();
  if (trimmed.length === 0) return true;
  if (PRIORITY_SHAPED.test(trimmed)) return true;
  if (
    trimmed === "open" ||
    trimmed === "deferred" ||
    trimmed === "pending-rule" ||
    trimmed === "invalidated" ||
    trimmed === "dismissed" ||
    /^resolved(?::.*)?$/.test(trimmed) ||
    /^(?:settled|matches):.*$/.test(trimmed)
  ) {
    return true;
  }
  return /^[a-z][a-z0-9_:-]*$/.test(trimmed);
}

/**
 * Checks a summary string for a disallowed leading bracket token (returns the offending `[tag]` or `null`).
 * @param {string} text
 * @returns {string | null}
 */
export function findDisallowedImpactLeadingBracket(text) {
  const match = text.trimStart().match(LEADING_BRACKET);
  if (!match) return null;
  return isDisallowedImpactTokenTag(match[1]) ? match[1] : null;
}

/**
 * @param {readonly string[]} lines
 * @param {number} sectionStartIdx
 * @param {number} sectionEndIdx
 * @param {readonly import("../markdown.mjs").MarkdownHeadingElement[]} headings
 * @returns {{ impacts: AuditImpactItem[] } | { refusal: AuditRefusal }}
 */
function parseImpactSection(lines, sectionStartIdx, sectionEndIdx, headings) {
  const firstHeadingIdx = headings.length > 0 ? headings[0].line - 1 : sectionEndIdx;
  for (let i = sectionStartIdx; i < firstHeadingIdx; i++) {
    if (lines[i].trim() !== "") {
      return {
        refusal: makeRefusal("audit_invalid_finding", "Prose before the first impact heading in `## Impact` is not allowed.", { line: i + 1 }),
      };
    }
  }

  /** @type {AuditImpactItem[]} */
  const impacts = [];
  /** @type {Set<string>} */
  const seenIds = new Set();
  /** @type {Set<number>} */
  const seenNumbers = new Set();

  for (let idx = 0; idx < headings.length; idx++) {
    const el = headings[idx];
    const endIdx = idx + 1 < headings.length ? headings[idx + 1].line - 1 : sectionEndIdx;
    const match = el.text.match(IMPACT_HEADING);
    if (!match) {
      return {
        refusal: makeRefusal("audit_invalid_finding", `Malformed impact heading: \`${el.text}\`.`, { line: el.line }),
      };
    }
    const num = Number(match[1]);
    const id = `I-${match[1]}`;
    if (!Number.isInteger(num) || num < 1) {
      return {
        refusal: makeRefusal("audit_invalid_finding", `Impact number must be >= 01 in \`${id}\`.`, { id, line: el.line }),
      };
    }
    if (match[2] !== IMPACT_LABEL) {
      return {
        refusal: makeRefusal("audit_invalid_finding", `Expected label \`(${IMPACT_LABEL})\` for \`${id}\`.`, {
          id,
          label: match[2],
          line: el.line,
        }),
      };
    }
    const tier = match[3];
    if (!isValidImpactTier(tier)) {
      return {
        refusal: makeRefusal("audit_invalid_token", `Impact tier \`[${tier}]\` is not allowed on \`${id}\`.`, {
          id,
          token: tier,
          line: el.line,
        }),
      };
    }

    let dismissed = false;
    let rest = (match[4] ?? "").trimStart();
    const firstBracket = rest.match(LEADING_BRACKET);
    if (firstBracket && firstBracket[1] === "dismissed") {
      dismissed = true;
      rest = (firstBracket[2] ?? "").trimStart();
    }
    const badTag = findDisallowedImpactLeadingBracket(rest);
    if (badTag !== null) {
      return {
        refusal: makeRefusal("audit_invalid_token", `Bracket token \`[${badTag}]\` is not allowed on \`${id}\`.`, {
          id,
          token: badTag,
          line: el.line,
        }),
      };
    }
    const summary = rest.trim();
    if (summary.length === 0) {
      return {
        refusal: makeRefusal("audit_invalid_finding", `Impact item \`${id}\` must have a non-empty summary.`, { id, line: el.line }),
      };
    }
    if (seenIds.has(id) || seenNumbers.has(num)) {
      return {
        refusal: makeRefusal("audit_invalid_finding", `Duplicate impact ID \`${id}\`.`, { id, line: el.line }),
      };
    }
    seenIds.add(id);
    seenNumbers.add(num);

    /** @type {string[]} */
    let affects = [];
    let bodyFrom = el.line; // 0-based index of line immediately following `el.line` (1-based)
    if (bodyFrom < endIdx) {
      if (IMPLICATES_LINE.test(lines[bodyFrom])) {
        return {
          refusal: makeRefusal("audit_invalid_finding", `\`Implicates:\` is only valid beneath \`### C-xx\` headings, not \`${id}\`.`, {
            id,
            line: bodyFrom + 1,
          }),
        };
      }
      const affMatch = lines[bodyFrom].match(AFFECTS_LINE);
      if (affMatch) {
        const raw = affMatch[1].trim();
        if (raw.length === 0) {
          return {
            refusal: makeRefusal("audit_invalid_finding", "`Affects:` must list at least one `feature:<slug>`, `rule_<8>`, or `tc_<8>` target.", {
              id,
              line: bodyFrom + 1,
            }),
          };
        }
        const targets = raw.split(",").map((s) => s.trim());
        const badTarget = targets.find((t) => !isValidImpactTarget(t));
        if (badTarget !== undefined) {
          return {
            refusal: makeRefusal("audit_invalid_token", `Malformed \`Affects:\` target \`${badTarget}\` on \`${id}\`.`, {
              id,
              target: badTarget,
              token: badTarget,
              line: bodyFrom + 1,
            }),
          };
        }
        affects = [...new Set(targets)];
        bodyFrom++;
      }
    }

    const body = lines.slice(bodyFrom, endIdx).join("\n").trim();
    impacts.push({ id, number: num, tier, dismissed, affects, summary, body, line: el.line });
  }

  return { impacts };
}

/**
 * Validates a `V-xx` status token, rejecting duplicate Rule IDs inside `matches:` / `settled:` lists.
 * @param {string} id
 * @param {string} token
 * @returns {AuditRefusal | null}
 */
function checkVerifiedToken(id, token) {
  if (!isValidVerifiedToken(token)) {
    return makeRefusal("audit_invalid_token", `Status token \`[${token}]\` is not allowed on \`${id}\`.`, { id, prefix: "V", token });
  }
  const ids = settledRuleIds(token).length > 0 ? settledRuleIds(token) : matchedRuleIds(token);
  if (new Set(ids).size !== ids.length) {
    return makeRefusal("audit_invalid_token", `Status token \`[${token}]\` on \`${id}\` lists a Rule ID more than once.`, { id, prefix: "V", token });
  }
  return null;
}

/**
 * @param {readonly string[]} lines
 * @param {number} fromIdx
 * @param {number} endIdx
 * @returns {string[]}
 */
function parseBulletLines(lines, fromIdx, endIdx) {
  /** @type {string[]} */
  const items = [];
  for (let i = fromIdx; i < endIdx; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    items.push(trimmed.startsWith("- ") ? trimmed.slice(2).trim() : trimmed);
  }
  return items;
}

/**
 * @param {AuditDocInput} doc
 * @returns {{ text: string } | { refusal: AuditRefusal }}
 */
function renderFrontmatter(doc) {
  if (!isValidTaskId(doc.task_id)) {
    return { refusal: makeRefusal("invalid_task_id", "Invalid `task_id`.", { task_id: doc.task_id }) };
  }
  if (!isValidAuditStatus(doc.status)) {
    return { refusal: makeRefusal("audit_invalid_frontmatter", "Invalid audit `status`.", { status: doc.status }) };
  }
  if (doc.head_sha !== null && (typeof doc.head_sha !== "string" || doc.head_sha.length === 0)) {
    return { refusal: makeRefusal("audit_invalid_frontmatter", "`head_sha` must be a non-empty string or `null`.", { field: "head_sha" }) };
  }
  const ticketUpdatedAt = doc.ticket_updated_at ?? null;
  if (ticketUpdatedAt !== null && (typeof ticketUpdatedAt !== "string" || ticketUpdatedAt.length === 0)) {
    return { refusal: makeRefusal("audit_invalid_frontmatter", "`ticket_updated_at` must be a non-empty string or `null`.", { field: "ticket_updated_at" }) };
  }
  const codeStatus = doc.code_status ?? null;
  if (codeStatus !== null && !isValidAuditCodeStatus(codeStatus)) {
    return {
      refusal: makeRefusal(
        "audit_invalid_frontmatter",
        `\`code_status\` must be one of ${AUDIT_CODE_STATUSES.join(", ")} or \`null\`.`,
        { field: "code_status", value: codeStatus },
      ),
    };
  }

  /** @type {Record<string, string | null>} */
  const scalarValues = {
    task_id: doc.task_id,
    status: doc.status,
    head_sha: doc.head_sha,
    ticket_updated_at: ticketUpdatedAt,
    code_status: codeStatus,
  };

  /** @type {Record<string, string[]>} */
  const listValues = {
    features_touched: [],
    rules_touched: [],
    code_touched: [],
    source_commits: [],
    tiers_audited: [],
    source_statuses: [],
    input_digests: [],
  };

  for (const key of /** @type {const} */ (["features_touched", "rules_touched", "code_touched"])) {
    const res = validateStringList(doc[key] ?? [], key, undefined);
    if ("refusal" in res) return res;
    listValues[key] = res.items;
  }

  const sourceCommitsRes = validateAndNormalizeSourceCommits(doc.source_commits ?? [], undefined);
  if ("refusal" in sourceCommitsRes) return sourceCommitsRes;
  listValues.source_commits = sourceCommitsRes.items;

  const tiersAuditedRes = validateAndNormalizeTiersAudited(doc.tiers_audited ?? [], undefined);
  if ("refusal" in tiersAuditedRes) return tiersAuditedRes;
  listValues.tiers_audited = tiersAuditedRes.items;

  const sourceStatusesRes = validateAndNormalizeSourceStatuses(doc.source_statuses ?? [], undefined);
  if ("refusal" in sourceStatusesRes) return sourceStatusesRes;
  listValues.source_statuses = sourceStatusesRes.items;

  const inputDigestsRes = validateStringList(doc.input_digests, "input_digests", undefined);
  if ("refusal" in inputDigestsRes) return inputDigestsRes;
  listValues.input_digests = inputDigestsRes.items;

  /** @type {Record<string, string | null | string[]>} */
  const expected = {};
  /** @type {string[]} */
  const yamlLines = [];
  for (const key of [...REQUIRED_KEYS.slice(0, 3), ...NULLABLE_SCALAR_KEYS]) {
    const val = scalarValues[key];
    if (val === null && OMIT_WHEN_EMPTY_FRONTMATTER_KEYS.has(key)) continue;
    expected[key] = val;
    if (val === null) {
      yamlLines.push(`${key}: null`);
    } else {
      if (hasControlOrBreak(val)) {
        return { refusal: makeRefusal("audit_invalid_frontmatter", `\`${key}\` contains line breaks or control characters.`, { field: key }) };
      }
      yamlLines.push(`${key}: ${quote(val)}`);
    }
  }
  for (const key of [...OPTIONAL_LIST_KEYS, "input_digests"]) {
    const list = listValues[key];
    if (list.length === 0 && OMIT_WHEN_EMPTY_FRONTMATTER_KEYS.has(key)) continue;
    expected[key] = list;
    if (list.length === 0) {
      yamlLines.push(`${key}: []`);
      continue;
    }
    yamlLines.push(`${key}:`);
    for (const item of list) {
      if (hasControlOrBreak(item)) {
        return { refusal: makeRefusal("audit_invalid_frontmatter", `\`${key}\` item contains line breaks or control characters.`, { field: key }) };
      }
      yamlLines.push(`  - ${quote(item)}`);
    }
  }

  const yamlText = yamlLines.join("\n");
  const back = parseYaml(yamlText, 2);
  if (back.errors.length > 0 || !frontmatterEquals(back.data, expected)) {
    return {
      refusal: makeRefusal("audit_invalid_frontmatter", "Audit frontmatter failed canonical YAML round-trip check."),
    };
  }
  return { text: `---\n${yamlText}\n---` };
}

/**
 * @param {readonly AuditFindingInput[]} inputs
 * @returns {{ findings: AuditFinding[] } | { refusal: AuditRefusal }}
 */
function validateAndNormalizeFindings(inputs) {
  if (!Array.isArray(inputs)) {
    return { refusal: makeRefusal("audit_invalid_finding", "`findings` must be an array.") };
  }
  /** @type {AuditFinding[]} */
  const findings = [];
  /** @type {Set<string>} */
  const seenIds = new Set();
  /** @type {Record<FindingPrefix, number>} */
  const lastNumber = { C: 0, G: 0, W: 0, Q: 0 };

  for (const item of inputs) {
    const idMatch = typeof item.id === "string" ? item.id.match(FINDING_ID) : null;
    if (!idMatch) {
      return { refusal: makeRefusal("audit_invalid_finding", `Invalid finding ID \`${String(item.id)}\`.`, { id: item.id }) };
    }
    const prefix = /** @type {FindingPrefix} */ (idMatch[1]);
    if (item.prefix !== undefined && item.prefix !== prefix) {
      return { refusal: makeRefusal("audit_invalid_finding", `Finding prefix \`${item.prefix}\` disagrees with \`${item.id}\`.`, { id: item.id }) };
    }
    const num = Number(idMatch[2]);
    if (!Number.isInteger(num) || num < 1) {
      return { refusal: makeRefusal("audit_invalid_finding", `Finding number must be >= 01 in \`${item.id}\`.`, { id: item.id }) };
    }
    if (item.number !== undefined && item.number !== num) {
      return { refusal: makeRefusal("audit_invalid_finding", `Finding number \`${item.number}\` disagrees with \`${item.id}\`.`, { id: item.id }) };
    }
    const label = FINDING_LABELS[prefix];
    if (item.label !== undefined && item.label !== label) {
      return { refusal: makeRefusal("audit_invalid_finding", `Finding label \`${item.label}\` disagrees with \`${label}\`.`, { id: item.id }) };
    }
    if (!isValidFindingToken(prefix, item.status)) {
      return {
        refusal: makeRefusal("audit_invalid_token", `Status token \`[${item.status}]\` is not allowed on \`${item.id}\`.`, {
          id: item.id,
          prefix,
          token: item.status,
        }),
      };
    }
    const priority = item.priority ?? null;
    if (priority !== null && !isValidFindingPriority(priority)) {
      return {
        refusal: makeRefusal("audit_invalid_token", `Priority \`${String(priority)}\` is not allowed on \`${item.id}\`.`, {
          id: item.id,
          prefix,
          token: priority,
        }),
      };
    }
    if (typeof item.summary !== "string" || item.summary.trim().length === 0 || hasControlOrBreak(item.summary)) {
      return {
        refusal: makeRefusal("audit_invalid_finding", `Finding \`${item.id}\` summary must be a non-empty single line.`, { id: item.id }),
      };
    }
    if (seenIds.has(item.id)) {
      return { refusal: makeRefusal("audit_invalid_finding", `Duplicate finding ID \`${item.id}\`.`, { id: item.id }) };
    }
    if (num <= lastNumber[prefix]) {
      return { refusal: makeRefusal("audit_invalid_finding", `Non-monotonic finding ID \`${item.id}\`.`, { id: item.id }) };
    }
    seenIds.add(item.id);
    lastNumber[prefix] = num;

    const rawImplicates = item.implicates ?? [];
    if (!Array.isArray(rawImplicates)) {
      return { refusal: makeRefusal("audit_invalid_finding", `\`implicates\` must be an array on \`${item.id}\`.`, { id: item.id }) };
    }
    if (rawImplicates.length > 0 && prefix !== "C") {
      return {
        refusal: makeRefusal("audit_invalid_finding", `\`implicates\` is only allowed on \`C-xx\` findings, not \`${item.id}\`.`, { id: item.id }),
      };
    }
    if (rawImplicates.some((t) => !isValidImplicateTarget(t))) {
      return {
        refusal: makeRefusal("audit_invalid_finding", `Malformed \`implicates\` target on \`${item.id}\`.`, { id: item.id }),
      };
    }

    const body = item.body === undefined ? "" : normalizeText(item.body).trim();
    findings.push({
      id: item.id,
      prefix,
      number: num,
      label,
      status: canonicalStatus(item.status),
      priority,
      summary: item.summary.trim(),
      implicates: [...new Set(rawImplicates)],
      body,
      line: item.line ?? 0,
    });
  }

  findings.sort(compareFindingsForDisk);
  return { findings };
}

/**
 * Canonicalizes a multi-Rule `settled:` token (sorted, deduplicated); other tokens pass through.
 * @param {string} status
 * @returns {string}
 */
function canonicalStatus(status) {
  const ids = settledRuleIds(status);
  return ids.length > 0 ? formatRuleToken("settled", ids) : status;
}

/**
 * @param {readonly AuditVerifiedItemInput[]} inputs
 * @returns {{ verified: AuditVerifiedItem[] } | { refusal: AuditRefusal }}
 */
function validateAndNormalizeVerified(inputs) {
  if (!Array.isArray(inputs)) {
    return { refusal: makeRefusal("audit_invalid_finding", "`verified` must be an array.") };
  }
  /** @type {AuditVerifiedItem[]} */
  const verified = [];
  /** @type {Set<string>} */
  const seenIds = new Set();
  let lastNumber = 0;

  for (const item of inputs) {
    const idMatch = typeof item.id === "string" ? item.id.match(VERIFIED_ID) : null;
    if (!idMatch) {
      return { refusal: makeRefusal("audit_invalid_finding", `Invalid verified ID \`${String(item.id)}\`.`, { id: item.id }) };
    }
    const num = Number(idMatch[1]);
    if (!Number.isInteger(num) || num < 1) {
      return { refusal: makeRefusal("audit_invalid_finding", `Verified number must be >= 01 in \`${item.id}\`.`, { id: item.id }) };
    }
    if (item.number !== undefined && item.number !== num) {
      return { refusal: makeRefusal("audit_invalid_finding", `Verified number \`${item.number}\` disagrees with \`${item.id}\`.`, { id: item.id }) };
    }
    if (typeof item.status !== "string" || !isValidVerifiedToken(item.status)) {
      return {
        refusal: makeRefusal("audit_invalid_token", `Status token \`[${String(item.status)}]\` is not allowed on \`${item.id}\`.`, {
          id: item.id,
          prefix: "V",
          token: item.status,
        }),
      };
    }
    if (typeof item.summary !== "string" || item.summary.trim().length === 0 || hasControlOrBreak(item.summary)) {
      return {
        refusal: makeRefusal("audit_invalid_finding", `Verified item \`${item.id}\` summary must be a non-empty single line.`, { id: item.id }),
      };
    }
    if (seenIds.has(item.id)) {
      return { refusal: makeRefusal("audit_invalid_finding", `Duplicate verified ID \`${item.id}\`.`, { id: item.id }) };
    }
    if (num <= lastNumber) {
      return { refusal: makeRefusal("audit_invalid_finding", `Non-monotonic verified ID \`${item.id}\`.`, { id: item.id }) };
    }
    seenIds.add(item.id);
    lastNumber = num;

    const settled = settledRuleIds(item.status);
    const matched = matchedRuleIds(item.status);
    const status = settled.length > 0
      ? formatRuleToken("settled", settled)
      : matched.length > 0
        ? formatRuleToken("matches", matched)
        : item.status;
    const body = item.body === undefined ? "" : normalizeText(item.body).trim();
    verified.push({ id: item.id, number: num, status, summary: item.summary.trim(), body, line: item.line ?? 0 });
  }

  return { verified };
}

/**
 * @param {readonly AuditImpactItemInput[]} inputs
 * @returns {{ impacts: AuditImpactItem[] } | { refusal: AuditRefusal }}
 */
function validateAndNormalizeImpacts(inputs) {
  if (!Array.isArray(inputs)) {
    return { refusal: makeRefusal("audit_invalid_finding", "`impacts` must be an array.") };
  }
  /** @type {AuditImpactItem[]} */
  const impacts = [];
  /** @type {Set<string>} */
  const seenIds = new Set();
  /** @type {Set<number>} */
  const seenNumbers = new Set();

  for (const item of inputs) {
    const idMatch = typeof item.id === "string" ? item.id.match(IMPACT_ID) : null;
    if (!idMatch) {
      return { refusal: makeRefusal("audit_invalid_finding", `Invalid impact ID \`${String(item.id)}\`.`, { id: item.id }) };
    }
    const num = Number(idMatch[1]);
    if (!Number.isInteger(num) || num < 1) {
      return { refusal: makeRefusal("audit_invalid_finding", `Impact number must be >= 01 in \`${item.id}\`.`, { id: item.id }) };
    }
    if (item.number !== undefined && item.number !== num) {
      return { refusal: makeRefusal("audit_invalid_finding", `Impact number \`${item.number}\` disagrees with \`${item.id}\`.`, { id: item.id }) };
    }
    if (!isValidImpactTier(item.tier)) {
      return {
        refusal: makeRefusal("audit_invalid_token", `Impact tier \`[${String(item.tier)}]\` is not allowed on \`${item.id}\`.`, {
          id: item.id,
          token: item.tier,
        }),
      };
    }
    const dismissed = item.dismissed ?? false;
    if (typeof dismissed !== "boolean") {
      return {
        refusal: makeRefusal("audit_invalid_token", `Impact \`dismissed\` flag on \`${item.id}\` must be a boolean.`, { id: item.id }),
      };
    }
    if (typeof item.summary !== "string" || item.summary.trim().length === 0 || hasControlOrBreak(item.summary)) {
      return {
        refusal: makeRefusal("audit_invalid_finding", `Impact item \`${item.id}\` summary must be a non-empty single line.`, { id: item.id }),
      };
    }
    const trimmedSummary = item.summary.trim();
    const badTag = findDisallowedImpactLeadingBracket(trimmedSummary);
    if (badTag !== null) {
      return {
        refusal: makeRefusal("audit_invalid_token", `Bracket token \`[${badTag}]\` is not allowed in summary of \`${item.id}\`.`, {
          id: item.id,
          token: badTag,
        }),
      };
    }
    if (seenIds.has(item.id) || seenNumbers.has(num)) {
      return { refusal: makeRefusal("audit_invalid_finding", `Duplicate impact ID \`${item.id}\`.`, { id: item.id }) };
    }
    seenIds.add(item.id);
    seenNumbers.add(num);

    const rawAffects = item.affects ?? [];
    if (!Array.isArray(rawAffects)) {
      return { refusal: makeRefusal("audit_invalid_finding", `\`affects\` must be an array on \`${item.id}\`.`, { id: item.id }) };
    }
    const badTarget = rawAffects.find((t) => !isValidImpactTarget(t));
    if (badTarget !== undefined) {
      return {
        refusal: makeRefusal("audit_invalid_token", `Malformed \`affects\` target \`${String(badTarget)}\` on \`${item.id}\`.`, {
          id: item.id,
          target: badTarget,
          token: badTarget,
        }),
      };
    }

    const body = item.body === undefined ? "" : normalizeText(item.body).trim();
    impacts.push({
      id: item.id,
      number: num,
      tier: item.tier,
      dismissed,
      affects: [...new Set(rawAffects)].sort(byCodeUnit),
      summary: trimmedSummary,
      body,
      line: item.line ?? 0,
    });
  }

  impacts.sort((a, b) => a.number - b.number);
  return { impacts };
}

/**
 * @param {readonly string[]} rawItems
 * @param {string} field
 * @returns {{ items: string[] } | { refusal: AuditRefusal }}
 */
function normalizeListSection(rawItems, field) {
  if (!Array.isArray(rawItems)) {
    return { refusal: makeRefusal("audit_invalid_finding", `\`${field}\` must be an array of strings.`, { field }) };
  }
  /** @type {string[]} */
  const items = [];
  for (const item of rawItems) {
    if (typeof item !== "string" || item.trim().length === 0 || hasControlOrBreak(item)) {
      return {
        refusal: makeRefusal("audit_invalid_finding", `Each entry in \`${field}\` must be a non-empty single-line string.`, { field }),
      };
    }
    items.push(item.trim());
  }
  return { items };
}

/**
 * @param {string} s
 * @returns {boolean}
 */
function hasControlOrBreak(s) {
  return LINE_BREAK.test(s) || CONTROL_CHARS.test(s);
}

/**
 * @param {Record<string, unknown>} actual
 * @param {Record<string, string | null | string[]>} expected
 * @returns {boolean}
 */
function frontmatterEquals(actual, expected) {
  const actualKeys = Object.keys(actual);
  const expectedKeys = Object.keys(expected);
  if (actualKeys.length !== expectedKeys.length) return false;
  for (const key of expectedKeys) {
    if (!Object.hasOwn(actual, key)) return false;
    const a = actual[key];
    const e = expected[key];
    if (Array.isArray(e)) {
      if (!Array.isArray(a) || a.length !== e.length) return false;
      for (let i = 0; i < e.length; i++) {
        if (a[i] !== e[i]) return false;
      }
    } else if (a !== e) {
      return false;
    }
  }
  return true;
}

/**
 * @param {unknown} value
 * @returns {value is AuditSection}
 */
function isAuditSection(value) {
  return typeof value === "string" && /** @type {readonly string[]} */ (AUDIT_SECTIONS).includes(value);
}

/**
 * @param {string} code
 * @param {string} hint
 * @param {Record<string, unknown>} [extra]
 * @returns {AuditRefusal}
 */
function makeRefusal(code, hint, extra = {}) {
  return { code, ...extra, hint };
}

/**
 * @param {string} code
 * @param {string} hint
 * @param {Record<string, unknown>} [extra]
 * @returns {{ ok: false, refusal: AuditRefusal }}
 */
function fail(code, hint, extra = {}) {
  return { ok: false, refusal: makeRefusal(code, hint, extra) };
}
