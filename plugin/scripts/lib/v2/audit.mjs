// @ts-check
// Single-writer `audit` mode engine for `qa.mjs` (Wave 3a/3b): implements `init`, `check`, `digest`,
// `reconcile`, `settle`, `deferred`, and `view` over `.qa/audits/<TASK-ID>.md`, `.qa/audits/archive/`,
// and `.qa/features/<feature>/*.md`.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { scrubText } from "../credentials.mjs";
import { LINE_BREAK } from "../dialect.mjs";
import { repositoryOf, resolveCommit, runGit } from "../git.mjs";
import { loadKnownSecrets } from "../header-credential.mjs";
import { isUsageError, usageError } from "./args.mjs";
import {
  computeAuditDigests,
  computeFeatureRuleDigests,
  parseDigestEntries,
  pruneLegacyDigestKeys,
} from "./audit-digest.mjs";
import {
  deriveImpactSummary,
  deriveOpenRisks,
  findDisallowedImpactLeadingBracket,
  nextFindingId,
  nextImpactId,
  nextVerifiedId,
  normalizeTouchedCodePath,
  parseAudit,
  renderAudit,
  scrubAuditDoc,
} from "./audit-parse.mjs";
import {
  AUDIT_CODE_STATUSES,
  AUDIT_REFUSAL_CODES,
  AUDIT_SOURCE_STATUSES,
  AUDIT_TIERS,
  FINDING_ID,
  FINDING_LABELS,
  FINDING_PRIORITIES,
  GIT_SHA40,
  IMPACT_ID,
  IMPACT_TIERS,
  VERIFIED_ID,
  compareFindingsForDisplay,
  derivePendingSettlements,
  formatRuleToken,
  implicatesMatchesCase,
  isAuditPath,
  isFindingPrefix,
  isValidAuditCodeStatus,
  isValidAuditSourceStatus,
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
import { createScrubber } from "./codegen.mjs";
import { readConventionsTopics } from "./conventions.mjs";
import { compilePatchSafely, compileRulePatches } from "./block-patch.mjs";
import {
  collectUntouchedFragments,
  makeReadQaText,
  mapRulePatchError,
  normalizeGraphChangeset,
  normalizeRulePatchFields,
} from "./feature.mjs";
import { byCodeUnit, lookup } from "./graph.mjs";
import { loadWorkingGraph } from "./graph-index.mjs";
import { writeHtmlSnapshot } from "./html-snapshot.mjs";
import { isValidHardenedId } from "./id-rules.mjs";
import { RULE_ID } from "./keys.mjs";
import { parseFile } from "./parse.mjs";
import { validateRuleWrites } from "./rule-check.mjs";
import { compareRules } from "./rule-compare.mjs";
import { fileKind } from "./schema.mjs";
import { makeScrubber, readProvenanceMeta } from "./show.mjs";
import {
  localSourcePathAliases,
  parseKeyedRepoMap,
  parseSourceOverrides,
  scrubSourceRepoRefusal,
} from "./source-repo.mjs";
import { renderAuditHtml } from "./view-html.mjs";
import { writeQaV2 } from "./write-qa.mjs";

export { AUDIT_REFUSAL_CODES };

/** @import { ConventionsSection, ConventionsTopic } from "../conventions-parse.mjs" */
/** @import { KnownSecretInput } from "../credentials.mjs" */
/** @import { AuditDigestInputs, AuditDigestResult, DigestFailure, ExternalDiffInput, RepoDigestStatus } from "./audit-digest.mjs" */
/** @import { AuditDoc, AuditFinding, AuditImpactItem, AuditVerifiedItem } from "./audit-parse.mjs" */
/** @import { AuditCodeStatus, AuditRefusal, AuditSourceStatus, AuditStatus, AuditTier, FindingPrefix, FindingPriority, ImpactTier } from "./audit-schema.mjs" */
/** @import { ChangedRule } from "./rule-compare.mjs" */
/** @import { V2Context, V2Mode, V2Result } from "./modes.mjs" */
/** @import { Project } from "./schema-guard.mjs" */
/** @import { RemoteMismatchWarning, RuntimeSourceOverride } from "./source-repo.mjs" */
/** @import { AuditViewModel } from "./view-html.mjs" */

/**
 * File-system and transactional writer dependencies for `auditMode`.
 * @typedef {{
 *   exists: (path: string) => boolean,
 *   readFile: (path: string, encoding: "utf8") => string,
 *   readdir: (path: string, options: { withFileTypes: true }) => Array<{ name: string, isFile(): boolean, isDirectory(): boolean }>,
 *   writeQa: (input: { root: string, writes: readonly { path: string, content: string }[], deletes?: readonly string[], expect_hashes?: Readonly<Record<string, string | null>> }) => { ok: true, written: string[], deleted: string[] } | { ok: false, refusal: AuditRefusal },
 * }} AuditFsDeps
 */

/**
 * Git metadata and digest dependencies for `auditMode`.
 * @typedef {{
 *   repositoryOf: (dir: string) => { top: string, prefix: string } | null,
 *   resolveCommit: (repoDir: string, ref: string) => string | null,
 *   runGit: (dir: string, args: readonly string[]) => { status: number | null, stdout: string, stderr: string },
 *   computeAuditDigests: (repoDir: string | null | undefined, qaRoot: string | null | undefined, inputs?: AuditDigestInputs) => AuditDigestResult | DigestFailure,
 * }} AuditGitDeps
 */

/**
 * Secret loading and text scrubbing dependencies for `auditMode`.
 * @typedef {{
 *   loadKnownSecrets: (root: string) => { entries: KnownSecretInput[], headerNames: string[] },
 *   scrubText: (text: unknown, entries?: readonly KnownSecretInput[], headerNames?: readonly string[]) => string,
 * }} AuditScrubDeps
 */

/**
 * Snapshot writer dependency for `auditMode`.
 * @typedef {(input: { qaRoot: string, page: "audit" | "plan", key: string, scopeKey: string, html: string, env?: Record<string, string | undefined> }) => { ok: true, path: string } | { ok: false, refusal: AuditRefusal }} AuditSnapshotFn
 */

/**
 * Minimal read-only FS dependencies for loading an active audit document.
 * @typedef {{ fs: Pick<AuditFsDeps, "exists" | "readFile" | "readdir"> }} AuditReadDeps
 */

/**
 * Summary-mode projection of `AuditFinding`, setting `body` to `null` on terminal/inactive items.
 * @typedef {Omit<AuditFinding, "body"> & { body: string | null }} AuditFindingSummaryView
 */

/**
 * Summary-mode projection of `AuditVerifiedItem`, setting `body` to `null` on terminal/inactive items.
 * @typedef {Omit<AuditVerifiedItem, "body"> & { body: string | null }} AuditVerifiedSummaryView
 */

/**
 * Summary-mode projection of `AuditImpactItem`, setting `body` to `null` on dismissed items.
 * @typedef {Omit<AuditImpactItem, "body"> & { body: string | null }} AuditImpactSummaryView
 */

/**
 * Injectable dependencies for `auditMode` (kept shallow to stay well within type-depth limits).
 * @typedef {{
 *   fs: AuditFsDeps,
 *   git: AuditGitDeps,
 *   now: () => Date,
 *   scrub: AuditScrubDeps,
 *   snapshot: AuditSnapshotFn,
 * }} AuditDeps
 */

const CONTROL_CHARS = /[\u0000-\u001f\u007f\u2028\u2029]/;

const AUDIT_CONVENTIONS_TOPICS = /** @type {readonly ConventionsTopic[]} */ (["general", "audit"]);

/** @type {AuditDeps} */
export const AUDIT_DEFAULT_DEPS = {
  fs: {
    exists: existsSync,
    readFile: readFileSync,
    readdir: readdirSync,
    writeQa: writeQaV2,
  },
  git: {
    repositoryOf,
    resolveCommit,
    runGit,
    computeAuditDigests,
  },
  now: () => new Date(),
  scrub: {
    loadKnownSecrets: (root) => loadKnownSecrets(root, undefined, { verifyIgnored: false }),
    scrubText,
  },
  snapshot: writeHtmlSnapshot,
};

/**
 * Builds an exit-1 JSON refusal for `audit` mode.
 * @param {AuditRefusal} refusal
 * @returns {V2Result}
 */
function refuse(refusal) {
  return { exit: 1, json: { mode: "audit", ok: false, refusals: [refusal] } };
}

/**
 * Checks whether a value is a plain non-array object.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Checks whether `s` contains line breaks or control characters.
 * @param {string} s
 * @returns {boolean}
 */
function hasControlOrBreak(s) {
  return LINE_BREAK.test(s) || CONTROL_CHARS.test(s);
}

/**
 * Reads and parses a `--input <file>` JSON object. Throws `usageError` when `required` and missing/empty.
 * @param {V2Context} ctx
 * @param {string} action
 * @param {boolean} required
 * @returns {{ ok: true, data: Record<string, unknown> | null } | { ok: false, refusal: AuditRefusal }}
 */
function readInputJson(ctx, action, required) {
  const rawOpt = ctx.options.input;
  if (rawOpt === undefined) {
    if (required) {
      throw usageError("`--input <file>` is required and must be a non-empty file path.", {
        mode: "audit",
        action,
      });
    }
    return { ok: true, data: null };
  }
  if (typeof rawOpt !== "string" || rawOpt.trim() === "") {
    throw usageError("`--input <file>` must be a non-empty file path.", { mode: "audit", action });
  }
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(ctx.readInput());
  } catch (error) {
    if (isUsageError(error)) throw error;
    return { ok: false, refusal: { code: "invalid_input", hint: "`--input` file must contain valid JSON." } };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, refusal: { code: "invalid_input", hint: "`--input` JSON must be an object." } };
  }
  return { ok: true, data: parsed };
}

/**
 * Reads and parses `.qa/audits/<TASK-ID>.md`, validating `taskId` and `doc.task_id`.
 * @param {AuditReadDeps} deps
 * @param {string} root
 * @param {string} taskId
 * @returns {{ ok: true, doc: AuditDoc, relPath: string } | { ok: false, refusal: AuditRefusal }}
 */
function loadAuditDoc(deps, root, taskId) {
  if (!isValidTaskId(taskId)) {
    return {
      ok: false,
      refusal: { code: "invalid_task_id", task_id: taskId, hint: `Invalid task ID \`${taskId}\`.` },
    };
  }
  const relPath = `audits/${taskId}.md`;
  const absPath = join(root, "audits", `${taskId}.md`);
  if (!deps.fs.exists(absPath)) {
    return {
      ok: false,
      refusal: { code: "audit_not_found", task_id: taskId, path: relPath, hint: `No audit file at \`.qa/${relPath}\`.` },
    };
  }
  /** @type {string} */
  let text;
  try {
    text = deps.fs.readFile(absPath, "utf8");
  } catch {
    return {
      ok: false,
      refusal: { code: "audit_not_found", task_id: taskId, path: relPath, hint: `Cannot read \`.qa/${relPath}\`.` },
    };
  }
  const parsed = parseAudit(text);
  if (!parsed.ok) return { ok: false, refusal: { ...parsed.refusal, path: relPath } };
  if (parsed.doc.task_id !== taskId) {
    return {
      ok: false,
      refusal: {
        code: "audit_invalid_frontmatter",
        field: "task_id",
        expected: taskId,
        actual: parsed.doc.task_id,
        path: relPath,
        hint: `Audit \`task_id\` (\`${parsed.doc.task_id}\`) does not match \`${taskId}\`.`,
      },
    };
  }
  return { ok: true, doc: parsed.doc, relPath };
}

/**
 * Validates an optional string-or-null field.
 * @param {unknown} value
 * @param {string} field
 * @returns {{ ok: true, value: string | null } | { ok: false, refusal: AuditRefusal }}
 */
function parseNullableString(value, field) {
  if (value === null) return { ok: true, value: null };
  if (typeof value === "string" && value.length > 0 && !hasControlOrBreak(value)) {
    return { ok: true, value };
  }
  return {
    ok: false,
    refusal: { code: "invalid_input", field, hint: `\`${field}\` must be a non-empty single-line string or \`null\`.` },
  };
}

/**
 * Validates a list of non-empty single-line strings.
 * @param {unknown} value
 * @param {string} field
 * @returns {{ ok: true, items: string[] } | { ok: false, refusal: AuditRefusal }}
 */
function parseStringArray(value, field) {
  if (!Array.isArray(value)) {
    return { ok: false, refusal: { code: "invalid_input", field, hint: `\`${field}\` must be an array of non-empty strings.` } };
  }
  /** @type {string[]} */
  const items = [];
  for (const item of value) {
    if (typeof item !== "string" || item.trim() === "" || hasControlOrBreak(item)) {
      return {
        ok: false,
        refusal: { code: "invalid_input", field, hint: `Each entry in \`${field}\` must be a non-empty single-line string.` },
      };
    }
    items.push(item.trim());
  }
  return { ok: true, items };
}

/**
 * Deduplicates strings while preserving insertion order.
 * @param {readonly string[]} items
 * @returns {string[]}
 */
function uniqueOrder(items) {
  return [...new Set(items)];
}

/**
 * Reads an optional repeatable string CLI option (`values`), returning `undefined` when omitted.
 * @param {V2Context} ctx
 * @param {string} name
 * @param {string} action
 * @returns {string[] | undefined}
 */
function readStringValuesOption(ctx, name, action) {
  const raw = ctx.options[name];
  if (raw === undefined) return undefined;
  const arr = Array.isArray(raw) ? raw : [raw];
  /** @type {string[]} */
  const out = [];
  for (const item of arr) {
    if (typeof item !== "string") {
      throw usageError(`\`--${name}\` values must be strings.`, { mode: "audit", action, option: name });
    }
    out.push(item);
  }
  return out;
}

/**
 * Formats a slug-keyed Map into canonical `byCodeUnit`-sorted `"<slug>=<value>"` strings.
 * @param {ReadonlyMap<string, string>} map
 * @returns {string[]}
 */
function formatKeyedRepoMap(map) {
  return [...map.entries()]
    .sort(([a], [b]) => byCodeUnit(a, b))
    .map(([slug, val]) => `${slug}=${val}`);
}

/**
 * Validates and merges a `source_commits` object (`Record<string, string>`) into an existing Map.
 * @param {readonly string[]} existing
 * @param {unknown} rawPatch
 * @returns {{ ok: true, map: Map<string, string>, entries: string[] } | { ok: false, refusal: AuditRefusal }}
 */
function mergeSourceCommits(existing, rawPatch) {
  const map = parseKeyedRepoMap(existing);
  if (rawPatch !== undefined) {
    if (!isPlainObject(rawPatch)) {
      return {
        ok: false,
        refusal: { code: "invalid_input", field: "source_commits", hint: "`source_commits` must be an object mapping `<slug>` to a 40-char hex git SHA." },
      };
    }
    for (const [slug, val] of Object.entries(rawPatch)) {
      if (!isSourceCommitSlug(slug)) {
        return {
          ok: false,
          refusal: { code: "invalid_input", field: "source_commits", slug, hint: `Invalid source repo slug \`${slug}\` in \`source_commits\`.` },
        };
      }
      if (typeof val !== "string" || !GIT_SHA40.test(val.toLowerCase())) {
        return {
          ok: false,
          refusal: { code: "invalid_input", field: "source_commits", slug, hint: `Commit SHA for \`${slug}\` in \`source_commits\` must be a 40-char hex SHA.` },
        };
      }
      map.set(slug, val.toLowerCase());
    }
  }
  return { ok: true, map, entries: formatKeyedRepoMap(map) };
}

