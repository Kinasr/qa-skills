// @ts-check
// Single-writer `plan` mode engine for `qa.mjs` (Wave 3b / ADR-0085): implements `create`,
// `update`, `list`, `cancel`, `cases`, `close`, and `view` over `.qa/plans/<release-id>.md`,
// `.qa/audits/<TASK-ID>.md`, `.qa/audits/archive/<release-id>/`, and `.qa/features/<feature>/*.md`.
// `--base`, `proof.commit_sha`, and `ArchivedPlanDoc.head_sha`/`proof_commit_sha` pin the
// QA/automation repository (`qaRepo`), whereas `--source`, `--source-base`, `source_commits`,
// and `collectUnauditedSourceDiff` track decoupled SUT source repository(ies).
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { scrubText } from "../credentials.mjs";
import { LINE_BREAK } from "../dialect.mjs";
import { inspectRepository, inspectRepoWithFallback, repositoryOf, resolveCommit, resolveCommits, runGit, runGitBuffer, scrubGitStderr } from "../git.mjs";
import { readQaAtResult, resolveRef } from "../git-tree-raw.mjs";
import { loadKnownSecrets } from "../header-credential.mjs";
import { isContained, resolvesInside } from "../paths.mjs";
import { isUsageError, usageError } from "./args.mjs";
import { loadActiveAuditDoc } from "./audit.mjs";
import { qaExcludeArgs as qaRepoExcludeArgs } from "./audit-digest.mjs";
import { normalizeTouchedCodePath, renderAudit, scrubAuditDoc } from "./audit-parse.mjs";
import { derivePendingSettlements, isValidTaskId } from "./audit-schema.mjs";
import { buildGraph as buildProofGraph, byCodeUnit, lookup, union } from "./graph.mjs";
import { classifyFeatureStatus, loadWorkingGraph, scanRefFeatureFiles, scanWorkingFeatureFiles } from "./graph-index.mjs";
import { writeHtmlSnapshot } from "./html-snapshot.mjs";
import { hasCaseInsensitiveMatch } from "./id-rules.mjs";
import { checkComplete, loadRefGraph } from "./impact.mjs";
import { IMPACT_VERDICTS_PATH, parseImpactVerdicts } from "./impact-verdicts.mjs";
import { CASE_ID } from "./keys.mjs";
import { normalizeText, parseFile } from "./parse.mjs";
import { createParseCache } from "./parse-cache.mjs";
import {
  aggregateRepoStaleness,
  collectPlanAuditFindings,
  hasPendingCodeAudit,
  hasSkippedCodeAudit,
  partitionAuditCodeTouched,
  pendingCodeAuditRepos,
  sortPlanWarnings,
  synthesizePlan,
} from "./plan-engine.mjs";
import { parsePlan, renderArchivedPlan, renderOpenPlan } from "./plan-parse.mjs";
import {
  BASELINE_MODES,
  DISPOSITIONS,
  PLAN_REFUSAL_CODES,
  PRIORITY_FILTER_VALUES,
  RISK_TIERS,
  countPlanCases,
  filterPlanCases,
  isOpenPlanPath,
  isValidBaselineMode,
  isValidReleaseId,
  normalizePriorityFilter,
  validateProofPayload,
} from "./plan-schema.mjs";
import { MANUAL_PASS_PROBLEMS, extractRawCaseBlocks, verifyPlanProof } from "./proof-verify.mjs";
import { fileKind, inGraph, toPosix } from "./schema.mjs";
import { readProject } from "./schema-guard.mjs";
import { makeScrubber, readProvenanceMeta } from "./show.mjs";
import {
  isValidSourceRepoSlug,
  localSourcePathAliases,
  parseKeyedRepoMap,
  parseSourceOverrides,
  resolveSourceRepos,
  sameRepoSlug,
  scrubSourceRepoRefusal,
} from "./source-repo.mjs";
import { renderArchivedPlanHtml, renderPlanHtml } from "./view-html.mjs";
import { unknownProofRows } from "./row-results.mjs";
import { writeQaV2 } from "./write-qa.mjs";

export { PLAN_REFUSAL_CODES };

/** @import { KnownSecretInput, SourcePathAlias } from "../credentials.mjs" */
/** @import { AuditDoc } from "./audit-parse.mjs" */
/** @import { Graph } from "./graph.mjs" */
/** @import { ImpactVerdictEntry } from "./impact-verdicts.mjs" */
/** @import { V2Context, V2Mode, V2Result } from "./modes.mjs" */
/** @import { ParseCache } from "./parse-cache.mjs" */
/** @import { BaseGraphStatus, CaseProofVerdict, PlanSynthesisWarning, RepoStalenessEntry, SynthesizedPlan, TaskStalenessEntry } from "./plan-engine.mjs" */
/** @import { ArchivedPlanSections } from "./plan-parse.mjs" */
/** @import { ArchivedPlanDoc, BaselineMode, Disposition, OpenPlanDoc, PlanRefusal, PriorityFilterValue, ProofPayload, RiskTier } from "./plan-schema.mjs" */
/** @import { RawCaseBlock } from "./proof-verify.mjs" */
/** @import { ResolvedSourceRepo } from "./source-repo.mjs" */
/** @import { ArchivedPlanViewDoc, PlanViewModel, ViewMeta } from "./view-html.mjs" */

/**
 * File-system and transactional writer dependencies for `planMode`.
 * @typedef {{
 *   exists: (path: string) => boolean,
 *   readFile: (path: string, encoding: "utf8") => string,
 *   readdir: (path: string, options: { withFileTypes: true }) => Array<{ name: string, isFile(): boolean, isDirectory(): boolean }>,
 *   lstat?: (path: string) => { isSymbolicLink(): boolean },
 *   writeQa: (input: { root: string, writes: readonly { path: string, content: string, absent?: boolean }[], deletes?: readonly string[] }) => { ok: true, written: string[], deleted: string[] } | { ok: false, refusal: PlanRefusal },
 * }} PlanFsDeps
 */

/**
 * Git metadata and subprocess dependencies for `planMode`.
 * @typedef {{
 *   repositoryOf: (dir: string) => { top: string, prefix: string } | null,
 *   inspectRepository?: typeof inspectRepository,
 *   resolveCommit: (repoDir: string, ref: string) => string | null,
 *   resolveCommits: (dir: string, ids: readonly string[]) => { ok: boolean | null, resolved: Map<string, string | null> },
 *   resolveRef: (dir: string | undefined, ref: unknown) => string | null,
 *   readQaAtResult: (repo: { top: string, prefix: string } | null, commit: string | null | undefined) => { ok: true, files: Map<string, string>, blobShas?: Map<string, string>, symlinks?: Set<string> } | { ok: false, error: string },
 *   runGit: (dir: string, args: readonly string[]) => { status: number | null, stdout: string, stderr: string },
 *   runGitBuffer: (dir: string, args: readonly string[]) => { status: number | null, stdout: Buffer, stderr: Buffer },
 * }} PlanGitDeps
 */

/**
 * Secret loading and text scrubbing dependencies for `planMode`.
 * @typedef {{
 *   loadKnownSecrets: (root: string) => { entries: KnownSecretInput[], headerNames: string[] },
 *   scrubText: (text: unknown, entries?: readonly KnownSecretInput[], headerNames?: readonly string[]) => string,
 * }} PlanScrubDeps
 */

/**
 * Snapshot writer dependency for `planMode`.
 * @typedef {(input: { qaRoot: string, page: "audit" | "plan", key: string, scopeKey: string, html: string, env?: Record<string, string | undefined> }) => { ok: true, path: string } | { ok: false, refusal: PlanRefusal }} PlanSnapshotFn
 */

/**
 * Injectable dependencies for `planMode` (kept shallow within `DEFAULT_MAX_DEPTH = 12`).
 * @typedef {{
 *   fs: PlanFsDeps,
 *   git: PlanGitDeps,
 *   now: () => Date,
 *   scrub: PlanScrubDeps,
 *   snapshot: PlanSnapshotFn,
 *   parseCache?: ParseCache | null,
 * }} PlanDeps
 */

/**
 * Result of `collectUnauditedSourceDiff`.
 * @typedef {{
 *   ok: true,
 *   unauditedFiles: string[],
 *   warnings: PlanSynthesisWarning[],
 *   checkedSlugs: string[],
 * } | { ok: false, refusal: PlanRefusal }} UnauditedSourceDiffResult
 */

/**
 * Loaded `--proof <file>` verification inputs and Step 1 pin status.
 * @typedef {{
 *   hasProof: boolean,
 *   proof: ProofPayload | null,
 *   proofPinClean: boolean,
 *   proofPinReasons: string[],
 *   proofGraph: Graph | null,
 *   proofRawBlocks: Map<string, RawCaseBlock> | null,
 *   targetRawBlocks: Map<string, RawCaseBlock> | null,
 * }} ProofContextResult
 */

/**
 * Concurrent open-plan scan result returned by `detectConcurrentPlans`.
 * @typedef {{
 *   conflicts: Array<{ task_id: string, plans: string[] }>,
 *   warnings: Array<{ code: string, path?: string, task_id?: string, plans?: string[], hint: string }>,
 * }} ConcurrentPlansResult
 */

const CONTROL_CHARS = /[\u0000-\u001f\u007f\u2028\u2029]/;
const SHALLOW_HINT = "In a shallow clone, fetch more history with `git fetch --deepen=<n>` or `git fetch --unshallow`.";

/** @type {PlanDeps} */
export const PLAN_DEFAULT_DEPS = {
  fs: {
    exists: existsSync,
    readFile: readFileSync,
    readdir: readdirSync,
    lstat: lstatSync,
    writeQa: writeQaV2,
  },
  git: {
    repositoryOf,
    inspectRepository,
    resolveCommit,
    resolveCommits,
    resolveRef,
    readQaAtResult,
    runGit,
    runGitBuffer,
  },
  now: () => new Date(),
  scrub: {
    loadKnownSecrets: (root) => loadKnownSecrets(root, undefined, { verifyIgnored: false }),
    scrubText,
  },
  snapshot: writeHtmlSnapshot,
};

/**
 * Builds an exit-1 JSON refusal for `plan` mode.
 * @param {PlanRefusal} refusal
 * @returns {V2Result}
 */
function refuse(refusal) {
  return { exit: 1, json: { mode: "plan", ok: false, refusals: [refusal] } };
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
 * Deduplicates strings while preserving insertion order.
 * @param {readonly string[]} items
 * @returns {string[]}
 */
function uniqueOrder(items) {
  return [...new Set(items)];
}

/**
 * Reads an optional repeatable string CLI option (`values`), returning `[]` when omitted.
 * @param {V2Context} ctx
 * @param {string} name
 * @param {string} action
 * @returns {string[]}
 */
function readStringValuesOption(ctx, name, action) {
  const raw = ctx.options[name];
  if (raw === undefined) return [];
  const arr = Array.isArray(raw) ? raw : [raw];
  /** @type {string[]} */
  const out = [];
  for (const item of arr) {
    if (typeof item !== "string") {
      throw usageError(`\`--${name}\` values must be strings.`, { mode: "plan", action, option: name });
    }
    out.push(item);
  }
  return out;
}

/**
 * Parses repeatable `--source-base <slug>=<ref>` entries into a slug-keyed Map.
 * @param {readonly string[]} rawEntries
 * @returns {{ ok: true, bySlug: Map<string, string> } | { ok: false, refusal: PlanRefusal }}
 */
export function parseSourceBaseOptions(rawEntries) {
  /** @type {Map<string, string>} */
  const bySlug = new Map();
  for (const raw of rawEntries) {
    const eqIdx = raw.indexOf("=");
    if (eqIdx <= 0) {
      return {
        ok: false,
        refusal: {
          code: "invalid_input",
          field: "source-base",
          hint: `Invalid \`--source-base\` value \`${raw}\`: expected \`<slug>=<ref>\`.`,
        },
      };
    }
    const slug = raw.slice(0, eqIdx).trim();
    const ref = raw.slice(eqIdx + 1).trim();
    if (!isValidSourceRepoSlug(slug)) {
      return {
        ok: false,
        refusal: {
          code: "invalid_input",
          field: "source-base",
          slug,
          hint: `Invalid \`--source-base\` slug \`${slug}\`.`,
        },
      };
    }
    if (ref === "" || hasControlOrBreak(ref) || ref.includes("=") || ref.startsWith("-") || ref.includes("...")) {
      return {
        ok: false,
        refusal: {
          code: "invalid_input",
          field: "source-base",
          slug,
          hint: `Invalid git ref in \`--source-base ${slug}=...\`: ref must be non-empty, single-line, and free of \`=\`, \`...\`, or leading \`-\`.`,
        },
      };
    }
    if (bySlug.has(slug)) {
      return {
        ok: false,
        refusal: {
          code: "invalid_input",
          field: "source-base",
          slug,
          hint: `Duplicate \`--source-base\` specification for slug \`${slug}\`.`,
        },
      };
    }
    bySlug.set(slug, ref);
  }
  return { ok: true, bySlug };
}

/**
 * Collects all known source repo slugs across resolved repos, audits, and `same_repo: true` config.
 * @param {readonly ResolvedSourceRepo[]} resolvedRepos
 * @param {readonly AuditDoc[]} audits
 * @param {string | null} sameRepoSlugValue
 * @returns {Set<string>}
 */
export function collectKnownAuditSlugs(resolvedRepos, audits, sameRepoSlugValue) {
  /** @type {Set<string>} */
  const slugs = new Set();
  for (const r of resolvedRepos) slugs.add(r.slug);
  if (sameRepoSlugValue) slugs.add(sameRepoSlugValue);
  for (const audit of audits) {
    for (const slug of parseKeyedRepoMap(audit.source_commits).keys()) slugs.add(slug);
    for (const slug of parseKeyedRepoMap(audit.source_statuses).keys()) slugs.add(slug);
    for (const digest of audit.input_digests) {
      const m = digest.match(/^code:([a-z0-9][a-z0-9-]{0,39}):external=/);
      if (m) slugs.add(m[1]);
    }
  }
  return slugs;
}

/**
 * Reads a repeatable `"values"` option array from `ctx.options`, throwing `usageError` on blank values.
 * @param {V2Context} ctx
 * @param {string} name
 * @param {string} action
 * @returns {string[]}
 */
function readValuesOption(ctx, name, action) {
  const raw = ctx.options[name];
  if (raw === undefined) return [];
  const arr = Array.isArray(raw) ? raw : [raw];
  /** @type {string[]} */
  const out = [];
  for (const item of arr) {
    if (typeof item !== "string" || item.trim() === "") {
      throw usageError(`\`--${name}\` requires a non-empty value.`, { mode: "plan", action, option: name });
    }
    out.push(item.trim());
  }
  return out;
}

/**
 * Reads an optional `--base <ref>` value from `ctx.options`.
 * @param {V2Context} ctx
 * @param {string} action
 * @returns {{ ok: true, value: string | undefined } | { ok: false, refusal: PlanRefusal }}
 */
function readBaseOption(ctx, action) {
  const raw = ctx.options.base;
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== "string" || raw.trim() === "") {
    throw usageError("`--base <ref>` requires a non-empty git ref.", { mode: "plan", action, option: "base" });
  }
  const trimmed = raw.trim();
  if (hasControlOrBreak(trimmed)) {
    return {
      ok: false,
      refusal: { code: "invalid_input", field: "base", hint: "`--base` must be a single-line git ref without control characters." },
    };
  }
  return { ok: true, value: trimmed };
}

/**
 * Reads an optional `--baseline <all|automated|impacted|none>` value from `ctx.options`.
 * @param {V2Context} ctx
 * @param {string} action
 * @returns {BaselineMode | undefined}
 */
function readBaselineOption(ctx, action) {
  const raw = ctx.options.baseline;
  if (raw === undefined) return undefined;
  const val = typeof raw === "string" ? raw.trim() : "";
  if (!isValidBaselineMode(val)) {
    throw usageError(
      `Invalid \`--baseline\` value \`${String(raw)}\`; expected one of ${BASELINE_MODES.join(", ")}.`,
      { mode: "plan", action, option: "baseline", value: raw },
    );
  }
  return val;
}

/**
 * Returns the warning hint when a legacy open plan omitted the `baseline` frontmatter key.
 * @param {string} releaseId
 * @returns {string}
 */
