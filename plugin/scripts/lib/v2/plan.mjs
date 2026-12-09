// @ts-check
// Single-writer `plan` mode engine for `qa.mjs` (Wave 3b): implements `create`, `update`,
// `list`, `cancel`, `cases`, `close`, and `view` over `.qa/plans/<release-id>.md`,
// `.qa/audits/<TASK-ID>.md`, `.qa/audits/archive/<release-id>/`, and `.qa/features/<feature>/*.md`.
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { scrubText } from "../credentials.mjs";
import { LINE_BREAK } from "../dialect.mjs";
import { repositoryOf, resolveCommit, resolveCommits, runGit, runGitBuffer } from "../git.mjs";
import { readQaAtResult, resolveRef } from "../git-tree-raw.mjs";
import { loadKnownSecrets } from "../header-credential.mjs";
import { isContained } from "../paths.mjs";
import { isUsageError, usageError } from "./args.mjs";
import { loadActiveAuditDoc } from "./audit.mjs";
import { normalizeTouchedCodePath, renderAudit, scrubAuditDoc } from "./audit-parse.mjs";
import { derivePendingSettlements, isValidTaskId } from "./audit-schema.mjs";
import { buildGraph as buildProofGraph, byCodeUnit, lookup, union } from "./graph.mjs";
import { classifyFeatureStatus, loadWorkingGraph, scanRefFeatureFiles, scanWorkingFeatureFiles } from "./graph-index.mjs";
import { writeHtmlSnapshot } from "./html-snapshot.mjs";
import { hasCaseInsensitiveMatch } from "./id-rules.mjs";
import { checkComplete, loadRefGraph } from "./impact.mjs";
import { CASE_ID } from "./keys.mjs";
import { normalizeText, parseFile } from "./parse.mjs";
import { collectPlanAuditFindings, sortPlanWarnings, synthesizePlan } from "./plan-engine.mjs";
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
import { extractRawCaseBlocks, verifyPlanProof } from "./proof-verify.mjs";
import { fileKind, inGraph, toPosix } from "./schema.mjs";
import { readProject } from "./schema-guard.mjs";
import { makeScrubber, readProvenanceMeta } from "./show.mjs";
import { renderArchivedPlanHtml, renderPlanHtml } from "./view-html.mjs";
import { writeQaV2 } from "./write-qa.mjs";

export { PLAN_REFUSAL_CODES };

/** @import { KnownSecretInput } from "../credentials.mjs" */
/** @import { AuditDoc } from "./audit-parse.mjs" */
/** @import { Graph } from "./graph.mjs" */
/** @import { V2Context, V2Mode, V2Result } from "./modes.mjs" */
/** @import { BaseGraphStatus, CaseProofVerdict, SynthesizedPlan, TaskStalenessEntry } from "./plan-engine.mjs" */
/** @import { ArchivedPlanSections } from "./plan-parse.mjs" */
/** @import { ArchivedPlanDoc, BaselineMode, Disposition, OpenPlanDoc, PlanRefusal, PriorityFilterValue, ProofPayload, RiskTier } from "./plan-schema.mjs" */
/** @import { RawCaseBlock } from "./proof-verify.mjs" */
/** @import { ArchivedPlanViewDoc, PlanViewModel, ViewMeta } from "./view-html.mjs" */

/**
 * File-system and transactional writer dependencies for `planMode`.
 * @typedef {{
 *   exists: (path: string) => boolean,
 *   readFile: (path: string, encoding: "utf8") => string,
 *   readdir: (path: string, options: { withFileTypes: true }) => Array<{ name: string, isFile(): boolean, isDirectory(): boolean }>,
 *   writeQa: (input: { root: string, writes: readonly { path: string, content: string, absent?: boolean }[], deletes?: readonly string[] }) => { ok: true, written: string[], deleted: string[] } | { ok: false, refusal: PlanRefusal },
 * }} PlanFsDeps
 */