/**
 * Validates and merges a `source_statuses` object (`Record<string, string>`) into an existing Map.
 * @param {readonly string[]} existing
 * @param {unknown} rawPatch
 * @returns {{ ok: true, map: Map<string, AuditSourceStatus>, entries: string[] } | { ok: false, refusal: AuditRefusal }}
 */
function mergeSourceStatuses(existing, rawPatch) {
  /** @type {Map<string, AuditSourceStatus>} */
  const map = new Map();
  for (const [slug, val] of parseKeyedRepoMap(existing)) {
    if (isValidAuditSourceStatus(val)) map.set(slug, val);
  }
  if (rawPatch !== undefined) {
    if (!isPlainObject(rawPatch)) {
      return {
        ok: false,
        refusal: { code: "invalid_input", field: "source_statuses", hint: "`source_statuses` must be an object mapping `<slug>` to a source status." },
      };
    }
    for (const [slug, val] of Object.entries(rawPatch)) {
      if (!isSourceCommitSlug(slug)) {
        return {
          ok: false,
          refusal: { code: "invalid_input", field: "source_statuses", slug, hint: `Invalid source repo slug \`${slug}\` in \`source_statuses\`.` },
        };
      }
      if (!isValidAuditSourceStatus(val)) {
        return {
          ok: false,
          refusal: {
            code: "invalid_input",
            field: "source_statuses",
            slug,
            hint: `Invalid status \`${String(val)}\` for \`${slug}\` in \`source_statuses\` (expected ${AUDIT_SOURCE_STATUSES.join(", ")}).`,
          },
        };
      }
      map.set(slug, val);
    }
  }
  return { ok: true, map, entries: formatKeyedRepoMap(map) };
}

/**
 * Validates `tiers_audited` and unions it with `existing` in canonical `prompt -> spec -> code -> probe` order.
 * @param {readonly AuditTier[]} existing
 * @param {unknown} rawPatch
 * @returns {{ ok: true, tiers: AuditTier[] } | { ok: false, refusal: AuditRefusal }}
 */
function mergeTiersAudited(existing, rawPatch) {
  /** @type {Set<AuditTier>} */
  const seen = new Set(existing);
  if (rawPatch !== undefined) {
    if (!Array.isArray(rawPatch)) {
      return {
        ok: false,
        refusal: { code: "invalid_input", field: "tiers_audited", hint: "`tiers_audited` must be an array of audit tier names." },
      };
    }
    for (const item of rawPatch) {
      if (!isValidAuditTier(item)) {
        return {
          ok: false,
          refusal: {
            code: "invalid_input",
            field: "tiers_audited",
            value: item,
            hint: `Invalid tier \`${String(item)}\` in \`tiers_audited\` (expected ${AUDIT_TIERS.join(", ")}).`,
          },
        };
      }
      seen.add(item);
    }
  }
  return { ok: true, tiers: AUDIT_TIERS.filter((t) => seen.has(t)) };
}

/**
 * Derives `code_status` deterministically from merged `source_statuses`.
 * @param {ReadonlyMap<string, AuditSourceStatus>} statusMap
 * @returns {AuditCodeStatus}
 */
function deriveCodeStatusFromSources(statusMap) {
  const statuses = [...statusMap.values()];
  if (statuses.length === 0) return "unconfigured";
  const auditedOrExternal = statuses.filter((s) => s === "audited" || s === "external_diff").length;
  const hasNonAudited = statuses.some((s) => s === "pending" || s === "empty_diff" || s === "unavailable");
  if (auditedOrExternal >= 1 && !hasNonAudited) return "audited";
  if (auditedOrExternal >= 1) return "partial";
  return "pending";
}

/**
 * Validates consistency of an explicitly supplied `code_status` against `tiers_audited` and `source_statuses`.
 * Accepts `"not_applicable"` when `source_statuses` is empty or all `"pending"` (and `"code"` is not in `tiers_audited`).
 * @param {unknown} rawCodeStatus
 * @param {readonly AuditTier[]} tiersAudited
 * @param {ReadonlyMap<string, AuditSourceStatus>} statusMap
 * @returns {{ ok: true, codeStatus: AuditCodeStatus | null } | { ok: false, refusal: AuditRefusal }}
 */
function validateExplicitCodeStatus(rawCodeStatus, tiersAudited, statusMap) {
  if (rawCodeStatus !== null && !isValidAuditCodeStatus(rawCodeStatus)) {
    return {
      ok: false,
      refusal: {
        code: "invalid_input",
        field: "code_status",
        value: rawCodeStatus,
        hint: `\`code_status\` must be one of ${AUDIT_CODE_STATUSES.join(", ")} or \`null\`.`,
      },
    };
  }
  const hasCodeTier = tiersAudited.includes("code");
  const statuses = [...statusMap.values()];
  const auditedOrExternal = statuses.filter((s) => s === "audited" || s === "external_diff").length;
  const hasNonAudited = statuses.some((s) => s === "pending" || s === "empty_diff" || s === "unavailable");
  const allPending = statuses.every((s) => s === "pending");

  if (rawCodeStatus === null) {
    if (hasCodeTier || statuses.length > 0) {
      return {
        ok: false,
        refusal: {
          code: "invalid_input",
          field: "code_status",
          hint: "`code_status: null` contradicts `tiers_audited` containing `code` or non-empty `source_statuses`.",
        },
      };
    }
    return { ok: true, codeStatus: null };
  }

  if (rawCodeStatus === "audited") {
    if ((statuses.length > 0 && (auditedOrExternal === 0 || hasNonAudited)) || (tiersAudited.length > 0 && !hasCodeTier)) {
      return {
        ok: false,
        refusal: {
          code: "invalid_input",
          field: "code_status",
          hint: "`code_status: \"audited\"` requires all `source_statuses` to be `audited`/`external_diff` and `\"code\"` in `tiers_audited` when tiers are listed.",
        },
      };
    }
  } else if (rawCodeStatus === "partial") {
    if ((statuses.length > 0 && (auditedOrExternal === 0 || !hasNonAudited)) || (tiersAudited.length > 0 && !hasCodeTier)) {
      return {
        ok: false,
        refusal: {
          code: "invalid_input",
          field: "code_status",
          hint: "`code_status: \"partial\"` requires at least one audited/external repo alongside pending/empty/unavailable repos, and `\"code\"` in `tiers_audited` when tiers are listed.",
        },
      };
    }
  } else if (rawCodeStatus === "pending") {
    if (hasCodeTier || auditedOrExternal > 0) {
      return {
        ok: false,
        refusal: {
          code: "invalid_input",
          field: "code_status",
          hint: "`code_status: \"pending\"` contradicts `\"code\"` in `tiers_audited` or audited `source_statuses`.",
        },
      };
    }
  } else if (rawCodeStatus === "unconfigured") {
    if (hasCodeTier || statuses.length > 0) {
      return {
        ok: false,
        refusal: {
          code: "invalid_input",
          field: "code_status",
          hint: "`code_status: \"unconfigured\"` contradicts `\"code\"` in `tiers_audited` or non-empty `source_statuses`.",
        },
      };
    }
  } else if (rawCodeStatus === "not_applicable") {
    if (hasCodeTier || (statuses.length > 0 && !allPending)) {
      return {
        ok: false,
        refusal: {
          code: "invalid_input",
          field: "code_status",
          hint: "`code_status: \"not_applicable\"` requires `\"code\"` absent from `tiers_audited` and `source_statuses` empty or all `pending`.",
        },
      };
    }
  }

  return { ok: true, codeStatus: rawCodeStatus };
}

/**
 * Collects known source repo slugs across project config, `source_commits`, `source_statuses`, and `--source` overrides.
 * @param {Project | null | undefined} project
 * @param {ReadonlyMap<string, string>} commitMap
 * @param {ReadonlyMap<string, string>} statusMap
 * @param {readonly RuntimeSourceOverride[]} [overrides]
 * @returns {Set<string>}
 */
function collectKnownSlugs(project, commitMap, statusMap, overrides = []) {
  /** @type {Set<string>} */
  const slugs = new Set((project?.sourceRepos ?? []).map((r) => r.slug));
  for (const slug of commitMap.keys()) slugs.add(slug);
  for (const slug of statusMap.keys()) slugs.add(slug);
  for (const o of overrides) slugs.add(o.slug);
  return slugs;
}

/**
 * Safely lists entries of `dirPath`, returning `[]` when missing or unreadable.
 * @param {AuditReadDeps} deps
 * @param {string} dirPath
 * @returns {Array<{ name: string, isFile(): boolean, isDirectory(): boolean }>}
 */