function legacyBaselineHint(releaseId) {
  return `Open plan \`${releaseId}\` omits \`baseline\` frontmatter and defaulted to \`"none"\` to avoid expanding in-flight scope. Run \`plan update ${releaseId} --baseline <all|automated|impacted|none>\` to persist an explicit baseline mode.`;
}

/**
 * Safely lists entries of `dirPath`, returning `[]` when missing or unreadable.
 * @param {PlanDeps} deps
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
 * Whether `qaRoot` itself sits at the root of `repoTop` (no non-`.qa/` files in `repoTop`).
 * @param {string} repoTop
 * @param {string} qaRoot
 * @returns {boolean}
 */
function isQaAtRepoRoot(repoTop, qaRoot) {
  const excludeArgs = qaRepoExcludeArgs(repoTop, qaRoot);
  if (excludeArgs.length > 2) return false;
  const canonicalPath = realpathSync.native ?? realpathSync;
  let realTop = resolve(repoTop);
  let realQa = resolve(qaRoot);
  try {
    realTop = canonicalPath(realTop);
  } catch {
    // Keep resolved path when realpath fails.
  }
  try {
    realQa = canonicalPath(realQa);
  } catch {
    // Keep resolved path when realpath fails.
  }
  return realTop === realQa;
}

/**
 * Splits a NUL-delimited `git -z` path list into normalized POSIX paths.
 * @param {Buffer | string} output
 * @returns {string[]}
 */
function parseNullPaths(output) {
  const text = Buffer.isBuffer(output) ? output.toString("utf8") : output;
  return text
    .split("\0")
    .filter(Boolean)
    .map((p) => normalizeTouchedCodePath(p))
    .filter(Boolean);
}

/**
 * Scrubs all string fields inside a `PlanViewModel` (via `loadKnownSecrets` + `scrubText` +
 * `aliasSourcePaths`) before rendering HTML with `view-html.mjs`.
 * @param {PlanDeps} deps
 * @param {string} root
 * @param {PlanViewModel} model
 * @param {readonly SourcePathAlias[]} [sourcePathAliases]
 * @returns {PlanViewModel}
 */
export function scrubPlanModel(deps, root, model, sourcePathAliases = []) {
  const scrub = makeScrubber(deps, root, sourcePathAliases);
  return {
    release_id: scrub(model.release_id),
    ...(model.status !== undefined && { status: model.status }),
    ...(model.base_ref !== undefined && { base_ref: model.base_ref === null ? null : scrub(model.base_ref) }),
    ...(model.baseline !== undefined && { baseline: model.baseline }),
    ...(model.tasks !== undefined && { tasks: model.tasks.map(scrub) }),
    ...(model.include_cases !== undefined && { include_cases: model.include_cases.map(scrub) }),
    ...(model.include_features !== undefined && { include_features: model.include_features.map(scrub) }),
    ...(model.notes !== undefined && { notes: model.notes.map(scrub) }),
    ...(model.proof_pinned !== undefined && { proof_pinned: model.proof_pinned }),
    ...(model.proof_commit_sha !== undefined && {
      proof_commit_sha: model.proof_commit_sha === null ? null : scrub(model.proof_commit_sha),
    }),
    ...(model.proof_rejection_reasons !== undefined && {
      proof_rejection_reasons: model.proof_rejection_reasons.map(scrub),
    }),
    ...(model.counts !== undefined && { counts: { ...model.counts } }),
    ...(model.cases !== undefined && {
      cases: model.cases.map((c) => ({
        ...c,
        id: scrub(c.id),
        feature: scrub(c.feature),
        ...(c.path !== undefined && { path: scrub(c.path) }),
        ...(c.title !== undefined && { title: scrub(c.title) }),
        ...(c.actions !== undefined && { actions: c.actions.map(scrub) }),
        ...(c.collision_reasons !== undefined && { collision_reasons: c.collision_reasons.map(scrub) }),
        ...(c.automates !== undefined && { automates: c.automates.map(scrub) }),
        ...(c.source_tasks !== undefined && { source_tasks: c.source_tasks.map(scrub) }),
        ...(c.proof_rejection_reasons !== undefined && { proof_rejection_reasons: c.proof_rejection_reasons.map(scrub) }),
      })),
    }),
    ...(model.test_hints !== undefined && {
      test_hints: model.test_hints.map((h) => ({
        task_id: scrub(h.task_id),
        finding_id: scrub(h.finding_id),
        features: h.features.map(scrub),
        text: scrub(h.text),
        ...(h.finding_priority !== undefined && { finding_priority: h.finding_priority }),
      })),
    }),
    ...(model.audit_findings !== undefined && {
      audit_findings: model.audit_findings.map((f) => ({
        task_id: scrub(f.task_id),
        id: scrub(f.id),
        prefix: f.prefix,
        priority: f.priority,
        status: scrub(f.status),
        summary: scrub(f.summary),
        pending_settlement: f.pending_settlement,
      })),
    }),
    ...(model.uncovered_affected_rules !== undefined && {
      uncovered_affected_rules: model.uncovered_affected_rules.map((r) =>
        typeof r === "string"
          ? scrub(r)
          : {
            id: scrub(r.id),
            ...(r.feature !== undefined && { feature: scrub(r.feature) }),
            ...(r.title !== undefined && { title: scrub(r.title) }),
          },
      ),
    }),
    ...(model.unscoped_feature_risks !== undefined && {
      unscoped_feature_risks: model.unscoped_feature_risks.map((u) => ({
        task_id: scrub(u.task_id),
        feature: scrub(u.feature),
        hint: scrub(u.hint),
      })),
    }),
    ...(model.file_overlaps !== undefined && {
      file_overlaps: model.file_overlaps.map((o) => ({
        path: scrub(o.path),
        tasks: o.tasks.map(scrub),
      })),
    }),
    ...(model.unaudited_files !== undefined && { unaudited_files: model.unaudited_files.map(scrub) }),
    ...(model.unaudited_rules !== undefined && {
      unaudited_rules: model.unaudited_rules.map((r) => ({
        id: scrub(r.id),
        change_class: scrub(r.change_class),
        feature: scrub(r.feature),
        ...(r.title !== undefined && { title: scrub(r.title) }),
      })),
    }),
    ...(model.task_staleness !== undefined && {
      task_staleness: model.task_staleness.map((s) => ({
        task_id: scrub(s.task_id),
        status: scrub(s.status),
        ...(s.drifted_files !== undefined && { drifted_files: s.drifted_files.map(scrub) }),
        ...(s.unavailable_repos !== undefined && { unavailable_repos: s.unavailable_repos.map(scrub) }),
        ...(s.repo_staleness !== undefined && {
          repo_staleness: s.repo_staleness.map((r) => ({
            slug: scrub(r.slug),
            status: scrub(r.status),
            ...(r.drifted_files !== undefined && { drifted_files: r.drifted_files.map(scrub) }),
          })),
        }),
      })),
    }),
    ...(model.dismissed_impact_cases !== undefined && {
      dismissed_impact_cases: model.dismissed_impact_cases.map((d) => ({
        id: scrub(d.id),
        feature: scrub(d.feature),
        path: scrub(d.path),
        trigger_rules: d.trigger_rules.map(scrub),
        reason: scrub(d.reason),
      })),
    }),
    ...(model.warnings !== undefined && {
      warnings: model.warnings.map((w) => {
        if (typeof w === "string") return scrub(w);
        /** @type {{ code: string, [k: string]: unknown }} */
        const out = { code: scrub(w.code) };
        for (const [k, v] of Object.entries(w)) {
          if (k === "code") continue;
          if (typeof v === "string") out[k] = scrub(v);
          else if (Array.isArray(v)) out[k] = v.map((item) => (typeof item === "string" ? scrub(item) : item));
          else out[k] = v;
        }
        return out;
      }),
    }),
  };
}

/**
 * Scrubs an archived plan document before passing to `renderArchivedPlanHtml`.
 * @param {PlanDeps} deps
 * @param {string} root
 * @param {ArchivedPlanDoc & { body?: string, path?: string }} doc
 * @param {readonly SourcePathAlias[]} [sourcePathAliases]
 * @returns {ArchivedPlanViewDoc}
 */
function scrubArchivedPlanDoc(deps, root, doc, sourcePathAliases = []) {
  const scrub = makeScrubber(deps, root, sourcePathAliases);
  return {
    release_id: scrub(doc.release_id),
    status: "archived",
    closed_at: scrub(doc.closed_at),
    head_sha: doc.head_sha === null ? null : scrub(doc.head_sha),
    base_ref: doc.base_ref === null ? null : scrub(doc.base_ref),
    base_commit: doc.base_commit === null ? null : scrub(doc.base_commit),
    baseline: doc.baseline ?? null,
    shipped_tasks: doc.shipped_tasks.map(scrub),
    rolled_over_tasks: doc.rolled_over_tasks.map(scrub),
    include_cases: doc.include_cases.map(scrub),
    include_features: doc.include_features.map(scrub),
    proof_commit_sha: doc.proof_commit_sha === null ? null : scrub(doc.proof_commit_sha),
    risk_acceptance_reason: doc.risk_acceptance_reason === null ? null : scrub(doc.risk_acceptance_reason),
    ...(doc.body !== undefined && { body: scrub(doc.body) }),
    ...(doc.path !== undefined && { path: scrub(doc.path) }),
  };
}

/**
 * Resolves `.qa/` repository metadata while respecting custom `deps.git.repositoryOf` stubs in tests.
 * @param {PlanDeps} deps
 * @param {string} root
 * @returns {{ ok: true, repo: { top: string, prefix: string } } | { ok: false, reason: string | null }}
 */
function resolveGitRepo(deps, root) {
  const inspected = inspectRepoWithFallback(root, deps.git.inspectRepository, deps.git.repositoryOf);
  if (inspected.ok) return inspected;
  return { ok: false, reason: inspected.reason ? scrubGitStderr(inspected.reason) : null };
}

/**
 * Verifies git repository context and non-unborn `HEAD`.
 * @param {PlanDeps} deps
 * @param {string} root
 * @returns {{ ok: true, repo: { top: string, prefix: string }, headCommit: string } | { ok: false, refusal: PlanRefusal }}
 */
function requireGitHead(deps, root) {
  const repoCheck = resolveGitRepo(deps, root);
  if (!repoCheck.ok) {
    const gitError = repoCheck.reason || null;
    return {
      ok: false,
      refusal: {
        code: "not_a_git_repo",
        ...(gitError && { git_error: gitError }),
        hint: gitError
          ? `Plan analysis requires a git repository (${gitError}). Run inside a git checkout.`
          : "Plan analysis requires a git repository. Run inside a git checkout.",
      },
    };
  }
  const repo = repoCheck.repo;
  const headCommit = deps.git.resolveCommit(repo.top, "HEAD");
  if (!headCommit) {
    return {
      ok: false,
      refusal: {
        code: "unborn_head",
        hint: "Repository HEAD has no commits yet. Make an initial commit before running plan analysis.",
      },
    };
  }
  return { ok: true, repo, headCommit };
}

/**
 * Every source path that audits list in `code_touched`, by source repository.
 * @param {readonly AuditDoc[]} audits
 * @param {ReadonlySet<string>} knownSlugs
 * @param {string | null} sameRepoSlugValue
 * @returns {Map<string, Set<string>>}
 */
export function auditedPathsBySlug(audits, knownSlugs, sameRepoSlugValue) {
  /** @type {Map<string, Set<string>>} */
  const auditedBySlug = new Map();
  for (const audit of audits) {
    const { bySlug } = partitionAuditCodeTouched(audit.code_touched, knownSlugs, sameRepoSlugValue);
    for (const [slug, entries] of bySlug) {
      let set = auditedBySlug.get(slug);
      if (!set) {
        set = new Set();
        auditedBySlug.set(slug, set);
      }
      for (const e of entries) set.add(e.barePath);
    }
  }
  return auditedBySlug;
}

/**
 * The files one resolved source repository changed since its merge base with `baseRef`: committed,
 * uncommitted and untracked, without `.qa/`, sorted. A rename lists both its old and its new path.
 * @param {{ git: Pick<PlanGitDeps, "resolveCommit" | "runGit" | "runGitBuffer"> }} deps
 * @param {string} qaRoot
 * @param {ResolvedSourceRepo} repo
 * @param {string} baseRef
 * @returns {{ ok: true, baseCommit: string, mergeBase: string, changed: string[] } | { ok: false, refusal: PlanRefusal }}
 */
export function diffSourceRepo(deps, qaRoot, repo, baseRef) {
  const repoTop = /** @type {string} */ (repo.top);
  const headCommit = /** @type {string} */ (repo.headSha);

  const baseCommit = deps.git.resolveCommit(repoTop, baseRef);
  if (!baseCommit) {
    return {
      ok: false,
      refusal: {
        code: "base_ref_unavailable",
        slug: repo.slug,
        ref: baseRef,
        hint: `\`${baseRef}\` does not name a commit in source repository \`${repo.slug}\`. Check the ref name, or fetch it (\`git fetch origin <ref>\`). ${SHALLOW_HINT}`,
      },
    };
  }

  const mb = deps.git.runGit(repoTop, ["merge-base", baseCommit, headCommit]);
  if (mb.status !== 0 || !mb.stdout.trim()) {
    return {
      ok: false,
      refusal: {
        code: "base_ref_unavailable",
        slug: repo.slug,
        ref: baseRef,
        hint: `Cannot find merge-base between \`${baseRef}\` and \`HEAD\` in source repository \`${repo.slug}\` (unrelated histories or shallow clone). ${SHALLOW_HINT}`,
      },
    };
  }
  const mergeBase = mb.stdout.trim();

  const isSharedWithQa = repo.same_repo || repo.shares_qa_git_common_dir;
  if (isSharedWithQa && isQaAtRepoRoot(repoTop, qaRoot)) {
    return { ok: true, baseCommit, mergeBase, changed: [] };
  }

  const excludeArgs = isSharedWithQa ? qaRepoExcludeArgs(repoTop, qaRoot) : ["--", "."];
  const committedDiff = deps.git.runGitBuffer(repoTop, [
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
    mergeBase,
    headCommit,
    ...excludeArgs,
  ]);
  if (committedDiff.status !== 0) {
    return {
      ok: false,
      refusal: {
        code: "base_ref_unavailable",
        slug: repo.slug,
        ref: baseRef,
        hint: `Failed to diff \`${baseRef}\`..HEAD in \`${repo.slug}\`: ${committedDiff.stderr.toString("utf8").trim() || "git diff failed"}.`,
      },
    };
  }

  const worktreeDiff = deps.git.runGitBuffer(repoTop, [
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
    headCommit,
    ...excludeArgs,
  ]);
  if (worktreeDiff.status !== 0) {
    return {
      ok: false,
      refusal: {
        code: "base_ref_unavailable",
        slug: repo.slug,
        ref: baseRef,
        hint: `Failed to diff HEAD..working-tree in \`${repo.slug}\`: ${worktreeDiff.stderr.toString("utf8").trim() || "git diff failed"}.`,
      },
    };
  }

  const untracked = deps.git.runGitBuffer(repoTop, [
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
    ...excludeArgs,
  ]);
  if (untracked.status !== 0) {
    return {
      ok: false,
      refusal: {
        code: "base_ref_unavailable",
        slug: repo.slug,
        ref: baseRef,
        hint: `Failed to list untracked files in \`${repo.slug}\`: ${untracked.stderr.toString("utf8").trim() || "git ls-files failed"}.`,
      },
    };
  }

  const changed = new Set([
    ...parseNullPaths(committedDiff.stdout),
    ...parseNullPaths(worktreeDiff.stdout),
    ...parseNullPaths(untracked.stdout),
  ]);
  return { ok: true, baseCommit, mergeBase, changed: [...changed].sort(byCodeUnit) };
}

/**
 * Collects unaudited source files across resolved SUT source repositories.
 * Diffs a resolved source repo ONLY when (a) `--source-base <slug>=<ref>` is passed for `<slug>`,
 * OR (b) `repo.same_repo === true` AND `effectiveBaseRef !== null`.
 * Never treats `.qa/` repo automation edits as unaudited SUT code changes when `same_repo === false`
 * and no `--source-base` is given (emitting advisory warning `source_base_unchecked` when
 * decoupled source repos exist without `--source-base`).
 * @param {PlanDeps} deps
 * @param {string} qaRoot
 * @param {readonly ResolvedSourceRepo[]} resolvedRepos
 * @param {ReadonlyMap<string, string>} sourceBases
 * @param {string | null} effectiveBaseRef
 * @param {readonly AuditDoc[]} audits
 * @param {ReadonlySet<string>} knownSlugs
 * @param {string | null} sameRepoSlugValue
 * @returns {UnauditedSourceDiffResult}
 */