/**
 * Git metadata and subprocess dependencies for `planMode`.
 * @typedef {{
 *   repositoryOf: (dir: string) => { top: string, prefix: string } | null,
 *   resolveCommit: (repoDir: string, ref: string) => string | null,
 *   resolveCommits: (dir: string, ids: readonly string[]) => { ok: boolean | null, resolved: Map<string, string | null> },
 *   resolveRef: (dir: string | undefined, ref: unknown) => string | null,
 *   readQaAtResult: (repo: { top: string, prefix: string } | null, commit: string | null | undefined) => { ok: true, files: Map<string, string>, symlinks?: Set<string> } | { ok: false, error: string },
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
 * }} PlanDeps
 */

/**
 * Result of `collectUnauditedBaseDiff`.
 * @typedef {{ ok: true, baseCommit: string, unauditedFiles: string[] } | { ok: false, refusal: PlanRefusal }} UnauditedBaseDiffResult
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
    writeQa: writeQaV2,
  },
  git: {
    repositoryOf,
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
 * Computes git-repo-relative `.qa/` path (without trailing slash) and git pathspec exclusion args.
 * @param {{ top: string, prefix: string }} repo
 * @returns {{ relQa: string, excludeArgs: string[], qaIsRepoRoot: boolean }}
 */
function qaExcludeArgs(repo) {
  const relQa = repo.prefix.replace(/\\/g, "/").replace(/\/+$/, "");
  const qaIsRepoRoot = relQa === "" || relQa === ".";
  const excludeArgs = qaIsRepoRoot ? ["--", "."] : ["--", ".", `:(exclude)${relQa}`];
  return { relQa, excludeArgs, qaIsRepoRoot };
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
 * Scrubs all string fields inside a `PlanViewModel` (via `loadKnownSecrets` + `scrubText`)
 * before rendering HTML with `view-html.mjs`.
 * @param {PlanDeps} deps
 * @param {string} root
 * @param {PlanViewModel} model
 * @returns {PlanViewModel}
 */
export function scrubPlanModel(deps, root, model) {
  const scrub = makeScrubber(deps, root);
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
 * @returns {ArchivedPlanViewDoc}
 */
function scrubArchivedPlanDoc(deps, root, doc) {
  const scrub = makeScrubber(deps, root);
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
 * Verifies git repository context and non-unborn `HEAD`.
 * @param {PlanDeps} deps
 * @param {string} root
 * @returns {{ ok: true, repo: { top: string, prefix: string }, headCommit: string } | { ok: false, refusal: PlanRefusal }}
 */
function requireGitHead(deps, root) {
  const repo = deps.git.repositoryOf(root);
  if (!repo) {
    return {
      ok: false,
      refusal: {
        code: "not_a_git_repo",
        hint: "Plan analysis requires a git repository. Run inside a git checkout.",
      },
    };
  }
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
 * Collects non-`.qa/` files changed since `merge-base(<baseRef>, <headCommit>)` plus working-tree
 * tracked diffs and untracked non-ignored files, subtracting all included audits' `code_touched`.
 * Maps `merge-base` exit 1 (shallow clone or unrelated histories) to `base_ref_unavailable`.
 * @param {PlanDeps} deps
 * @param {{ top: string, prefix: string }} repo
 * @param {string} headCommit
 * @param {string} baseRef
 * @param {readonly AuditDoc[]} audits
 * @returns {UnauditedBaseDiffResult}
 */
export function collectUnauditedBaseDiff(deps, repo, headCommit, baseRef, audits) {
  const baseCommit = deps.git.resolveCommit(repo.top, baseRef);
  if (!baseCommit) {
    return {
      ok: false,
      refusal: {
        code: "base_ref_unavailable",
        ref: baseRef,
        hint: `\`${baseRef}\` does not name a commit here. Check the ref name, or fetch it (\`git fetch origin <ref>\`). ${SHALLOW_HINT}`,
      },
    };
  }

  const mb = deps.git.runGit(repo.top, ["merge-base", baseCommit, headCommit]);
  if (mb.status !== 0 || !mb.stdout.trim()) {
    return {
      ok: false,
      refusal: {
        code: "base_ref_unavailable",
        ref: baseRef,
        hint: `Cannot find merge-base between \`${baseRef}\` and \`HEAD\` (unrelated histories or shallow clone). ${SHALLOW_HINT}`,
      },
    };
  }
  const mergeBase = mb.stdout.trim();

  const { excludeArgs, qaIsRepoRoot } = qaExcludeArgs(repo);
  if (qaIsRepoRoot) {
    return { ok: true, baseCommit, unauditedFiles: [] };
  }

  const committedDiff = deps.git.runGitBuffer(repo.top, [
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
        ref: baseRef,
        hint: `Failed to diff \`${baseRef}\`..HEAD: ${committedDiff.stderr.toString("utf8").trim() || "git diff failed"}.`,
      },
    };
  }

  const worktreeDiff = deps.git.runGitBuffer(repo.top, [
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
        ref: baseRef,
        hint: `Failed to diff HEAD..working-tree: ${worktreeDiff.stderr.toString("utf8").trim() || "git diff failed"}.`,
      },
    };
  }

  const untracked = deps.git.runGitBuffer(repo.top, [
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
        ref: baseRef,
        hint: `Failed to list untracked files: ${untracked.stderr.toString("utf8").trim() || "git ls-files failed"}.`,
      },
    };
  }

  const auditedPaths = new Set(
    audits.flatMap((a) => a.code_touched.map(normalizeTouchedCodePath)).filter(Boolean),
  );
  /** @type {Set<string>} */
  const changed = new Set([
    ...parseNullPaths(committedDiff.stdout),
    ...parseNullPaths(worktreeDiff.stdout),
    ...parseNullPaths(untracked.stdout),
  ]);

  const unauditedFiles = [...changed].filter((p) => !auditedPaths.has(p)).sort(byCodeUnit);
  return { ok: true, baseCommit, unauditedFiles };
}

/**
 * Computes batched per-task code staleness grouped by unique `head_sha` (at most one
 * `merge-base --is-ancestor` and one `git diff --name-only --no-renames -z` per unique ancestor SHA).
 * Emits `head_missing`, `head_commit_missing`, `head_not_ancestor`, `no_code_touched`,
 * `code_changed_since_head`, or `fresh`.
 * @param {PlanDeps} deps
 * @param {{ top: string, prefix: string }} repo
 * @param {string} currentHeadCommit
 * @param {readonly AuditDoc[]} audits
 * @returns {TaskStalenessEntry[]}
 */
export function computeBatchedStaleness(deps, repo, currentHeadCommit, audits) {
  if (audits.length === 0) return [];

  const uniqueRawShas = [...new Set(
    audits.map((a) => a.head_sha).filter(/** @returns {s is string} */ (s) => typeof s === "string" && s.length > 0),
  )];
  const normalizedQueryShas = [...new Set(uniqueRawShas.map((s) => s.toLowerCase()))];
  const resolvedResult = normalizedQueryShas.length > 0
    ? deps.git.resolveCommits(repo.top, normalizedQueryShas)
    : { ok: null, resolved: new Map() };

  /** @type {Map<string, string | null>} */
  const resolvedByRawSha = new Map();
  for (const rawSha of uniqueRawShas) {
    const resolved = resolvedResult.resolved.get(rawSha.toLowerCase()) ?? null;
    resolvedByRawSha.set(rawSha, resolved);
  }

  const { excludeArgs, qaIsRepoRoot } = qaExcludeArgs(repo);
  /** @type {Map<string, boolean>} */
  const ancestorByResolvedSha = new Map();
  /** @type {Map<string, Set<string>>} */
  const diffByResolvedSha = new Map();

  for (const audit of audits) {
    if (audit.head_sha === null) continue;
    const resolvedSha = resolvedByRawSha.get(audit.head_sha) ?? null;
    if (!resolvedSha) continue;

    let isAncestor = ancestorByResolvedSha.get(resolvedSha);
    if (isAncestor === undefined) {
      if (resolvedSha === currentHeadCommit) {
        isAncestor = true;
      } else {
        const mb = deps.git.runGit(repo.top, ["merge-base", "--is-ancestor", resolvedSha, currentHeadCommit]);
        isAncestor = mb.status === 0;
      }
      ancestorByResolvedSha.set(resolvedSha, isAncestor);
    }

    if (isAncestor && audit.code_touched.length > 0 && !diffByResolvedSha.has(resolvedSha)) {
      if (qaIsRepoRoot) {
        diffByResolvedSha.set(resolvedSha, new Set());
      } else {
        const diffRes = deps.git.runGitBuffer(repo.top, [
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

  /** @type {TaskStalenessEntry[]} */
  const entries = [];
  for (const audit of [...audits].sort((a, b) => byCodeUnit(a.task_id, b.task_id))) {
    if (audit.head_sha === null) {
      entries.push({ task_id: audit.task_id, status: "head_missing", drifted_files: [] });
      continue;
    }
    const resolvedSha = resolvedByRawSha.get(audit.head_sha) ?? null;
    if (!resolvedSha) {
      entries.push({ task_id: audit.task_id, status: "head_commit_missing", drifted_files: [] });
      continue;
    }
    if (!ancestorByResolvedSha.get(resolvedSha)) {
      entries.push({ task_id: audit.task_id, status: "head_not_ancestor", drifted_files: [] });
      continue;
    }
    const normalizedTouched = [...new Set(audit.code_touched.map(normalizeTouchedCodePath).filter(Boolean))];
    if (normalizedTouched.length === 0) {
      entries.push({ task_id: audit.task_id, status: "no_code_touched", drifted_files: [] });
      continue;
    }
    const changedSet = diffByResolvedSha.get(resolvedSha) ?? new Set();
    const drifted = normalizedTouched.filter((p) => changedSet.has(p)).sort(byCodeUnit);
    if (drifted.length > 0) {
      entries.push({ task_id: audit.task_id, status: "code_changed_since_head", drifted_files: drifted });
    } else {
      entries.push({ task_id: audit.task_id, status: "fresh", drifted_files: [] });
    }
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
 * Reads, validates, and pins `--proof <file>` (Step 1 of §6): checks full commit availability,
 * `.qa/` v2 completeness at `proof.commit_sha`, and a clean non-`.qa/` working tree (excluding an
 * exact resolved repo-local `--proof` path ONLY when untracked).
 * @param {PlanDeps} deps
 * @param {V2Context} ctx
 * @param {{ top: string, prefix: string }} repo
 * @param {string | undefined} proofPath
 * @returns {{ ok: true, context: ProofContextResult } | { ok: false, refusal: PlanRefusal }}
 */
export function loadProofContext(deps, ctx, repo, proofPath) {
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

  const { excludeArgs, qaIsRepoRoot } = qaExcludeArgs(repo);
  if (!qaIsRepoRoot) {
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
      const fragments = [...readAt.files]
        .filter(([relPath]) => inGraph(relPath))
        .map(([relPath, text]) => parseFile(relPath, text));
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
const PRE_CUTOVER_BASE_CAUSES = ["qa_missing", "schema_v1_unsupported", "schema_upgrade_required"];

/**
 * Computes full live synthesis (graph completeness, `--base` union + unaudited files,
 * batched staleness, optional `--proof` verification, and `synthesizePlan`).
 * @param {PlanDeps} deps
 * @param {V2Context} ctx
 * @param {OpenPlanDoc} planDoc
 * @param {readonly AuditDoc[]} audits
 * @param {string | undefined} explicitBase
 * @param {string | undefined} proofPath
 * @returns {{
 *   ok: true,
 *   repo: { top: string, prefix: string },
 *   headCommit: string,
 *   effectiveBaseRef: string | null,
 *   baseCommit: string | null,
 *   baseStatus: BaseGraphStatus,
 *   targetGraph: Graph,
 *   analysisGraph: Graph,
 *   synthesized: SynthesizedPlan,
 *   proofPinned: boolean,
 *   proofCommitSha: string | null,
 *   proofRejectionReasons: string[],
 * } | { ok: false, refusal: PlanRefusal }}
 */
function evaluateLivePlan(deps, ctx, planDoc, audits, explicitBase, proofPath) {
  const working = loadWorkingGraph(ctx.root, deps.fs);
  if ("refusal" in working) return { ok: false, refusal: working.refusal };
  const incomplete = checkComplete("target", working);
  if (incomplete) return { ok: false, refusal: incomplete };

  const gitCheck = requireGitHead(deps, ctx.root);
  if (!gitCheck.ok) return gitCheck;
  const { repo, headCommit } = gitCheck;

  const effectiveBaseRef = explicitBase ?? planDoc.base_ref;
  /** @type {Graph | null} */
  let baseGraph = null;
  /** @type {BaseGraphStatus} */
  let baseStatus = { status: "none" };
  /** @type {string | null} */
  let baseCommit = null;
  /** @type {string[]} */
  let unauditedFiles = [];

  if (effectiveBaseRef !== null) {
    const diffRes = collectUnauditedBaseDiff(deps, repo, headCommit, effectiveBaseRef, audits);
    if (!diffRes.ok) return diffRes;
    baseCommit = diffRes.baseCommit;
    unauditedFiles = diffRes.unauditedFiles;

    const baseSide = loadRefGraph(repo, effectiveBaseRef, "base", {
      resolveRef: deps.git.resolveRef,
      readQaAtResult: deps.git.readQaAtResult,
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

  const staleness = computeBatchedStaleness(deps, repo, headCommit, audits);
  const proofRes = loadProofContext(deps, ctx, repo, proofPath);
  if (!proofRes.ok) return proofRes;
  const proofCtx = proofRes.context;

  const effectiveBaseline = planDoc.baseline ?? "none";

  /** @type {Map<string, CaseProofVerdict> | null} */
  let proofVerdicts = null;
  if (proofCtx.hasProof) {
    const pre = synthesizePlan({
      targetGraph: working.graph,
      baseGraph,
      baseStatus,
      audits,
      baselineMode: effectiveBaseline,
      includeCases: planDoc.include_cases,
      includeFeatures: planDoc.include_features,
      unauditedFiles,
      staleness,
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
    });
  }

  const synthesized = synthesizePlan({
    targetGraph: working.graph,
    baseGraph,
    baseStatus,
    audits,
    baselineMode: effectiveBaseline,
    includeCases: planDoc.include_cases,
    includeFeatures: planDoc.include_features,
    unauditedFiles,
    staleness,
    proofVerdicts,
  });

  const analysisGraph = baseGraph ? union(baseGraph, working.graph) : working.graph;

  return {
    ok: true,
    repo,
    headCommit,
    effectiveBaseRef,
    baseCommit,
    baseStatus,
    targetGraph: working.graph,
    analysisGraph,
    synthesized,
    proofPinned: proofCtx.hasProof && proofCtx.proofPinClean,
    proofCommitSha: proofCtx.proof?.commit_sha ?? null,
    proofRejectionReasons: proofCtx.hasProof ? proofCtx.proofPinReasons : [],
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

  const scrub = makeScrubber(deps, ctx.root);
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

  const scrub = makeScrubber(deps, ctx.root);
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

  const live = evaluateLivePlan(deps, ctx, doc, audits, baseOpt.value, proofPath);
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
      ...(!summaryOnly && { cases: filteredCases }),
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

  const live = evaluateLivePlan(deps, ctx, doc, shippedAudits, baseOpt.value, proofPath);
  if (!live.ok) return refuse(live.refusal);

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
      hint: "No `--base <ref>` was checked on release close; unaudited files and Rules were not inspected.",
    });
  } else if (live.synthesized.unaudited_files.length > 0 || live.synthesized.unaudited_rules.length > 0) {
    warnings.push({
      code: "unaudited_changes_present",
      unaudited_files_count: live.synthesized.unaudited_files.length,
      unaudited_rules_count: live.synthesized.unaudited_rules.length,
      hint: "Unaudited code files or Rules exist since `--base`; review `## Unaudited Changes` in the archived plan.",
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
  warnings.sort((a, b) => byCodeUnit(a.code, b.code));

  const scrub = makeScrubber(deps, ctx.root);
  const scrubbedRiskReason = acceptRiskReason === null ? null : scrub(acceptRiskReason);
  const scrubbedNotes = doc.notes.map(scrub);
  const closedAt = deps.now().toISOString();
  const warningCodes = [...new Set(warnings.map((w) => w.code))].sort(byCodeUnit);
  const baseCheckStatus = live.effectiveBaseRef === null
    ? "unchecked"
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
      warnings,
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

    if (baseOpt.value !== undefined || proofPath !== undefined) {
      return refuse({
        code: "plan_archived",
        release_id: archived.releaseId,
        path: archived.planRel,
        hint: `Release \`${archived.releaseId}\` is archived and immutable; omit \`--base\` and \`--proof\` when viewing an archived plan.`,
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

    const scrub = makeScrubber(deps, ctx.root);
    const { headSha, qaDirty } = readProvenanceMeta(deps, ctx.root);
    const scrubbedDoc = scrubArchivedPlanDoc(deps, ctx.root, { ...parsed.doc, path: archived.planRel });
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

  const live = evaluateLivePlan(deps, ctx, doc, audits, baseOpt.value, proofPath);
  if (!live.ok) return refuse(live.refusal);

  const scrub = makeScrubber(deps, ctx.root);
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
    warnings: sortedWarnings,
  };

  const scrubbedModel = scrubPlanModel(deps, ctx.root, rawModel);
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
    usage: "plan <create <release-id> [--task <id>]... [--base <ref>] [--baseline <all|automated|impacted|none>] [--include-case <tc_8>]... [--include-feature <slug>]... [--input <file>] | update <release-id> [--add-task <id>]... [--remove-task <id>]... [--base <ref>] [--clear-base] [--baseline <all|automated|impacted|none>] [--include-case <tc_8>]... [--remove-case <tc_8>]... [--include-feature <slug>]... [--remove-feature <slug>]... [--input <file>] | list [--archived] | cancel <release-id> | cases <release-id> [--base <ref>] [--proof <file>] [--risk <high|medium|baseline>]... [--priority <P0|P1|P2|P3|unclassified>]... [--disposition <manual_required|automated_conditional|verified_skip>]... [--feature <slug>]... [--summary-only] | close <release-id> [--rollover <task-id>]... [--base <ref>] [--proof <file>] [--accept-risk <reason>] | view <release-id> [--base <ref>] [--proof <file>]>",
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
        usage: "plan cases <release-id> [--base <ref>] [--proof <file>] [--risk <high|medium|baseline>]... [--priority <P0|P1|P2|P3|unclassified>]... [--disposition <manual_required|automated_conditional|verified_skip>]... [--feature <slug>]... [--summary-only]",
        options: {
          base: "value",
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
        usage: "plan close <release-id> [--rollover <task-id>]... [--base <ref>] [--proof <file>] [--accept-risk <reason>]",
        options: {
          rollover: "values",
          base: "value",
          proof: "value",
          "accept-risk": "value",
        },
        positionals: { min: 1, max: 1 },
        run: (args, ctx) => runClose(deps, args, ctx),
      },
      view: {
        usage: "plan view <release-id> [--base <ref>] [--proof <file>]",
        options: {
          base: "value",
          proof: "value",
        },
        positionals: { min: 1, max: 1 },
        run: (args, ctx) => runView(deps, args, ctx),
      },
    },
  };
}