function safeReaddir(deps, dirPath) {
  if (!deps.fs.exists(dirPath)) return [];
  try {
    return deps.fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

/**
 * Scans `.qa/audits/*.md` case-insensitively for a matching `<TASK-ID>.md` filename (metadata-only).
 * @param {AuditDeps} deps
 * @param {string} root
 * @param {string} taskId
 * @returns {string | null}
 */
function findActiveAuditFile(deps, root, taskId) {
  const target = `${taskId.toLowerCase()}.md`;
  const auditsDir = join(root, "audits");
  const entries = safeReaddir(deps, auditsDir)
    .filter((e) => e.isFile() && e.name.toLowerCase().endsWith(".md"))
    .sort((a, b) => byCodeUnit(a.name, b.name));
  for (const entry of entries) {
    if (entry.name.toLowerCase() === target) return entry.name;
  }
  const exact = join(auditsDir, `${taskId}.md`);
  return deps.fs.exists(exact) ? `${taskId}.md` : null;
}

/**
 * Scans `.qa/audits/archive/<release-id>/<TASK-ID>.md` filenames case-insensitively
 * (metadata-only, sorted by release ID).
 * @param {AuditReadDeps} deps
 * @param {string} root
 * @param {string} taskId
 * @returns {Array<{ releaseId: string, fileName: string, relPath: string, absPath: string }>}
 */
function findArchivedAuditMatches(deps, root, taskId) {
  const archiveDir = join(root, "audits", "archive");
  const target = `${taskId.toLowerCase()}.md`;
  const releaseDirs = safeReaddir(deps, archiveDir)
    .filter((e) => e.isDirectory())
    .sort((a, b) => byCodeUnit(a.name, b.name));

  /** @type {Array<{ releaseId: string, fileName: string, relPath: string, absPath: string }>} */
  const matches = [];
  for (const relDir of releaseDirs) {
    const releasePath = join(archiveDir, relDir.name);
    const files = safeReaddir(deps, releasePath)
      .filter((e) => e.isFile() && e.name.toLowerCase() !== "plan.md")
      .sort((a, b) => byCodeUnit(a.name, b.name));
    for (const file of files) {
      if (file.name.toLowerCase() === target) {
        matches.push({
          releaseId: relDir.name,
          fileName: file.name,
          relPath: `audits/archive/${relDir.name}/${file.name}`,
          absPath: join(releasePath, file.name),
        });
      }
    }
  }
  return matches;
}

/**
 * Normalizes `code_touched` entries via `normalizeTouchedCodePath(rawPath, knownSlugs)` and deduplicates preserving order.
 * @param {readonly string[]} items
 * @param {ReadonlySet<string>} [knownSlugs]
 * @returns {{ ok: true, items: string[] } | { ok: false, refusal: AuditRefusal }}
 */
function normalizeCodeTouchedList(items, knownSlugs) {
  /** @type {string[]} */
  const normalized = [];
  for (const item of items) {
    const clean = normalizeTouchedCodePath(item, knownSlugs);
    const colonIdx = clean.indexOf(":");
    const hasEmptyRepoPath =
      colonIdx > 0 &&
      knownSlugs !== undefined &&
      knownSlugs.has(clean.slice(0, colonIdx)) &&
      clean.slice(colonIdx + 1).length === 0;
    if (clean.length === 0 || hasEmptyRepoPath) {
      return {
        ok: false,
        refusal: {
          code: "invalid_input",
          field: "code_touched",
          hint: "Each `code_touched` entry must remain a non-empty path after normalization.",
        },
      };
    }
    normalized.push(clean);
  }
  return { ok: true, items: uniqueOrder(normalized) };
}

/**
 * Reads scrubbed `## General` and `## Audit` sections from `.qa/conventions.md` for the lens briefs.
 * @param {AuditDeps} deps
 * @param {string} root
 * @returns {ConventionsSection[]}
 */
function readAuditConventions(deps, root) {
  const { scrubConventions } = createScrubber(deps.scrub, root);
  return readConventionsTopics(deps, root, AUDIT_CONVENTIONS_TOPICS, scrubConventions);
}

/**
 * Executes `qa.mjs audit init <task-id> [--input <file>]`.
 * @param {AuditDeps} deps
 * @param {readonly string[]} args
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runInit(deps, [taskId], ctx) {
  if (!isValidTaskId(taskId)) {
    return refuse({ code: "invalid_task_id", task_id: taskId, hint: `Invalid task ID \`${taskId}\`.` });
  }
  const activeMatch = findActiveAuditFile(deps, ctx.root, taskId);
  if (activeMatch !== null) {
    const activeRel = `audits/${activeMatch}`;
    return refuse({
      code: "audit_exists",
      task_id: taskId,
      path: activeRel,
      hint: `Audit file \`.qa/${activeRel}\` already exists.`,
    });
  }
  const archivedMatches = findArchivedAuditMatches(deps, ctx.root, taskId);
  if (archivedMatches.length > 0) {
    const first = archivedMatches[0];
    return refuse({
      code: "audit_already_archived",
      task_id: taskId,
      release_id: first.releaseId,
      path: first.relPath,
      suggested_task_id: `${taskId}-r2`,
      hint: `Audit \`${taskId}\` is already archived at \`.qa/${first.relPath}\`; initialize a reopened task as \`${taskId}-r2\`.`,
    });
  }
  const relPath = `audits/${taskId}.md`;

  const inputRes = readInputJson(ctx, "init", false);
  if (!inputRes.ok) return refuse(inputRes.refusal);
  const input = inputRes.data ?? {};

  const commitsRes = mergeSourceCommits([], input.source_commits);
  if (!commitsRes.ok) return refuse(commitsRes.refusal);
  const sourceCommits = commitsRes.entries;

  const statusesRes = mergeSourceStatuses([], input.source_statuses);
  if (!statusesRes.ok) return refuse(statusesRes.refusal);
  const sourceStatuses = statusesRes.entries;

  const tiersRes = mergeTiersAudited([], input.tiers_audited);
  if (!tiersRes.ok) return refuse(tiersRes.refusal);
  const tiersAudited = tiersRes.tiers;

  /** @type {AuditCodeStatus | null} */
  let codeStatus = null;
  if (Object.hasOwn(input, "code_status") && input.code_status !== undefined) {
    const res = validateExplicitCodeStatus(input.code_status, tiersAudited, statusesRes.map);
    if (!res.ok) return refuse(res.refusal);
    codeStatus = res.codeStatus;
  } else if (statusesRes.map.size > 0) {
    codeStatus = deriveCodeStatusFromSources(statusesRes.map);
  }

  /** @type {string | null} */
  let headSha = sourceCommits.length === 1 ? sourceCommits[0].slice(sourceCommits[0].indexOf("=") + 1) : null;
  if (Object.hasOwn(input, "head_sha") && input.head_sha !== undefined) {
    const res = parseNullableString(input.head_sha, "head_sha");
    if (!res.ok) return refuse(res.refusal);
    headSha = res.value;
  }

  /** @type {string | null} */
  let ticketUpdatedAt = null;
  if (Object.hasOwn(input, "ticket_updated_at") && input.ticket_updated_at !== undefined) {
    const res = parseNullableString(input.ticket_updated_at, "ticket_updated_at");
    if (!res.ok) return refuse(res.refusal);
    ticketUpdatedAt = res.value;
  }

  /** @type {string[]} */
  let featuresTouched = [];
  if (input.features_touched !== undefined) {
    const res = parseStringArray(input.features_touched, "features_touched");
    if (!res.ok) return refuse(res.refusal);
    featuresTouched = uniqueOrder(res.items);
  }

  /** @type {string[]} */
  let rulesTouched = [];
  if (input.rules_touched !== undefined) {
    const res = parseStringArray(input.rules_touched, "rules_touched");
    if (!res.ok) return refuse(res.refusal);
    rulesTouched = uniqueOrder(res.items);
  }

  const knownSlugs = collectKnownSlugs(ctx.project, commitsRes.map, statusesRes.map);
  /** @type {string[]} */
  let codeTouched = [];
  if (input.code_touched !== undefined) {
    const res = parseStringArray(input.code_touched, "code_touched");
    if (!res.ok) return refuse(res.refusal);
    const normRes = normalizeCodeTouchedList(res.items, knownSlugs);
    if (!normRes.ok) return refuse(normRes.refusal);
    codeTouched = normRes.items;
  }

  /** @type {string[]} */
  let decisions = [];
  if (input.decisions !== undefined) {
    const res = parseStringArray(input.decisions, "decisions");
    if (!res.ok) return refuse(res.refusal);
    decisions = res.items;
  }

  const scrub = makeScrubber(deps, ctx.root, localSourcePathAliases(ctx.project, [], ctx.cwd, ctx.root));
  const rendered = renderAudit(
    scrubAuditDoc(
      {
        task_id: taskId,
        status: "open",
        head_sha: headSha,
        ticket_updated_at: ticketUpdatedAt,
        code_status: codeStatus,
        features_touched: featuresTouched,
        rules_touched: rulesTouched,
        code_touched: codeTouched,
        source_commits: sourceCommits,
        tiers_audited: tiersAudited,
        source_statuses: sourceStatuses,
        input_digests: [],
        findings: [],
        impacts: [],
        observed_facts: [],
        decisions,
      },
      scrub,
    ),
  );
  if (!rendered.ok) return refuse(rendered.refusal);

  const writeRes = deps.fs.writeQa({
    root: ctx.root,
    writes: [{ path: relPath, content: rendered.text }],
  });
  if (!writeRes.ok) return refuse(writeRes.refusal);

  return {
    exit: 0,
    json: {
      mode: "audit",
      ok: true,
      task_id: taskId,
      path: relPath,
      status: "open",
      head_sha: headSha,
      ticket_updated_at: ticketUpdatedAt,
      code_status: codeStatus,
      features_touched: featuresTouched,
      rules_touched: rulesTouched,
      code_touched: codeTouched,
      source_commits: sourceCommits,
      tiers_audited: tiersAudited,
      source_statuses: sourceStatuses,
      input_digests: [],
      open_risks: { total: 0, C: 0, G: 0, W: 0, Q: 0 },
      impact_summary: deriveImpactSummary([]),
      pending_settlements: [],
      conventions: readAuditConventions(deps, ctx.root),
    },
  };
}

/**
 * Whether a finding is terminal/inactive under `audit check --summary`.
 * @param {AuditFinding} f
 * @returns {boolean}
 */
function isInactiveFindingSummary(f) {
  return settledRuleIds(f.status).length > 0 || f.status === "resolved:no-rule" || f.status === "resolved:defect-fixed";
}

/**
 * Whether a `V-xx` verified item is terminal/inactive under `audit check --summary`.
 * @param {AuditVerifiedItem} v
 * @returns {boolean}
 */
function isInactiveVerifiedSummary(v) {
  return settledRuleIds(v.status).length > 0 || matchedRuleIds(v.status).length > 0 || v.status === "invalidated";
}

/**
 * Executes `qa.mjs audit check <task-id> [--summary]`.
 * @param {AuditDeps} deps
 * @param {readonly string[]} args
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runCheck(deps, [taskId], ctx) {
  const loaded = loadAuditDoc(deps, ctx.root, taskId);
  if (!loaded.ok) return refuse(loaded.refusal);
  const { doc, relPath } = loaded;

  const working = loadWorkingGraph(ctx.root, deps.fs);
  if ("refusal" in working) return refuse(working.refusal);

  /** @type {string[]} */
  const missingRules = [];
  /** @type {Array<{ id: string, section: "Findings" | "Verified", token_kind: "settled", rule_id: string, line: number }>} */
  const missingRefs = [];
  /** @param {string} id @param {"Findings" | "Verified"} section @param {string} status @param {number} line */
  const checkSettled = (id, section, status, line) => {
    for (const ruleId of settledRuleIds(status)) {
      const node = lookup(working.graph, ruleId);
      if (node && node.kind === "rule") continue;
      missingRules.push(ruleId);
      missingRefs.push({ id, section, token_kind: "settled", rule_id: ruleId, line });
    }
  };
  for (const f of doc.findings) checkSettled(f.id, "Findings", f.status, f.line);
  for (const v of doc.verified) checkSettled(v.id, "Verified", v.status, v.line);
  if (missingRules.length > 0) {
    return refuse({
      code: "settlement_rule_missing",
      task_id: doc.task_id,
      rule_id: missingRules[0],
      missing_rules: uniqueOrder(missingRules),
      missing_rule_references: missingRefs,
      hint: `Settled Rule \`${missingRules[0]}\` does not exist in the working graph.`,
    });
  }

  /** @type {Array<{ id: string, rule_id: string, line: number }>} */
  const missingMatched = [];
  for (const v of doc.verified) {
    for (const ruleId of matchedRuleIds(v.status)) {
      const node = lookup(working.graph, ruleId);
      if (!node || node.kind !== "rule") missingMatched.push({ id: v.id, rule_id: ruleId, line: v.line });
    }
  }

  /** @type {{ P0: number, P1: number, P2: number, P3: number, unprioritized: number }} */
  const priorityCounts = { P0: 0, P1: 0, P2: 0, P3: 0, unprioritized: 0 };
  for (const f of doc.findings) {
    if (f.priority === null) priorityCounts.unprioritized++;
    else priorityCounts[f.priority]++;
  }

  const pendingSettlements = derivePendingSettlements(doc.findings, doc.verified);
  const priorityOrder = [...doc.findings].sort(compareFindingsForDisplay).map((f) => f.id);
  const conventions = readAuditConventions(deps, ctx.root);

  if (ctx.options.summary === true) {
    /** @type {AuditVerifiedSummaryView[]} */
    const verified = doc.verified.map((v) => (isInactiveVerifiedSummary(v) ? { ...v, body: null } : v));
    /** @type {AuditFindingSummaryView[]} */
    const findings = doc.findings.map((f) => (isInactiveFindingSummary(f) ? { ...f, body: null } : f));
    /** @type {AuditImpactSummaryView[]} */
    const impacts = doc.impacts.map((i) => (i.dismissed ? { ...i, body: null } : i));

    return {
      exit: 0,
      json: {
        mode: "audit",
        ok: true,
        task_id: doc.task_id,
        path: relPath,
        status: doc.status,
        head_sha: doc.head_sha,
        ticket_updated_at: doc.ticket_updated_at,
        code_status: doc.code_status,
        features_touched: doc.features_touched,
        rules_touched: doc.rules_touched,
        code_touched: doc.code_touched,
        source_commits: doc.source_commits,
        tiers_audited: doc.tiers_audited,
        source_statuses: doc.source_statuses,
        open_risks: doc.open_risks,
        impact_summary: doc.impact_summary,
        verified,
        findings,
        impacts,
        pending_settlements: pendingSettlements,
        missing_matched_rules: missingMatched,
        priority_order: priorityOrder,
        priority_counts: priorityCounts,
        observed_facts: doc.observed_facts.slice(-20),
        observed_facts_total: doc.observed_facts.length,
        decisions: doc.decisions.slice(-5),
        decisions_total: doc.decisions.length,
        conventions,
      },
    };
  }

  return {
    exit: 0,
    json: {
      mode: "audit",
      ok: true,
      task_id: doc.task_id,
      path: relPath,
      status: doc.status,
      head_sha: doc.head_sha,
      ticket_updated_at: doc.ticket_updated_at,
      code_status: doc.code_status,
      features_touched: doc.features_touched,
      rules_touched: doc.rules_touched,
      code_touched: doc.code_touched,
      source_commits: doc.source_commits,
      tiers_audited: doc.tiers_audited,
      source_statuses: doc.source_statuses,
      input_digests: doc.input_digests,
      open_risks: doc.open_risks,
      impact_summary: doc.impact_summary,
      verified: doc.verified,
      findings: doc.findings,
      impacts: doc.impacts,
      pending_settlements: pendingSettlements,
      missing_matched_rules: missingMatched,
      priority_order: priorityOrder,
      priority_counts: priorityCounts,
      observed_facts: doc.observed_facts,
      decisions: doc.decisions,
      conventions,
    },
  };
}

/**
 * Executes `qa.mjs audit digest <task-id> [--source <slug>=<path>...] [--repos <slug>...] [--base <ref-or-slug=ref>...] [--head <ref-or-slug=ref>...] [--committed-only] [--code-less] [--input <file>]`.
 * @param {AuditDeps} deps
 * @param {readonly string[]} args
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runDigest(deps, [taskId], ctx) {
  const loaded = loadAuditDoc(deps, ctx.root, taskId);
  if (!loaded.ok) return refuse(loaded.refusal);
  const { doc } = loaded;

  const inputRes = readInputJson(ctx, "digest", false);
  if (!inputRes.ok) return refuse(inputRes.refusal);
  const input = inputRes.data ?? {};

  const rawSourceOverrides = readStringValuesOption(ctx, "source", "digest");
  if (rawSourceOverrides === undefined && input.source_overrides !== undefined && !Array.isArray(input.source_overrides)) {
    return refuse({ code: "invalid_input", field: "source_overrides", hint: "`source_overrides` must be an array of `<slug>=<path>` strings." });
  }
  const sourceOverrides = rawSourceOverrides ?? /** @type {readonly string[] | undefined} */ (input.source_overrides);
  const rawRepos = readStringValuesOption(ctx, "repos", "digest");
  const repos = rawRepos ?? /** @type {readonly string[] | undefined} */ (input.repos);
  const rawBases = readStringValuesOption(ctx, "base", "digest");
  const bases = rawBases ?? /** @type {readonly string[] | undefined} */ (input.bases);
  const rawHeads = readStringValuesOption(ctx, "head", "digest");
  const heads = rawHeads ?? /** @type {readonly string[] | undefined} */ (input.heads);
  const committedOnly = ctx.options["committed-only"] === true || input.committed_only === true || input.committedOnly === true;
  const codeLess = ctx.options["code-less"] === true ? true : /** @type {boolean | undefined} */ (input.code_less);

  const validAliases = Array.isArray(sourceOverrides) && sourceOverrides.every((s) => typeof s === "string")
    ? sourceOverrides
    : [];
  const sourceAliases = localSourcePathAliases(ctx.project, validAliases, ctx.cwd, ctx.root);
  const scrub = makeScrubber(deps, ctx.root, sourceAliases);

  const digestRes = deps.git.computeAuditDigests(null, ctx.root, {
    project: ctx.project,
    cwd: ctx.cwd,
    ...(sourceOverrides !== undefined && { source_overrides: sourceOverrides }),
    ...(repos !== undefined && { repos }),
    ...(bases !== undefined && { bases }),
    ...(heads !== undefined && { heads }),
    ...(bases === undefined && input.base !== undefined && { base: /** @type {string} */ (input.base) }),
    ...(heads === undefined && input.head !== undefined && { head: /** @type {string} */ (input.head) }),
    committedOnly,
    ...(codeLess !== undefined && { code_less: codeLess }),
    ...(input.prompt !== undefined && { prompt: /** @type {string} */ (input.prompt) }),
    ...(input.tracker !== undefined && { tracker: /** @type {{ id: string, payload: unknown }} */ (input.tracker) }),
    ...(input.trackers !== undefined && { trackers: /** @type {readonly { id: string, payload: unknown }[]} */ (input.trackers) }),
    ...(input.specs !== undefined && { specs: /** @type {readonly string[]} */ (input.specs) }),
    ...(input.inspected_files !== undefined && { inspected_files: /** @type {readonly string[]} */ (input.inspected_files) }),
    ...(input.external_diffs !== undefined && { external_diffs: /** @type {readonly ExternalDiffInput[]} */ (input.external_diffs) }),
    features_touched: /** @type {readonly string[]} */ (input.features_touched !== undefined ? input.features_touched : doc.features_touched),
    rules_touched: /** @type {readonly string[]} */ (input.rules_touched !== undefined ? input.rules_touched : doc.rules_touched),
    stored_digests: doc.input_digests,
    stored_tiers: doc.tiers_audited,
    stored_code_status: doc.code_status,
    stored_code_touched: doc.code_touched,
  });
  if (!digestRes.ok) {
    const scrubbedRefusal = scrubSourceRepoRefusal(digestRes.refusal, sourceAliases);
    return refuse({
      ...scrubbedRefusal,
      hint: scrub(scrubbedRefusal.hint),
      ...(typeof scrubbedRefusal.path === "string" && { path: scrub(scrubbedRefusal.path) }),
      ...(typeof scrubbedRefusal.reason === "string" && { reason: scrub(scrubbedRefusal.reason) }),
    });
  }

  /** @type {Record<string, RepoDigestStatus>} */
  const scrubbedRepoStatuses = {};
  for (const [slug, st] of Object.entries(digestRes.repo_statuses)) {
    scrubbedRepoStatuses[slug] = {
      ...st,
      ...(typeof st.reason === "string" && { reason: scrub(st.reason) }),
      ...(typeof st.scope_banner === "string" && { scope_banner: scrub(st.scope_banner) }),
    };
  }
  /** @type {RemoteMismatchWarning[]} */
  const scrubbedWarnings = digestRes.warnings.map((w) => ({
    ...w,
    expected: scrub(w.expected),
    actual: scrub(w.actual),
  }));

  return {
    exit: 0,
    json: {
      mode: "audit",
      ok: true,
      task_id: doc.task_id,
      status: doc.status,
      digests: digestRes.digests,
      entries: digestRes.entries,
      changed_keys: digestRes.changed_keys,
      unchanged_keys: digestRes.unchanged_keys,
      source_commits: digestRes.source_commits,
      head_sha: digestRes.head_sha,
      code_status: digestRes.code_status,
      source_statuses: digestRes.source_statuses,
      repo_statuses: scrubbedRepoStatuses,
      stale_lenses: digestRes.stale_lenses,
      notices: digestRes.notices,
      warnings: scrubbedWarnings,
      merge_base: digestRes.merge_base,
      scope_key: digestRes.scope_key,
      scope_banner: digestRes.scope_banner === null ? null : scrub(digestRes.scope_banner),
      scope_mode: digestRes.mode,
    },
  };
}

/**
 * Applies `{ mode: "union" | "replace", items: string[] }` onto an existing list.
 * @param {readonly string[]} existing
 * @param {unknown} patch
 * @param {string} field
 * @returns {{ ok: true, items: string[] } | { ok: false, refusal: AuditRefusal }}
 */