export function collectUnauditedSourceDiff(
  deps,
  qaRoot,
  resolvedRepos,
  sourceBases,
  effectiveBaseRef,
  audits,
  knownSlugs,
  sameRepoSlugValue,
) {
  /** @type {PlanSynthesisWarning[]} */
  const warnings = [];
  const decoupledUnchecked = resolvedRepos
    .filter((r) => !r.same_repo && !sourceBases.has(r.slug))
    .map((r) => r.slug)
    .sort(byCodeUnit);
  if (decoupledUnchecked.length > 0) {
    warnings.push({
      code: "source_base_unchecked",
      hint: `Decoupled source repository(ies) (${decoupledUnchecked.join(", ")}) were not checked for unaudited changes; pass \`--source-base <slug>=<ref>\` to inspect them.`,
    });
  }

  /** @type {Array<{ repo: ResolvedSourceRepo, baseRef: string }>} */
  const reposToCheck = [];
  for (const repo of resolvedRepos) {
    if (repo.status !== "resolved" || repo.top === null || repo.headSha === null) continue;
    const baseRef = sourceBases.get(repo.slug) ?? (repo.same_repo && effectiveBaseRef !== null ? effectiveBaseRef : null);
    if (baseRef !== null) {
      reposToCheck.push({ repo, baseRef });
    }
  }

  if (reposToCheck.length === 0) {
    return { ok: true, unauditedFiles: [], warnings, checkedSlugs: [] };
  }

  const auditedBySlug = auditedPathsBySlug(audits, knownSlugs, sameRepoSlugValue);
  const qualifyPaths = resolvedRepos.some((r) => !r.same_repo) || reposToCheck.length > 1;
  /** @type {Set<string>} */
  const unaudited = new Set();
  /** @type {string[]} */
  const checkedSlugs = [];

  for (const { repo, baseRef } of reposToCheck) {
    const diff = diffSourceRepo(deps, qaRoot, repo, baseRef);
    if (!diff.ok) return diff;
    checkedSlugs.push(repo.slug);
    const auditedPaths = auditedBySlug.get(repo.slug) ?? new Set();
    for (const p of diff.changed) {
      if (!auditedPaths.has(p)) {
        unaudited.add(qualifyPaths ? `${repo.slug}:${p}` : p);
      }
    }
  }

  return {
    ok: true,
    unauditedFiles: [...unaudited].sort(byCodeUnit),
    warnings,
    checkedSlugs: checkedSlugs.sort(byCodeUnit),
  };
}

/**
 * Computes batched per-task code staleness across resolved SUT source repositories.
 * Checks `audit.code_status` first (`unconfigured`, `not_applicable`, `pending`), preserves legacy
 * `head_missing` when `code_status === null && source_commits.length === 0 && head_sha === null`,
 * batches `resolveCommits`, `merge-base --is-ancestor`, and `git diff --name-only` per resolved
 * source repo, handles absent local checkouts (`external_diff_unverified_locally` vs
 * `source_repo_unavailable`), and aggregates per-repo results deterministically.
 * @param {PlanDeps} deps
 * @param {string} qaRoot
 * @param {readonly ResolvedSourceRepo[]} resolvedRepos
 * @param {readonly AuditDoc[]} audits
 * @param {ReadonlySet<string>} knownSlugs
 * @param {string | null} sameRepoSlugValue
 * @returns {TaskStalenessEntry[]}
 */
export function computeBatchedStaleness(deps, qaRoot, resolvedRepos, audits, knownSlugs, sameRepoSlugValue) {
  if (audits.length === 0) return [];

  /** @type {Map<string, ResolvedSourceRepo>} */
  const resolvedBySlug = new Map();
  for (const r of resolvedRepos) resolvedBySlug.set(r.slug, r);

  const sortedAudits = [...audits].sort((a, b) => byCodeUnit(a.task_id, b.task_id));

  /**
   * @typedef {{
   *   audit: AuditDoc,
   *   shortCircuit: TaskStalenessEntry | null,
   *   slugs: string[],
   *   commitBySlug: Map<string, string>,
   *   statusBySlug: Map<string, string>,
   *   externalSlugs: Set<string>,
   *   usedLegacyFallback: boolean,
   *   partitionedBySlug: Map<string, Array<{ barePath: string, displayPath: string }>>,
   * }} PreparedAuditStaleness
   */

  /** @type {PreparedAuditStaleness[]} */
  const prepared = [];
  /** @type {Map<string, Set<string>>} */
  const rawShasBySlug = new Map();

  for (const audit of sortedAudits) {
    if (audit.code_status === "unconfigured") {
      prepared.push({
        audit,
        shortCircuit: { task_id: audit.task_id, status: "code_unconfigured", drifted_files: [] },
        slugs: [],
        commitBySlug: new Map(),
        statusBySlug: new Map(),
        externalSlugs: new Set(),
        usedLegacyFallback: false,
        partitionedBySlug: new Map(),
      });
      continue;
    }
    if (audit.code_status === "not_applicable") {
      prepared.push({
        audit,
        shortCircuit: { task_id: audit.task_id, status: "not_applicable", drifted_files: [] },
        slugs: [],
        commitBySlug: new Map(),
        statusBySlug: new Map(),
        externalSlugs: new Set(),
        usedLegacyFallback: false,
        partitionedBySlug: new Map(),
      });
      continue;
    }
    if (audit.code_status === "pending") {
      prepared.push({
        audit,
        shortCircuit: { task_id: audit.task_id, status: "code_audit_pending", drifted_files: [] },
        slugs: [],
        commitBySlug: new Map(),
        statusBySlug: new Map(),
        externalSlugs: new Set(),
        usedLegacyFallback: false,
        partitionedBySlug: new Map(),
      });
      continue;
    }
    if (audit.code_status === null && audit.source_commits.length === 0 && audit.head_sha === null) {
      prepared.push({
        audit,
        shortCircuit: { task_id: audit.task_id, status: "head_missing", drifted_files: [] },
        slugs: [],
        commitBySlug: new Map(),
        statusBySlug: new Map(),
        externalSlugs: new Set(),
        usedLegacyFallback: false,
        partitionedBySlug: new Map(),
      });
      continue;
    }

    const commitBySlug = parseKeyedRepoMap(audit.source_commits);
    const statusBySlug = parseKeyedRepoMap(audit.source_statuses);
    /** @type {Set<string>} */
    const externalSlugs = new Set();
    for (const digest of audit.input_digests) {
      const m = digest.match(/^code:([a-z0-9][a-z0-9-]{0,39}):external=/);
      if (m) externalSlugs.add(m[1]);
    }
    /** @type {Set<string>} */
    const slugSet = new Set([...commitBySlug.keys(), ...statusBySlug.keys(), ...externalSlugs]);
    let usedLegacyFallback = false;
    if (slugSet.size === 0 && audit.head_sha !== null) {
      usedLegacyFallback = true;
      const fallbackSlug = sameRepoSlugValue ?? "default";
      slugSet.add(fallbackSlug);
      commitBySlug.set(fallbackSlug, audit.head_sha);
    }

    if (slugSet.size === 0) {
      prepared.push({
        audit,
        shortCircuit: { task_id: audit.task_id, status: "head_missing", drifted_files: [] },
        slugs: [],
        commitBySlug,
        statusBySlug,
        externalSlugs,
        usedLegacyFallback,
        partitionedBySlug: new Map(),
      });
      continue;
    }

    const partitioned = partitionAuditCodeTouched(audit.code_touched, knownSlugs, sameRepoSlugValue);
    const slugs = [...slugSet].sort(byCodeUnit);
    for (const slug of slugs) {
      const sha = commitBySlug.get(slug) ?? null;
      const localRepo = resolvedBySlug.get(slug);
      if (localRepo && localRepo.status === "resolved" && sha !== null) {
        let shaSet = rawShasBySlug.get(slug);
        if (!shaSet) {
          shaSet = new Set();
          rawShasBySlug.set(slug, shaSet);
        }
        shaSet.add(sha);
      }
    }

    prepared.push({
      audit,
      shortCircuit: null,
      slugs,
      commitBySlug,
      statusBySlug,
      externalSlugs,
      usedLegacyFallback,
      partitionedBySlug: partitioned.bySlug,
    });
  }

  /**
   * @typedef {{
   *   resolvedByRawSha: Map<string, string | null>,
   *   ancestorByResolvedSha: Map<string, boolean>,
   *   diffByResolvedSha: Map<string, Set<string>>,
   * }} RepoBatchCache
   */

  /** @type {Map<string, RepoBatchCache>} */
  const batchBySlug = new Map();
  for (const [slug, rawShaSet] of rawShasBySlug) {
    const localRepo = resolvedBySlug.get(slug);
    if (!localRepo || localRepo.status !== "resolved" || localRepo.top === null || localRepo.headSha === null) continue;
    const repoTop = localRepo.top;
    const currentHeadCommit = localRepo.headSha;
    const uniqueRawShas = [...rawShaSet];
    const normalizedQueryShas = [...new Set(uniqueRawShas.map((s) => s.toLowerCase()))];
    const resolvedResult = normalizedQueryShas.length > 0
      ? deps.git.resolveCommits(repoTop, normalizedQueryShas)
      : { ok: null, resolved: new Map() };

    /** @type {Map<string, string | null>} */
    const resolvedByRawSha = new Map();
    for (const rawSha of uniqueRawShas) {
      resolvedByRawSha.set(rawSha, resolvedResult.resolved.get(rawSha.toLowerCase()) ?? null);
    }

    /** @type {Map<string, boolean>} */
    const ancestorByResolvedSha = new Map();
    /** @type {Map<string, Set<string>>} */
    const diffByResolvedSha = new Map();
    const isSharedWithQa = localRepo.same_repo || localRepo.shares_qa_git_common_dir;
    const qaAtRoot = isSharedWithQa && isQaAtRepoRoot(repoTop, qaRoot);
    const excludeArgs = isSharedWithQa ? qaRepoExcludeArgs(repoTop, qaRoot) : ["--", "."];

    for (const item of prepared) {
      if (item.shortCircuit !== null || !item.slugs.includes(slug)) continue;
      const sha = item.commitBySlug.get(slug) ?? null;
      if (sha === null) continue;
      const resolvedSha = resolvedByRawSha.get(sha) ?? null;
      if (!resolvedSha) continue;

      let isAncestor = ancestorByResolvedSha.get(resolvedSha);
      if (isAncestor === undefined) {
        if (resolvedSha === currentHeadCommit) {
          isAncestor = true;
        } else {
          const mb = deps.git.runGit(repoTop, ["merge-base", "--is-ancestor", resolvedSha, currentHeadCommit]);
          isAncestor = mb.status === 0;
        }
        ancestorByResolvedSha.set(resolvedSha, isAncestor);
      }

      const touched = item.partitionedBySlug.get(slug) ?? [];
      if (isAncestor && touched.length > 0 && !diffByResolvedSha.has(resolvedSha)) {
        if (qaAtRoot) {
          diffByResolvedSha.set(resolvedSha, new Set());
        } else {
          const diffRes = deps.git.runGitBuffer(repoTop, [
            "diff",
            "--name-only",
            "--no-renames",
            "-z",
            resolvedSha,
            ...excludeArgs,
          ]);
          const changedSet = diffRes.status === 0 ? new Set(parseNullPaths(diffRes.stdout)) : new Set();
          diffByResolvedSha.set(resolvedSha, changedSet);
        }
      }
    }

    batchBySlug.set(slug, { resolvedByRawSha, ancestorByResolvedSha, diffByResolvedSha });
  }

  /** @type {TaskStalenessEntry[]} */
  const entries = [];
  for (const item of prepared) {
    if (item.shortCircuit !== null) {
      entries.push(item.shortCircuit);
      continue;
    }

    /** @type {RepoStalenessEntry[]} */
    const repoEntries = [];
    /** @type {string[]} */
    const unavailableRepos = [];

    for (const slug of item.slugs) {
      const sha = item.commitBySlug.get(slug) ?? null;
      const recordedStatus = item.statusBySlug.get(slug) ?? null;
      const isExternal = item.externalSlugs.has(slug) || recordedStatus === "external_diff";
      const localRepo = resolvedBySlug.get(slug) ?? null;

      if (!localRepo || localRepo.status !== "resolved") {
        if (isExternal) {
          repoEntries.push({ slug, status: "external_diff_unverified_locally", drifted_files: [] });
        } else {
          unavailableRepos.push(slug);
          repoEntries.push({ slug, status: "source_repo_unavailable", drifted_files: [] });
        }
        continue;
      }

      if (recordedStatus === "pending") {
        repoEntries.push({ slug, status: "code_audit_pending", drifted_files: [] });
        continue;
      }

      if (sha === null) {
        if (isExternal) {
          repoEntries.push({ slug, status: "external_diff_unverified_locally", drifted_files: [] });
        } else if (recordedStatus === "empty_diff") {
          repoEntries.push({ slug, status: "no_code_touched", drifted_files: [] });
        } else if (recordedStatus === "unavailable") {
          unavailableRepos.push(slug);
          repoEntries.push({ slug, status: "source_repo_unavailable", drifted_files: [] });
        } else {
          repoEntries.push({ slug, status: "head_missing", drifted_files: [] });
        }
        continue;
      }

      const batch = batchBySlug.get(slug);
      const resolvedSha = batch?.resolvedByRawSha.get(sha) ?? null;
      if (!resolvedSha) {
        repoEntries.push({ slug, status: "head_commit_missing", drifted_files: [] });
        continue;
      }
      if (!batch?.ancestorByResolvedSha.get(resolvedSha)) {
        repoEntries.push({ slug, status: "head_not_ancestor", drifted_files: [] });
        continue;
      }

      const touched = item.partitionedBySlug.get(slug) ?? [];
      if (touched.length === 0) {
        repoEntries.push({ slug, status: "no_code_touched", drifted_files: [] });
        continue;
      }

      const changedSet = batch.diffByResolvedSha.get(resolvedSha) ?? new Set();
      const drifted = touched
        .filter((e) => changedSet.has(e.barePath))
        .map((e) => e.displayPath)
        .sort(byCodeUnit);
      if (drifted.length > 0) {
        repoEntries.push({ slug, status: "code_changed_since_head", drifted_files: drifted });
      } else {
        repoEntries.push({ slug, status: "fresh", drifted_files: [] });
      }
    }

    entries.push(
      aggregateRepoStaleness(item.audit.task_id, repoEntries, {
        unavailableRepos,
        includeRepoBreakdown: !item.usedLegacyFallback || item.audit.source_statuses.length > 0,
      }),
    );
  }

  return entries;
}

/**
 * Extracts raw `### tc_<8>` case blocks across all working-tree `.qa/features/<feature>/<scenario>.md`
 * files (`rules.md` is skipped), or the layout refusal from the working-tree scan.
 * @param {PlanDeps} deps
 * @param {string} qaRoot
 * @returns {{ ok: true, blocks: Map<string, RawCaseBlock> } | { ok: false, refusal: PlanRefusal }}
 */
function extractWorkingRawCaseBlocks(deps, qaRoot) {
  const scan = scanWorkingFeatureFiles(qaRoot, deps.fs);
  if (!scan.ok) return scan;
  /** @type {Map<string, RawCaseBlock>} */
  const blocks = new Map();
  for (const relPath of scan.files) {
    if (fileKind(relPath)?.kind !== "case") continue;
    try {
      const text = deps.fs.readFile(join(qaRoot, ...relPath.split("/")), "utf8");
      for (const [id, block] of extractRawCaseBlocks(relPath, text)) {
        if (!blocks.has(id)) blocks.set(id, block);
      }
    } catch {
      // Working graph completeness already checked before proof loading.
    }
  }
  return { ok: true, blocks };
}

/**
 * Reads, validates, and pins `--proof <file>` (Step 1 of §6) against the QA/automation
 * repository (`repo`, holding `.qa/` and test automation): checks full commit availability,
 * `.qa/` v2 completeness at `proof.commit_sha`, and a clean non-`.qa/` working tree (excluding an
 * exact resolved repo-local `--proof` path ONLY when untracked).
 * Note: `proof.commit_sha` and `ArchivedPlanDoc.head_sha` / `proof_commit_sha` pin the
 * QA/automation repository (`qaRepo`), whereas archived `<release-id>/<TASK-ID>.md`
 * `source_commits` pin SUT source repository(ies) (ADR-0085).
 * @param {PlanDeps} deps
 * @param {V2Context} ctx
 * @param {{ top: string, prefix: string } | null} repo QA/automation git repository
 * @param {string | undefined} proofPath
 * @param {ParseCache | null} [parseCache]
 * @returns {{ ok: true, context: ProofContextResult } | { ok: false, refusal: PlanRefusal }}
 */
export function loadProofContext(deps, ctx, repo, proofPath, parseCache = null) {
  if (proofPath === undefined) {
    return {
      ok: true,
      context: {
        hasProof: false,
        proof: null,
        proofPinClean: false,
        proofPinReasons: [],
        proofGraph: null,
        proofRawBlocks: null,
        targetRawBlocks: null,
      },
    };
  }
  if (!repo) {
    return {
      ok: false,
      refusal: {
        code: "not_a_git_repo",
        hint: "Proof verification requires a git repository. Run inside a git checkout.",
      },
    };
  }

  const absProofInput = resolve(ctx.cwd, proofPath);
  /** @type {string} */
  let rawText;
  try {
    rawText = deps.fs.readFile(absProofInput, "utf8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      refusal: {
        code: "proof_unreadable",
        path: proofPath,
        hint: `Cannot read proof file \`${proofPath}\`: ${msg}`,
      },
    };
  }

  /** @type {unknown} */
  let parsedJson;
  try {
    parsedJson = JSON.parse(normalizeText(rawText));
  } catch {
    return {
      ok: false,
      refusal: {
        code: "proof_invalid",
        path: proofPath,
        hint: `Proof file \`${proofPath}\` does not contain valid JSON.`,
      },
    };
  }

  const validated = validateProofPayload(parsedJson);
  if (!validated.ok) return { ok: false, refusal: { ...validated.refusal, path: proofPath } };
  const proof = validated.proof;
  const targetScan = extractWorkingRawCaseBlocks(deps, ctx.root);
  if (!targetScan.ok) return { ok: false, refusal: targetScan.refusal };
  const targetRawBlocks = targetScan.blocks;

  /** @type {Set<string>} */
  const pinReasons = new Set();
  const resolvedCommit = deps.git.resolveCommit(repo.top, proof.commit_sha);
  if (!resolvedCommit) {
    pinReasons.add("proof_commit_unavailable");
    return {
      ok: true,
      context: {
        hasProof: true,
        proof,
        proofPinClean: false,
        proofPinReasons: [...pinReasons].sort(byCodeUnit),
        proofGraph: null,
        proofRawBlocks: null,
        targetRawBlocks,
      },
    };
  }

  const qaAtRoot = isQaAtRepoRoot(repo.top, ctx.root);
  const excludeArgs = qaRepoExcludeArgs(repo.top, ctx.root);
  if (!qaAtRoot) {
    const trackedDirty = deps.git.runGit(repo.top, [
      "diff",
      "--quiet",
      "--no-renames",
      resolvedCommit,
      ...excludeArgs,
    ]);
    if (trackedDirty.status !== 0) {
      pinReasons.add("proof_non_qa_dirty");
    }

    const untrackedRes = deps.git.runGitBuffer(repo.top, [
      "ls-files",
      "--others",
      "--exclude-standard",
      "-z",
      ...excludeArgs,
    ]);
    if (untrackedRes.status !== 0) {
      pinReasons.add("proof_untracked_code");
    } else {
      let absProof = absProofInput;
      let absRepoTop = repo.top;
      const canonicalPath = realpathSync.native ?? realpathSync;
      try {
        absProof = canonicalPath(absProofInput);
        absRepoTop = canonicalPath(repo.top);
      } catch {
        // Fall back to resolved paths when realpath is unavailable.
      }
      const isRepoLocal = isContained(absRepoTop, absProof);
      const normProofRel = isRepoLocal ? normalizeTouchedCodePath(toPosix(relative(absRepoTop, absProof))) : null;
      const untrackedPaths = parseNullPaths(untrackedRes.stdout).filter((p) => p !== normProofRel);
      if (untrackedPaths.length > 0) {
        pinReasons.add("proof_untracked_code");
      }
    }
  }

  /** @type {Graph | null} */
  let proofGraph = null;
  /** @type {Map<string, RawCaseBlock> | null} */
  let proofRawBlocks = null;

  const readAt = deps.git.readQaAtResult(repo, resolvedCommit);
  if (!readAt.ok) {
    pinReasons.add("proof_schema_unsupported");
  } else {
    const projectRes = readProject(readAt.files.get("project.md") ?? null);
    if ("refusal" in projectRes) {
      pinReasons.add("proof_schema_unsupported");
    } else if (!scanRefFeatureFiles(readAt.files, readAt.symlinks ?? new Set(), { side: "proof", ref: resolvedCommit, commit: resolvedCommit }).ok) {
      pinReasons.add("proof_graph_incomplete");
    } else {
      const cache = parseCache ?? deps.parseCache ?? null;
      const fragments = [...readAt.files]
        .filter(([relPath]) => inGraph(relPath))
        .map(([relPath, text]) => (cache ? cache.parse(relPath, text, readAt.blobShas?.get(relPath)) : parseFile(relPath, text)));
      const candidateGraph = buildProofGraph(fragments);
      const incomplete = checkComplete("base", {
        graph: candidateGraph,
        project: projectRes.project,
        unreadable: [],
      });
      if (incomplete) {
        pinReasons.add("proof_graph_incomplete");
      } else {
        proofGraph = candidateGraph;
        proofRawBlocks = new Map();
        for (const [relPath, text] of readAt.files) {
          if (fileKind(relPath)?.kind !== "case") continue;
          for (const [id, block] of extractRawCaseBlocks(relPath, text)) {
            if (!proofRawBlocks.has(id)) proofRawBlocks.set(id, block);
          }
        }
      }
    }
  }

  const sortedReasons = [...pinReasons].sort(byCodeUnit);
  return {
    ok: true,
    context: {
      hasProof: true,
      proof,
      proofPinClean: sortedReasons.length === 0 && proofGraph !== null,
      proofPinReasons: sortedReasons,
      proofGraph,
      proofRawBlocks,
      targetRawBlocks,
    },
  };
}

/**
 * Scans sibling `.qa/plans/*.md` manifests to detect tasks shared across concurrent open plans.
 * Malformed or unreadable sibling manifests emit `sibling_plan_unreadable` warnings rather than
 * failing the current command.
 * @param {PlanDeps} deps
 * @param {string} root
 * @param {string} currentReleaseId
 * @param {readonly string[]} taskIds
 * @returns {ConcurrentPlansResult}
 */
export function detectConcurrentPlans(deps, root, currentReleaseId, taskIds) {
  const plansDir = join(root, "plans");
  const currentLower = `${currentReleaseId.toLowerCase()}.md`;
  /** @type {Array<{ release_id: string, tasks: Set<string> }>} */
  const siblings = [];
  /** @type {ConcurrentPlansResult["warnings"]} */
  const warnings = [];

  for (const entry of safeReaddir(deps, plansDir).sort((a, b) => byCodeUnit(a.name, b.name))) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".md")) continue;
    if (entry.name.toLowerCase() === currentLower) continue;

    const relPath = `plans/${entry.name}`;
    const absPath = join(plansDir, entry.name);
    if (!isOpenPlanPath(relPath)) {
      warnings.push({
        code: "sibling_plan_unreadable",
        path: relPath,
        hint: `Sibling plan \`.qa/${relPath}\` has an invalid release filename and was skipped.`,
      });
      continue;
    }

    /** @type {string} */
    let text;
    try {
      text = deps.fs.readFile(absPath, "utf8");
    } catch {
      warnings.push({
        code: "sibling_plan_unreadable",
        path: relPath,
        hint: `Sibling plan \`.qa/${relPath}\` could not be read and was skipped.`,
      });
      continue;
    }

    const parsed = parsePlan(text, { expectedStatus: "open" });
    const expectedId = entry.name.slice(0, -".md".length);
    if (!parsed.ok || parsed.doc.status !== "open" || parsed.doc.release_id !== expectedId) {
      warnings.push({
        code: "sibling_plan_unreadable",
        path: relPath,
        hint: parsed.ok
          ? `Sibling plan \`.qa/${relPath}\` release_id does not match its filename and was skipped.`
          : `Sibling plan \`.qa/${relPath}\` is malformed (${parsed.refusal.code}) and was skipped.`,
      });
      continue;
    }

    siblings.push({
      release_id: parsed.doc.release_id,
      tasks: new Set(parsed.doc.tasks),
    });
  }

  /** @type {Array<{ task_id: string, plans: string[] }>} */
  const conflicts = [];
  for (const taskId of taskIds) {
    const matched = siblings
      .filter((s) => s.tasks.has(taskId))
      .map((s) => s.release_id)
      .sort(byCodeUnit);
    if (matched.length > 0) {
      conflicts.push({ task_id: taskId, plans: matched });
      warnings.push({
        code: "task_in_other_plan",
        task_id: taskId,
        plans: matched,
        hint: `Task \`${taskId}\` is also referenced by open plan(s): ${matched.join(", ")}.`,
      });
    }
  }

  return { conflicts, warnings };
}

/**
 * Scans `.qa/plans/*.md` case-insensitively for a matching `<release-id>.md` filename.
 * @param {PlanDeps} deps
 * @param {string} root
 * @param {string} releaseId
 * @returns {string | null}
 */
function findOpenPlanFile(deps, root, releaseId) {
  const plansDir = join(root, "plans");
  const target = `${releaseId.toLowerCase()}.md`;
  for (const entry of safeReaddir(deps, plansDir).sort((a, b) => byCodeUnit(a.name, b.name))) {
    if (entry.isFile() && entry.name.toLowerCase() === target) return entry.name;
  }
  const exact = join(plansDir, `${releaseId}.md`);
  return deps.fs.exists(exact) ? `${releaseId}.md` : null;
}

/**
 * Scans `.qa/audits/archive/<release-id>/` subdirectories case-insensitively.
 * @param {PlanDeps} deps
 * @param {string} root
 * @param {string} releaseId
 * @returns {{ releaseId: string, dirRel: string, planRel: string, planAbs: string, hasPlanFile: boolean } | null}
 */
function findArchivedPlanDir(deps, root, releaseId) {
  const archiveDir = join(root, "audits", "archive");
  const entries = safeReaddir(deps, archiveDir)
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort(byCodeUnit);
  if (!hasCaseInsensitiveMatch(entries, releaseId)) return null;
  const target = releaseId.toLowerCase();
  const matched = entries.find((name) => name.toLowerCase() === target);
  if (!matched) return null;
  const planAbs = join(archiveDir, matched, "plan.md");
  return {
    releaseId: matched,
    dirRel: `audits/archive/${matched}`,
    planRel: `audits/archive/${matched}/plan.md`,
    planAbs,
    hasPlanFile: deps.fs.exists(planAbs),
  };
}

/**
 * Loads an active `.qa/audits/<TASK-ID>.md` document, distinguishing archived tasks from missing ones.
 * @param {PlanDeps} deps
 * @param {string} root
 * @param {string} taskId
 * @returns {{ ok: true, doc: AuditDoc, relPath: string } | { ok: false, refusal: PlanRefusal }}
 */
function loadActiveAudit(deps, root, taskId) {
  return loadActiveAuditDoc(deps, root, taskId, { archivedCode: "audit_already_archived" });
}

/**
 * Loads an active `.qa/plans/<release-id>.md` manifest, refusing archived releases with `plan_archived`.
 * @param {PlanDeps} deps
 * @param {string} root
 * @param {string} releaseId
 * @param {string} [archivedHint]
 * @returns {{ ok: true, doc: OpenPlanDoc, relPath: string } | { ok: false, refusal: PlanRefusal }}
 */
function loadOpenPlan(deps, root, releaseId, archivedHint) {
  if (!isValidReleaseId(releaseId)) {
    return {
      ok: false,
      refusal: { code: "invalid_release_id", release_id: releaseId, hint: `Invalid release ID \`${releaseId}\`.` },
    };
  }

  const relPath = `plans/${releaseId}.md`;
  const absPath = join(root, "plans", `${releaseId}.md`);
  const foundOpen = findOpenPlanFile(deps, root, releaseId);
  if (foundOpen !== `${releaseId}.md` || !deps.fs.exists(absPath)) {
    const archived = findArchivedPlanDir(deps, root, releaseId);
    if (archived) {
      return {
        ok: false,
        refusal: {
          code: "plan_archived",
          release_id: archived.releaseId,
          path: archived.planRel,
          hint: archivedHint ?? `Release plan \`${archived.releaseId}\` is already archived at \`.qa/${archived.planRel}\` and is immutable.`,
        },
      };
    }
    return {
      ok: false,
      refusal: { code: "plan_not_found", release_id: releaseId, path: relPath, hint: `No release plan found at \`.qa/${relPath}\`.` },
    };
  }

  /** @type {string} */
  let text;
  try {
    text = deps.fs.readFile(absPath, "utf8");
  } catch {
    return {
      ok: false,
      refusal: { code: "plan_not_found", release_id: releaseId, path: relPath, hint: `Cannot read \`.qa/${relPath}\`.` },
    };
  }

  const parsed = parsePlan(text);
  if (!parsed.ok) return { ok: false, refusal: { ...parsed.refusal, path: relPath } };
  if (parsed.doc.status === "archived") {
    return {
      ok: false,
      refusal: {
        code: "plan_archived",
        release_id: parsed.doc.release_id,
        path: relPath,
        hint: archivedHint ?? `Release plan \`${parsed.doc.release_id}\` has \`status: archived\` and is immutable.`,
      },
    };
  }
  if (parsed.doc.release_id !== releaseId) {
    return {
      ok: false,
      refusal: {
        code: "plan_invalid_frontmatter",
        field: "release_id",
        expected: releaseId,
        actual: parsed.doc.release_id,
        path: relPath,
        hint: `Plan \`release_id\` (\`${parsed.doc.release_id}\`) does not match \`${releaseId}\`.`,
      },
    };
  }

  return { ok: true, doc: parsed.doc, relPath };
}

/**
 * Reads and validates `--input <file>` strictly for `{ notes?: string | string[], notes_mode?: "append" | "replace" }`.
 * Never reads stdin.
 * @param {V2Context} ctx
 * @param {string} action
 * @param {"append" | "replace"} defaultMode
 * @returns {{ ok: true, hasNotes: boolean, notes: string[], notesMode: "append" | "replace" } | { ok: false, refusal: PlanRefusal }}
 */
function readNotesInput(ctx, action, defaultMode) {
  const rawOpt = ctx.options.input;
  if (rawOpt === undefined) {
    return { ok: true, hasNotes: false, notes: [], notesMode: defaultMode };
  }
  if (typeof rawOpt !== "string" || rawOpt.trim() === "") {
    throw usageError("`--input <file>` must be a non-empty file path.", { mode: "plan", action });
  }

  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(ctx.readInput());
  } catch (err) {
    if (isUsageError(err)) throw err;
    return { ok: false, refusal: { code: "invalid_input", hint: "`--input` file must contain valid JSON." } };
  }

  if (!isPlainObject(parsed)) {
    return { ok: false, refusal: { code: "invalid_input", hint: "`--input` JSON must be an object." } };
  }

  for (const key of Object.keys(parsed)) {
    if (key !== "notes" && key !== "notes_mode") {
      return {
        ok: false,
        refusal: {
          code: "invalid_input",
          field: key,
          hint: `Unsupported \`--input\` key \`${key}\`; only \`notes\` and \`notes_mode\` are accepted.`,
        },
      };
    }
  }

  let notesMode = defaultMode;
  if (parsed.notes_mode !== undefined) {
    if (parsed.notes_mode !== "append" && parsed.notes_mode !== "replace") {
      return {
        ok: false,
        refusal: { code: "invalid_input", field: "notes_mode", hint: "`notes_mode` must be `\"append\"` or `\"replace\"`." },
      };
    }
    notesMode = parsed.notes_mode;
  }

  if (parsed.notes === undefined) {
    return { ok: true, hasNotes: false, notes: [], notesMode };
  }

  /** @type {string[]} */
  const rawList = [];
  if (typeof parsed.notes === "string") {
    rawList.push(parsed.notes);
  } else if (Array.isArray(parsed.notes) && parsed.notes.every((n) => typeof n === "string")) {
    rawList.push(...parsed.notes);
  } else {
    return {
      ok: false,
      refusal: { code: "invalid_input", field: "notes", hint: "`notes` must be a string or an array of strings." },
    };
  }

  /** @type {string[]} */
  const notes = [];
  for (const item of rawList) {
    const trimmed = item.trim();
    if (trimmed.length === 0 || hasControlOrBreak(trimmed)) {
      return {
        ok: false,
        refusal: {
          code: "invalid_input",
          field: "notes",
          hint: "Each `notes` entry must be a non-empty single-line string without control characters.",
        },
      };
    }
    notes.push(trimmed);
  }

  return { ok: true, hasNotes: true, notes, notesMode };
}