function applyTouchedList(existing, patch, field) {
  if (patch === undefined) return { ok: true, items: [...existing] };
  if (!isPlainObject(patch)) {
    return {
      ok: false,
      refusal: { code: "invalid_input", field, hint: `\`${field}\` must be \`{ mode?: "union" | "replace", items: string[] }\`.` },
    };
  }
  const mode = patch.mode === undefined ? "union" : patch.mode;
  if (mode !== "union" && mode !== "replace") {
    return {
      ok: false,
      refusal: { code: "invalid_input", field, hint: `\`${field}.mode\` must be "union" or "replace".` },
    };
  }
  const parsed = parseStringArray(patch.items, `${field}.items`);
  if (!parsed.ok) return parsed;
  if (mode === "replace") return { ok: true, items: uniqueOrder(parsed.items) };
  return { ok: true, items: uniqueOrder([...existing, ...parsed.items]) };
}

/**
 * Scrubs `observed_facts` using the configured secret + source-path scrubber.
 * @param {(value: unknown) => string} scrub
 * @param {readonly string[]} rawFacts
 * @returns {{ ok: true, facts: string[] } | { ok: false, refusal: AuditRefusal }}
 */
function scrubObservedFacts(scrub, rawFacts) {
  /** @type {string[]} */
  const facts = [];
  for (const raw of rawFacts) {
    const scrubbed = scrub(raw).trim();
    if (scrubbed.length === 0 || hasControlOrBreak(scrubbed)) {
      return {
        ok: false,
        refusal: {
          code: "invalid_input",
          field: "observed_facts",
          hint: "Each `observed_facts` entry must be a non-empty single-line string after scrubbing.",
        },
      };
    }
    facts.push(scrubbed);
  }
  return { ok: true, facts };
}

/**
 * Validates an optional `priority` on an `upsert_findings` entry.
 * @param {unknown} raw
 * @param {string} id
 * @returns {{ ok: true, priority: FindingPriority | null | undefined } | { ok: false, refusal: AuditRefusal }}
 */
function validatePriorityInput(raw, id) {
  if (raw === undefined || raw === null) return { ok: true, priority: raw };
  if (!isValidFindingPriority(raw)) {
    return {
      ok: false,
      refusal: {
        code: "audit_invalid_token",
        id,
        token: raw,
        hint: `Priority \`${String(raw)}\` on \`${id}\` must be one of ${FINDING_PRIORITIES.join(", ")} or null.`,
      },
    };
  }
  return { ok: true, priority: raw };
}

/**
 * Refuses a `[settled:...]` status supplied through `audit reconcile`; only `audit settle` writes it.
 * @param {string} status
 * @param {FindingPrefix} prefix
 * @param {string | undefined} id
 * @returns {{ ok: false, refusal: AuditRefusal } | null}
 */
function refuseIncomingSettled(status, prefix, id) {
  if (settledRuleIds(status).length === 0) return null;
  return {
    ok: false,
    refusal: {
      code: "audit_invalid_token",
      ...(id === undefined ? {} : { id }),
      prefix,
      token: status,
      hint:
        id === undefined
          ? "`[settled:...]` is written only by `audit settle`, never by `audit reconcile`; create the finding unsettled and settle it with `audit settle`."
          : "`[settled:...]` is written only by `audit settle`, never by `audit reconcile`; to edit summary, body, priority or implicates on a settled finding, omit `status`.",
    },
  };
}

/**
 * Validates and merges `upsert_findings` into an existing `AuditFinding[]` list.
 * `status` is required on creation and optional on update; `priority` is preserved when omitted.
 * A supplied `[settled:...]` status is refused (only `audit settle` writes it), and so is any supplied
 * `status` on an already settled finding (its status is immutable; omit `status` to edit other fields).
 * @param {readonly AuditFinding[]} existingFindings
 * @param {unknown} rawUpserts
 * @returns {{ ok: true, findings: AuditFinding[], added: string[], updated: string[], priorityChanges: Array<{ id: string, from: FindingPriority | null, to: FindingPriority | null }> } | { ok: false, refusal: AuditRefusal }}
 */
function mergeFindings(existingFindings, rawUpserts) {
  /** @type {AuditFinding[]} */
  const findings = existingFindings.map((f) => ({ ...f, implicates: [...f.implicates] }));
  /** @type {string[]} */
  const added = [];
  /** @type {string[]} */
  const updated = [];
  /** @type {Array<{ id: string, from: FindingPriority | null, to: FindingPriority | null }>} */
  const priorityChanges = [];

  if (rawUpserts === undefined) {
    return { ok: true, findings, added, updated, priorityChanges };
  }
  if (!Array.isArray(rawUpserts)) {
    return { ok: false, refusal: { code: "invalid_input", field: "upsert_findings", hint: "`upsert_findings` must be an array." } };
  }

  for (const entry of rawUpserts) {
    if (!isPlainObject(entry)) {
      return { ok: false, refusal: { code: "invalid_input", field: "upsert_findings", hint: "Each `upsert_findings` entry must be an object." } };
    }
    const statusProvided = entry.status !== undefined;
    if (statusProvided ? typeof entry.status !== "string" || entry.status === "" : entry.id === undefined) {
      return { ok: false, refusal: { code: "audit_invalid_token", hint: "Each finding must have a non-empty string `status` (optional only when updating an existing finding by `id`)." } };
    }
    if (entry.body !== undefined && typeof entry.body !== "string") {
      return { ok: false, refusal: { code: "audit_invalid_finding", hint: "Finding `body` must be a string." } };
    }

    if (entry.id !== undefined) {
      if (typeof entry.id !== "string" || !FINDING_ID.test(entry.id)) {
        return { ok: false, refusal: { code: "audit_invalid_finding", id: entry.id, hint: `Invalid finding ID \`${String(entry.id)}\`.` } };
      }
      const existing = findings.find((f) => f.id === entry.id);
      if (!existing) {
        return {
          ok: false,
          refusal: {
            code: "audit_invalid_finding",
            id: entry.id,
            hint: `Finding \`${entry.id}\` does not exist; omit \`id\` and supply \`prefix\` to allocate a new finding.`,
          },
        };
      }
      if (entry.prefix !== undefined && entry.prefix !== existing.prefix) {
        return {
          ok: false,
          refusal: {
            code: "audit_invalid_finding",
            id: entry.id,
            hint: `Finding prefix \`${String(entry.prefix)}\` disagrees with \`${entry.id}\`.`,
          },
        };
      }
      if (statusProvided) {
        // Check order matters: an incoming `settled:` (even an unchanged re-send) gets the
        // `audit settle` hint before the settled-is-immutable check, which in turn precedes
        // `isValidFindingToken` so every status change on a settled finding gets the regression hint.
        const settledRefusal = refuseIncomingSettled(/** @type {string} */ (entry.status), existing.prefix, existing.id);
        if (settledRefusal) return settledRefusal;
        const existingSettled = settledRuleIds(existing.status);
        if (existingSettled.length > 0) {
          return {
            ok: false,
            refusal: {
              code: "audit_invalid_token",
              id: existing.id,
              prefix: existing.prefix,
              token: entry.status,
              hint: `\`${existing.id}\` is \`[${existing.status}]\`; settled finding status is immutable via \`audit reconcile\`. For a regression, open a new \`C-xx\` with \`Implicates:\` naming ${existingSettled.join(",")}.`,
            },
          };
        }
      }
      const nextStatus = statusProvided ? /** @type {string} */ (entry.status) : existing.status;
      if (!isValidFindingToken(existing.prefix, nextStatus)) {
        return {
          ok: false,
          refusal: {
            code: "audit_invalid_token",
            id: existing.id,
            prefix: existing.prefix,
            token: nextStatus,
            hint: `Status token \`[${nextStatus}]\` is not allowed on \`${existing.id}\`.`,
          },
        };
      }

      const nextSummary = entry.summary === undefined ? existing.summary : entry.summary;
      if (typeof nextSummary !== "string" || nextSummary.trim() === "" || hasControlOrBreak(nextSummary)) {
        return {
          ok: false,
          refusal: { code: "audit_invalid_finding", id: existing.id, hint: `Finding \`${existing.id}\` summary must be a non-empty single line.` },
        };
      }

      const implicatesRes = validateImplicatesInput(entry.implicates, existing.prefix, existing.id);
      if (!implicatesRes.ok) return implicatesRes;

      const priorityRes = validatePriorityInput(entry.priority, existing.id);
      if (!priorityRes.ok) return priorityRes;
      if (priorityRes.priority !== undefined && priorityRes.priority !== existing.priority) {
        priorityChanges.push({ id: existing.id, from: existing.priority, to: priorityRes.priority });
        existing.priority = priorityRes.priority;
      }

      existing.status = nextStatus;
      existing.summary = nextSummary.trim();
      if (implicatesRes.implicates !== undefined) existing.implicates = implicatesRes.implicates;
      if (entry.body !== undefined) existing.body = entry.body;
      updated.push(existing.id);
      continue;
    }

    if (!isFindingPrefix(entry.prefix)) {
      return {
        ok: false,
        refusal: { code: "audit_invalid_finding", hint: "New findings without `id` must specify `prefix` (`C`, `G`, `W`, or `Q`)." },
      };
    }
    const prefix = /** @type {FindingPrefix} */ (entry.prefix);
    const status = /** @type {string} */ (entry.status);
    const settledRefusal = refuseIncomingSettled(status, prefix, undefined);
    if (settledRefusal) return settledRefusal;
    if (!isValidFindingToken(prefix, status)) {
      return {
        ok: false,
        refusal: {
          code: "audit_invalid_token",
          prefix,
          token: status,
          hint: `Status token \`[${status}]\` is not allowed on \`${prefix}-xx\`.`,
        },
      };
    }
    if (typeof entry.summary !== "string" || entry.summary.trim() === "" || hasControlOrBreak(entry.summary)) {
      return {
        ok: false,
        refusal: { code: "audit_invalid_finding", hint: "New finding `summary` must be a non-empty single-line string." },
      };
    }

    const newId = nextFindingId(findings, prefix);
    const num = Number(newId.slice(2));
    const implicatesRes = validateImplicatesInput(entry.implicates, prefix, newId);
    if (!implicatesRes.ok) return implicatesRes;
    const priorityRes = validatePriorityInput(entry.priority, newId);
    if (!priorityRes.ok) return priorityRes;

    findings.push({
      id: newId,
      prefix,
      number: num,
      label: FINDING_LABELS[prefix],
      status,
      priority: priorityRes.priority ?? null,
      summary: entry.summary.trim(),
      implicates: implicatesRes.implicates ?? [],
      body: entry.body ?? "",
      line: 0,
    });
    added.push(newId);
  }

  return { ok: true, findings, added, updated, priorityChanges };
}

/**
 * Validates and merges `upsert_verified` into an existing `AuditVerifiedItem[]` list.
 * `status` and `summary` are required on creation; `priority`, `implicates`, `[settled:...]` writes,
 * reversions of `[settled:...]`, and transitions out of terminal `[invalidated]` are refused.
 * @param {readonly AuditVerifiedItem[]} existingVerified
 * @param {unknown} rawUpserts
 * @returns {{ ok: true, verified: AuditVerifiedItem[], added: string[], updated: string[], invalidated: string[] } | { ok: false, refusal: AuditRefusal }}
 */
function mergeVerified(existingVerified, rawUpserts) {
  /** @type {AuditVerifiedItem[]} */
  const verified = existingVerified.map((v) => ({ ...v }));
  /** @type {string[]} */
  const added = [];
  /** @type {string[]} */
  const updated = [];
  /** @type {string[]} */
  const invalidated = [];

  if (rawUpserts === undefined) return { ok: true, verified, added, updated, invalidated };
  if (!Array.isArray(rawUpserts)) {
    return { ok: false, refusal: { code: "invalid_input", field: "upsert_verified", hint: "`upsert_verified` must be an array." } };
  }

  for (const entry of rawUpserts) {
    if (!isPlainObject(entry)) {
      return { ok: false, refusal: { code: "invalid_input", field: "upsert_verified", hint: "Each `upsert_verified` entry must be an object." } };
    }
    if (entry.priority !== undefined) {
      return { ok: false, refusal: { code: "audit_invalid_finding", hint: "`priority` is not allowed on `V-xx` verified items." } };
    }
    if (entry.implicates !== undefined) {
      return { ok: false, refusal: { code: "audit_invalid_finding", hint: "`implicates` is not allowed on `V-xx` verified items; open a `C-xx` finding instead." } };
    }
    if (entry.body !== undefined && typeof entry.body !== "string") {
      return { ok: false, refusal: { code: "audit_invalid_finding", hint: "Verified `body` must be a string." } };
    }
    if (entry.summary !== undefined && (typeof entry.summary !== "string" || entry.summary.trim() === "" || hasControlOrBreak(entry.summary))) {
      return { ok: false, refusal: { code: "audit_invalid_finding", hint: "Verified `summary` must be a non-empty single-line string." } };
    }
    /** @type {string | undefined} */
    let status;
    if (entry.status !== undefined) {
      if (typeof entry.status !== "string" || !isValidVerifiedToken(entry.status)) {
        return {
          ok: false,
          refusal: { code: "audit_invalid_token", prefix: "V", token: entry.status, hint: `Status token \`[${String(entry.status)}]\` is not allowed on \`V-xx\`.` },
        };
      }
      if (settledRuleIds(entry.status).length > 0) {
        return {
          ok: false,
          refusal: { code: "audit_invalid_token", prefix: "V", token: entry.status, hint: "`[settled:...]` is written only by `audit settle`, never by `audit reconcile`." },
        };
      }
      status = entry.status;
    }

    if (entry.id !== undefined) {
      if (typeof entry.id !== "string" || !VERIFIED_ID.test(entry.id)) {
        return { ok: false, refusal: { code: "audit_invalid_finding", id: entry.id, hint: `Invalid verified ID \`${String(entry.id)}\`.` } };
      }
      const existing = verified.find((v) => v.id === entry.id);
      if (!existing) {
        return {
          ok: false,
          refusal: { code: "audit_invalid_finding", id: entry.id, hint: `Verified item \`${entry.id}\` does not exist; omit \`id\` to allocate a new \`V-xx\`.` },
        };
      }
      if (status !== undefined) {
        const wasInvalidated = existing.status === "invalidated";
        const wasSettled = settledRuleIds(existing.status).length > 0;
        if ((wasInvalidated && status !== "invalidated") || (wasSettled && status !== "invalidated")) {
          return {
            ok: false,
            refusal: {
              code: "audit_invalid_token",
              id: existing.id,
              prefix: "V",
              token: status,
              hint: wasInvalidated
                ? `\`${existing.id}\` is \`[invalidated]\` (terminal); allocate a new \`V-xx\` instead.`
                : `\`${existing.id}\` is \`[${existing.status}]\`; it can only move to \`[invalidated]\` via \`audit reconcile\`.`,
            },
          };
        }
        if (status === "invalidated" && existing.status !== "invalidated") invalidated.push(existing.id);
        existing.status = canonicalVerifiedStatus(status);
      }
      if (entry.summary !== undefined) existing.summary = /** @type {string} */ (entry.summary).trim();
      if (entry.body !== undefined) existing.body = /** @type {string} */ (entry.body).trim();
      updated.push(existing.id);
      continue;
    }

    if (status === undefined) {
      return { ok: false, refusal: { code: "audit_invalid_token", prefix: "V", hint: "New verified items must have a `status` token." } };
    }
    if (entry.summary === undefined) {
      return { ok: false, refusal: { code: "audit_invalid_finding", hint: "New verified items must have a non-empty single-line `summary`." } };
    }
    const newId = nextVerifiedId(verified);
    verified.push({
      id: newId,
      number: Number(newId.slice(2)),
      status: canonicalVerifiedStatus(status),
      summary: /** @type {string} */ (entry.summary).trim(),
      body: typeof entry.body === "string" ? entry.body.trim() : "",
      line: 0,
    });
    added.push(newId);
    if (status === "invalidated") invalidated.push(newId);
  }

  return { ok: true, verified, added, updated, invalidated };
}