/**
 * Validates `includeCases` (`tc_<8>`) and `includeFeatures` (`slug`) against `loadWorkingGraph`
 * without running `checkComplete` (per §7 create/update rules).
 * @param {PlanDeps} deps
 * @param {string} root
 * @param {readonly string[]} includeCases
 * @param {readonly string[]} includeFeatures
 * @returns {PlanRefusal | null}
 */
function validateGraphInclusions(deps, root, includeCases, includeFeatures) {
  if (includeCases.length === 0 && includeFeatures.length === 0) return null;
  const working = loadWorkingGraph(root, deps.fs);
  if ("refusal" in working) return working.refusal;

  for (const caseId of includeCases) {
    if (!CASE_ID.test(caseId) || lookup(working.graph, caseId)?.kind !== "case") {
      return {
        code: "case_not_found",
        case_id: caseId,
        hint: `Included case \`${caseId}\` was not found in the working graph.`,
      };
    }
  }

  for (const slug of includeFeatures) {
    const status = slug.includes("/") || slug.includes("\\") || hasControlOrBreak(slug)
      ? "absent"
      : classifyFeatureStatus(working.graph, slug);
    if (status === "absent") {
      return {
        code: "feature_not_found",
        feature: slug,
        hint: `Included feature \`${slug}\` has no Rules or Cases in the working graph.`,
      };
    }
    if (status === "rules_missing") {
      return {
        code: "feature_rules_missing",
        feature: slug,
        hint: `Included feature \`${slug}\` has scenario files but no \`features/${slug}/rules.md\`; run \`/qa-deep-dive ${slug}\` first.`,
      };
    }
  }

  return null;
}

// Base failures that only mean "this ref predates the current schema". Every other base failure
// (a newer or malformed schema, a legacy layout, a mis-cased `Rules.md`, a symlink) fails closed.
/** @type {readonly string[]} */
export const PRE_CUTOVER_BASE_CAUSES = ["qa_missing", "schema_v1_unsupported", "schema_upgrade_required"];

/**
 * Loads optional `.qa/impact/verdicts.json` safely with symlink and containment checks.
 * @param {{ fs: Pick<PlanFsDeps, "readFile" | "lstat"> }} deps
 * @param {string} qaRoot
 * @returns {{ ok: true, verdicts: ImpactVerdictEntry[] } | { ok: false, refusal: PlanRefusal }}
 */
export function loadPersistedImpactVerdicts(deps, qaRoot) {
  const lstatFn = deps.fs.lstat ?? lstatSync;
  for (const seg of ["impact", IMPACT_VERDICTS_PATH]) {
    try {
      const st = lstatFn(join(qaRoot, ...seg.split("/")));
      if (st.isSymbolicLink()) {
        return {
          ok: false,
          refusal: {
            code: "path_traversal",
            path: seg,
            hint: `Symbolic links under \`.qa/impact/\` are not allowed (\`${seg}\`).`,
          },
        };
      }
    } catch {
      // Absent path is normal before `/qa-impact` persists verdicts
    }
  }

  let text;
  try {
    text = deps.fs.readFile(join(qaRoot, "impact", "verdicts.json"), "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return { ok: true, verdicts: [] };
    }
    return {
      ok: false,
      refusal: {
        code: "impact_verdicts_invalid",
        path: IMPACT_VERDICTS_PATH,
        hint: "Could not read `.qa/impact/verdicts.json`.",
      },
    };
  }
  if (!resolvesInside(qaRoot, IMPACT_VERDICTS_PATH)) {
    return {
      ok: false,
      refusal: {
        code: "path_traversal",
        path: IMPACT_VERDICTS_PATH,
        hint: "`.qa/impact/verdicts.json` resolves outside `.qa/`.",
      },
    };
  }
  const parsed = parseImpactVerdicts(text);
  return parsed.ok ? { ok: true, verdicts: parsed.doc.verdicts } : { ok: false, refusal: parsed.refusal };
}

/**
 * Computes full live synthesis (graph completeness, `--base` union on `.qa/` repo,
 * `--source` / `--source-base` unaudited source diffs, batched multi-repo staleness,
 * optional `--proof` verification against the QA/automation repo, and `synthesizePlan`).
 * @param {PlanDeps} deps
 * @param {V2Context} ctx
 * @param {OpenPlanDoc} planDoc
 * @param {readonly AuditDoc[]} audits
 * @param {string | undefined} explicitBase
 * @param {string | undefined} proofPath
 * @param {readonly string[]} [sourceOverrides]
 * @param {ReadonlyMap<string, string>} [sourceBases]
 * @param {{ requireGit?: boolean }} [options]
 * @returns {{
 *   ok: true,
 *   repo: { top: string, prefix: string } | null,
 *   headCommit: string | null,
 *   effectiveBaseRef: string | null,
 *   baseCommit: string | null,
 *   baseStatus: BaseGraphStatus,
 *   targetGraph: Graph,
 *   analysisGraph: Graph,
 *   synthesized: SynthesizedPlan,
 *   proofPinned: boolean,
 *   proofCommitSha: string | null,
 *   proofRejectionReasons: string[],
 *   checkedSourceSlugs: string[],
 *   sourceAliases: SourcePathAlias[],
 * } | { ok: false, refusal: PlanRefusal }}
 */
function evaluateLivePlan(
  deps,
  ctx,
  planDoc,
  audits,
  explicitBase,
  proofPath,
  sourceOverrides = [],
  sourceBases = new Map(),
  { requireGit = false } = {},
) {
  const runCache = deps.parseCache === undefined ? createParseCache() : deps.parseCache;
  const working = loadWorkingGraph(ctx.root, deps.fs, { parseCache: runCache });
  if ("refusal" in working) return { ok: false, refusal: working.refusal };
  const incomplete = checkComplete("target", working);
  if (incomplete) return { ok: false, refusal: incomplete };

  const effectiveBaseRef = explicitBase ?? planDoc.base_ref;
  const needsGit = requireGit || effectiveBaseRef !== null || proofPath !== undefined;

  /** @type {{ top: string, prefix: string } | null} */
  let qaRepo = null;
  /** @type {string | null} */
  let qaHeadCommit = null;
  /** @type {string | null} */
  let degradedGitError = null;
  let degradedUnbornHead = false;

  if (needsGit) {
    const gitCheck = requireGitHead(deps, ctx.root);
    if (!gitCheck.ok) return gitCheck;
    qaRepo = gitCheck.repo;
    qaHeadCommit = gitCheck.headCommit;
  } else {
    const repoCheck = resolveGitRepo(deps, ctx.root);
    if (!repoCheck.ok) {
      degradedGitError = repoCheck.reason || null;
    } else {
      qaRepo = repoCheck.repo;
      const headCommit = deps.git.resolveCommit(repoCheck.repo.top, "HEAD");
      if (headCommit) {
        qaHeadCommit = headCommit;
      } else {
        qaHeadCommit = null;
        degradedUnbornHead = true;
      }
    }
  }

  const resolvedSource = resolveSourceRepos({
    project: ctx.project,
    qaRoot: ctx.root,
    cwd: ctx.cwd,
    sourceOverrides,
  });
  if (!resolvedSource.ok) {
    return {
      ok: false,
      refusal: scrubSourceRepoRefusal(
        resolvedSource.refusal,
        localSourcePathAliases(ctx.project, sourceOverrides, ctx.cwd, ctx.root),
      ),
    };
  }

  for (const [slug, ref] of sourceBases) {
    const resolvedRepo = resolvedSource.bySlug[slug];
    if (!resolvedRepo || resolvedRepo.status !== "resolved") {
      return {
        ok: false,
        refusal: {
          code: "invalid_input",
          field: "source-base",
          slug,
          ref,
          hint: `\`--source-base ${slug}=${ref}\` names an unknown or locally unavailable source repository \`${slug}\`. Map it in \`.qa/project.local.md\` or pass \`--source ${slug}=<path>\`.`,
        },
      };
    }
  }

  const sameRepoSlugValue = sameRepoSlug(ctx.project);
  const knownSlugs = collectKnownAuditSlugs(resolvedSource.repos, audits, sameRepoSlugValue);
  /** @type {Graph | null} */
  let baseGraph = null;
  /** @type {BaseGraphStatus} */
  let baseStatus = { status: "none" };
  /** @type {string | null} */
  let baseCommit = null;

  if (effectiveBaseRef !== null && qaRepo !== null && qaHeadCommit !== null) {
    // `--base <ref>` is strictly scoped to the `.qa/` repository (`qaRepo`) for `.qa/features/` Rule diffing.
    const qaBaseCommit = deps.git.resolveCommit(qaRepo.top, effectiveBaseRef);
    if (!qaBaseCommit) {
      return {
        ok: false,
        refusal: {
          code: "base_ref_unavailable",
          ref: effectiveBaseRef,
          hint: `\`${effectiveBaseRef}\` does not name a commit in the \`.qa/\` repository. Check the ref name, or fetch it (\`git fetch origin <ref>\`). ${SHALLOW_HINT}`,
        },
      };
    }
    const qaMb = deps.git.runGit(qaRepo.top, ["merge-base", qaBaseCommit, qaHeadCommit]);
    if (qaMb.status !== 0 || !qaMb.stdout.trim()) {
      return {
        ok: false,
        refusal: {
          code: "base_ref_unavailable",
          ref: effectiveBaseRef,
          hint: `Cannot find merge-base between \`${effectiveBaseRef}\` and \`HEAD\` in the \`.qa/\` repository (unrelated histories or shallow clone). ${SHALLOW_HINT}`,
        },
      };
    }
    baseCommit = qaBaseCommit;

    const baseSide = loadRefGraph(qaRepo, effectiveBaseRef, "base", {
      resolveRef: deps.git.resolveRef,
      readQaAtResult: deps.git.readQaAtResult,
      parseCache: runCache,
    });
    if ("refusal" in baseSide) {
      const cause = baseSide.refusal.cause;
      if (
        baseSide.refusal.code === "base_schema_mismatch"
        && typeof cause === "string"
        && PRE_CUTOVER_BASE_CAUSES.includes(cause)
      ) {
        const declared = typeof baseSide.refusal.declared === "number" ? baseSide.refusal.declared : null;
        baseStatus = {
          status: "base_graph_absent",
          ref: effectiveBaseRef,
          cause,
          declared,
          hint: `\`${effectiveBaseRef}\` predates the current .qa/ schema; Rule-diff comparison against it was skipped across the schema cutover.`,
        };
      } else {
        return { ok: false, refusal: baseSide.refusal };
      }
    } else {
      const baseIncomplete = checkComplete("base", baseSide);
      if (baseIncomplete) return { ok: false, refusal: baseIncomplete };
      baseGraph = baseSide.graph;
      baseStatus = { status: "ok" };
    }
  }

  const diffRes = collectUnauditedSourceDiff(
    deps,
    ctx.root,
    resolvedSource.repos,
    sourceBases,
    effectiveBaseRef,
    audits,
    knownSlugs,
    sameRepoSlugValue,
  );
  if (!diffRes.ok) return diffRes;
  const unauditedFiles = diffRes.unauditedFiles;

  const staleness = computeBatchedStaleness(
    deps,
    ctx.root,
    resolvedSource.repos,
    audits,
    knownSlugs,
    sameRepoSlugValue,
  );
  const proofRes = loadProofContext(deps, ctx, qaRepo, proofPath, runCache);
  if (!proofRes.ok) return proofRes;
  const proofCtx = proofRes.context;

  const verdictsRes = loadPersistedImpactVerdicts(deps, ctx.root);
  if (!verdictsRes.ok) return verdictsRes;
  const impactVerdicts = verdictsRes.verdicts;

  /** @type {Graph | null} */
  let verdictBaseGraph = baseGraph;
  /** @type {string | null} */
  let verdictBaseCommit = null;
  if (
    verdictBaseGraph === null
    && qaRepo !== null
    && qaHeadCommit !== null
  ) {
    const normalizedHead = qaHeadCommit.toLowerCase();
    if (impactVerdicts.some((v) => v.verdict === "dismissed" && v.base_commit === normalizedHead)) {
      const headSide = loadRefGraph(qaRepo, qaHeadCommit, "base", {
        resolveRef: deps.git.resolveRef,
        readQaAtResult: deps.git.readQaAtResult,
        parseCache: runCache,
      });
      if (!("refusal" in headSide) && checkComplete("base", headSide) === null) {
        verdictBaseGraph = headSide.graph;
        verdictBaseCommit = normalizedHead;
      }
    }
  }

  const effectiveBaseline = planDoc.baseline ?? "none";

  /** @type {Map<string, CaseProofVerdict> | null} */
  let proofVerdicts = null;
  if (proofCtx.hasProof) {
    const pre = synthesizePlan({
      targetGraph: working.graph,
      baseGraph,
      baseStatus,
      audits,
      project: ctx.project,
      baselineMode: effectiveBaseline,
      includeCases: planDoc.include_cases,
      includeFeatures: planDoc.include_features,
      unauditedFiles,
      staleness,
      impactVerdicts,
      verdictBaseGraph,
      verdictBaseCommit,
    });
    proofVerdicts = verifyPlanProof({
      proof: proofCtx.proof,
      proofPinClean: proofCtx.proofPinClean,
      proofPinReasons: proofCtx.proofPinReasons,
      proofGraph: proofCtx.proofGraph,
      proofRawBlocks: proofCtx.proofRawBlocks,
      targetGraph: working.graph,
      targetRawBlocks: proofCtx.targetRawBlocks ?? new Map(),
      audits,
      planCases: pre.cases,
      version: ctx.project.version,
    });
  }

  const synthesizedRaw = synthesizePlan({
    targetGraph: working.graph,
    baseGraph,
    baseStatus,
    audits,
    project: ctx.project,
    baselineMode: effectiveBaseline,
    includeCases: planDoc.include_cases,
    includeFeatures: planDoc.include_features,
    unauditedFiles,
    staleness,
    proofVerdicts,
    impactVerdicts,
    verdictBaseGraph,
    verdictBaseCommit,
  });

  const sourceAliases = localSourcePathAliases(ctx.project, sourceOverrides, ctx.cwd, ctx.root);
  const scrub = makeScrubber(deps, ctx.root, sourceAliases);
  /** @type {PlanSynthesisWarning[]} */
  const extraWarnings = [...diffRes.warnings];
  if (!needsGit && (qaRepo === null || qaHeadCommit === null)) {
    if (degradedUnbornHead) {
      extraWarnings.push({
        code: "git_unavailable",
        hint: scrub("Repository HEAD has no commits yet; git-backed provenance and impact-dismissal verification were skipped."),
      });
    } else {
      const scrubbedErr = degradedGitError ? scrub(degradedGitError) : null;
      extraWarnings.push({
        code: "git_unavailable",
        ...(scrubbedErr && { git_error: scrubbedErr }),
        hint: scrub(
          scrubbedErr
            ? `Git repository metadata was unavailable (${scrubbedErr}); git-backed provenance and impact-dismissal verification were skipped.`
            : "Git repository metadata was unavailable; git-backed provenance and impact-dismissal verification were skipped.",
        ),
      });
    }
  }
  for (const [code, hint] of Object.entries(MANUAL_PASS_PROBLEMS)) {
    const caseIds = synthesizedRaw.cases.filter((c) => c.proof_rejection_reasons.includes(code)).map((c) => c.id).sort(byCodeUnit);
    if (caseIds.length > 0) extraWarnings.push({ code, case_ids: caseIds, hint });
  }
  const unknownRows = proofCtx.proof ? unknownProofRows(working.graph, ctx.project.version, proofCtx.proof) : [];
  for (const { subject, names } of unknownRows) {
    extraWarnings.push({
      code: "proof_unknown_rows",
      hint: scrub(`The proof names rows of ${subject} that its "Repeat for" table doesn't have, so they count for nothing: ${names.join(", ")}.`),
    });
  }
  for (const w of resolvedSource.warnings) {
    extraWarnings.push({
      code: w.code,
      slug: w.slug,
      expected: scrub(w.expected),
      actual: scrub(w.actual),
      hint: scrub(`Source repo \`${w.slug}\` origin remote (\`${w.actual}\`) does not match configured remote (\`${w.expected}\`).`),
    });
  }
  const synthesized = {
    ...synthesizedRaw,
    warnings: sortPlanWarnings([...synthesizedRaw.warnings, ...extraWarnings]),
  };

  const analysisGraph = baseGraph ? union(baseGraph, working.graph) : working.graph;

  return {
    ok: true,
    repo: qaRepo,
    headCommit: qaHeadCommit,
    effectiveBaseRef,
    baseCommit,
    baseStatus,
    targetGraph: working.graph,
    analysisGraph,
    synthesized,
    proofPinned: proofCtx.hasProof && proofCtx.proofPinClean,
    proofCommitSha: proofCtx.proof?.commit_sha ?? null,
    proofRejectionReasons: proofCtx.hasProof ? proofCtx.proofPinReasons : [],
    checkedSourceSlugs: diffRes.checkedSlugs,
    sourceAliases,
  };
}

/**
 * Executes `qa.mjs plan create <release-id> [...]`.
 * @param {PlanDeps} deps
 * @param {readonly string[]} args
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runCreate(deps, [releaseId], ctx) {
  if (!isValidReleaseId(releaseId)) {
    return refuse({ code: "invalid_release_id", release_id: releaseId, hint: `Invalid release ID \`${releaseId}\`.` });
  }

  const archived = findArchivedPlanDir(deps, ctx.root, releaseId);
  if (archived) {
    return refuse({
      code: "release_already_archived",
      release_id: releaseId,
      path: archived.planRel,
      hint: `Release \`${releaseId}\` is already archived at \`.qa/${archived.planRel}\`.`,
    });
  }

  const existingOpen = findOpenPlanFile(deps, ctx.root, releaseId);
  if (existingOpen !== null) {
    return refuse({
      code: "plan_exists",
      release_id: releaseId,
      path: `plans/${existingOpen}`,
      hint: `Open plan \`.qa/plans/${existingOpen}\` already exists.`,
    });
  }

  const baseOpt = readBaseOption(ctx, "create");
  if (!baseOpt.ok) return refuse(baseOpt.refusal);
  const baseRef = baseOpt.value ?? null;
  const baseline = readBaselineOption(ctx, "create") ?? "all";

  const tasks = uniqueOrder(readValuesOption(ctx, "task", "create"));
  const includeCases = uniqueOrder(readValuesOption(ctx, "include-case", "create"));
  const includeFeatures = uniqueOrder(readValuesOption(ctx, "include-feature", "create"));

  const inputRes = readNotesInput(ctx, "create", "replace");
  if (!inputRes.ok) return refuse(inputRes.refusal);

  for (const taskId of tasks) {
    const loaded = loadActiveAudit(deps, ctx.root, taskId);
    if (!loaded.ok) return refuse(loaded.refusal);
  }

  const incRefusal = validateGraphInclusions(deps, ctx.root, includeCases, includeFeatures);
  if (incRefusal) return refuse(incRefusal);

  const scrub = makeScrubber(deps, ctx.root, localSourcePathAliases(ctx.project, [], ctx.cwd, ctx.root));
  const scrubbedNotes = inputRes.notes.map(scrub);
  const rendered = renderOpenPlan({
    release_id: releaseId,
    status: "open",
    base_ref: baseRef,
    baseline,
    tasks,
    include_cases: includeCases,
    include_features: includeFeatures,
    notes: scrubbedNotes,
  });
  if (!rendered.ok) return refuse(rendered.refusal);

  const concurrent = detectConcurrentPlans(deps, ctx.root, releaseId, tasks);
  const relPath = `plans/${releaseId}.md`;
  const writeRes = deps.fs.writeQa({
    root: ctx.root,
    writes: [{ path: relPath, content: rendered.text }],
  });
  if (!writeRes.ok) return refuse(writeRes.refusal);

  return {
    exit: 0,
    json: {
      mode: "plan",
      action: "create",
      ok: true,
      release_id: releaseId,
      path: relPath,
      status: "open",
      base_ref: baseRef,
      baseline,
      tasks,
      include_cases: includeCases,
      include_features: includeFeatures,
      written: writeRes.written,
      warnings: concurrent.warnings,
    },
  };
}

/**
 * Executes `qa.mjs plan update <release-id> [...]`.
 * @param {PlanDeps} deps
 * @param {readonly string[]} args
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runUpdate(deps, [releaseId], ctx) {
  if (!isValidReleaseId(releaseId)) {
    return refuse({ code: "invalid_release_id", release_id: releaseId, hint: `Invalid release ID \`${releaseId}\`.` });
  }

  const baseOpt = readBaseOption(ctx, "update");
  if (!baseOpt.ok) return refuse(baseOpt.refusal);
  const clearBase = ctx.options["clear-base"] === true;
  if (baseOpt.value !== undefined && clearBase) {
    throw usageError("Give `--base <ref>` or `--clear-base`, not both.", { mode: "plan", action: "update" });
  }
  const baselineOpt = readBaselineOption(ctx, "update");

  const addTasks = uniqueOrder(readValuesOption(ctx, "add-task", "update"));
  const removeTasks = uniqueOrder(readValuesOption(ctx, "remove-task", "update"));
  const includeCases = uniqueOrder(readValuesOption(ctx, "include-case", "update"));
  const removeCases = uniqueOrder(readValuesOption(ctx, "remove-case", "update"));
  const includeFeatures = uniqueOrder(readValuesOption(ctx, "include-feature", "update"));
  const removeFeatures = uniqueOrder(readValuesOption(ctx, "remove-feature", "update"));

  for (const id of addTasks) {
    if (removeTasks.includes(id)) {
      throw usageError(`Cannot pass \`${id}\` in both \`--add-task\` and \`--remove-task\`.`, { mode: "plan", action: "update" });
    }
  }
  for (const id of includeCases) {
    if (removeCases.includes(id)) {
      throw usageError(`Cannot pass \`${id}\` in both \`--include-case\` and \`--remove-case\`.`, { mode: "plan", action: "update" });
    }
  }
  for (const slug of includeFeatures) {
    if (removeFeatures.includes(slug)) {
      throw usageError(`Cannot pass \`${slug}\` in both \`--include-feature\` and \`--remove-feature\`.`, { mode: "plan", action: "update" });
    }
  }

  const loaded = loadOpenPlan(deps, ctx.root, releaseId);
  if (!loaded.ok) return refuse(loaded.refusal);
  const { doc, relPath } = loaded;

  const inputRes = readNotesInput(ctx, "update", "append");
  if (!inputRes.ok) return refuse(inputRes.refusal);

  const removeTaskSet = new Set(removeTasks);
  const removeCaseSet = new Set(removeCases);
  const removeFeatureSet = new Set(removeFeatures);

  const nextBaseRef = clearBase ? null : (baseOpt.value ?? doc.base_ref);
  const nextBaseline = baselineOpt ?? doc.baseline;
  const nextTasks = uniqueOrder([...doc.tasks.filter((t) => !removeTaskSet.has(t)), ...addTasks]);
  const nextIncludeCases = uniqueOrder([...doc.include_cases.filter((c) => !removeCaseSet.has(c)), ...includeCases]);
  const nextIncludeFeatures = uniqueOrder([...doc.include_features.filter((f) => !removeFeatureSet.has(f)), ...includeFeatures]);

  for (const taskId of nextTasks) {
    const auditRes = loadActiveAudit(deps, ctx.root, taskId);
    if (!auditRes.ok) return refuse(auditRes.refusal);
  }

  const incRefusal = validateGraphInclusions(deps, ctx.root, nextIncludeCases, nextIncludeFeatures);
  if (incRefusal) return refuse(incRefusal);

  const scrub = makeScrubber(deps, ctx.root, localSourcePathAliases(ctx.project, [], ctx.cwd, ctx.root));
  const scrubbedIncoming = inputRes.notes.map(scrub);
  const nextNotes = inputRes.hasNotes
    ? (inputRes.notesMode === "replace" ? scrubbedIncoming : [...doc.notes, ...scrubbedIncoming])
    : doc.notes;

  const rendered = renderOpenPlan({
    release_id: doc.release_id,
    status: "open",
    base_ref: nextBaseRef,
    baseline: nextBaseline,
    tasks: nextTasks,
    include_cases: nextIncludeCases,
    include_features: nextIncludeFeatures,
    notes: nextNotes,
  });
  if (!rendered.ok) return refuse(rendered.refusal);

  const concurrent = detectConcurrentPlans(deps, ctx.root, doc.release_id, nextTasks);
  const writeRes = deps.fs.writeQa({
    root: ctx.root,
    writes: [{ path: relPath, content: rendered.text }],
  });
  if (!writeRes.ok) return refuse(writeRes.refusal);

  return {
    exit: 0,
    json: {
      mode: "plan",
      action: "update",
      ok: true,
      release_id: doc.release_id,
      path: relPath,
      status: "open",
      base_ref: nextBaseRef,
      baseline: nextBaseline,
      tasks: nextTasks,
      include_cases: nextIncludeCases,
      include_features: nextIncludeFeatures,
      written: writeRes.written,
      warnings: concurrent.warnings,
    },
  };
}

/**
 * Executes `qa.mjs plan list [--archived]`.
 * @param {PlanDeps} deps
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runList(deps, ctx) {
  const archived = ctx.options.archived === true;
  if (!archived) {
    const plansDir = join(ctx.root, "plans");
    /** @type {Array<{ release_id: string, path: string, status: "open", base_ref: string | null, baseline: BaselineMode, tasks_count: number }>} */
    const plans = [];
    /** @type {Array<{ code: string, release_id: string, hint: string }>} */
    const warnings = [];
    for (const entry of safeReaddir(deps, plansDir).sort((a, b) => byCodeUnit(a.name, b.name))) {
      if (!entry.isFile()) continue;
      const relPath = `plans/${entry.name}`;
      if (!isOpenPlanPath(relPath)) continue;
      const text = deps.fs.readFile(join(plansDir, entry.name), "utf8");
      const parsed = parsePlan(text, { expectedStatus: "open" });
      if (!parsed.ok || parsed.doc.status !== "open") {
        return refuse(parsed.ok ? { code: "plan_invalid_frontmatter", path: relPath, hint: "Expected open plan." } : { ...parsed.refusal, path: relPath });
      }
      plans.push({
        release_id: parsed.doc.release_id,
        path: relPath,
        status: parsed.doc.status,
        base_ref: parsed.doc.base_ref,
        baseline: parsed.doc.baseline,
        tasks_count: parsed.doc.tasks.length,
      });
      if (parsed.doc.warnings?.includes("legacy_baseline_defaulted_none")) {
        warnings.push({
          code: "legacy_baseline_defaulted_none",
          release_id: parsed.doc.release_id,
          hint: legacyBaselineHint(parsed.doc.release_id),
        });
      }
    }
    plans.sort((a, b) => byCodeUnit(a.release_id, b.release_id));
    return {
      exit: 0,
      json: {
        mode: "plan",
        action: "list",
        ok: true,
        archived: false,
        count: plans.length,
        plans,
        warnings: sortPlanWarnings(warnings),
      },
    };
  }

  const archiveDir = join(ctx.root, "audits", "archive");
  /** @type {Array<{ release_id: string, path: string, status: "archived", closed_at: string, baseline: BaselineMode | null, shipped_count: number, rolled_over_count: number }>} */
  const plans = [];
  for (const entry of safeReaddir(deps, archiveDir).sort((a, b) => byCodeUnit(a.name, b.name))) {
    if (!entry.isDirectory() || !isValidReleaseId(entry.name)) continue;
    const planAbs = join(archiveDir, entry.name, "plan.md");
    if (!deps.fs.exists(planAbs)) continue;
    const relPath = `audits/archive/${entry.name}/plan.md`;
    const text = deps.fs.readFile(planAbs, "utf8");
    const parsed = parsePlan(text, { expectedStatus: "archived" });
    if (!parsed.ok || parsed.doc.status !== "archived") {
      return refuse(parsed.ok ? { code: "plan_invalid_frontmatter", path: relPath, hint: "Expected archived plan." } : { ...parsed.refusal, path: relPath });
    }
    plans.push({
      release_id: parsed.doc.release_id,
      path: relPath,
      status: parsed.doc.status,
      closed_at: parsed.doc.closed_at,
      baseline: parsed.doc.baseline,
      shipped_count: parsed.doc.shipped_tasks.length,
      rolled_over_count: parsed.doc.rolled_over_tasks.length,
    });
  }
  plans.sort((a, b) => byCodeUnit(a.release_id, b.release_id));
  return {
    exit: 0,
    json: {
      mode: "plan",
      action: "list",
      ok: true,
      archived: true,
      count: plans.length,
      plans,
      warnings: [],
    },
  };
}