/**
 * Canonicalizes a `matches:` / `settled:` verified token (sorted, deduplicated Rule IDs).
 * @param {string} status
 * @returns {string}
 */
function canonicalVerifiedStatus(status) {
  const settled = settledRuleIds(status);
  if (settled.length > 0) return formatRuleToken("settled", settled);
  const matched = matchedRuleIds(status);
  if (matched.length > 0) return formatRuleToken("matches", matched);
  return status;
}

/**
 * Validates `implicates` supplied on an `upsert_findings` item.
 * @param {unknown} rawImplicates
 * @param {FindingPrefix} prefix
 * @param {string} id
 * @returns {{ ok: true, implicates: string[] | undefined } | { ok: false, refusal: AuditRefusal }}
 */
function validateImplicatesInput(rawImplicates, prefix, id) {
  if (rawImplicates === undefined) return { ok: true, implicates: undefined };
  if (prefix !== "C") {
    return {
      ok: false,
      refusal: {
        code: "audit_invalid_finding",
        id,
        hint: `\`implicates\` is only allowed on \`C-xx\` findings, not \`${id}\`.`,
      },
    };
  }
  if (!Array.isArray(rawImplicates)) {
    return {
      ok: false,
      refusal: { code: "audit_invalid_finding", id, hint: `\`implicates\` must be an array on \`${id}\`.` },
    };
  }
  /** @type {string[]} */
  const targets = [];
  for (const target of rawImplicates) {
    if (!isValidImplicateTarget(target)) {
      return {
        ok: false,
        refusal: { code: "audit_invalid_finding", id, target, hint: `Malformed \`implicates\` target \`${String(target)}\` on \`${id}\`.` },
      };
    }
    targets.push(target);
  }
  return { ok: true, implicates: uniqueOrder(targets) };
}

/**
 * Validates `affects` supplied on an `upsert_impacts` item.
 * @param {unknown} rawAffects
 * @param {string} id
 * @returns {{ ok: true, affects: string[] | undefined } | { ok: false, refusal: AuditRefusal }}
 */
function validateAffectsInput(rawAffects, id) {
  if (rawAffects === undefined) return { ok: true, affects: undefined };
  if (!Array.isArray(rawAffects)) {
    return {
      ok: false,
      refusal: { code: "audit_invalid_finding", id, hint: `\`affects\` must be an array on \`${id}\`.` },
    };
  }
  /** @type {string[]} */
  const targets = [];
  for (const target of rawAffects) {
    if (!isValidImpactTarget(target)) {
      return {
        ok: false,
        refusal: {
          code: "audit_invalid_token",
          id,
          target,
          token: target,
          hint: `Malformed \`affects\` target \`${String(target)}\` on \`${id}\`.`,
        },
      };
    }
    targets.push(target);
  }
  return { ok: true, affects: uniqueOrder(targets) };
}

/**
 * Validates and merges `upsert_impacts` and `dismiss_impacts` into an existing `AuditImpactItem[]` list.
 * Allocates monotonic non-recycled IDs via `nextImpactId` (`I-01`+) and marks dismissed items as
 * terminal `[dismissed]` tombstones.
 * @param {readonly AuditImpactItem[]} existingImpacts
 * @param {unknown} rawUpserts
 * @param {unknown} rawDismissals
 * @returns {{ ok: true, impacts: AuditImpactItem[], added: string[], updated: string[], dismissed: string[] } | { ok: false, refusal: AuditRefusal }}
 */
function mergeImpacts(existingImpacts, rawUpserts, rawDismissals) {
  /** @type {AuditImpactItem[]} */
  const impacts = existingImpacts.map((item) => ({ ...item, affects: [...item.affects] }));
  /** @type {string[]} */
  const added = [];
  /** @type {string[]} */
  const updated = [];
  /** @type {string[]} */
  const dismissed = [];
  /** @type {Set<string>} */
  const upsertedIds = new Set();

  if (rawUpserts !== undefined) {
    if (!Array.isArray(rawUpserts)) {
      return { ok: false, refusal: { code: "invalid_input", field: "upsert_impacts", hint: "`upsert_impacts` must be an array." } };
    }

    for (const entry of rawUpserts) {
      if (!isPlainObject(entry)) {
        return { ok: false, refusal: { code: "invalid_input", field: "upsert_impacts", hint: "Each `upsert_impacts` entry must be an object." } };
      }
      if (Object.hasOwn(entry, "dismissed") && entry.dismissed !== undefined) {
        return {
          ok: false,
          refusal: {
            code: "audit_invalid_token",
            ...(entry.id !== undefined && { id: entry.id }),
            token: "dismissed",
            hint: "`dismissed` cannot be set in `upsert_impacts`; pass `dismiss_impacts` instead.",
          },
        };
      }
      if (entry.body !== undefined && typeof entry.body !== "string") {
        return {
          ok: false,
          refusal: {
            code: "audit_invalid_finding",
            ...(entry.id !== undefined && { id: entry.id }),
            hint: "Impact `body` must be a string.",
          },
        };
      }

      if (entry.id !== undefined) {
        if (typeof entry.id !== "string" || !IMPACT_ID.test(entry.id) || Number(entry.id.slice(2)) < 1) {
          return {
            ok: false,
            refusal: { code: "audit_invalid_finding", id: entry.id, hint: `Invalid impact ID \`${String(entry.id)}\`.` },
          };
        }
        const existing = impacts.find((item) => item.id === entry.id);
        if (!existing) {
          return {
            ok: false,
            refusal: {
              code: "audit_invalid_finding",
              id: entry.id,
              hint: `Impact \`${entry.id}\` does not exist; omit \`id\` to allocate a new impact entry.`,
            },
          };
        }
        if (existing.dismissed) {
          return {
            ok: false,
            refusal: {
              code: "audit_invalid_token",
              id: existing.id,
              token: "dismissed",
              hint: `\`${existing.id}\` is \`[dismissed]\` (terminal) and cannot be edited.`,
            },
          };
        }

        const nextTier = entry.tier === undefined ? existing.tier : entry.tier;
        if (!isValidImpactTier(nextTier)) {
          return {
            ok: false,
            refusal: {
              code: "audit_invalid_token",
              id: existing.id,
              token: entry.tier,
              hint: `Impact tier \`${String(entry.tier)}\` must be one of ${IMPACT_TIERS.join(", ")}.`,
            },
          };
        }

        const nextSummary = entry.summary === undefined ? existing.summary : entry.summary;
        if (typeof nextSummary !== "string" || nextSummary.trim() === "" || hasControlOrBreak(nextSummary)) {
          return {
            ok: false,
            refusal: { code: "audit_invalid_finding", id: existing.id, hint: `Impact \`${existing.id}\` summary must be a non-empty single line.` },
          };
        }
        const trimmedSummary = nextSummary.trim();
        const badTag = findDisallowedImpactLeadingBracket(trimmedSummary);
        if (badTag !== null) {
          return {
            ok: false,
            refusal: {
              code: "audit_invalid_token",
              id: existing.id,
              token: badTag,
              hint: `Bracket token \`[${badTag}]\` is not allowed in summary of \`${existing.id}\`.`,
            },
          };
        }

        const affectsRes = validateAffectsInput(entry.affects, existing.id);
        if (!affectsRes.ok) return affectsRes;

        existing.tier = nextTier;
        existing.summary = trimmedSummary;
        if (affectsRes.affects !== undefined) existing.affects = affectsRes.affects;
        if (entry.body !== undefined) existing.body = entry.body.trim();
        upsertedIds.add(existing.id);
        if (!updated.includes(existing.id)) updated.push(existing.id);
        continue;
      }

      if (!isValidImpactTier(entry.tier)) {
        return {
          ok: false,
          refusal: {
            code: "audit_invalid_token",
            token: entry.tier,
            hint: `New impact items must specify a valid \`tier\` (${IMPACT_TIERS.join(", ")}).`,
          },
        };
      }
      if (typeof entry.summary !== "string" || entry.summary.trim() === "" || hasControlOrBreak(entry.summary)) {
        return {
          ok: false,
          refusal: { code: "audit_invalid_finding", hint: "New impact `summary` must be a non-empty single-line string." },
        };
      }
      const trimmedSummary = entry.summary.trim();
      const badTag = findDisallowedImpactLeadingBracket(trimmedSummary);
      if (badTag !== null) {
        return {
          ok: false,
          refusal: {
            code: "audit_invalid_token",
            token: badTag,
            hint: `Bracket token \`[${badTag}]\` is not allowed in impact summary.`,
          },
        };
      }

      const newId = nextImpactId(impacts);
      const affectsRes = validateAffectsInput(entry.affects, newId);
      if (!affectsRes.ok) return affectsRes;

      impacts.push({
        id: newId,
        number: Number(newId.slice(2)),
        tier: entry.tier,
        dismissed: false,
        affects: affectsRes.affects ?? [],
        summary: trimmedSummary,
        body: typeof entry.body === "string" ? entry.body.trim() : "",
        line: 0,
      });
      upsertedIds.add(newId);
      added.push(newId);
    }
  }

  if (rawDismissals !== undefined) {
    if (!Array.isArray(rawDismissals)) {
      return { ok: false, refusal: { code: "invalid_input", field: "dismiss_impacts", hint: "`dismiss_impacts` must be an array of `I-xx` IDs." } };
    }
    for (const rawId of rawDismissals) {
      if (typeof rawId !== "string" || !IMPACT_ID.test(rawId) || Number(rawId.slice(2)) < 1) {
        return {
          ok: false,
          refusal: { code: "audit_invalid_finding", id: rawId, hint: `Invalid impact ID \`${String(rawId)}\` in \`dismiss_impacts\`.` },
        };
      }
      if (upsertedIds.has(rawId)) {
        return {
          ok: false,
          refusal: {
            code: "invalid_input",
            field: "dismiss_impacts",
            id: rawId,
            hint: `Impact \`${rawId}\` cannot appear in both \`upsert_impacts\` and \`dismiss_impacts\` in the same call.`,
          },
        };
      }
      const existing = impacts.find((item) => item.id === rawId);
      if (!existing) {
        return {
          ok: false,
          refusal: { code: "audit_invalid_finding", id: rawId, hint: `Impact \`${rawId}\` does not exist in this audit.` },
        };
      }
      if (!existing.dismissed) {
        existing.dismissed = true;
        dismissed.push(existing.id);
      }
    }
  }

  return { ok: true, impacts, added, updated, dismissed };
}

/**
 * Computes the next lifecycle status on `audit reconcile` (level-triggered on pending settlements).
 * Only `audit settle` promotes an audit to `"settled"`; reconcile keeps it there only when nothing is
 * pending and the delta is non-behavioral.
 * @param {AuditStatus} currentStatus
 * @param {number} openTotal
 * @param {number} pendingCount
 * @param {string | undefined} deltaKind
 * @param {number} changedCount
 * @returns {AuditStatus}
 */
function nextReconcileStatus(currentStatus, openTotal, pendingCount, deltaKind, changedCount) {
  if (openTotal > 0) return "open";
  if (currentStatus === "settled") {
    const quiet = deltaKind === "non_behavioral" || (deltaKind === undefined && changedCount === 0);
    return pendingCount === 0 && quiet ? "settled" : "clean";
  }
  return "clean";
}

/**
 * Loads an active `.qa/audits/<TASK-ID>.md` document, distinguishing archived audits from missing ones
 * with either `audit_archived_immutable` (default) or `audit_already_archived` (with `suggested_task_id`).
 * @param {AuditReadDeps} deps
 * @param {string} root
 * @param {string} taskId
 * @param {{ archivedCode?: "audit_archived_immutable" | "audit_already_archived" }} [options]
 * @returns {{ ok: true, doc: AuditDoc, relPath: string } | { ok: false, refusal: AuditRefusal }}
 */
export function loadActiveAuditDoc(deps, root, taskId, options = {}) {
  const archivedCode = options.archivedCode ?? "audit_archived_immutable";
  const loaded = loadAuditDoc(deps, root, taskId);
  if (loaded.ok) return loaded;
  if (loaded.refusal.code === "audit_not_found") {
    const archivedMatches = findArchivedAuditMatches(deps, root, taskId);
    if (archivedMatches.length > 0) {
      const first = archivedMatches[0];
      if (archivedCode === "audit_already_archived") {
        return {
          ok: false,
          refusal: {
            code: "audit_already_archived",
            task_id: taskId,
            release_id: first.releaseId,
            path: first.relPath,
            suggested_task_id: `${taskId}-r2`,
            hint: `Audit \`${taskId}\` is already archived at \`.qa/${first.relPath}\` (release \`${first.releaseId}\`).`,
          },
        };
      }
      return {
        ok: false,
        refusal: {
          code: "audit_archived_immutable",
          task_id: taskId,
          release_id: first.releaseId,
          path: first.relPath,
          hint: `Audit \`${taskId}\` is archived at \`.qa/${first.relPath}\` and is immutable.`,
        },
      };
    }
  }
  return loaded;
}

/**
 * Loads an active audit doc for mutation (`reconcile`/`settle`), refusing archived
 * records with `audit_archived_immutable`.
 * @param {AuditReadDeps} deps
 * @param {string} root
 * @param {string} taskId
 * @returns {{ ok: true, doc: AuditDoc, relPath: string } | { ok: false, refusal: AuditRefusal }}
 */
function loadMutableAuditDoc(deps, root, taskId) {
  return loadActiveAuditDoc(deps, root, taskId, { archivedCode: "audit_archived_immutable" });
}