/**
 * Executes `qa.mjs plan cancel <release-id>`.
 * @param {PlanDeps} deps
 * @param {readonly string[]} args
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runCancel(deps, [releaseId], ctx) {
  if (!isValidReleaseId(releaseId)) {
    return refuse({ code: "invalid_release_id", release_id: releaseId, hint: `Invalid release ID \`${releaseId}\`.` });
  }

  const relPath = `plans/${releaseId}.md`;
  const absPath = join(ctx.root, "plans", `${releaseId}.md`);
  const foundOpen = findOpenPlanFile(deps, ctx.root, releaseId);
  if (foundOpen !== `${releaseId}.md` || !deps.fs.exists(absPath)) {
    const archived = findArchivedPlanDir(deps, ctx.root, releaseId);
    if (archived) {
      return refuse({
        code: "plan_archived",
        release_id: archived.releaseId,
        path: archived.planRel,
        hint: `Release \`${archived.releaseId}\` is already archived and cannot be cancelled.`,
      });
    }
    return refuse({
      code: "plan_not_found",
      release_id: releaseId,
      path: relPath,
      hint: `No open plan found at \`.qa/${relPath}\`.`,
    });
  }

  const writeRes = deps.fs.writeQa({
    root: ctx.root,
    writes: [],
    deletes: [relPath],
  });
  if (!writeRes.ok) return refuse(writeRes.refusal);

  return {
    exit: 0,
    json: {
      mode: "plan",
      action: "cancel",
      ok: true,
      release_id: releaseId,
      deleted: writeRes.deleted,
    },
  };
}

/**
 * Executes `qa.mjs plan cases <release-id> [...]` (open plans only).
 * @param {PlanDeps} deps
 * @param {readonly string[]} args
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runCases(deps, [releaseId], ctx) {
  if (!isValidReleaseId(releaseId)) {
    return refuse({ code: "invalid_release_id", release_id: releaseId, hint: `Invalid release ID \`${releaseId}\`.` });
  }

  const baseOpt = readBaseOption(ctx, "cases");
  if (!baseOpt.ok) return refuse(baseOpt.refusal);

  const sourceOverrides = readStringValuesOption(ctx, "source", "cases");
  const parsedOverrides = parseSourceOverrides(sourceOverrides, ctx.project, ctx.cwd);
  if (!parsedOverrides.ok) return refuse(parsedOverrides.refusal);

  const sourceBasesRes = parseSourceBaseOptions(readStringValuesOption(ctx, "source-base", "cases"));
  if (!sourceBasesRes.ok) return refuse(sourceBasesRes.refusal);

  const rawProof = ctx.options.proof;
  /** @type {string | undefined} */
  let proofPath;
  if (rawProof !== undefined) {
    if (typeof rawProof !== "string" || rawProof.trim() === "") {
      throw usageError("`--proof <file>` requires a non-empty file path.", { mode: "plan", action: "cases", option: "proof" });
    }
    proofPath = rawProof.trim();
  }

  const riskFilters = /** @type {RiskTier[]} */ ([]);
  for (const r of readValuesOption(ctx, "risk", "cases")) {
    if (!/** @type {readonly string[]} */ (RISK_TIERS).includes(r)) {
      throw usageError(`Invalid \`--risk\` value \`${r}\`; expected one of ${RISK_TIERS.join(", ")}.`, {
        mode: "plan",
        action: "cases",
        option: "risk",
        value: r,
      });
    }
    riskFilters.push(/** @type {RiskTier} */ (r));
  }

  /** @type {PriorityFilterValue[]} */
  const priorityFilters = [];
  for (const rawP of readValuesOption(ctx, "priority", "cases")) {
    const p = normalizePriorityFilter(rawP);
    if (p === null) {
      throw usageError(`Invalid \`--priority\` value \`${rawP}\`; expected one of ${PRIORITY_FILTER_VALUES.join(", ")}.`, {
        mode: "plan",
        action: "cases",
        option: "priority",
        value: rawP,
      });
    }
    priorityFilters.push(p);
  }

  const dispositionFilters = readValuesOption(ctx, "disposition", "cases");
  for (const d of dispositionFilters) {
    if (!/** @type {readonly string[]} */ (DISPOSITIONS).includes(d)) {
      throw usageError(`Invalid \`--disposition\` value \`${d}\`; expected one of ${DISPOSITIONS.join(", ")}.`, {
        mode: "plan",
        action: "cases",
        option: "disposition",
        value: d,
      });
    }
  }

  const featureFilters = readValuesOption(ctx, "feature", "cases");
  const summaryOnly = ctx.options["summary-only"] === true;

  const loaded = loadOpenPlan(
    deps,
    ctx.root,
    releaseId,
    `Release \`${releaseId}\` is archived; run \`qa.mjs plan view ${releaseId}\` to inspect the archived release record.`,
  );
  if (!loaded.ok) return refuse(loaded.refusal);
  const { doc } = loaded;

  /** @type {AuditDoc[]} */
  const audits = [];
  for (const taskId of doc.tasks) {
    const auditRes = loadActiveAudit(deps, ctx.root, taskId);
    if (!auditRes.ok) return refuse(auditRes.refusal);
    audits.push(auditRes.doc);
  }

  const live = evaluateLivePlan(
    deps,
    ctx,
    doc,
    audits,
    baseOpt.value,
    proofPath,
    sourceOverrides,
    sourceBasesRes.bySlug,
  );
  if (!live.ok) return refuse(live.refusal);

  const hasFilters =
    riskFilters.length > 0 ||
    dispositionFilters.length > 0 ||
    featureFilters.length > 0 ||
    priorityFilters.length > 0;
  const filtered = filterPlanCases({
    cases: live.synthesized.cases,
    priorityFilters,
    riskFilters,
    dispositionFilters: /** @type {Disposition[]} */ (dispositionFilters),
    featureFilters,
  });
  const filteredCases = filtered.cases;

  const counts = hasFilters
    ? countPlanCases(filteredCases, live.synthesized.counts.unautomated_baseline_p0)
    : live.synthesized.counts;

  const warnings = [...live.synthesized.warnings];
  if (doc.warnings?.includes("legacy_baseline_defaulted_none")) {
    warnings.push({
      code: "legacy_baseline_defaulted_none",
      hint: legacyBaselineHint(doc.release_id),
    });
  }
  if (filtered.unclassifiedWarning !== null) {
    warnings.push(filtered.unclassifiedWarning);
  }
  const sortedWarnings = sortPlanWarnings(warnings);

  return {
    exit: 0,
    json: {
      mode: "plan",
      action: "cases",
      ok: true,
      contract_version: 2,
      release_id: doc.release_id,
      baseline: doc.baseline,
      proof_pinned: live.proofPinned,
      proof_rejection_reasons: live.proofRejectionReasons,
      counts,
      dismissed_impact_count: live.synthesized.dismissed_impact_cases.length,
      ...(!summaryOnly && {
        cases: filteredCases,
        dismissed_impact_cases: live.synthesized.dismissed_impact_cases,
      }),
      test_hints: live.synthesized.test_hints,
      uncovered_affected_rules: live.synthesized.uncovered_affected_rules,
      unscoped_feature_risks: live.synthesized.unscoped_feature_risks,
      file_overlaps: live.synthesized.file_overlaps,
      unaudited_files: live.synthesized.unaudited_files,
      unaudited_rules: live.synthesized.unaudited_rules,
      task_staleness: live.synthesized.task_staleness,
      warnings: sortedWarnings,
    },
  };
}

/**
 * Executes `qa.mjs plan close <release-id> [...]`.
 * @param {PlanDeps} deps
 * @param {readonly string[]} args
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runClose(deps, [releaseId], ctx) {
  if (!isValidReleaseId(releaseId)) {
    return refuse({ code: "invalid_release_id", release_id: releaseId, hint: `Invalid release ID \`${releaseId}\`.` });
  }

  const baseOpt = readBaseOption(ctx, "close");
  if (!baseOpt.ok) return refuse(baseOpt.refusal);

  const sourceOverrides = readStringValuesOption(ctx, "source", "close");
  const parsedOverrides = parseSourceOverrides(sourceOverrides, ctx.project, ctx.cwd);
  if (!parsedOverrides.ok) return refuse(parsedOverrides.refusal);

  const sourceBasesRes = parseSourceBaseOptions(readStringValuesOption(ctx, "source-base", "close"));
  if (!sourceBasesRes.ok) return refuse(sourceBasesRes.refusal);

  const rawProof = ctx.options.proof;
  /** @type {string | undefined} */
  let proofPath;
  if (rawProof !== undefined) {
    if (typeof rawProof !== "string" || rawProof.trim() === "") {
      throw usageError("`--proof <file>` requires a non-empty file path.", { mode: "plan", action: "close", option: "proof" });
    }
    proofPath = rawProof.trim();
  }

  /** @type {string | null} */
  let acceptRiskReason = null;
  const rawAcceptRisk = ctx.options["accept-risk"];
  if (rawAcceptRisk !== undefined) {
    if (typeof rawAcceptRisk !== "string" || rawAcceptRisk.trim() === "") {
      return refuse({
        code: "accept_risk_reason_required",
        hint: "`--accept-risk` requires a non-empty reason explaining why open risks or unsettled tasks are accepted.",
      });
    }
    const trimmed = rawAcceptRisk.trim();
    if (hasControlOrBreak(trimmed)) {
      return refuse({
        code: "invalid_input",
        field: "accept_risk",
        hint: "`--accept-risk` reason must be a single-line string without control characters.",
      });
    }
    acceptRiskReason = trimmed;
  }

  const rawRollovers = readValuesOption(ctx, "rollover", "close");
  /** @type {Set<string>} */
  const seenRollover = new Set();
  for (const r of rawRollovers) {
    if (seenRollover.has(r)) {
      return refuse({
        code: "invalid_input",
        field: "rollover",
        task_id: r,
        hint: `Duplicate \`--rollover\` task ID \`${r}\`.`,
      });
    }
    seenRollover.add(r);
  }

  const loaded = loadOpenPlan(deps, ctx.root, releaseId);
  if (!loaded.ok) return refuse(loaded.refusal);
  const { doc, relPath } = loaded;

  const existingArchive = findArchivedPlanDir(deps, ctx.root, doc.release_id);
  if (existingArchive) {
    return refuse({
      code: "archive_exists",
      release_id: doc.release_id,
      path: existingArchive.planRel,
      hint: `Archive folder \`.qa/${existingArchive.dirRel}\` already exists.`,
    });
  }

  for (const r of rawRollovers) {
    if (!isValidTaskId(r)) {
      return refuse({ code: "invalid_task_id", task_id: r, hint: `Invalid task ID \`${r}\`.` });
    }
    if (!doc.tasks.includes(r)) {
      return refuse({
        code: "task_not_in_plan",
        task_id: r,
        release_id: doc.release_id,
        hint: `Rollover task \`${r}\` is not listed in open plan \`${doc.release_id}\`.`,
      });
    }
  }

  const shippedTasks = doc.tasks.filter((t) => !seenRollover.has(t));
  const rolledOverTasks = doc.tasks.filter((t) => seenRollover.has(t));
  if (shippedTasks.length === 0) {
    return refuse({
      code: "no_shipped_tasks",
      release_id: doc.release_id,
      hint: `No shipped tasks remain after rollovers in \`${doc.release_id}\`; cancel the plan instead with \`qa.mjs plan cancel ${doc.release_id}\`.`,
    });
  }

  const concurrent = detectConcurrentPlans(deps, ctx.root, doc.release_id, shippedTasks);
  if (concurrent.conflicts.length > 0) {
    const first = concurrent.conflicts[0];
    const allPlans = [...new Set(concurrent.conflicts.flatMap((c) => c.plans))].sort(byCodeUnit);
    return refuse({
      code: "task_referenced_by_other_plan",
      release_id: doc.release_id,
      task_id: first.task_id,
      plans: allPlans,
      conflicts: concurrent.conflicts,
      hint: `Shipped task \`${first.task_id}\` is still referenced by open plan(s): ${allPlans.join(", ")}. Detach with \`plan update --remove-task\` or \`plan cancel\` first.`,
    });
  }

  /** @type {AuditDoc[]} */
  const shippedAudits = [];
  for (const taskId of shippedTasks) {
    const auditRes = loadActiveAudit(deps, ctx.root, taskId);
    if (!auditRes.ok) return refuse(auditRes.refusal);
    shippedAudits.push(auditRes.doc);
  }

  if (acceptRiskReason === null) {
    for (const audit of shippedAudits) {
      if (hasPendingCodeAudit(audit)) {
        const pendingRepos = pendingCodeAuditRepos(audit);
        return refuse({
          code: "shipped_task_code_audit_pending",
          task_id: audit.task_id,
          code_status: audit.code_status,
          ...(pendingRepos.length > 0 && { pending_repos: pendingRepos }),
          hint: `Shipped task \`${audit.task_id}\` has pending code audit (\`code_status: ${audit.code_status}\`). Run \`/qa-audit ${audit.task_id}\`, roll it over with \`--rollover ${audit.task_id}\`, or pass \`--accept-risk <reason>\`.`,
        });
      }
      if (audit.status === "open") {
        return refuse({
          code: "shipped_task_unsettled",
          task_id: audit.task_id,
          status: audit.status,
          hint: `Shipped task \`${audit.task_id}\` has \`status: open\`. Settle it or pass \`--accept-risk <reason>\` (or \`--rollover ${audit.task_id}\`).`,
        });
      }
      if (audit.open_risks.total > 0) {
        return refuse({
          code: "shipped_task_has_open_risks",
          task_id: audit.task_id,
          open_risks: audit.open_risks,
          hint: `Shipped task \`${audit.task_id}\` has ${audit.open_risks.total} open risk(s). Resolve them or pass \`--accept-risk <reason>\`.`,
        });
      }
      const unfixedDefects = audit.findings.filter((f) => f.prefix === "W" && f.status === "resolved:defect");
      if (unfixedDefects.length > 0) {
        return refuse({
          code: "shipped_task_has_unfixed_defect",
          task_id: audit.task_id,
          findings: unfixedDefects.map((f) => f.id),
          hint: `Shipped task \`${audit.task_id}\` has unfixed defect finding(s) (${unfixedDefects.map((f) => f.id).join(", ")}). Mark \`[resolved:defect-fixed]\` or pass \`--accept-risk <reason>\`.`,
        });
      }
      const pendingSettlements = derivePendingSettlements(audit.findings, audit.verified ?? []);
      if (pendingSettlements.length > 0) {
        const pendingIds = pendingSettlements.map((p) => p.id).join(", ");
        return refuse({
          code: "shipped_task_has_pending_promotion",
          task_id: audit.task_id,
          findings: pendingSettlements.filter((p) => p.kind === "finding").map((p) => p.id),
          pending_settlements: pendingSettlements,
          hint: `Shipped task \`${audit.task_id}\` has pending Rule settlement(s) (${pendingIds}). Settle via \`audit settle\`, mark findings \`[resolved:no-rule]\` or \`V-xx\` \`[invalidated]\` via \`audit reconcile\`, or pass \`--accept-risk <reason>\`.`,
        });
      }
      if (audit.status !== "settled" && audit.status !== "clean") {
        return refuse({
          code: "shipped_task_unsettled",
          task_id: audit.task_id,
          status: audit.status,
          hint: `Shipped task \`${audit.task_id}\` status \`${audit.status}\` is not close-ready.`,
        });
      }
    }
  }

  const live = evaluateLivePlan(
    deps,
    ctx,
    doc,
    shippedAudits,
    baseOpt.value,
    proofPath,
    sourceOverrides,
    sourceBasesRes.bySlug,
    { requireGit: true },
  );
  if (!live.ok) return refuse(live.refusal);
  if (!live.headCommit) {
    return refuse({
      code: "unborn_head",
      hint: "Repository HEAD has no commits yet. Make an initial commit before closing a release.",
    });
  }

  if (proofPath !== undefined && !live.proofPinned) {
    return refuse({
      code: "proof_not_pinned",
      commit_sha: live.proofCommitSha,
      proof_rejection_reasons: live.proofRejectionReasons,
      hint: `Cannot close with \`--proof ${proofPath}\`: proof pinning failed (${live.proofRejectionReasons.join(", ")}).`,
    });
  }

  /** @type {Array<{ code: string, hint: string, [k: string]: unknown }>} */
  const warnings = [...concurrent.warnings, ...live.synthesized.warnings];
  if (live.effectiveBaseRef === null) {
    warnings.push({
      code: "base_ref_unchecked",
      hint: "No `--base <ref>` was checked on release close; `.qa/` Rule diffs were not inspected.",
    });
  }
  if (live.synthesized.unaudited_files.length > 0 || live.synthesized.unaudited_rules.length > 0) {
    warnings.push({
      code: "unaudited_changes_present",
      unaudited_files_count: live.synthesized.unaudited_files.length,
      unaudited_rules_count: live.synthesized.unaudited_rules.length,
      hint: "Unaudited code files or Rules exist since base; review `## Unaudited Changes` in the archived plan.",
    });
  }

  const codeSkippedTasks = shippedAudits.filter(hasSkippedCodeAudit).map((a) => a.task_id).sort(byCodeUnit);
  if (codeSkippedTasks.length > 0) {
    warnings.push({
      code: "code_audit_skipped",
      tasks: codeSkippedTasks,
      hint: `Code auditing was skipped or partial for shipped task(s): ${codeSkippedTasks.join(", ")}.`,
    });
  }

  const deferredQuestions = shippedAudits.flatMap((a) =>
    a.findings.filter((f) => f.prefix === "Q" && f.status === "deferred").map((f) => ({ task_id: a.task_id, id: f.id })),
  );
  if (deferredQuestions.length > 0) {
    warnings.push({
      code: "archived_deferred_questions",
      count: deferredQuestions.length,
      tasks: [...new Set(deferredQuestions.map((q) => q.task_id))].sort(byCodeUnit),
      hint: "One or more shipped audits carry `[deferred]` questions into the immutable archive.",
    });
  }
  const sortedWarnings = sortPlanWarnings(warnings);

  const scrub = makeScrubber(deps, ctx.root, live.sourceAliases);
  const scrubbedRiskReason = acceptRiskReason === null ? null : scrub(acceptRiskReason);
  const scrubbedNotes = doc.notes.map(scrub);
  const closedAt = deps.now().toISOString();
  const warningCodes = [...new Set(sortedWarnings.map((w) => w.code))].sort(byCodeUnit);
  const baseCheckStatus = live.effectiveBaseRef === null
    ? (live.checkedSourceSlugs.length > 0 ? "checked (source_only)" : "unchecked")
    : live.baseStatus.status === "base_graph_absent"
      ? "checked (base_graph_absent)"
      : "checked";

  /** @type {ArchivedPlanSections} */
  const sections = {
    counts: live.synthesized.counts,
    cases: live.synthesized.cases,
    base_check_status: baseCheckStatus,
    warnings: warningCodes,
    uncovered_affected_rules: live.synthesized.uncovered_affected_rules,
    unscoped_feature_risks: live.synthesized.unscoped_feature_risks.map((u) => ({
      task_id: scrub(u.task_id),
      feature: scrub(u.feature),
      hint: scrub(u.hint),
    })),
    file_overlaps: live.synthesized.file_overlaps.map((o) => ({
      path: scrub(o.path),
      tasks: o.tasks.map(scrub),
    })),
    unaudited_files: live.synthesized.unaudited_files.map(scrub),
    unaudited_rules: live.synthesized.unaudited_rules.map((r) => ({
      id: scrub(r.id),
      change_class: r.change_class,
      feature: scrub(r.feature),
    })),
    test_hints: live.synthesized.test_hints.map((h) => ({
      task_id: scrub(h.task_id),
      finding_id: scrub(h.finding_id),
      features: h.features.map(scrub),
      text: scrub(h.text),
    })),
    notes: scrubbedNotes,
  };

  const archiveDir = `audits/archive/${doc.release_id}`;
  const archivedPlanPath = `${archiveDir}/plan.md`;
  // Archived `plan.md` `head_sha` and `proof_commit_sha` pin the QA/automation repository
  // (`qaRepo`), whereas each archived `<release-id>/<TASK-ID>.md` `source_commits` pins SUT repo(s).
  const renderedPlan = renderArchivedPlan(
    {
      release_id: doc.release_id,
      status: "archived",
      closed_at: closedAt,
      head_sha: live.headCommit,
      base_ref: live.effectiveBaseRef === null ? null : scrub(live.effectiveBaseRef),
      base_commit: live.baseCommit,
      baseline: doc.baseline,
      shipped_tasks: shippedTasks,
      rolled_over_tasks: rolledOverTasks,
      include_cases: doc.include_cases,
      include_features: doc.include_features,
      proof_commit_sha: proofPath !== undefined ? live.proofCommitSha : null,
      risk_acceptance_reason: scrubbedRiskReason,
    },
    sections,
  );
  if (!renderedPlan.ok) return refuse(renderedPlan.refusal);

  /** @type {Array<{ path: string, content: string, absent?: boolean }>} */
  const writes = [{ path: archivedPlanPath, content: renderedPlan.text, absent: true }];
  /** @type {string[]} */
  const deletes = [relPath];

  for (const audit of shippedAudits) {
    const renderedAudit = renderAudit(scrubAuditDoc({ ...audit, status: "archived" }, scrub));
    if (!renderedAudit.ok) return refuse(renderedAudit.refusal);
    writes.push({ path: `${archiveDir}/${audit.task_id}.md`, content: renderedAudit.text, absent: true });
    deletes.push(`audits/${audit.task_id}.md`);
  }

  const writeRes = deps.fs.writeQa({ root: ctx.root, writes, deletes });
  if (!writeRes.ok) return refuse(writeRes.refusal);

  return {
    exit: 0,
    json: {
      mode: "plan",
      action: "close",
      ok: true,
      release_id: doc.release_id,
      archive_dir: archiveDir,
      plan_path: archivedPlanPath,
      baseline: doc.baseline,
      shipped_tasks: shippedTasks,
      rolled_over_tasks: rolledOverTasks,
      proof_commit_sha: proofPath !== undefined ? live.proofCommitSha : null,
      risk_acceptance_reason: scrubbedRiskReason,
      counts: live.synthesized.counts,
      written: writeRes.written,
      deleted: writeRes.deleted,
      warnings: sortedWarnings,
    },
  };
}