/**
 * Executes `qa.mjs audit reconcile <task-id> --input <file> [--source <slug>=<path>...]`.
 * @param {AuditDeps} deps
 * @param {readonly string[]} args
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runReconcile(deps, [taskId], ctx) {
  const inputRes = readInputJson(ctx, "reconcile", true);
  if (!inputRes.ok) return refuse(inputRes.refusal);
  const input = /** @type {Record<string, unknown>} */ (inputRes.data);

  const rawSourceOverrides = readStringValuesOption(ctx, "source", "reconcile") ?? [];
  const parsedOverrides = parseSourceOverrides(rawSourceOverrides, ctx.project, ctx.cwd);
  if (!parsedOverrides.ok) {
    return refuse(scrubSourceRepoRefusal(parsedOverrides.refusal, localSourcePathAliases(ctx.project, [], ctx.cwd, ctx.root)));
  }

  const loaded = loadMutableAuditDoc(deps, ctx.root, taskId);
  if (!loaded.ok) return refuse(loaded.refusal);
  const { doc, relPath } = loaded;

  const commitsRes = mergeSourceCommits(doc.source_commits, input.source_commits);
  if (!commitsRes.ok) return refuse(commitsRes.refusal);
  const nextSourceCommits = commitsRes.entries;

  const statusesRes = mergeSourceStatuses(doc.source_statuses, input.source_statuses);
  if (!statusesRes.ok) return refuse(statusesRes.refusal);
  const nextSourceStatuses = statusesRes.entries;
  const sourceStatusesChanged =
    nextSourceStatuses.length !== doc.source_statuses.length ||
    nextSourceStatuses.some((entry, idx) => entry !== doc.source_statuses[idx]);

  const tiersRes = mergeTiersAudited(doc.tiers_audited, input.tiers_audited);
  if (!tiersRes.ok) return refuse(tiersRes.refusal);
  const nextTiersAudited = tiersRes.tiers;

  /** @type {AuditCodeStatus | null} */
  let nextCodeStatus = doc.code_status;
  if (Object.hasOwn(input, "code_status") && input.code_status !== undefined) {
    const codeRes = validateExplicitCodeStatus(input.code_status, nextTiersAudited, statusesRes.map);
    if (!codeRes.ok) return refuse(codeRes.refusal);
    nextCodeStatus = codeRes.codeStatus;
  } else if (sourceStatusesChanged) {
    nextCodeStatus = deriveCodeStatusFromSources(statusesRes.map);
  }

  let headSha = doc.head_sha;
  if (Object.hasOwn(input, "head_sha") && input.head_sha !== undefined) {
    const res = parseNullableString(input.head_sha, "head_sha");
    if (!res.ok) return refuse(res.refusal);
    headSha = res.value;
  } else if (input.source_commits !== undefined || nextSourceCommits.length > 0) {
    headSha = nextSourceCommits.length === 1
      ? nextSourceCommits[0].slice(nextSourceCommits[0].indexOf("=") + 1)
      : null;
  }

  let ticketUpdatedAt = doc.ticket_updated_at;
  if (Object.hasOwn(input, "ticket_updated_at") && input.ticket_updated_at !== undefined) {
    const res = parseNullableString(input.ticket_updated_at, "ticket_updated_at");
    if (!res.ok) return refuse(res.refusal);
    ticketUpdatedAt = res.value;
  }

  /** @type {"behavioral" | "non_behavioral" | undefined} */
  let deltaKind;
  if (input.delta_kind !== undefined) {
    if (input.delta_kind !== "behavioral" && input.delta_kind !== "non_behavioral") {
      return refuse({ code: "invalid_input", field: "delta_kind", hint: "`delta_kind` must be `\"behavioral\"` or `\"non_behavioral\"`." });
    }
    deltaKind = input.delta_kind;
  }

  const knownSlugs = collectKnownSlugs(ctx.project, commitsRes.map, statusesRes.map, parsedOverrides.overrides);
  const featuresRes = applyTouchedList(doc.features_touched, input.features_touched, "features_touched");
  if (!featuresRes.ok) return refuse(featuresRes.refusal);
  const rulesRes = applyTouchedList(doc.rules_touched, input.rules_touched, "rules_touched");
  if (!rulesRes.ok) return refuse(rulesRes.refusal);
  const codePatchRes = applyTouchedList(
    doc.code_touched.map((p) => normalizeTouchedCodePath(p, knownSlugs)).filter(Boolean),
    input.code_touched,
    "code_touched",
  );
  if (!codePatchRes.ok) return refuse(codePatchRes.refusal);
  const codeRes = normalizeCodeTouchedList(codePatchRes.items, knownSlugs);
  if (!codeRes.ok) return refuse(codeRes.refusal);

  const prevDigestMap = parseDigestEntries(doc.input_digests);
  const mergedDigestMap = new Map(prevDigestMap);
  /** @type {string[]} */
  const changedKeys = [];
  /** @type {string[]} */
  const unchangedKeys = [];
  if (input.input_digests !== undefined) {
    if (!isPlainObject(input.input_digests)) {
      return refuse({ code: "invalid_input", field: "input_digests", hint: "`input_digests` must be an object mapping `<kind>:<id>` to digest strings." });
    }
    for (const key of Object.keys(input.input_digests).sort(byCodeUnit)) {
      const value = input.input_digests[key];
      if (key.trim() === "" || key.includes("=") || hasControlOrBreak(key)) {
        return refuse({ code: "invalid_input", field: "input_digests", hint: `Invalid digest key \`${key}\`.` });
      }
      if (typeof value !== "string" || value.trim() === "" || hasControlOrBreak(value)) {
        return refuse({ code: "invalid_input", field: "input_digests", hint: `Digest value for \`${key}\` must be a non-empty single-line string.` });
      }
      if (prevDigestMap.get(key) === value) unchangedKeys.push(key);
      else changedKeys.push(key);
      mergedDigestMap.set(key, value);
    }
  }

  const findingsRes = mergeFindings(doc.findings, input.upsert_findings);
  if (!findingsRes.ok) return refuse(findingsRes.refusal);
  const verifiedRes = mergeVerified(doc.verified, input.upsert_verified);
  if (!verifiedRes.ok) return refuse(verifiedRes.refusal);
  const impactsRes = mergeImpacts(doc.impacts, input.upsert_impacts, input.dismiss_impacts);
  if (!impactsRes.ok) return refuse(impactsRes.refusal);

  // Additive: every `[matches:...]` Rule joins `rules_touched`; scope cuts use `{ mode: "replace" }`.
  const rulesTouched = uniqueOrder([
    ...rulesRes.items,
    ...verifiedRes.verified.flatMap((v) => matchedRuleIds(v.status)).sort(byCodeUnit),
  ]);

  // Only backfill missing `rules:<feature>` keys so unreviewed Rule drift is never silently masked
  // and engine-backfilled keys never inflate `changedCount` in `nextReconcileStatus`.
  if (featuresRes.items.length > 0 || rulesTouched.length > 0) {
    const loadedGraph = loadWorkingGraph(ctx.root, deps.fs);
    const graph = "graph" in loadedGraph ? loadedGraph.graph : null;
    const ruleDigests = computeFeatureRuleDigests(ctx.root, graph, featuresRes.items, rulesTouched);
    for (const [key, digest] of Object.entries(ruleDigests)) {
      if (!mergedDigestMap.has(key)) {
        mergedDigestMap.set(key, digest);
      }
    }
  }

  // When repo-qualified `code:<slug>:*` keys exist, prune stale legacy `code:<scope>` and matching
  // bare `file:<path>` keys so legacy audits normalize on reconcile (Spec Item 5).
  pruneLegacyDigestKeys(mergedDigestMap);

  const nextDigests = [...mergedDigestMap.entries()]
    .sort(([a], [b]) => byCodeUnit(a, b))
    .map(([k, v]) => `${k}=${v}`);

  const sourceAliases = localSourcePathAliases(ctx.project, rawSourceOverrides, ctx.cwd, ctx.root);
  const scrub = makeScrubber(deps, ctx.root, sourceAliases);

  let nextObservedFacts = [...doc.observed_facts];
  if (input.observed_facts !== undefined) {
    if (!Array.isArray(input.observed_facts) || !input.observed_facts.every((item) => typeof item === "string")) {
      return refuse({ code: "invalid_input", field: "observed_facts", hint: "`observed_facts` must be an array of strings." });
    }
    const scrubbed = scrubObservedFacts(scrub, input.observed_facts);
    if (!scrubbed.ok) return refuse(scrubbed.refusal);
    nextObservedFacts = [...nextObservedFacts, ...scrubbed.facts];
  }

  let nextDecisions = [...doc.decisions];
  if (input.decisions !== undefined) {
    const decRes = parseStringArray(input.decisions, "decisions");
    if (!decRes.ok) return refuse(decRes.refusal);
    nextDecisions = [...nextDecisions, ...decRes.items];
  }

  const nextOpenRisks = deriveOpenRisks(findingsRes.findings);
  const nextImpactSummary = deriveImpactSummary(impactsRes.impacts);
  const pendingSettlements = derivePendingSettlements(findingsRes.findings, verifiedRes.verified);
  const nextStatus = nextReconcileStatus(doc.status, nextOpenRisks.total, pendingSettlements.length, deltaKind, changedKeys.length);

  const rendered = renderAudit(
    scrubAuditDoc(
      {
        task_id: doc.task_id,
        status: nextStatus,
        head_sha: headSha,
        ticket_updated_at: ticketUpdatedAt,
        code_status: nextCodeStatus,
        features_touched: featuresRes.items,
        rules_touched: rulesTouched,
        code_touched: codeRes.items,
        source_commits: nextSourceCommits,
        tiers_audited: nextTiersAudited,
        source_statuses: nextSourceStatuses,
        input_digests: nextDigests,
        verified: verifiedRes.verified,
        findings: findingsRes.findings,
        impacts: impactsRes.impacts,
        observed_facts: nextObservedFacts,
        decisions: nextDecisions,
      },
      scrub,
    ),
  );
  if (!rendered.ok) return refuse(rendered.refusal);

  const writeRes = deps.fs.writeQa({
    root: ctx.root,
    writes: [{ path: relPath, content: rendered.text }],
  });
  if (!writeRes.ok) return refuse(writeRes.refusal);

  return {
    exit: 0,
    json: {
      mode: "audit",
      ok: true,
      task_id: doc.task_id,
      path: relPath,
      previous_status: doc.status,
      status: nextStatus,
      head_sha: headSha,
      code_status: nextCodeStatus,
      source_commits: nextSourceCommits,
      tiers_audited: nextTiersAudited,
      source_statuses: nextSourceStatuses,
      open_risks: nextOpenRisks,
      impact_summary: nextImpactSummary,
      changed_keys: changedKeys,
      unchanged_keys: unchangedKeys,
      delta_kind: deltaKind ?? (changedKeys.length > 0 && doc.status === "settled" ? "behavioral" : null),
      added_findings: findingsRes.added,
      updated_findings: findingsRes.updated,
      added_verified: verifiedRes.added,
      updated_verified: verifiedRes.updated,
      invalidated_verified: verifiedRes.invalidated,
      added_impacts: impactsRes.added,
      updated_impacts: impactsRes.updated,
      dismissed_impacts: impactsRes.dismissed,
      priority_changes: findingsRes.priorityChanges,
      pending_settlements: pendingSettlements,
      rules_touched: rulesTouched,
    },
  };
}

/**
 * A normalized 1-to-N settlement: one finding or `V-xx` item settled into one or more Rules.
 * @typedef {{ id: string, kind: "finding" | "verified", rule_ids: string[] }} NormalizedSettlement
 */

/**
 * Validates and normalizes `audit settle` `settlements`: each entry names `id` XOR `finding_id`
 * (a `C/G/W/Q-xx` finding or `V-xx` verified item) and `rule_id` XOR `rule_ids` (non-empty `rule_<8>` list).
 * @param {readonly AuditFinding[]} findings
 * @param {readonly AuditVerifiedItem[]} verified
 * @param {unknown} rawSettlements
 * @returns {{ ok: true, settlements: NormalizedSettlement[] } | { ok: false, refusal: AuditRefusal }}
 */
function validateSettlements(findings, verified, rawSettlements) {
  const shape = "`settlements` must be an array of `{ id | finding_id, rule_id | rule_ids }`.";
  if (!Array.isArray(rawSettlements)) {
    return { ok: false, refusal: { code: "invalid_input", field: "settlements", hint: shape } };
  }
  /** @type {Map<string, AuditFinding | AuditVerifiedItem>} */
  const byId = new Map();
  for (const f of findings) byId.set(f.id, f);
  for (const v of verified) byId.set(v.id, v);
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {NormalizedSettlement[]} */
  const settlements = [];

  for (const item of rawSettlements) {
    const hasId = isPlainObject(item) && item.id !== undefined;
    const hasFindingId = isPlainObject(item) && item.finding_id !== undefined;
    const hasRuleId = isPlainObject(item) && item.rule_id !== undefined;
    const hasRuleIds = isPlainObject(item) && item.rule_ids !== undefined;
    if (!isPlainObject(item) || hasId === hasFindingId || hasRuleId === hasRuleIds) {
      return {
        ok: false,
        refusal: { code: "invalid_input", field: "settlements", hint: "Each settlement must provide exactly one of `id` / `finding_id` and exactly one of `rule_id` / `rule_ids`." },
      };
    }
    const rawId = hasId ? item.id : item.finding_id;
    const rawRules = hasRuleId ? [item.rule_id] : item.rule_ids;
    if (
      typeof rawId !== "string" ||
      !Array.isArray(rawRules) ||
      rawRules.length === 0 ||
      !rawRules.every((r) => typeof r === "string")
    ) {
      return {
        ok: false,
        refusal: { code: "invalid_input", field: "settlements", hint: `${shape} \`rule_ids\` must be a non-empty array of strings.` },
      };
    }
    const id = rawId;
    const ruleIds = [...new Set(/** @type {string[]} */ (rawRules))].sort(byCodeUnit);
    const badRule = ruleIds.find((r) => !RULE_ID.test(r));
    if (badRule !== undefined) {
      return {
        ok: false,
        refusal: {
          code: "settlement_invalid_finding",
          id,
          finding_id: id,
          rule_id: badRule,
          hint: `Settlement target \`${badRule}\` must match \`rule_<8>\`.`,
        },
      };
    }
    const target = byId.get(id);
    if (!target) {
      return {
        ok: false,
        refusal: { code: "settlement_invalid_finding", id, finding_id: id, hint: `Finding \`${id}\` does not exist in this audit.` },
      };
    }
    if (seen.has(id)) {
      return {
        ok: false,
        refusal: { code: "settlement_invalid_finding", id, finding_id: id, hint: `Duplicate settlement entry for \`${id}\`.` },
      };
    }
    seen.add(id);
    const kind = VERIFIED_ID.test(id) ? "verified" : "finding";

    const existingSettled = settledRuleIds(target.status);
    if (existingSettled.length > 0) {
      const sortedExisting = [...existingSettled].sort(byCodeUnit);
      const same = sortedExisting.length === ruleIds.length && sortedExisting.every((r, i) => r === ruleIds[i]);
      if (!same) {
        return {
          ok: false,
          refusal: {
            code: "settlement_invalid_finding",
            id,
            finding_id: id,
            rule_id: ruleIds[0],
            existing_rule_id: existingSettled[0],
            existing_rule_ids: existingSettled,
            hint: `\`${id}\` is already settled as \`${existingSettled.join(",")}\`, not \`${ruleIds.join(",")}\`.`,
          },
        };
      }
      settlements.push({ id, kind, rule_ids: ruleIds });
      continue;
    }

    const eligible = kind === "verified"
      ? target.status === "pending-rule"
      : /** @type {AuditFinding} */ (target).prefix === "W"
        ? target.status === "resolved:promote-to-rule"
        : target.status === "resolved";
    if (!eligible) {
      const needed = kind === "verified" ? "[pending-rule]" : /** @type {AuditFinding} */ (target).prefix === "W" ? "[resolved:promote-to-rule]" : "[resolved]";
      return {
        ok: false,
        refusal: {
          code: "settlement_invalid_finding",
          id,
          finding_id: id,
          status: target.status,
          hint: `\`${id}\` has status \`[${target.status}]\`; only ${needed} items can settle into Rules.`,
        },
      };
    }

    settlements.push({ id, kind, rule_ids: ruleIds });
  }

  return { ok: true, settlements };
}

/**
 * Checks `[open]` `C-xx` conflict `implicates` guards across both Feature `writes` and `settlements`.
 * Reuses `implicatesMatchesCase` and fails closed whenever any `[open]` `C-xx` omits `implicates`.
 * `changes` is the single `compareRules(beforeGraph, afterGraph)` pass computed by the caller.
 * @param {readonly AuditFinding[]} findings
 * @param {readonly { path: string, content: string }[]} writes
 * @param {readonly NormalizedSettlement[]} settlements
 * @param {readonly ChangedRule[]} changes
 * @param {import("./graph.mjs").Graph} afterGraph
 * @returns {AuditRefusal | null}
 */