/**
 * Executes `qa.mjs plan view <release-id> [--base <ref>] [--proof <file>]` for open or archived plans.
 * Refuses `--base` or `--proof` on archived plans with `plan_archived`.
 * @param {PlanDeps} deps
 * @param {readonly string[]} args
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runView(deps, [releaseId], ctx) {
  if (!isValidReleaseId(releaseId)) {
    return refuse({ code: "invalid_release_id", release_id: releaseId, hint: `Invalid release ID \`${releaseId}\`.` });
  }

  const baseOpt = readBaseOption(ctx, "view");
  if (!baseOpt.ok) return refuse(baseOpt.refusal);

  const sourceOverrides = readStringValuesOption(ctx, "source", "view");
  const parsedOverrides = parseSourceOverrides(sourceOverrides, ctx.project, ctx.cwd);
  if (!parsedOverrides.ok) return refuse(parsedOverrides.refusal);

  const rawSourceBases = readStringValuesOption(ctx, "source-base", "view");
  const sourceBasesRes = parseSourceBaseOptions(rawSourceBases);
  if (!sourceBasesRes.ok) return refuse(sourceBasesRes.refusal);

  const rawProof = ctx.options.proof;
  /** @type {string | undefined} */
  let proofPath;
  if (rawProof !== undefined) {
    if (typeof rawProof !== "string" || rawProof.trim() === "") {
      throw usageError("`--proof <file>` requires a non-empty file path.", { mode: "plan", action: "view", option: "proof" });
    }
    proofPath = rawProof.trim();
  }

  const openRel = `plans/${releaseId}.md`;
  const openAbs = join(ctx.root, "plans", `${releaseId}.md`);
  const foundOpen = findOpenPlanFile(deps, ctx.root, releaseId);
  if (foundOpen !== `${releaseId}.md` || !deps.fs.exists(openAbs)) {
    const archived = findArchivedPlanDir(deps, ctx.root, releaseId);
    if (!archived || !archived.hasPlanFile) {
      return refuse({
        code: "plan_not_found",
        release_id: releaseId,
        path: openRel,
        hint: `No active or archived plan found for \`${releaseId}\`.`,
      });
    }

    if (baseOpt.value !== undefined || proofPath !== undefined || rawSourceBases.length > 0) {
      return refuse({
        code: "plan_archived",
        release_id: archived.releaseId,
        path: archived.planRel,
        hint: `Release \`${archived.releaseId}\` is archived and immutable; omit \`--base\`, \`--source-base\`, and \`--proof\` when viewing an archived plan.`,
      });
    }

    /** @type {string} */
    let text;
    try {
      text = deps.fs.readFile(archived.planAbs, "utf8");
    } catch {
      return refuse({
        code: "plan_not_found",
        release_id: archived.releaseId,
        path: archived.planRel,
        hint: `Cannot read \`.qa/${archived.planRel}\`.`,
      });
    }

    const parsed = parsePlan(text, { expectedStatus: "archived" });
    if (!parsed.ok || parsed.doc.status !== "archived") {
      return refuse(
        parsed.ok
          ? { code: "plan_invalid_frontmatter", path: archived.planRel, hint: "Expected archived plan." }
          : { ...parsed.refusal, path: archived.planRel },
      );
    }
    if (parsed.doc.release_id !== archived.releaseId) {
      return refuse({
        code: "plan_invalid_frontmatter",
        field: "release_id",
        expected: archived.releaseId,
        actual: parsed.doc.release_id,
        path: archived.planRel,
        hint: `Archived plan \`release_id\` (\`${parsed.doc.release_id}\`) does not match \`${archived.releaseId}\`.`,
      });
    }

    const sourceAliases = localSourcePathAliases(ctx.project, sourceOverrides, ctx.cwd, ctx.root);
    const scrub = makeScrubber(deps, ctx.root, sourceAliases);
    const { headSha, qaDirty } = readProvenanceMeta(deps, ctx.root);
    const scrubbedDoc = scrubArchivedPlanDoc(deps, ctx.root, { ...parsed.doc, path: archived.planRel }, sourceAliases);
    /** @type {ViewMeta} */
    const meta = {
      generatedAt: deps.now().toISOString(),
      headSha: scrub(headSha),
      qaDirty,
      qaRoot: scrub(ctx.root),
      archived: true,
      releaseId: scrub(archived.releaseId),
      refreshCommand: scrub(`node plugin/scripts/qa.mjs plan view ${archived.releaseId}`),
    };

    const html = renderArchivedPlanHtml(scrubbedDoc, meta);
    const snapRes = (deps.snapshot ?? writeHtmlSnapshot)({
      qaRoot: ctx.root,
      page: "plan",
      key: archived.releaseId,
      scopeKey: archived.releaseId,
      html,
      ...(ctx.env !== undefined && { env: ctx.env }),
    });
    if (!snapRes.ok) return refuse(snapRes.refusal);

    return {
      exit: 0,
      json: {
        mode: "plan",
        action: "view",
        ok: true,
        release_id: archived.releaseId,
        archived: true,
        path: archived.planRel,
        snapshot_path: snapRes.path,
        warnings: [],
      },
    };
  }

  const loaded = loadOpenPlan(deps, ctx.root, releaseId);
  if (!loaded.ok) return refuse(loaded.refusal);
  const { doc, relPath } = loaded;

  /** @type {AuditDoc[]} */
  const audits = [];
  for (const taskId of doc.tasks) {
    const auditRes = loadActiveAudit(deps, ctx.root, taskId);
    if (!auditRes.ok) return refuse(auditRes.refusal);
    audits.push(auditRes.doc);
  }

  const live = evaluateLivePlan(
    deps,
    ctx,
    doc,
    audits,
    baseOpt.value,
    proofPath,
    sourceOverrides,
    sourceBasesRes.bySlug,
  );
  if (!live.ok) return refuse(live.refusal);

  const scrub = makeScrubber(deps, ctx.root, live.sourceAliases);
  const { headSha, qaDirty } = readProvenanceMeta(deps, ctx.root);

  const warnings = [...live.synthesized.warnings];
  if (doc.warnings?.includes("legacy_baseline_defaulted_none")) {
    warnings.push({
      code: "legacy_baseline_defaulted_none",
      hint: legacyBaselineHint(doc.release_id),
    });
  }
  const sortedWarnings = sortPlanWarnings(warnings);

  /** @type {PlanViewModel} */
  const rawModel = {
    release_id: doc.release_id,
    status: "open",
    base_ref: live.effectiveBaseRef,
    baseline: doc.baseline,
    tasks: doc.tasks,
    include_cases: doc.include_cases,
    include_features: doc.include_features,
    notes: doc.notes,
    proof_pinned: live.proofPinned,
    proof_commit_sha: live.proofCommitSha,
    proof_rejection_reasons: live.proofRejectionReasons,
    counts: live.synthesized.counts,
    cases: live.synthesized.cases.map((c) => {
      const node = lookup(live.targetGraph, c.id);
      return {
        ...c,
        ...(node?.kind === "case" && node.title && { title: node.title }),
      };
    }),
    test_hints: live.synthesized.test_hints,
    audit_findings: collectPlanAuditFindings(audits),
    uncovered_affected_rules: live.synthesized.uncovered_affected_rules.map((id) => {
      const node = lookup(live.targetGraph, id);
      return node?.kind === "rule" ? { id, feature: node.feature, title: node.title } : id;
    }),
    unscoped_feature_risks: live.synthesized.unscoped_feature_risks,
    file_overlaps: live.synthesized.file_overlaps,
    unaudited_files: live.synthesized.unaudited_files,
    unaudited_rules: live.synthesized.unaudited_rules.map((r) => {
      const node = lookup(live.analysisGraph, r.id);
      return {
        ...r,
        ...(node?.kind === "rule" && node.title && { title: node.title }),
      };
    }),
    task_staleness: live.synthesized.task_staleness,
    dismissed_impact_cases: live.synthesized.dismissed_impact_cases,
    warnings: sortedWarnings,
  };

  const scrubbedModel = scrubPlanModel(deps, ctx.root, rawModel, live.sourceAliases);
  /** @type {ViewMeta} */
  const meta = {
    generatedAt: deps.now().toISOString(),
    headSha: scrub(headSha),
    qaDirty,
    qaRoot: scrub(ctx.root),
    archived: false,
    releaseId: null,
    refreshCommand: scrub(`node plugin/scripts/qa.mjs plan view ${doc.release_id}`),
  };

  const html = renderPlanHtml(scrubbedModel, meta);
  const snapRes = (deps.snapshot ?? writeHtmlSnapshot)({
    qaRoot: ctx.root,
    page: "plan",
    key: doc.release_id,
    scopeKey: "active",
    html,
    ...(ctx.env !== undefined && { env: ctx.env }),
  });
  if (!snapRes.ok) return refuse(snapRes.refusal);

  return {
    exit: 0,
    json: {
      mode: "plan",
      action: "view",
      ok: true,
      release_id: doc.release_id,
      archived: false,
      path: relPath,
      snapshot_path: snapRes.path,
      warnings: sortedWarnings,
    },
  };
}

/**
 * The `plan` mode for `qa.mjs` (`create`, `update`, `list`, `cancel`, `cases`, `close`, `view`).
 * @param {PlanDeps} [deps]
 * @returns {V2Mode}
 */
export function planMode(deps = PLAN_DEFAULT_DEPS) {
  return {
    usage: "plan <create <release-id> [--task <id>]... [--base <ref>] [--baseline <all|automated|impacted|none>] [--include-case <tc_8>]... [--include-feature <slug>]... [--input <file>] | update <release-id> [--add-task <id>]... [--remove-task <id>]... [--base <ref>] [--clear-base] [--baseline <all|automated|impacted|none>] [--include-case <tc_8>]... [--remove-case <tc_8>]... [--include-feature <slug>]... [--remove-feature <slug>]... [--input <file>] | list [--archived] | cancel <release-id> | cases <release-id> [--base <ref>] [--source <slug>=<path>]... [--source-base <slug>=<ref>]... [--proof <file>] [--risk <high|medium|baseline>]... [--priority <P0|P1|P2|P3|unclassified>]... [--disposition <manual_required|automated_conditional|verified_skip>]... [--feature <slug>]... [--summary-only] | close <release-id> [--rollover <task-id>]... [--base <ref>] [--source <slug>=<path>]... [--source-base <slug>=<ref>]... [--proof <file>] [--accept-risk <reason>] | view <release-id> [--base <ref>] [--source <slug>=<path>]... [--source-base <slug>=<ref>]... [--proof <file>]>",
    actions: {
      create: {
        usage: "plan create <release-id> [--task <id>]... [--base <ref>] [--baseline <all|automated|impacted|none>] [--include-case <tc_8>]... [--include-feature <slug>]... [--input <file>]",
        options: {
          task: "values",
          base: "value",
          baseline: "value",
          "include-case": "values",
          "include-feature": "values",
          input: "value",
        },
        positionals: { min: 1, max: 1 },
        run: (args, ctx) => runCreate(deps, args, ctx),
      },
      update: {
        usage: "plan update <release-id> [--add-task <id>]... [--remove-task <id>]... [--base <ref>] [--clear-base] [--baseline <all|automated|impacted|none>] [--include-case <tc_8>]... [--remove-case <tc_8>]... [--include-feature <slug>]... [--remove-feature <slug>]... [--input <file>]",
        options: {
          "add-task": "values",
          "remove-task": "values",
          base: "value",
          "clear-base": "flag",
          baseline: "value",
          "include-case": "values",
          "remove-case": "values",
          "include-feature": "values",
          "remove-feature": "values",
          input: "value",
        },
        positionals: { min: 1, max: 1 },
        run: (args, ctx) => runUpdate(deps, args, ctx),
      },
      list: {
        usage: "plan list [--archived]",
        options: { archived: "flag" },
        positionals: { min: 0, max: 0 },
        run: (_args, ctx) => runList(deps, ctx),
      },
      cancel: {
        usage: "plan cancel <release-id>",
        options: {},
        positionals: { min: 1, max: 1 },
        run: (args, ctx) => runCancel(deps, args, ctx),
      },
      cases: {
        usage: "plan cases <release-id> [--base <ref>] [--source <slug>=<path>]... [--source-base <slug>=<ref>]... [--proof <file>] [--risk <high|medium|baseline>]... [--priority <P0|P1|P2|P3|unclassified>]... [--disposition <manual_required|automated_conditional|verified_skip>]... [--feature <slug>]... [--summary-only]",
        options: {
          base: "value",
          source: "values",
          "source-base": "values",
          proof: "value",
          risk: "values",
          priority: "values",
          disposition: "values",
          feature: "values",
          "summary-only": "flag",
        },
        positionals: { min: 1, max: 1 },
        run: (args, ctx) => runCases(deps, args, ctx),
      },
      close: {
        usage: "plan close <release-id> [--rollover <task-id>]... [--base <ref>] [--source <slug>=<path>]... [--source-base <slug>=<ref>]... [--proof <file>] [--accept-risk <reason>]",
        options: {
          rollover: "values",
          base: "value",
          source: "values",
          "source-base": "values",
          proof: "value",
          "accept-risk": "value",
        },
        positionals: { min: 1, max: 1 },
        run: (args, ctx) => runClose(deps, args, ctx),
      },
      view: {
        usage: "plan view <release-id> [--base <ref>] [--source <slug>=<path>]... [--source-base <slug>=<ref>]... [--proof <file>]",
        options: {
          base: "value",
          source: "values",
          "source-base": "values",
          proof: "value",
        },
        positionals: { min: 1, max: 1 },
        run: (args, ctx) => runView(deps, args, ctx),
      },
    },
  };
}