function findBlockingConflict(findings, writes, settlements, changes, afterGraph) {
  const openConflicts = findings.filter((f) => f.prefix === "C" && f.status === "open");
  if (openConflicts.length === 0) return null;

  const unscoped = openConflicts.find((c) => c.implicates.length === 0);
  if (unscoped) {
    if (writes.length > 0 || settlements.length > 0) {
      return {
        code: "conflict_blocks_settlement",
        conflict_id: unscoped.id,
        reason: "unscoped_open_conflict",
        hint: `Open conflict \`${unscoped.id}\` has no \`Implicates:\` targets and blocks all Feature writes and Rule settlements until resolved or scoped.`,
      };
    }
    return null;
  }

  for (const w of writes) {
    const fk = fileKind(w.path);
    if (!fk) continue;
    const match = openConflicts.find((c) => implicatesMatchesCase(c, fk.feature, [], []));
    if (match) {
      return {
        code: "conflict_blocks_settlement",
        conflict_id: match.id,
        target: `feature:${fk.feature}`,
        path: w.path,
        hint: `Open conflict \`${match.id}\` implicates \`feature:${fk.feature}\` and blocks writing \`${w.path}\`.`,
      };
    }
  }

  for (const changed of changes) {
    const features = [changed.feature.base, changed.feature.target].filter((f) => typeof f === "string");
    const match = openConflicts.find((c) => implicatesMatchesCase(c, "", [changed.id], features));
    if (!match) continue;
    if (implicatesMatchesCase(match, "", [changed.id], [])) {
      return {
        code: "conflict_blocks_settlement",
        conflict_id: match.id,
        target: changed.id,
        hint: `Open conflict \`${match.id}\` implicates \`${changed.id}\` and blocks modifying or removing it.`,
      };
    }
    const feature = features.find((f) => implicatesMatchesCase(match, f, [], [])) ?? features[0];
    return {
      code: "conflict_blocks_settlement",
      conflict_id: match.id,
      target: `feature:${feature}`,
      rule_id: changed.id,
      hint: `Open conflict \`${match.id}\` implicates \`feature:${feature}\`.`,
    };
  }

  for (const s of settlements) {
    for (const ruleId of s.rule_ids) {
      const ruleNode = lookup(afterGraph, ruleId);
      const ruleFeatures = ruleNode ? [ruleNode.feature] : [];
      const match = openConflicts.find((c) => implicatesMatchesCase(c, "", [ruleId], ruleFeatures));
      if (!match) continue;
      if (implicatesMatchesCase(match, "", [ruleId], [])) {
        return {
          code: "conflict_blocks_settlement",
          conflict_id: match.id,
          id: s.id,
          finding_id: s.id,
          target: ruleId,
          hint: `Open conflict \`${match.id}\` implicates \`${ruleId}\` and blocks settling \`${s.id}\`.`,
        };
      }
      if (ruleNode) {
        return {
          code: "conflict_blocks_settlement",
          conflict_id: match.id,
          id: s.id,
          finding_id: s.id,
          target: `feature:${ruleNode.feature}`,
          rule_id: ruleId,
          hint: `Open conflict \`${match.id}\` implicates \`feature:${ruleNode.feature}\` and blocks settling \`${s.id}\`.`,
        };
      }
    }
  }

  return null;
}

/** @type {ReadonlySet<string>} */
const AUDIT_SETTLE_KEYS = new Set([
  "writes",
  "upsert_rules",
  "retire",
  "expect_hashes",
  "settlements",
  "dismiss_impacts",
  "decisions",
]);

/**
 * Executes `qa.mjs audit settle <task-id> --input <file> [--allow-unsettled-rule-edits]`.
 * @param {AuditDeps} deps
 * @param {readonly string[]} args
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runSettle(deps, [taskId], ctx) {
  const inputRes = readInputJson(ctx, "settle", true);
  if (!inputRes.ok) return refuse(inputRes.refusal);
  const input = /** @type {Record<string, unknown>} */ (inputRes.data);

  const loaded = loadMutableAuditDoc(deps, ctx.root, taskId);
  if (!loaded.ok) return refuse(loaded.refusal);
  const { doc, relPath } = loaded;

  if (input.upsert_impacts !== undefined) {
    return refuse({
      code: "invalid_input",
      field: "upsert_impacts",
      hint: "`upsert_impacts` is not allowed in `audit settle`; use `audit reconcile` to add or update impacts, or `dismiss_impacts` to retire them.",
    });
  }
  if (input.deletes !== undefined) {
    return refuse({
      code: "invalid_input",
      field: "deletes",
      hint: "`deletes` is not allowed in `audit settle`; use `retire` to remove Rules or `feature write` to delete files.",
    });
  }
  for (const key of Object.keys(input)) {
    if (!AUDIT_SETTLE_KEYS.has(key)) {
      return refuse({
        code: "invalid_input",
        field: key,
        hint: `Unknown field \`${key}\` in \`audit settle\` payload.`,
      });
    }
  }

  const writesRes = normalizeGraphChangeset(ctx.root, input.writes ?? [], undefined, false);
  if (!writesRes.ok) return refuse(writesRes.refusal);

  const patches = normalizeRulePatchFields(input.expect_hashes, input.upsert_rules, input.retire);
  if (!patches.ok) return refuse(patches.refusal);

  const settlementsRes = validateSettlements(doc.findings, doc.verified, input.settlements);
  if (!settlementsRes.ok) return refuse(settlementsRes.refusal);

  const impactsRes = mergeImpacts(doc.impacts, undefined, input.dismiss_impacts);
  if (!impactsRes.ok) return refuse(impactsRes.refusal);

  if (doc.code_status === "pending") {
    return refuse({
      code: "audit_pending_code_cannot_settle",
      task_id: doc.task_id,
      code_status: doc.code_status,
      hint: `Audit \`${doc.task_id}\` has \`code_status: "pending"\` (pre-dev Shift-Left audit); run a post-dev code audit and \`audit reconcile\` before \`audit settle\`.`,
    });
  }

  let nextDecisions = [...doc.decisions];
  if (input.decisions !== undefined) {
    const decRes = parseStringArray(input.decisions, "decisions");
    if (!decRes.ok) return refuse(decRes.refusal);
    nextDecisions = [...nextDecisions, ...decRes.items];
  }

  const working = deps.fs ? loadWorkingGraph(ctx.root, deps.fs) : loadWorkingGraph(ctx.root);
  if ("refusal" in working) return refuse(working.refusal);

  let allRuleWrites = [...writesRes.writes];
  if (patches.upsertRules.length > 0 || patches.retireIds.length > 0) {
    const safeCompiled = compilePatchSafely(
      () =>
        compileRulePatches({
          upsertRules: patches.upsertRules,
          retireIds: patches.retireIds,
          graph: working.graph,
          readText: makeReadQaText(ctx.root, deps.fs),
          wholeFilePaths: writesRes.writes.map((w) => w.path),
        }),
      "Rules",
    );
    if (!safeCompiled.ok) return refuse(safeCompiled.refusal);
    const compiled = safeCompiled.value;
    if (!compiled.ok) return refuse(mapRulePatchError(compiled.error));
    allRuleWrites = [...allRuleWrites, ...compiled.writes];
  }

  // Pre-write Rule-drift check: refuse if any feature being settled has a stored `rules:<feature>`
  // digest that already disagrees with pre-write on-disk `rules.md`.
  const prevDigestMap = parseDigestEntries(doc.input_digests);
  /** @type {string[]} */
  const settleFeatureCandidates = [];
  for (const w of allRuleWrites) {
    const fk = fileKind(w.path);
    if (fk) settleFeatureCandidates.push(fk.feature);
  }
  for (const s of settlementsRes.settlements) {
    for (const ruleId of s.rule_ids) {
      const node = lookup(working.graph, ruleId);
      if (node && node.kind === "rule") settleFeatureCandidates.push(node.feature);
    }
  }
  for (const feature of uniqueOrder(settleFeatureCandidates)) {
    const digestKey = `rules:${feature}`;
    const storedDigest = prevDigestMap.get(digestKey);
    if (storedDigest === undefined) continue;
    const preWriteDigest = computeFeatureRuleDigests(ctx.root, null, [feature], [])[digestKey];
    if (storedDigest !== preWriteDigest) {
      return refuse({
        code: "rules_drift_unreviewed",
        task_id: doc.task_id,
        feature,
        digest_key: digestKey,
        stored_digest: storedDigest,
        current_digest: preWriteDigest,
        hint: `On-disk \`features/${feature}/rules.md\` drifted since the last audit digest (${digestKey}); run \`audit digest\` and \`audit reconcile\` to review before settling.`,
      });
    }
  }

  const modifiedRelPaths = allRuleWrites.map((w) => w.path);
  const untouched = collectUntouchedFragments(ctx.root, deps.fs, new Set(modifiedRelPaths));
  if (!untouched.ok) return refuse(untouched.refusal);
  const untouchedFragments = untouched.fragments;
  const nextFragments = allRuleWrites.map((w) => parseFile(w.path, w.content));

  const existingSettledIds = [
    ...doc.findings.flatMap((f) => settledRuleIds(f.status)),
    ...doc.verified.flatMap((v) => settledRuleIds(v.status)),
  ];
  const settlementRuleIds = uniqueOrder([
    ...existingSettledIds,
    ...settlementsRes.settlements.flatMap((s) => s.rule_ids),
  ]);
  const matchedIds = uniqueOrder(doc.verified.flatMap((v) => matchedRuleIds(v.status)));

  const ruleCheck = validateRuleWrites({
    nextFragments,
    untouchedFragments,
    project: working.project,
    modifiedRelPaths,
    settlementRuleIds,
    matchedRuleIds: matchedIds,
  });

  const changes = compareRules(working.graph, ruleCheck.graph);
  const conflictRefusal = findBlockingConflict(doc.findings, allRuleWrites, settlementsRes.settlements, changes, ruleCheck.graph);
  if (conflictRefusal) return refuse(conflictRefusal);

  if (ruleCheck.missingSettlementRules.length > 0) {
    return refuse({
      code: "settlement_rule_missing",
      rule_id: ruleCheck.missingSettlementRules[0],
      missing_rules: ruleCheck.missingSettlementRules,
      hint: `Settled Rule \`${ruleCheck.missingSettlementRules[0]}\` does not exist in the resulting graph.`,
    });
  }
  if (ruleCheck.missingMatchedRules.length > 0) {
    return refuse({
      code: "settlement_rule_missing",
      rule_id: ruleCheck.missingMatchedRules[0],
      missing_rules: ruleCheck.missingMatchedRules,
      hint:
        ruleCheck.blockingErrors.find((e) => e.ids.includes(ruleCheck.missingMatchedRules[0]))?.hint ??
        `Matched Rule \`${ruleCheck.missingMatchedRules[0]}\` does not exist; mark its \`V-xx\` \`[invalidated]\` via \`audit reconcile\` first.`,
    });
  }

  if (!ruleCheck.ok) {
    return refuse({
      code: "graph_rule_error",
      errors: ruleCheck.blockingErrors,
      hint: ruleCheck.blockingErrors[0]?.hint ?? "Fix Rule graph errors before settling.",
    });
  }

  const allowUnsettledRuleEdits = ctx.options["allow-unsettled-rule-edits"] === true;
  const incomingSettlementRuleIds = new Set(settlementsRes.settlements.flatMap((s) => s.rule_ids));
  const unfencedChanges = changes.filter((c) => !incomingSettlementRuleIds.has(c.id));
  if (!allowUnsettledRuleEdits && unfencedChanges.length > 0) {
    const unfencedIds = unfencedChanges.map((c) => c.id);
    return refuse({
      code: "unsettled_rule_edit",
      task_id: doc.task_id,
      rule_ids: unfencedIds,
      unfenced_rules: unfencedChanges.map((c) => ({
        id: c.id,
        class: c.class,
        feature: c.feature.target ?? c.feature.base,
        ...(c.changed_fields.length > 0 && { changed_fields: c.changed_fields }),
      })),
      hint: `Rule edit(s) outside \`settlements\` (${unfencedIds.join(", ")}) require settling those Rules in \`settlements\` or passing \`--allow-unsettled-rule-edits\`.`,
    });
  }

  /** @type {Map<string, string[]>} */
  const settleById = new Map();
  for (const s of settlementsRes.settlements) settleById.set(s.id, s.rule_ids);
  const nextFindings = doc.findings.map((f) => {
    const ruleIds = settleById.get(f.id);
    return ruleIds ? { ...f, status: formatRuleToken("settled", ruleIds) } : { ...f };
  });
  const nextVerified = doc.verified.map((v) => {
    const ruleIds = settleById.get(v.id);
    return ruleIds ? { ...v, status: formatRuleToken("settled", ruleIds) } : { ...v };
  });

  const settledIds = uniqueOrder([
    ...nextFindings.flatMap((f) => settledRuleIds(f.status)),
    ...nextVerified.flatMap((v) => settledRuleIds(v.status)),
  ]);
  const nonMoved = changes.filter((c) => c.class !== "moved");

  /** @type {string[]} */
  const touchedFeaturesFromRun = [];
  for (const w of allRuleWrites) {
    const fk = fileKind(w.path);
    if (fk) touchedFeaturesFromRun.push(fk.feature);
  }
  for (const c of nonMoved) {
    const feature = c.feature.target ?? c.feature.base;
    if (feature !== null) touchedFeaturesFromRun.push(feature);
  }
  for (const ruleId of [...settledIds, ...matchedIds]) {
    const node = lookup(ruleCheck.graph, ruleId);
    if (node) touchedFeaturesFromRun.push(node.feature);
  }

  const nextFeaturesTouched = uniqueOrder([...doc.features_touched, ...touchedFeaturesFromRun]);
  const nextRulesTouched = uniqueOrder([...doc.rules_touched, ...nonMoved.map((c) => c.id), ...settledIds, ...matchedIds]);
  const nextOpenRisks = deriveOpenRisks(nextFindings);
  const nextImpactSummary = deriveImpactSummary(impactsRes.impacts);
  const pendingSettlements = derivePendingSettlements(nextFindings, nextVerified);
  const nextStatus = nextOpenRisks.total > 0 ? "open" : pendingSettlements.length === 0 ? "settled" : "clean";

  // Refresh `rules:<feature>` digests ONLY for features actually written by `audit settle` against
  // their post-write content, keeping foreign features' digests untouched.
  /** @type {Map<string, string>} */
  const writtenRuleContentByFeature = new Map();
  for (const w of allRuleWrites) {
    const fk = fileKind(w.path);
    if (!fk || fk.kind !== "rule") continue;
    writtenRuleContentByFeature.set(fk.feature, w.content);
  }
  const nextDigestMap = new Map(prevDigestMap);
  if (writtenRuleContentByFeature.size > 0) {
    const refreshedRuleDigests = computeFeatureRuleDigests(
      ctx.root,
      null,
      [...writtenRuleContentByFeature.keys()],
      [],
      { ruleContentByFeature: writtenRuleContentByFeature },
    );
    for (const [key, digest] of Object.entries(refreshedRuleDigests)) {
      nextDigestMap.set(key, digest);
    }
  }
  const nextInputDigests = [...nextDigestMap.entries()]
    .sort(([a], [b]) => byCodeUnit(a, b))
    .map(([k, v]) => `${k}=${v}`);

  const scrub = makeScrubber(deps, ctx.root, localSourcePathAliases(ctx.project, [], ctx.cwd, ctx.root));
  const rendered = renderAudit(
    scrubAuditDoc(
      {
        task_id: doc.task_id,
        status: nextStatus,
        head_sha: doc.head_sha,
        ticket_updated_at: doc.ticket_updated_at,
        code_status: doc.code_status,
        features_touched: nextFeaturesTouched,
        rules_touched: nextRulesTouched,
        code_touched: doc.code_touched,
        source_commits: doc.source_commits,
        tiers_audited: doc.tiers_audited,
        source_statuses: doc.source_statuses,
        input_digests: nextInputDigests,
        verified: nextVerified,
        findings: nextFindings,
        impacts: impactsRes.impacts,
        observed_facts: doc.observed_facts,
        decisions: nextDecisions,
      },
      scrub,
    ),
  );
  if (!rendered.ok) return refuse(rendered.refusal);

  const writeRes = deps.fs.writeQa({
    root: ctx.root,
    writes: [...allRuleWrites, { path: relPath, content: rendered.text }],
    ...(patches.expectHashes !== undefined && { expect_hashes: patches.expectHashes }),
  });
  if (!writeRes.ok) return refuse(writeRes.refusal);

  return {
    exit: 0,
    json: {
      mode: "audit",
      ok: true,
      task_id: doc.task_id,
      path: relPath,
      previous_status: doc.status,
      status: nextStatus,
      code_status: doc.code_status,
      source_commits: doc.source_commits,
      tiers_audited: doc.tiers_audited,
      source_statuses: doc.source_statuses,
      open_risks: nextOpenRisks,
      impact_summary: nextImpactSummary,
      settled: settlementsRes.settlements,
      dismissed_impacts: impactsRes.dismissed,
      pending_settlements: pendingSettlements,
      rules_touched: nextRulesTouched,
      features_touched: nextFeaturesTouched,
      written: writeRes.written,
      lint_diagnostics: ruleCheck.diagnostics,
    },
  };
}

/**
 * Executes `qa.mjs audit deferred [--feature <slug>]`.
 * Scans top-level `.qa/audits/*.md` (ignoring `archive/`) for `[deferred]` `Q-xx` items.
 * @param {AuditDeps} deps
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runDeferred(deps, ctx) {
  const rawFeature = ctx.options.feature;
  /** @type {string | undefined} */
  let featureSlug;
  if (rawFeature !== undefined) {
    if (typeof rawFeature !== "string" || rawFeature.trim() === "") {
      throw usageError("`--feature <slug>` must be a non-empty feature slug.", {
        mode: "audit",
        action: "deferred",
      });
    }
    featureSlug = rawFeature.trim();
  }

  const auditsDir = join(ctx.root, "audits");
  /** @type {Array<{ name: string, isFile(): boolean, isDirectory(): boolean }>} */
  let entries = [];
  if (deps.fs.exists(auditsDir)) {
    try {
      entries = deps.fs.readdir(auditsDir, { withFileTypes: true });
    } catch {
      entries = [];
    }
  }

  const files = entries
    .filter((e) => e.isFile() && isAuditPath(`audits/${e.name}`))
    .map((e) => e.name)
    .sort(byCodeUnit);

  /** @type {Array<{ doc: AuditDoc, path: string, finding: AuditFinding }>} */
  const matches = [];

  for (const name of files) {
    const relPath = `audits/${name}`;
    const text = deps.fs.readFile(join(auditsDir, name), "utf8");
    const parsed = parseAudit(text);
    if (!parsed.ok) return refuse({ ...parsed.refusal, path: relPath });

    const { doc } = parsed;
    if (featureSlug !== undefined && !doc.features_touched.includes(featureSlug)) {
      continue;
    }
    for (const f of doc.findings) {
      if (f.prefix === "Q" && f.status === "deferred") {
        matches.push({ doc, path: relPath, finding: f });
      }
    }
  }

  matches.sort((a, b) =>
    compareFindingsForDisplay(
      { ...a.finding, task_id: a.doc.task_id },
      { ...b.finding, task_id: b.doc.task_id },
    ),
  );
  const deferred = matches.map(({ doc, path, finding: f }) => ({
    task_id: doc.task_id,
    path,
    status: doc.status,
    priority: f.priority,
    features_touched: doc.features_touched,
    id: f.id,
    summary: f.summary,
    body: f.body,
    line: f.line,
  }));

  return {
    exit: 0,
    json: {
      mode: "audit",
      ok: true,
      ...(featureSlug !== undefined && { feature: featureSlug }),
      count: deferred.length,
      deferred,
    },
  };
}

/**
 * Loads an active or archived audit document for read-only `audit view`.
 * Checks active `.qa/audits/<TASK-ID>.md` first (unless `--release` is passed), then falls back
 * read-only to `.qa/audits/archive/<release-id>/<TASK-ID>.md`.
 * @param {AuditDeps} deps
 * @param {string} root
 * @param {string} taskId
 * @param {string | undefined} releaseId
 * @returns {{ ok: true, doc: AuditDoc, relPath: string, archived: boolean, releaseId?: string } | { ok: false, refusal: AuditRefusal }}
 */
function loadAuditForView(deps, root, taskId, releaseId) {
  if (releaseId === undefined) {
    const activeRel = `audits/${taskId}.md`;
    const activeAbs = join(root, "audits", `${taskId}.md`);
    if (deps.fs.exists(activeAbs)) {
      const loaded = loadAuditDoc(deps, root, taskId);
      if (!loaded.ok) return loaded;
      return { ok: true, doc: loaded.doc, relPath: activeRel, archived: false };
    }
  }

  const matches = findArchivedAuditMatches(deps, root, taskId);
  const filtered = releaseId === undefined
    ? matches
    : matches.filter((m) => m.releaseId.toLowerCase() === releaseId.toLowerCase());

  if (filtered.length === 0) {
    const missingRel = releaseId !== undefined
      ? `audits/archive/${releaseId}/${taskId}.md`
      : `audits/${taskId}.md`;
    return {
      ok: false,
      refusal: {
        code: "audit_not_found",
        task_id: taskId,
        ...(releaseId !== undefined && { release_id: releaseId }),
        path: missingRel,
        hint: releaseId !== undefined
          ? `No archived audit for \`${taskId}\` in release \`${releaseId}\`.`
          : `No active or archived audit found for \`${taskId}\`.`,
      },
    };
  }

  if (filtered.length > 1) {
    const releases = filtered.map((m) => m.releaseId);
    return {
      ok: false,
      refusal: {
        code: "audit_archive_ambiguous",
        task_id: taskId,
        releases,
        hint: `Multiple archived releases contain \`${taskId}\` (${releases.join(", ")}); pass \`--release <release-id>\`.`,
      },
    };
  }

  const match = filtered[0];
  /** @type {string} */
  let text;
  try {
    text = deps.fs.readFile(match.absPath, "utf8");
  } catch {
    return {
      ok: false,
      refusal: {
        code: "audit_not_found",
        task_id: taskId,
        release_id: match.releaseId,
        path: match.relPath,
        hint: `Cannot read \`.qa/${match.relPath}\`.`,
      },
    };
  }

  const parsed = parseAudit(text, { allowArchived: true });
  if (!parsed.ok) return { ok: false, refusal: { ...parsed.refusal, path: match.relPath } };

  const expectedId = match.fileName.replace(/\.md$/i, "");
  if (parsed.doc.task_id !== expectedId) {
    return {
      ok: false,
      refusal: {
        code: "audit_invalid_frontmatter",
        field: "task_id",
        expected: expectedId,
        actual: parsed.doc.task_id,
        path: match.relPath,
        hint: `Archived audit \`task_id\` (\`${parsed.doc.task_id}\`) does not match \`${expectedId}\`.`,
      },
    };
  }

  return {
    ok: true,
    doc: parsed.doc,
    relPath: match.relPath,
    archived: true,
    releaseId: match.releaseId,
  };
}

/**
 * Executes `qa.mjs audit view <task-id> [--release <release-id>] [--source <slug>=<path>...]`.
 * @param {AuditDeps} deps
 * @param {readonly string[]} args
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runView(deps, [taskId], ctx) {
  if (!isValidTaskId(taskId)) {
    return refuse({ code: "invalid_task_id", task_id: taskId, hint: `Invalid task ID \`${taskId}\`.` });
  }

  const rawSourceOverrides = readStringValuesOption(ctx, "source", "view") ?? [];
  const parsedOverrides = parseSourceOverrides(rawSourceOverrides, ctx.project, ctx.cwd);
  if (!parsedOverrides.ok) {
    return refuse(scrubSourceRepoRefusal(parsedOverrides.refusal, localSourcePathAliases(ctx.project, [], ctx.cwd, ctx.root)));
  }

  const rawRelease = ctx.options.release;
  /** @type {string | undefined} */
  let releaseId;
  if (rawRelease !== undefined) {
    if (typeof rawRelease !== "string" || rawRelease.trim() === "" || !isValidHardenedId(rawRelease.trim())) {
      return refuse({
        code: "invalid_input",
        field: "release",
        release_id: rawRelease,
        hint: `Invalid \`--release\` ID \`${String(rawRelease)}\`.`,
      });
    }
    releaseId = rawRelease.trim();
  }

  const loaded = loadAuditForView(deps, ctx.root, taskId, releaseId);
  if (!loaded.ok) return refuse(loaded.refusal);
  const { doc, relPath, archived, releaseId: resolvedReleaseId } = loaded;

  const scrub = makeScrubber(deps, ctx.root, localSourcePathAliases(ctx.project, rawSourceOverrides, ctx.cwd, ctx.root));
  const { headSha, qaDirty } = readProvenanceMeta(deps, ctx.root);

  const refreshCommand = resolvedReleaseId !== undefined
    ? `node plugin/scripts/qa.mjs audit view ${doc.task_id} --release ${resolvedReleaseId}`
    : `node plugin/scripts/qa.mjs audit view ${doc.task_id}`;

  const clean = scrubAuditDoc(doc, scrub);
  /** @type {AuditViewModel} */
  const scrubbedModel = {
    task_id: scrub(doc.task_id),
    status: doc.status,
    head_sha: doc.head_sha === null ? null : scrub(doc.head_sha),
    ticket_updated_at: doc.ticket_updated_at === null ? null : scrub(doc.ticket_updated_at),
    code_status: doc.code_status,
    source_commits: doc.source_commits.map(scrub),
    tiers_audited: [...doc.tiers_audited],
    source_statuses: doc.source_statuses.map(scrub),
    features_touched: doc.features_touched.map(scrub),
    rules_touched: doc.rules_touched.map(scrub),
    code_touched: doc.code_touched.map(scrub),
    input_digests: doc.input_digests.map(scrub),
    open_risks: doc.open_risks,
    impact_summary: doc.impact_summary,
    findings: clean.findings.map((f) => ({
      id: f.id,
      prefix: f.prefix,
      label: f.label,
      status: f.status,
      priority: f.priority,
      summary: f.summary,
      implicates: f.implicates.map(scrub),
      body: f.body,
    })),
    verified: clean.verified.map((v) => ({ id: v.id, status: v.status, summary: v.summary, body: v.body })),
    impacts: clean.impacts.map((item) => ({
      id: item.id,
      tier: item.tier,
      dismissed: item.dismissed,
      affects: item.affects.map(scrub),
      summary: item.summary,
      body: item.body,
    })),
    pending_settlements: derivePendingSettlements(doc.findings, doc.verified),
    observed_facts: clean.observed_facts,
    decisions: clean.decisions,
    path: scrub(relPath),
    release_id: resolvedReleaseId !== undefined ? scrub(resolvedReleaseId) : null,
  };

  const meta = {
    generatedAt: deps.now().toISOString(),
    headSha: scrub(headSha),
    qaDirty,
    qaRoot: scrub(ctx.root),
    archived,
    releaseId: resolvedReleaseId !== undefined ? scrub(resolvedReleaseId) : null,
    refreshCommand: scrub(refreshCommand),
  };

  const html = renderAuditHtml(scrubbedModel, meta);
  const snapRes = (deps.snapshot ?? writeHtmlSnapshot)({
    qaRoot: ctx.root,
    page: "audit",
    key: doc.task_id,
    scopeKey: archived && resolvedReleaseId ? resolvedReleaseId : "active",
    html,
    ...(ctx.env !== undefined && { env: ctx.env }),
  });
  if (!snapRes.ok) return refuse(snapRes.refusal);

  return {
    exit: 0,
    json: {
      mode: "audit",
      action: "view",
      ok: true,
      task_id: doc.task_id,
      archived,
      ...(resolvedReleaseId !== undefined && { release_id: resolvedReleaseId }),
      path: relPath,
      snapshot_path: snapRes.path,
    },
  };
}

/**
 * The `audit` mode for `qa.mjs` (`init`, `check`, `digest`, `reconcile`, `settle`, `deferred`, `view`).
 * @param {AuditDeps} [deps]
 * @returns {V2Mode}
 */
export function auditMode(deps = AUDIT_DEFAULT_DEPS) {
  return {
    usage: "audit <init <task-id> [--input <file>] | check <task-id> [--summary] | digest <task-id> [--source <slug>=<path>...] [--repos <slug>...] [--base <ref-or-slug=ref>...] [--head <ref-or-slug=ref>...] [--committed-only] [--code-less] [--input <file>] | reconcile <task-id> --input <file> [--source <slug>=<path>...] | settle <task-id> --input <file> [--allow-unsettled-rule-edits] | deferred [--feature <slug>] | view <task-id> [--release <release-id>] [--source <slug>=<path>...]>",
    actions: {
      init: {
        usage: "audit init <task-id> [--input <file>]",
        options: { input: "value" },
        positionals: { min: 1, max: 1 },
        run: (args, ctx) => runInit(deps, args, ctx),
      },
      check: {
        usage: "audit check <task-id> [--summary]",
        options: { summary: "flag" },
        positionals: { min: 1, max: 1 },
        run: (args, ctx) => runCheck(deps, args, ctx),
      },
      digest: {
        usage: "audit digest <task-id> [--source <slug>=<path>...] [--repos <slug>...] [--base <ref-or-slug=ref>...] [--head <ref-or-slug=ref>...] [--committed-only] [--code-less] [--input <file>]",
        options: {
          source: "values",
          repos: "values",
          base: "values",
          head: "values",
          "committed-only": "flag",
          "code-less": "flag",
          input: "value",
        },
        positionals: { min: 1, max: 1 },
        run: (args, ctx) => runDigest(deps, args, ctx),
      },
      reconcile: {
        usage: "audit reconcile <task-id> --input <file> [--source <slug>=<path>...]",
        options: { input: "value", source: "values" },
        positionals: { min: 1, max: 1 },
        run: (args, ctx) => runReconcile(deps, args, ctx),
      },
      settle: {
        usage: "audit settle <task-id> --input <file> [--allow-unsettled-rule-edits]",
        options: { input: "value", "allow-unsettled-rule-edits": "flag" },
        positionals: { min: 1, max: 1 },
        run: (args, ctx) => runSettle(deps, args, ctx),
      },
      deferred: {
        usage: "audit deferred [--feature <slug>]",
        options: { feature: "value" },
        positionals: { min: 0, max: 0 },
        run: (_args, ctx) => runDeferred(deps, ctx),
      },
      view: {
        usage: "audit view <task-id> [--release <release-id>] [--source <slug>=<path>...]",
        options: { release: "value", source: "values" },
        positionals: { min: 1, max: 1 },
        run: (args, ctx) => runView(deps, args, ctx),
      },
    },
  };
}
