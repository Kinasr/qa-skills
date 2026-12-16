// @ts-check
// Plan-driven execution `execute` mode engine for `qa.mjs` (Wave 4 PR 3):
// implements `plan`, `next`, `record`, `ingest`, and `proof` using `plan.mjs` synthesis,
// `role-resolve.mjs` 3-tier Role resolution, `../execute-state.mjs` per-Access-note locking,
// leaf `code-index.mjs` + `stack.mjs` + `runners/index.mjs` + `test-runner.mjs` automation
// execution, scrubbed `W-xx [resolved:test-hint]` brief injection, write-once `.qa/executions/`
// persistence via `writeQaV2`, and deterministic `proof-merge.mjs` proof export. Per ADR-0085,
// `ExecutionDoc.commit_sha` and execution proof `commit_sha` pin the QA/automation repository
// (`repositoryOf(ctx.root)` holding `.qa/` + test automation suite), not SUT source checkouts.
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { cliLoginUser, isHeaderOnly, isNoLogin } from "../access-note.mjs";
import { readAccessNotes, readAccessSet } from "../access-read.mjs";
import { buildCodeIndex, keyPatterns } from "../code-index.mjs";
import { aliasOrigins, scrubText, stripAnsi, stripUrlQueries } from "../credentials.mjs";
import { isMap, parseYaml } from "../dialect.mjs";
import { inFlight, launch, settle } from "../dispatch.mjs";
import { isExecuteStateError, loadState, newRunState, saveState } from "../execute-state.mjs";
import { closeBrowserSession, executionDir, loginUrlOf, readGuard, slugOf, withTrimmedSecrets, writeGuard } from "../execution-guard.mjs";
import { inspectRepository, inspectRepoWithFallback, repositoryOf, resolveCommit, runGitBuffer, scrubGitStderr } from "../git.mjs";
import { loadKnownSecrets } from "../header-credential.mjs";
import { splitFile } from "../markdown.mjs";
import { resolveRealPath, resolvesInside } from "../paths.mjs";
import { MIN_PLAYWRIGHT_CLI, UPGRADE_PLAYWRIGHT_CLI, playwrightCliVersion } from "../playwright-version.mjs";
import { newRunId, readRunFile, writeJsonAtomic } from "../run-dir.mjs";
import { defaultRunnerConfig } from "../runners/descriptors.mjs";
import { displaySelector, runSelection } from "../runners/index.mjs";
import { resolveAdapter } from "../stack.mjs";
import { automationResult } from "../test-runner.mjs";
import { isUsageError, usageError } from "./args.mjs";
import { loadActiveAuditDoc } from "./audit.mjs";
import { parseAudit } from "./audit-parse.mjs";
import { isAuditPath, isValidTaskId } from "./audit-schema.mjs";
import { createConventionsScrubber, readConventionsTopics } from "./conventions.mjs";
import { parseExecution, renderExecution } from "./execution-parse.mjs";
import { EXECUTION_MODES, EXECUTION_TEXT_MAX, isValidExecutionMode } from "./execution-schema.mjs";
import { byCodeUnit, collectUpstreamRuleAncestors, lookup, outbound } from "./graph.mjs";
import { loadWorkingGraph } from "./graph-index.mjs";
import { writeTaskPlanTempFile } from "./html-snapshot.mjs";
import { checkComplete } from "./impact.mjs";
import { CASE_ID, RULE_ID } from "./keys.mjs";
import { emptyOverlayState, localOriginAliases, summarizeLocalState } from "./local-overlay.mjs";
import { normalizeText } from "./parse.mjs";
import { PLAN_DEFAULT_DEPS, planMode } from "./plan.mjs";
import { sortPlanWarnings } from "./plan-engine.mjs";
import {
  DISPOSITIONS,
  PRIORITY_FILTER_VALUES,
  RISK_TIERS,
  normalizePriorityFilter,
  filterPlanCases,
} from "./plan-schema.mjs";
import { mergeExecutionProofs } from "./proof-merge.mjs";
import { extractRawCaseBlocks } from "./proof-verify.mjs";
import { filterNotesByOrigin, resolveCaseRole } from "./role-resolve.mjs";
import { toPosix } from "./schema.mjs";
import { TASK_PLAN_DEPTHS, renderTaskPlanMarkdown, synthesizeTaskPlan } from "./task-plan.mjs";
import { validateTesterReportContent } from "./tester.mjs";
import { writeQaV2 } from "./write-qa.mjs";

/** @import { ParsedAccessNote } from "../access-read.mjs" */
/** @import { ConventionsSection, ConventionsTopic } from "../conventions-parse.mjs" */
/** @import { KnownSecretInput, OriginAlias } from "../credentials.mjs" */
/** @import { ExecuteDispatchState } from "../execute-state.mjs" */
/** @import { ExecutionGuard } from "../execution-guard.mjs" */
/** @import { PlatformContext } from "../platform.mjs" */
/** @import { TestRunner } from "../runners/descriptors.mjs" */
/** @import { AutomationSelection } from "../test-runner.mjs" */
/** @import { AuditDoc } from "./audit-parse.mjs" */
/** @import { ExecutionAutomationEntry, ExecutionCaseEntry, ExecutionDoc, ExecutionMode } from "./execution-schema.mjs" */
/** @import { AutomationResult } from "../test-runner.mjs" */
/** @import { Graph } from "./graph.mjs" */
/** @import { IndexDeps } from "./graph-index.mjs" */
/** @import { WriteHtmlSnapshotResult } from "./html-snapshot.mjs" */
/** @import { V2Context, V2Mode, V2Result } from "./modes.mjs" */
/** @import { CaseNode, RuleNode } from "./parse.mjs" */
/** @import { PlanSynthesisWarning, PlanTestHint, UncoveredImpactItem } from "./plan-engine.mjs" */
/** @import { Disposition, InclusionSource, PlanCaseRow, PriorityFilterValue, ProofPayload, RiskTier } from "./plan-schema.mjs" */
/** @import { VerifiesRuleContext } from "./role-resolve.mjs" */
/** @import { CasePriority } from "./schema.mjs" */
/** @import { ImpactContextEntry, SynthesizedTaskPlan, TaskPlanDepth } from "./task-plan.mjs" */

/**
 * Refusal codes owned by `execute` mode.
 * @type {readonly string[]}
 */
export const EXECUTE_REFUSAL_CODES = Object.freeze([
  "target_required",
  "target_unknown",
  "target_origin_no_access_note",
  "project_local_key_forbidden",
  "project_local_target_unknown",
  "project_local_invalid",
  "access_local_invalid",
  "access_local_requires_access_md",
  "local_overlay_tracked",
  "local_overlay_not_ignored",
  "local_overlay_symlink_outside",
  "role_required",
  "role_unknown",
  "role_ambiguous",
  "run_dir_invalid",
  "execute_invalid_payload",
  "playwright_unavailable",
  "not_a_git_repo",
  "unborn_head",
  "execution_dirty_tree",
  "proof_commit_mismatch",
  "proof_empty",
  "proof_out_in_qa",
  "proof_invalid",
  "execution_exists",
  "task_plan_out_in_repo",
  "snapshot_refused",
  "invalid_task_id",
  "audit_not_found",
  "audit_archived_immutable",
  "audit_invalid_frontmatter",
  "audit_invalid_finding",
  "audit_invalid_token",
  "graph_incomplete",
]);

/**
 * Structured refusal returned by `execute` operations.
 * @typedef {{ code: string, hint: string, [fact: string]: unknown }} ExecuteRefusal
 */

/**
 * Parsed `project.md` PR 3 execution configuration slice.
 * @typedef {{
 *   execute: {
 *     default_target: string | null,
 *     target_modes: Record<string, "browser" | "api">,
 *     feature_targets: Record<string, string>,
 *   },
 *   concurrency_cap: number,
 * }} ExecuteProjectConfig
 */

/**
 * File-system and transactional writer dependencies for `executeMode`.
 * @typedef {IndexDeps & {
 *   exists: (path: string) => boolean,
 *   lstat: (path: string) => { isSymbolicLink(): boolean, isFile(): boolean, isDirectory(): boolean },
 *   mkdir: (path: string, options: { recursive: boolean }) => string | undefined,
 *   writeFile: (path: string, content: string) => void,
 *   rename: (oldPath: string, newPath: string) => void,
 *   rm: (path: string, options?: { force?: boolean, recursive?: boolean }) => void,
 *   writeQa: (input: { root: string, writes: readonly { path: string, content: string, absent?: boolean }[], deletes?: readonly string[] }) => { ok: true, written: string[], deleted: string[] } | { ok: false, refusal: ExecuteRefusal },
 * }} ExecuteFsDeps
 */

/**
 * Git and subprocess dependencies for `executeMode`.
 * @typedef {{
 *   repositoryOf: (dir: string) => { top: string, prefix: string } | null,
 *   inspectRepository?: typeof inspectRepository,
 *   resolveCommit: (repoDir: string, ref: string) => string | null,
 *   runGitBuffer: (dir: string, args: readonly string[]) => { status: number | null, stdout: Buffer, stderr: Buffer },
 * }} ExecuteGitDeps
 */

/**
 * Secret loading and scrubbing dependencies for `executeMode`.
 * @typedef {{
 *   loadKnownSecrets: (root: string) => { entries: KnownSecretInput[], headerNames: string[] },
 *   scrubText: (text: unknown, entries?: readonly KnownSecretInput[], headerNames?: readonly string[]) => string,
 * }} ExecuteScrubDeps
 */

/**
 * Injectable dependencies for `executeMode`.
 * @typedef {{
 *   fs: ExecuteFsDeps,
 *   git: ExecuteGitDeps,
 *   now: () => Date,
 *   newRunId: () => string,
 *   tmpdir: () => string,
 *   playwrightCliVersion: typeof playwrightCliVersion,
 *   runSelection: typeof runSelection,
 *   readAccessNotes: typeof readAccessNotes,
 *   readAccessSet: typeof readAccessSet,
 *   loadWorkingGraph: typeof loadWorkingGraph,
 *   scrub: ExecuteScrubDeps,
 *   platformContext?: PlatformContext,
 *   platform?: NodeJS.Platform,
 *   writeTaskPlanTemp?: typeof writeTaskPlanTempFile,
 *   writeTaskPlanOut?: (outPath: string, content: string) => WriteHtmlSnapshotResult,
 * }} ExecuteDeps
 */

/**
 * One manual execution entry queued inside `<run-dir>/run.json`.
 * @typedef {{
 *   id: string,
 *   case_id: string,
 *   feature: string,
 *   path: string,
 *   title: string,
 *   priority: CasePriority | null,
 *   risk_tier: RiskTier | null,
 *   inclusion_sources: InclusionSource[] | null,
 *   target: string,
 *   origin: string,
 *   mode: "browser" | "api",
 *   role: string | null,
 *   note_key: string | null,
 *   note_in_shared?: boolean,
 *   resolution_tier: string,
 *   kind: "role" | "default_note" | "unauthenticated",
 *   cap: number,
 *   rule_features: string[],
 *   impact_context?: ImpactContextEntry[],
 *   status: "queued" | "in_flight" | "recorded",
 *   result_status?: "passed" | "failed" | "blocked" | "incomplete",
 *   recorded_cases?: Array<{ id: string, status: "passed" | "failed" | "blocked" | "incomplete", seen: string | null, actual: string | null }>,
 *   summary?: string | null,
 *   finished_at?: string,
 * }} ManualQueueItem
 */

/**
 * Persisted `<run-dir>/run.json` run manifest owned by `execute`.
 * `commit_sha` pins the QA/automation repository HEAD (`.qa/` graph + test automation suite, ADR-0085).
 * @typedef {{
 *   version: 2,
 *   run_id: string,
 *   root: string,
 *   commit_sha: string,
 *   dirty: boolean,
 *   warnings: string[],
 *   target: { slug: string, origin: string },
 *   target_source?: "shared" | "local",
 *   local_override?: boolean,
 *   local_origin_aliases?: readonly OriginAlias[],
 *   allowed_origins: string[],
 *   mode: ExecutionMode,
 *   plan_id: string | null,
 *   task_id: string | null,
 *   task_plan_path?: string | null,
 *   uncovered_impacts?: UncoveredImpactItem[],
 *   created_at: string,
 *   playwright_cli: string | null,
 *   concurrency_cap: number,
 *   automated: Array<ExecutionAutomationEntry & { case_ids: string[], failure_kind?: "target_unreachable" | "test_failure" }>,
 *   manual_queue: ManualQueueItem[],
 *   follow_ups: string[],
 *   test_hints: PlanTestHint[],
 * }} ExecuteRunManifest
 */

const DEFAULT_CONCURRENCY = 4;
const DEFAULT_AUTOMATION_RETRIES = 2;
const RUN_FILE = "run.json";
const VALID_RECORD_STATUSES = new Set(["passed", "failed", "blocked", "incomplete"]);

/** @type {ExecuteDeps} */
export const EXECUTE_DEFAULT_DEPS = {
  fs: {
    exists: existsSync,
    lstat: lstatSync,
    mkdir: mkdirSync,
    readFile: readFileSync,
    readdir: readdirSync,
    writeFile: writeFileSync,
    rename: renameSync,
    rm: rmSync,
    writeQa: writeQaV2,
  },
  git: {
    repositoryOf,
    inspectRepository,
    resolveCommit,
    runGitBuffer,
  },
  now: () => new Date(),
  newRunId,
  tmpdir,
  playwrightCliVersion,
  runSelection,
  readAccessNotes,
  readAccessSet,
  loadWorkingGraph,
  scrub: {
    loadKnownSecrets: (root) => loadKnownSecrets(root, undefined, { verifyIgnored: false }),
    scrubText,
  },
};

const EXECUTE_CONVENTIONS_TOPICS = /** @type {readonly ConventionsTopic[]} */ (["general", "test-data"]);

/**
 * Builds an exit-1 JSON refusal for `execute` mode.
 * @param {string} action
 * @param {ExecuteRefusal} refusal
 * @returns {V2Result}
 */
function refuse(action, refusal) {
  return { exit: 1, json: { mode: "execute", action, ok: false, refusals: [refusal] } };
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
 * Parses PR 3 `execute` and `concurrency_cap` slices from `.qa/project.md` raw text
 * without altering `schema-guard.mjs`.
 * @param {string | null | undefined} projectRawText
 * @returns {ExecuteProjectConfig}
 */
export function readExecuteProjectConfig(projectRawText) {
  /** @type {ExecuteProjectConfig} */
  const defaults = {
    execute: {
      default_target: null,
      target_modes: {},
      feature_targets: {},
    },
    concurrency_cap: DEFAULT_CONCURRENCY,
  };
  if (typeof projectRawText !== "string" || projectRawText.trim() === "") return defaults;

  const doc = splitFile(normalizeText(projectRawText));
  if (!doc.frontmatter) return defaults;
  const parsed = parseYaml(doc.frontmatter.text, doc.frontmatter.firstLine);
  if (parsed.errors.length > 0 || !isMap(parsed.data)) return defaults;

  /**
   * @param {unknown} src
   * @param {Record<string, string>} dest
   * @param {(v: unknown) => boolean} accept
   */
  const mergeEntries = (src, dest, accept) => {
    if (!isMap(src)) return;
    for (const [k, v] of Object.entries(src)) {
      if (accept(v) && typeof v === "string") dest[k] = v.trim();
    }
  };

  const data = parsed.data;
  if (typeof data.default_target === "string" && data.default_target.trim() !== "") {
    defaults.execute.default_target = data.default_target.trim();
  }
  const isExecMode = (/** @type {unknown} */ v) => v === "browser" || v === "api";
  const isNonEmptyStr = (/** @type {unknown} */ v) => typeof v === "string" && v.trim() !== "";
  mergeEntries(data.execute_target_modes, defaults.execute.target_modes, isExecMode);
  mergeEntries(data.target_modes, defaults.execute.target_modes, isExecMode);
  mergeEntries(data.execute_feature_targets, defaults.execute.feature_targets, isNonEmptyStr);
  mergeEntries(data.feature_targets, defaults.execute.feature_targets, isNonEmptyStr);
  if (isMap(data.execute)) {
    if (typeof data.execute.default_target === "string" && data.execute.default_target.trim() !== "") {
      defaults.execute.default_target = data.execute.default_target.trim();
    }
    mergeEntries(data.execute.target_modes, defaults.execute.target_modes, isExecMode);
    mergeEntries(data.execute.feature_targets, defaults.execute.feature_targets, isNonEmptyStr);
  }

  if (typeof data.concurrency_cap === "number" && Number.isInteger(data.concurrency_cap) && data.concurrency_cap >= 1) {
    defaults.concurrency_cap = data.concurrency_cap;
  }

  return defaults;
}

/**
 * Extracts stack, test_runner, module_paths, annotation_map, and automation_retries from `project.md`.
 * @param {string | null | undefined} projectRawText
 * @returns {{
 *   stack: { language: string, framework: string, root: string } | null,
 *   test_runner: TestRunner | null,
 *   module_paths: string[],
 *   annotation_map: Record<string, string[]>,
 *   automation_retries: number,
 * }}
 */
function readRunnerProjectSlice(projectRawText) {
  const empty = {
    stack: null,
    test_runner: null,
    module_paths: [],
    annotation_map: {},
    automation_retries: DEFAULT_AUTOMATION_RETRIES,
  };
  if (typeof projectRawText !== "string" || projectRawText.trim() === "") return empty;
  const doc = splitFile(normalizeText(projectRawText));
  if (!doc.frontmatter) return empty;
  const parsed = parseYaml(doc.frontmatter.text, doc.frontmatter.firstLine);
  if (parsed.errors.length > 0 || !isMap(parsed.data)) return empty;
  const d = parsed.data;

  const stack = isMap(d.stack) && typeof d.stack.language === "string" && typeof d.stack.framework === "string"
    ? {
        language: d.stack.language,
        framework: d.stack.framework,
        root: typeof d.stack.root === "string" ? d.stack.root : ".",
      }
    : null;

  /** @type {TestRunner | null} */
  let test_runner = null;
  if (isMap(d.test_runner) && typeof d.test_runner.tool === "string") {
    const withDefaults = defaultRunnerConfig(d.test_runner);
    test_runner = /** @type {TestRunner} */ ({
      ...withDefaults,
      target_env: Array.isArray(withDefaults.target_env)
        ? withDefaults.target_env.filter((v) => typeof v === "string")
        : [],
    });
  }

  const module_paths = Array.isArray(d.module_paths)
    ? d.module_paths.filter((v) => typeof v === "string" && v.trim() !== "")
    : [];

  /** @type {Record<string, string[]>} */
  const annotation_map = {};
  if (isMap(d.annotation_map)) {
    for (const [role, val] of Object.entries(d.annotation_map)) {
      if (Array.isArray(val)) {
        annotation_map[role] = val.filter((v) => typeof v === "string");
      }
    }
  }

  const rawRetries = isMap(d.execute) ? d.execute.automation_retries : undefined;
  const automation_retries = typeof rawRetries === "number" && Number.isInteger(rawRetries) && rawRetries >= 0
    ? rawRetries
    : DEFAULT_AUTOMATION_RETRIES;

  return { stack, test_runner, module_paths, annotation_map, automation_retries };
}

/**
 * Computes git-repo-relative `.qa/` pathspec exclusion args matching `plan.mjs`.
 * @param {{ top: string, prefix: string }} repo
 * @returns {{ excludeArgs: string[], qaIsRepoRoot: boolean }}
 */
function qaExcludeArgs(repo) {
  const relQa = repo.prefix.replace(/\\/g, "/").replace(/\/+$/, "");
  const qaIsRepoRoot = relQa === "" || relQa === ".";
  const excludeArgs = qaIsRepoRoot ? ["--", "."] : ["--", ".", `:(exclude)${relQa}`];
  return { excludeArgs, qaIsRepoRoot };
}

/**
 * Checks whether the non-`.qa/` working tree has tracked or untracked changes relative to `HEAD`.
 * @param {ExecuteDeps} deps
 * @param {{ top: string, prefix: string }} repo
 * @param {string} commitSha
 * @returns {boolean}
 */
function isNonQaWorkingTreeDirty(deps, repo, commitSha) {
  const { excludeArgs, qaIsRepoRoot } = qaExcludeArgs(repo);
  if (qaIsRepoRoot) return false;
  const tracked = deps.git.runGitBuffer(repo.top, ["diff", "--quiet", "--no-renames", commitSha, ...excludeArgs]);
  if (tracked.status !== 0) return true;
  const untracked = deps.git.runGitBuffer(repo.top, ["ls-files", "--others", "--exclude-standard", "-z", ...excludeArgs]);
  if (untracked.status !== 0) return true;
  return untracked.stdout.length > 0;
}

/**
 * Safely creates a scrubber function backed by `loadKnownSecrets` + `scrubText`.
 * @param {ExecuteDeps} deps
 * @param {string} root
 * @returns {(text: unknown) => string}
 */
function makeScrubber(deps, root) {
  return createConventionsScrubber(deps, root).scrub;
}

/**
 * Reads repeatable string options from `ctx.options`.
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
      throw usageError(`\`--${name}\` requires a non-empty value.`, { mode: "execute", action, option: name });
    }
    out.push(item.trim());
  }
  return out;
}

/**
 * Reads an optional non-empty single string option from `ctx.options`.
 * @param {V2Context} ctx
 * @param {string} name
 * @param {string} action
 * @returns {string | undefined}
 */
function readOptionalStringOption(ctx, name, action) {
  const raw = ctx.options[name];
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || raw.trim() === "") {
    throw usageError(`\`--${name}\` requires a non-empty value.`, { mode: "execute", action, option: name });
  }
  return raw.trim();
}

/**
 * Checks whether `.qa/` itself has uncommitted git changes (`false` outside git or on unborn HEAD).
 * @param {ExecuteDeps} deps
 * @param {{ top: string, prefix: string }} repo
 * @returns {boolean}
 */
function isQaDirDirty(deps, repo) {
  const relQa = repo.prefix.replace(/\\/g, "/").replace(/\/+$/, "") || ".";
  const statusRes = deps.git.runGitBuffer(repo.top, ["status", "--porcelain", "-z", "--", relQa]);
  return statusRes.status === 0 && statusRes.stdout.length > 0;
}

/**
 * Scans active `.qa/audits/*.md` files once (skipping `excludeTaskId` and subdirectories),
 * degrading malformed or unreadable sibling audits to `sibling_audit_invalid` warnings.
 * @param {ExecuteDeps} deps
 * @param {string} qaRoot
 * @param {string} excludeTaskId
 * @returns {{ audits: AuditDoc[], warnings: PlanSynthesisWarning[] }}
 */
export function loadActiveAudits(deps, qaRoot, excludeTaskId) {
  const auditsDir = join(qaRoot, "audits");
  if (!deps.fs.exists(auditsDir)) return { audits: [], warnings: [] };
  /** @type {Array<{ name: string, isFile(): boolean, isDirectory(): boolean }>} */
  let entries;
  try {
    entries = deps.fs.readdir(auditsDir, { withFileTypes: true });
  } catch {
    return { audits: [], warnings: [] };
  }

  const excludeLower = `${excludeTaskId.toLowerCase()}.md`;
  /** @type {AuditDoc[]} */
  const audits = [];
  /** @type {PlanSynthesisWarning[]} */
  const warnings = [];

  for (const entry of entries.sort((a, b) => byCodeUnit(a.name, b.name))) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".md")) continue;
    if (entry.name.toLowerCase() === excludeLower) continue;

    const relPath = `audits/${entry.name}`;
    if (!isAuditPath(relPath)) {
      warnings.push({
        code: "sibling_audit_invalid",
        path: relPath,
        cause: "invalid_task_id",
        hint: `Sibling audit \`.qa/${relPath}\` has an invalid task ID filename and was skipped.`,
      });
      continue;
    }

    /** @type {string} */
    let text;
    try {
      text = deps.fs.readFile(join(auditsDir, entry.name), "utf8");
    } catch {
      warnings.push({
        code: "sibling_audit_invalid",
        path: relPath,
        cause: "read_failed",
        hint: `Sibling audit \`.qa/${relPath}\` could not be read and was skipped.`,
      });
      continue;
    }

    const parsed = parseAudit(text);
    const expectedTaskId = entry.name.slice(0, -".md".length);
    if (!parsed.ok) {
      warnings.push({
        code: "sibling_audit_invalid",
        path: relPath,
        cause: parsed.refusal.code,
        hint: `Sibling audit \`.qa/${relPath}\` is malformed (${parsed.refusal.code}) and was skipped.`,
      });
      continue;
    }
    if (parsed.doc.task_id !== expectedTaskId) {
      warnings.push({
        code: "sibling_audit_invalid",
        path: relPath,
        cause: "task_id_mismatch",
        hint: `Sibling audit \`.qa/${relPath}\` task_id does not match its filename and was skipped.`,
      });
      continue;
    }
    audits.push(parsed.doc);
  }

  return { audits, warnings };
}

/**
 * Scrubs prose fields on a `SynthesizedTaskPlan` using `scrub` (without origin aliasing).
 * @param {SynthesizedTaskPlan} plan
 * @param {(text: unknown) => string} scrub
 * @returns {SynthesizedTaskPlan}
 */
function scrubSynthesizedTaskPlan(plan, scrub) {
  return {
    ...plan,
    cases: plan.cases.map((row) => ({
      ...row,
      impact_context: row.impact_context.map((entry) => ({
        ...entry,
        affects: [...entry.affects],
        via_rules: [...entry.via_rules],
        actions: [...entry.actions],
        summary: scrub(entry.summary),
      })),
    })),
    uncovered_impacts: plan.uncovered_impacts.map((item) => ({
      ...item,
      summary: scrub(item.summary),
      next_step: scrub(item.next_step),
    })),
    test_hints: plan.test_hints.map((h) => ({
      ...h,
      text: scrub(h.text),
    })),
    warnings: plan.warnings.map((w) => ({
      ...w,
      hint: scrub(w.hint),
    })),
  };
}

/**
 * Collects active `.qa/audits/*.md` white-box `[resolved:test-hint]` findings.
 * @param {ExecuteDeps} deps
 * @param {string} qaRoot
 * @returns {PlanTestHint[]}
 */
function collectActiveAuditTestHints(deps, qaRoot) {
  const auditsDir = join(qaRoot, "audits");
  if (!deps.fs.exists(auditsDir)) return [];
  /** @type {Array<{ name: string, isFile(): boolean, isDirectory(): boolean }>} */
  let entries;
  try {
    entries = deps.fs.readdir(auditsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  /** @type {PlanTestHint[]} */
  const hints = [];
  for (const entry of entries.sort((a, b) => byCodeUnit(a.name, b.name))) {
    if (!entry.isFile() || !isAuditPath(`audits/${entry.name}`)) continue;
    /** @type {AuditDoc | null} */
    let doc = null;
    try {
      const text = deps.fs.readFile(join(auditsDir, entry.name), "utf8");
      const parsed = parseAudit(text);
      if (parsed.ok) doc = parsed.doc;
    } catch {
      doc = null;
    }
    if (!doc) continue;
    const features = [...new Set(doc.features_touched)].sort(byCodeUnit);
    for (const finding of doc.findings) {
      if (finding.prefix === "W" && finding.status === "resolved:test-hint") {
        const summary = finding.summary.trim();
        const body = finding.body.trim();
        const text = body && body !== summary ? (summary ? `${summary} — ${body}` : body) : summary;
        hints.push({
          task_id: doc.task_id,
          finding_id: finding.id,
          features,
          text,
          finding_priority: finding.priority ?? null,
        });
      }
    }
  }
  return hints;
}

/**
 * Canonicalizes loopback hosts so `localhost`, `127.0.0.1`, and `::1` compare equal.
 * @param {string} host
 * @returns {string}
 */
function canonicalHost(host) {
  const bare = host.trim().replace(/^\[|\]$/g, "").toLowerCase();
  if (bare === "127.0.0.1" || bare === "::1" || bare === "0:0:0:0:0:0:0:1" || bare === "::ffff:127.0.0.1" || bare === "localhost") {
    return "localhost";
  }
  return bare;
}

/**
 * @param {URL} url
 * @returns {string}
 */
function effectivePort(url) {
  if (url.port) return url.port;
  return url.protocol === "https:" ? "443" : url.protocol === "http:" ? "80" : "";
}

/**
 * Extracts canonical `{ host, port }` from a target origin URL, or `null`.
 * @param {string} origin
 * @returns {{ host: string, port: string } | null}
 */
function parseTargetHostPort(origin) {
  try {
    const parsed = new URL(origin);
    if (!parsed.hostname) return null;
    return { host: canonicalHost(parsed.hostname), port: effectivePort(parsed) };
  } catch {
    return null;
  }
}

/**
 * Checks whether a single raw diagnostic line represents a target-unreachable network failure
 * against `targetOrigin` (without misclassifying downstream dependency or filesystem EACCES errors).
 * @param {string} rawLine
 * @param {{ host: string, port: string }} target
 * @returns {boolean}
 */
function lineMatchesTargetUnreachable(rawLine, target) {
  const clean = stripAnsi(rawLine);
  let sawScopedNetworkToken = false;

  const connectRe = /\bconnect\s+(?:EPERM|EACCES|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH)\s+(\[[0-9a-fA-F:]+\]:\d{1,5}|(?:[0-9a-fA-F]{0,4}:){2,7}(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9a-fA-F]{1,4}):\d{1,5}|[^\s,;)"':]+:\d{1,5})\b/gi;
  for (const m of clean.matchAll(connectRe)) {
    sawScopedNetworkToken = true;
    const ep = m[1];
    const lastColon = ep.lastIndexOf(":");
    const host = canonicalHost(ep.slice(0, lastColon));
    const port = ep.slice(lastColon + 1);
    if (host === target.host && port === target.port) return true;
  }

  const addrRe = /\bgetaddrinfo\s+(?:ENOTFOUND|EAI_AGAIN)\s+([^\s,;)"']+)/gi;
  for (const m of clean.matchAll(addrRe)) {
    sawScopedNetworkToken = true;
    const rawHost = m[1].replace(/['"`]+$/g, "");
    if (canonicalHost(rawHost) === target.host) return true;
  }
  if (sawScopedNetworkToken) return false;

  const isNetErr = /\bnet::ERR_(?:CONNECTION_REFUSED|NAME_NOT_RESOLVED|ADDRESS_UNREACHABLE|INTERNET_DISCONNECTED|CONNECTION_TIMED_OUT|CONNECTION_RESET)\b/i.test(clean);
  const isJvmOrGeneric = /\b(?:ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ConnectException|UnknownHostException|NoRouteToHostException)\b/i.test(clean);
  if (!isNetErr && !isJvmOrGeneric) return false;

  let sawEndpoint = false;
  for (const m of clean.matchAll(/https?:\/\/[^\s<>"'`)]+/gi)) {
    try {
      const url = new URL(m[0].replace(/[.,;:!?)]+$/, ""));
      sawEndpoint = true;
      if (canonicalHost(url.hostname) === target.host && effectivePort(url) === target.port) return true;
    } catch {
      // Ignore malformed URL fragment
    }
  }
  for (const m of clean.matchAll(/(?:^|[\s(@'"=/])(?:\[([0-9a-fA-F:]+)\]|((?:[0-9a-fA-F]{0,4}:){2,7}(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9a-fA-F]{1,4}))|([A-Za-z0-9][A-Za-z0-9.-]*)):(\d{1,5})(?![\w])/g)) {
    const rawHost = m[1] ?? m[2] ?? m[3] ?? "";
    const port = m[4];
    if (canonicalHost(rawHost) === target.host && port === target.port) return true;
    const isParenOrPathFrame = m[0].startsWith("(") || m[0].startsWith("/");
    const isSingleLabelFile = /^[A-Za-z0-9_-]+\.(?:kt|java|ts|tsx|js|jsx|mjs|cjs|py|go|rb|cs|scala|groovy)$/i.test(rawHost);
    const isNonTldCodeExt = /\.(?:kt|java|tsx?|jsx|mjs|cjs|scala|groovy)$/i.test(rawHost);
    if (isNonTldCodeExt || ((isParenOrPathFrame || isSingleLabelFile) && /\.(?:py|go|rb|cs|js)$/i.test(rawHost))) {
      continue;
    }
    sawEndpoint = true;
  }
  if (sawEndpoint) return false;

  return /\b(?:net::ERR_|ConnectException|UnknownHostException|NoRouteToHostException)\b/i.test(clean);
}

/**
 * Returns `true` only when every failing attempt / runner failure in raw `parsed` is explained
 * by `targetOrigin` being unreachable (so mixed failures or downstream errors never hide real bugs).
 * @param {{ instances: Record<string, Array<{ result: string, reason?: string }>>, reason?: string, diagnostics: string[] }} parsed
 * @param {AutomationResult} evaluated
 * @param {string} targetOrigin
 * @returns {boolean}
 */
function isTargetUnreachableOutcome(parsed, evaluated, targetOrigin) {
  if (evaluated.result !== "failed" && !(evaluated.result === "blocked" && evaluated.reason !== "no-result" && evaluated.reason !== "skipped")) {
    return false;
  }
  const target = parseTargetHostPort(targetOrigin);
  if (!target || !Array.isArray(parsed.diagnostics) || parsed.diagnostics.length === 0) return false;

  const failingIds = Object.entries(parsed.instances)
    .filter(([, attempts]) => attempts.some((a) => a.result === "failed"))
    .map(([id]) => id);

  if (failingIds.length > 0) {
    const hasPrefixed = failingIds.some((id) => parsed.diagnostics.some((line) => line.startsWith(`${id}: `)));
    if (hasPrefixed) {
      return failingIds.every((id) =>
        parsed.diagnostics.some((line) => line.startsWith(`${id}: `) && lineMatchesTargetUnreachable(line.slice(id.length + 2), target)),
      );
    }
    return failingIds.length === 1 && parsed.diagnostics.some((line) => lineMatchesTargetUnreachable(line, target));
  }

  return parsed.diagnostics.some((line) => lineMatchesTargetUnreachable(line, target));
}

/**
 * Collects a Case's linked Rule IDs, Rule objects (`verifies`), and transitive Rule Features.
 * @param {Graph} graph
 * @param {string} caseId
 * @returns {{ verifiesRules: VerifiesRuleContext[], ruleFeatures: string[] }}
 */
function collectCaseRuleContext(graph, caseId) {
  /** @type {VerifiesRuleContext[]} */
  const verifiesRules = [];
  /** @type {Set<string>} */
  const seedRules = new Set();
  for (const edge of outbound(graph, caseId)) {
    if (edge.type === "dependency") continue;
    seedRules.add(edge.to);
    if (edge.type === "verifies") {
      const node = lookup(graph, edge.to);
      if (node?.kind === "rule") {
        verifiesRules.push({
          id: node.id,
          title: node.title,
          statement: node.statement,
          elaboration: node.elaboration,
        });
      }
    }
  }
  const allRuleIds = collectUpstreamRuleAncestors(graph, seedRules);
  /** @type {Set<string>} */
  const ruleFeatures = new Set();
  for (const ruleId of allRuleIds) {
    const node = lookup(graph, ruleId);
    if (node?.kind === "rule") ruleFeatures.add(node.feature);
  }
  return { verifiesRules, ruleFeatures: [...ruleFeatures].sort(byCodeUnit) };
}

/**
 * Resolves the execution Target from `--target`, `execute.feature_targets`, `execute.default_target`,
 * or a single configured target in `project.md`.
 * @param {V2Context} ctx
 * @param {ExecuteProjectConfig} execConfig
 * @param {readonly string[]} scheduledFeatures
 * @param {string | undefined} explicitTarget
 * @returns {{ ok: true, slug: string, origin: string, allowedOrigins: string[], source: "shared" | "local" } | { ok: false, refusal: ExecuteRefusal }}
 */
function resolveExecuteTarget(ctx, execConfig, scheduledFeatures, explicitTarget) {
  const targets = ctx.project.targets;
  const targetNames = Object.keys(targets);
  /** @type {(name: string) => { slug: string, origin: string, allowedOrigins: string[], source: "shared" | "local" }} */
  const buildTarget = (name) => {
    const origin = new URL(targets[name]).origin;
    const allowedOrigins = [...new Set(Object.values(targets).map((u) => new URL(u).origin))].filter(
      (o) => o !== origin,
    );
    const source = ctx.overlay?.target_sources?.[name] ?? "shared";
    return { slug: name, origin, allowedOrigins, source };
  };

  if (explicitTarget !== undefined) {
    if (!Object.hasOwn(targets, explicitTarget)) {
      return {
        ok: false,
        refusal: {
          code: "target_unknown",
          target: explicitTarget,
          known_targets: targetNames,
          hint: `Unknown target \`${explicitTarget}\`; configured targets: ${targetNames.length ? targetNames.join(", ") : "none"}.`,
        },
      };
    }
    return { ok: true, ...buildTarget(explicitTarget) };
  }

  const featureTargets = execConfig.execute.feature_targets;
  const defaultTarget = execConfig.execute.default_target;
  const uniqueFeatures = [...new Set(scheduledFeatures)];
  /** @type {Set<string>} */
  const mappedTargets = new Set();
  let hasUnmappedMultiTarget = false;
  for (const feat of uniqueFeatures) {
    const mapped = featureTargets[feat];
    if (mapped !== undefined) {
      if (!Object.hasOwn(targets, mapped)) {
        return {
          ok: false,
          refusal: {
            code: "target_unknown",
            target: mapped,
            feature: feat,
            known_targets: targetNames,
            hint: `Feature target \`${mapped}\` for \`${feat}\` is not configured in \`.qa/project.md\`.`,
          },
        };
      }
      mappedTargets.add(mapped);
    } else if (defaultTarget !== null) {
      if (!Object.hasOwn(targets, defaultTarget)) {
        return {
          ok: false,
          refusal: {
            code: "target_unknown",
            target: defaultTarget,
            known_targets: targetNames,
            hint: `Configured \`execute.default_target\` \`${defaultTarget}\` is not in \`targets\`.`,
          },
        };
      }
      mappedTargets.add(defaultTarget);
    } else if (targetNames.length > 1) {
      hasUnmappedMultiTarget = true;
    }
  }
  if (mappedTargets.size > 1) {
    const sortedTargets = [...mappedTargets].sort(byCodeUnit);
    return {
      ok: false,
      refusal: {
        code: "target_required",
        targets: sortedTargets,
        hint: `Scheduled features span multiple targets (${sortedTargets.join(", ")}); split runs with \`--target <name> --feature <slug>\`.`,
      },
    };
  }
  if (mappedTargets.size === 1) {
    const [onlyMapped] = mappedTargets;
    if (hasUnmappedMultiTarget) {
      return {
        ok: false,
        refusal: {
          code: "target_required",
          targets: [onlyMapped],
          known_targets: targetNames,
          hint: `Scheduled features mix mapped target \`${onlyMapped}\` with unmapped features across multiple targets (${targetNames.join(", ")}); pass \`--target <name>\`.`,
        },
      };
    }
    return { ok: true, ...buildTarget(onlyMapped) };
  }

  if (execConfig.execute.default_target !== null) {
    const def = execConfig.execute.default_target;
    if (!Object.hasOwn(targets, def)) {
      return {
        ok: false,
        refusal: {
          code: "target_unknown",
          target: def,
          known_targets: targetNames,
          hint: `Configured \`execute.default_target\` \`${def}\` is not in \`targets\`.`,
        },
      };
    }
    return { ok: true, ...buildTarget(def) };
  }

  if (targetNames.length === 1) {
    return { ok: true, ...buildTarget(targetNames[0]) };
  }

  return {
    ok: false,
    refusal: {
      code: "target_required",
      known_targets: targetNames,
      hint: targetNames.length === 0
        ? `No \`targets\` are configured in \`${ctx.overlay?.project_local ? ".qa/project.md` / `.qa/project.local.md" : ".qa/project.md"}\`; configure one with \`/qa-init\`.`
        : `Multiple targets are configured (${targetNames.join(", ")}); pass \`--target <name>\`.`,
    },
  };
}

/**
 * Validates all configured `execute.feature_targets` against `ctx.project.targets`,
 * resolves the execution target, and partitions `scheduled` cases when `--target` is passed.
 * @template {{ node: CaseNode }} T
 * @param {V2Context} ctx
 * @param {ExecuteProjectConfig} execConfig
 * @param {readonly T[]} scheduled
 * @param {string | undefined} explicitTarget
 * @returns {{
 *   ok: true,
 *   target: { slug: string, origin: string, allowedOrigins: string[], source: "shared" | "local" },
 *   scheduled: T[],
 *   other_target_excluded: { count: number, targets: string[], case_ids: string[] } | null,
 * } | { ok: false, refusal: ExecuteRefusal }}
 */
function partitionCasesByTarget(ctx, execConfig, scheduled, explicitTarget) {
  const targetRes = resolveExecuteTarget(
    ctx,
    execConfig,
    scheduled.map((s) => s.node.feature),
    explicitTarget,
  );
  if (!targetRes.ok) return targetRes;

  const targets = ctx.project.targets;
  const targetNames = Object.keys(targets);
  const featureTargets = execConfig.execute.feature_targets;
  for (const [feat, mapped] of Object.entries(featureTargets).sort(([a], [b]) => byCodeUnit(a, b))) {
    if (!Object.hasOwn(targets, mapped)) {
      return {
        ok: false,
        refusal: {
          code: "target_unknown",
          target: mapped,
          feature: feat,
          known_targets: targetNames,
          hint: `Feature target \`${mapped}\` for \`${feat}\` is not configured in \`.qa/project.md\`.`,
        },
      };
    }
  }
  if (execConfig.execute.default_target !== null && !Object.hasOwn(targets, execConfig.execute.default_target)) {
    const def = execConfig.execute.default_target;
    return {
      ok: false,
      refusal: {
        code: "target_unknown",
        target: def,
        known_targets: targetNames,
        hint: `Configured \`execute.default_target\` \`${def}\` is not in \`targets\`.`,
      },
    };
  }

  if (explicitTarget === undefined) {
    return {
      ok: true,
      target: targetRes,
      scheduled: [...scheduled],
      other_target_excluded: null,
    };
  }

  const slug = targetRes.slug;
  const defaultTarget = execConfig.execute.default_target;
  const hasOtherMappedFeature = Object.keys(featureTargets).some((f) => featureTargets[f] !== slug);
  const multiTargetConfigured = targetNames.length > 1;
  /** @type {T[]} */
  const kept = [];
  /** @type {Set<string>} */
  const excludedTargets = new Set();
  /** @type {string[]} */
  const excludedCaseIds = [];

  for (const item of scheduled) {
    const feat = item.node.feature;
    const mapped = Object.hasOwn(featureTargets, feat) ? featureTargets[feat] : undefined;
    if (mapped !== undefined) {
      if (mapped === slug) {
        kept.push(item);
      } else {
        excludedCaseIds.push(item.node.id);
        excludedTargets.add(mapped);
      }
      continue;
    }
    const unmappedExcluded =
      (defaultTarget !== null && defaultTarget !== slug) ||
      (defaultTarget === null && hasOtherMappedFeature && multiTargetConfigured);
    if (unmappedExcluded) {
      excludedCaseIds.push(item.node.id);
      excludedTargets.add(defaultTarget !== null ? defaultTarget : "unmapped");
    } else {
      kept.push(item);
    }
  }

  const otherTargetExcluded = excludedCaseIds.length > 0
    ? {
        count: excludedCaseIds.length,
        targets: [...excludedTargets].sort(byCodeUnit),
        case_ids: [...excludedCaseIds].sort(byCodeUnit),
      }
    : null;

  return {
    ok: true,
    target: targetRes,
    scheduled: kept,
    other_target_excluded: otherTargetExcluded,
  };
}

/**
 * Checks whether a local Target's overridden origin lacks any covering Access note in use and,
 * if so, returns `target_origin_no_access_note` (refusing credential bridging across origins).
 * @param {{
 *   target: { slug: string, origin: string, source: "shared" | "local" },
 *   sharedOrigin: string | null,
 *   accessNotes: readonly ParsedAccessNote[],
 *   sharedAccessNotes: readonly ParsedAccessNote[],
 *   rawBlock: string,
 *   caseTitle: string,
 *   verifiesRules: readonly VerifiesRuleContext[],
 *   optRole: string | undefined,
 *   optDefaultRole: string | undefined,
 *   optUnauthenticated: boolean,
 * }} input
 * @returns {ExecuteRefusal | null}
 */
function buildLocalNoAccessNoteRefusal({
  target,
  sharedOrigin,
  accessNotes,
  sharedAccessNotes,
  rawBlock,
  caseTitle,
  verifiesRules,
  optRole,
  optDefaultRole,
  optUnauthenticated,
}) {
  if (target.source !== "local") return null;
  if (filterNotesByOrigin(accessNotes, target.origin).length > 0) return null;

  const sharedRes = sharedOrigin
    ? resolveCaseRole({
        notes: sharedAccessNotes,
        targetOrigin: sharedOrigin,
        caseText: rawBlock,
        caseTitle,
        verifiesRules,
      })
    : null;

  if (optRole === undefined && optDefaultRole === undefined && sharedRes?.ok && sharedRes.resolution.tier === "case_unauthenticated") {
    return null;
  }

  const roleBound =
    optRole !== undefined ||
    optDefaultRole !== undefined ||
    (sharedRes !== null &&
      (sharedRes.ok
        ? ["flag_role", "case_actor_lead", "case_prose", "rule_prose", "flag_default_role"].includes(sharedRes.resolution.tier)
        : sharedRes.refusal.code === "role_ambiguous"));

  if (optUnauthenticated && !roleBound) return null;

  const sharedNote = sharedOrigin
    ? ((sharedRes?.ok ? sharedRes.resolution.note : null) ?? filterNotesByOrigin(sharedAccessNotes, sharedOrigin)[0] ?? null)
    : null;
  const skeletonRole = optRole ?? optDefaultRole ?? (sharedRes?.ok ? sharedRes.resolution.role : null);
  const skeleton = [
    `### acc_${target.slug.replace(/_/g, "-")}-local: Local login for ${target.slug}`,
    "```yaml",
    `match: ["url:${target.origin}/"]`,
    ...(skeletonRole ? [`role: ${skeletonRole}`] : []),
    "via: env:LOCAL_PASSWORD",
    "identifiers: {user: local-user}",
    "```",
  ].join("\n");

  return {
    code: "target_origin_no_access_note",
    target: target.slug,
    origin: target.origin,
    origin_file: ".qa/project.local.md",
    ...(sharedNote && sharedOrigin ? { shared_note: sharedNote.key, shared_origin: sharedOrigin } : {}),
    hint: [
      `Target \`${target.slug}\` resolves to \`${target.origin}\` (from \`.qa/project.local.md\`), and no Access note matches that origin.`,
      ...(sharedNote && sharedOrigin
        ? [`Shared note \`${sharedNote.key}\` (for \`${sharedOrigin}\`) is not used because credentials are never carried across origins.`]
        : []),
      `Add a note to \`.qa/access.local.md\`, for example:\n${skeleton}`,
      ...(!roleBound ? ["If this Case requires no login, re-run with `--unauthenticated`."] : []),
    ].join(" "),
  };
}

/**
 * Counts approximate steps + preconditions in a raw `### tc_<8>` block to compute action cap.
 * @param {string} rawBlock
 * @returns {number}
 */
function countActionCapUnits(rawBlock) {
  const lines = normalizeText(rawBlock).split("\n");
  let count = 0;
  for (const line of lines) {
    if (/^\s*(?:\d+[.)]|[-*])\s+\S/.test(line)) count++;
  }
  return Math.max(1, count);
}

/**
 * Resolves candidate Case nodes when `--plan` is omitted (`<scope...>` and/or `--feature`).
 * @param {Graph} graph
 * @param {readonly string[]} scopeTokens
 * @param {readonly string[]} featureFilters
 * @returns {CaseNode[]}
 */
function selectScopeCases(graph, scopeTokens, featureFilters) {
  const allCases = graph.nodes
    .filter(/** @returns {n is CaseNode} */ (n) => n.kind === "case")
    .sort((a, b) => byCodeUnit(a.id, b.id));

  /** @type {CaseNode[]} */
  let scoped;
  if (scopeTokens.length === 0) {
    scoped = allCases;
  } else {
    /** @type {Map<string, CaseNode>} */
    const matched = new Map();
    for (const rawToken of scopeTokens) {
      const token = toPosix(rawToken).replace(/^\.\//, "");
      if (CASE_ID.test(token)) {
        const node = lookup(graph, token);
        if (node?.kind === "case") matched.set(node.id, node);
        continue;
      }
      if (RULE_ID.test(token)) {
        for (const c of allCases) {
          if (outbound(graph, c.id).some((e) => e.type !== "dependency" && e.to === token)) {
            matched.set(c.id, c);
          }
        }
        continue;
      }
      for (const c of allCases) {
        if (
          c.feature === token ||
          c.path === token ||
          c.path === `features/${token}`
        ) {
          matched.set(c.id, c);
        }
      }
    }
    scoped = [...matched.values()].sort((a, b) => byCodeUnit(a.id, b.id));
  }

  if (featureFilters.length > 0) {
    const fSet = new Set(featureFilters);
    scoped = scoped.filter((c) => fSet.has(c.feature));
  }
  return scoped;
}

/**
 * Executes `qa.mjs execute task-plan <task-id> [--depth <direct|regression|full>] [--feature <slug>...] [--out <file>]`.
 * @param {ExecuteDeps} deps
 * @param {readonly string[]} args
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runTaskPlan(deps, [taskId], ctx) {
  const rawDepth = readOptionalStringOption(ctx, "depth", "task-plan") ?? "full";
  if (!/** @type {readonly string[]} */ (TASK_PLAN_DEPTHS).includes(rawDepth)) {
    throw usageError(`Invalid \`--depth\` value \`${rawDepth}\`; expected one of ${TASK_PLAN_DEPTHS.join(", ")}.`, {
      mode: "execute",
      action: "task-plan",
      option: "depth",
    });
  }
  const depth = /** @type {TaskPlanDepth} */ (rawDepth);
  const featureFilters = readValuesOption(ctx, "feature", "task-plan");
  const outOpt = readOptionalStringOption(ctx, "out", "task-plan");

  if (!isValidTaskId(taskId)) {
    return refuse("task-plan", {
      code: "invalid_task_id",
      task_id: taskId,
      hint: `Invalid task ID \`${taskId}\`.`,
    });
  }

  const working = deps.loadWorkingGraph(ctx.root, deps.fs);
  if ("refusal" in working) return refuse("task-plan", working.refusal);
  const incomplete = checkComplete("target", working);
  if (incomplete) return refuse("task-plan", incomplete);

  const auditRes = loadActiveAuditDoc(deps, ctx.root, taskId, { archivedCode: "audit_archived_immutable" });
  if (!auditRes.ok) return refuse("task-plan", auditRes.refusal);

  const repo = deps.git.repositoryOf(ctx.root);
  /** @type {string | null} */
  const headCommit = repo ? deps.git.resolveCommit(repo.top, "HEAD") : null;
  /** @type {string | null} */
  const headSha = repo && headCommit ? headCommit : null;
  /** @type {boolean | null} */
  const qaDirty = repo && headCommit ? isQaDirDirty(deps, repo) : null;

  /** @type {string | null} */
  let absOut = null;
  if (outOpt !== undefined) {
    absOut = resolve(ctx.cwd, outOpt);
    const repoBoundary = repo?.top ?? dirname(resolve(ctx.root));
    if (isProofOutForbidden(deps, [repoBoundary, ctx.root], absOut)) {
      return refuse("task-plan", {
        code: "task_plan_out_in_repo",
        out_path: outOpt,
        hint: "Refusing `--out` inside the repository root or `.qa/` or via an unsafe symlink; write the task plan outside the repository (such as `/tmp/task-plan.md`).",
      });
    }
  }

  const siblings = loadActiveAudits(deps, ctx.root, taskId);
  const synthesized = synthesizeTaskPlan({
    targetGraph: working.graph,
    audit: auditRes.doc,
    siblingAudits: siblings.audits,
    depth,
    featureFilters,
  });

  const { scrub, scrubConventions } = createConventionsScrubber(deps, ctx.root);
  const conventions = readConventionsTopics(deps, ctx.root, EXECUTE_CONVENTIONS_TOPICS, scrubConventions);
  const scrubbedPlan = scrubSynthesizedTaskPlan(synthesized, scrub);
  const sortedWarnings = sortPlanWarnings([
    ...siblings.warnings.map((w) => ({ ...w, hint: scrub(w.hint) })),
    ...scrubbedPlan.warnings,
  ]);
  const planForRender = { ...scrubbedPlan, warnings: sortedWarnings };
  const mdText = scrub(
    renderTaskPlanMarkdown({
      plan: planForRender,
      head_sha: headSha,
      qa_dirty: qaDirty,
      generated_at: deps.now().toISOString(),
    }),
  );

  const platform = deps.platform ?? process.platform;
  /** @type {string} */
  let taskPlanPath;
  if (absOut !== null) {
    const outRes = deps.writeTaskPlanOut
      ? deps.writeTaskPlanOut(absOut, mdText)
      : defaultWriteTaskPlanOut(deps, absOut, mdText, platform);
    if (!outRes.ok) return refuse("task-plan", outRes.refusal);
    taskPlanPath = outRes.path;
  } else {
    const scopeKey = planForRender.feature_filters.length > 0 ? planForRender.feature_filters.join(",") : "all";
    const tempRes = (deps.writeTaskPlanTemp ?? writeTaskPlanTempFile)({
      qaRoot: ctx.root,
      taskId,
      depth,
      scopeKey,
      content: mdText,
      env: ctx.env,
      platform,
    });
    if (!tempRes.ok) return refuse("task-plan", tempRes.refusal);
    taskPlanPath = tempRes.path;
  }

  return {
    exit: 0,
    json: {
      mode: "execute",
      action: "task-plan",
      ok: true,
      task_id: planForRender.task_id,
      depth: planForRender.depth,
      feature_filters: planForRender.feature_filters,
      head_sha: headSha,
      qa_dirty: qaDirty,
      task_plan_path: taskPlanPath,
      counts: planForRender.counts,
      excluded_by_depth: planForRender.excluded_by_depth,
      excluded_by_feature_count: planForRender.excluded_by_feature_count,
      cases: planForRender.cases,
      uncovered_impacts: planForRender.uncovered_impacts,
      test_hints: planForRender.test_hints,
      warnings: sortedWarnings,
      conventions,
    },
  };
}

/**
 * Executes `qa.mjs execute plan [...]`.
 * @param {ExecuteDeps} deps
 * @param {string[]} positionals
 * @param {V2Context} ctx
 * @returns {Promise<V2Result>}
 */
async function runPlan(deps, positionals, ctx) {
  const planId = readOptionalStringOption(ctx, "plan", "plan");
  const taskId = readOptionalStringOption(ctx, "task", "plan");
  const rawDepth = readOptionalStringOption(ctx, "depth", "plan");
  const sourceCount = [planId !== undefined, taskId !== undefined, positionals.length > 0].filter(Boolean).length;
  if (sourceCount > 1) {
    throw usageError("Pass at most one of `--plan <release-id>`, `--task <task-id>`, or `<scope...>`, not multiple.", {
      mode: "execute",
      action: "plan",
    });
  }
  if (rawDepth !== undefined && taskId === undefined) {
    throw usageError("`--depth` requires `--task <task-id>`.", {
      mode: "execute",
      action: "plan",
      option: "depth",
    });
  }
  if (rawDepth !== undefined && !/** @type {readonly string[]} */ (TASK_PLAN_DEPTHS).includes(rawDepth)) {
    throw usageError(`Invalid \`--depth\` value \`${rawDepth}\`; expected one of ${TASK_PLAN_DEPTHS.join(", ")}.`, {
      mode: "execute",
      action: "plan",
      option: "depth",
    });
  }
  const taskDepth = /** @type {TaskPlanDepth} */ (rawDepth ?? "full");

  /** @type {PriorityFilterValue[]} */
  const priorityFilters = [];
  for (const rawP of readValuesOption(ctx, "priority", "plan")) {
    const p = normalizePriorityFilter(rawP);
    if (p === null) {
      throw usageError(`Invalid \`--priority\` value \`${rawP}\`; expected one of ${PRIORITY_FILTER_VALUES.join(", ")}.`, {
        mode: "execute",
        action: "plan",
        option: "priority",
      });
    }
    priorityFilters.push(p);
  }

  /** @type {RiskTier[]} */
  const riskFilters = [];
  for (const r of readValuesOption(ctx, "risk", "plan")) {
    if (!/** @type {readonly string[]} */ (RISK_TIERS).includes(r)) {
      throw usageError(`Invalid \`--risk\` value \`${r}\`; expected one of ${RISK_TIERS.join(", ")}.`, {
        mode: "execute",
        action: "plan",
        option: "risk",
      });
    }
    riskFilters.push(/** @type {RiskTier} */ (r));
  }

  /** @type {Disposition[]} */
  const dispositionFilters = [];
  for (const d of readValuesOption(ctx, "disposition", "plan")) {
    if (!/** @type {readonly string[]} */ (DISPOSITIONS).includes(d)) {
      throw usageError(`Invalid \`--disposition\` value \`${d}\`; expected one of ${DISPOSITIONS.join(", ")}.`, {
        mode: "execute",
        action: "plan",
        option: "disposition",
      });
    }
    dispositionFilters.push(/** @type {Disposition} */ (d));
  }

  if (planId === undefined && taskId === undefined && (riskFilters.length > 0 || dispositionFilters.length > 0)) {
    throw usageError("`--risk` and `--disposition` require `--plan <release-id>` or `--task <task-id>` and cannot be used in standalone mode.", {
      mode: "execute",
      action: "plan",
      option: riskFilters.length > 0 ? "risk" : "disposition",
    });
  }
  if ((planId !== undefined || taskId !== undefined) && dispositionFilters.includes("verified_skip")) {
    throw usageError("`--disposition verified_skip` is not runnable in `execute plan`; pass `manual_required` or `automated_conditional`.", {
      mode: "execute",
      action: "plan",
      option: "disposition",
    });
  }

  if (taskId !== undefined && !isValidTaskId(taskId)) {
    return refuse("plan", {
      code: "invalid_task_id",
      task_id: taskId,
      hint: `Invalid task ID \`${taskId}\`.`,
    });
  }

  const featureFilters = readValuesOption(ctx, "feature", "plan");
  const explicitTarget = readOptionalStringOption(ctx, "target", "plan");
  const rawMode = readOptionalStringOption(ctx, "mode", "plan") ?? "auto";
  if (!isValidExecutionMode(rawMode)) {
    throw usageError(`Invalid \`--mode\` value \`${rawMode}\`; expected one of ${EXECUTION_MODES.join(", ")}.`, {
      mode: "execute",
      action: "plan",
      option: "mode",
    });
  }
  const requestedMode = /** @type {ExecutionMode} */ (rawMode);

  const optRole = readOptionalStringOption(ctx, "role", "plan");
  const optDefaultRole = readOptionalStringOption(ctx, "default-role", "plan");
  const optUnauthenticated = ctx.options.unauthenticated === true;
  const roleFlagCount = [optRole !== undefined, optDefaultRole !== undefined, optUnauthenticated].filter(Boolean).length;
  if (roleFlagCount > 1) {
    throw usageError("Pass at most one of `--role`, `--default-role`, or `--unauthenticated`.", {
      mode: "execute",
      action: "plan",
    });
  }

  const working = deps.loadWorkingGraph(ctx.root, deps.fs);
  if ("refusal" in working) return refuse("plan", working.refusal);
  const incomplete = checkComplete("target", working);
  if (incomplete) return refuse("plan", incomplete);

  // Pin `ExecutionDoc.commit_sha` / `ExecuteRunManifest.commit_sha` to the QA/automation repository HEAD (ADR-0085).
  const inspectedRepo = inspectRepoWithFallback(ctx.root, deps.git.inspectRepository, deps.git.repositoryOf);
  const repo = inspectedRepo.ok ? inspectedRepo.repo : null;
  const repoGitError = !inspectedRepo.ok && inspectedRepo.reason ? scrubGitStderr(inspectedRepo.reason) : null;
  if (!repo) {
    return refuse("plan", {
      code: "not_a_git_repo",
      ...(repoGitError && { git_error: repoGitError }),
      hint: repoGitError
        ? `Execution planning requires a git repository (${repoGitError}). Run inside a git checkout.`
        : "Execution planning requires a git repository. Run inside a git checkout.",
    });
  }
  const headCommit = deps.git.resolveCommit(repo.top, "HEAD");
  if (!headCommit) {
    return refuse("plan", {
      code: "unborn_head",
      hint: "Repository HEAD has no commits yet. Make an initial commit before running `execute plan`.",
    });
  }

  const dirty = isNonQaWorkingTreeDirty(deps, repo, headCommit);
  const warnings = dirty ? ["working_tree_dirty"] : [];

  let projectRawText = "";
  try {
    projectRawText = deps.fs.readFile(join(ctx.root, "project.md"), "utf8");
  } catch {
    projectRawText = "";
  }
  const execConfig = readExecuteProjectConfig(projectRawText);
  const runnerConfig = readRunnerProjectSlice(projectRawText);

  /** @type {Array<{ node: CaseNode, priority: CasePriority | null, risk_tier: RiskTier | null, inclusion_sources: InclusionSource[] | null, disposition: "manual_required" | "automated_conditional", impact_context?: ImpactContextEntry[] }>} */
  const rawScheduled = [];
  /** @type {PlanTestHint[]} */
  let testHints = [];
  /** @type {{ count: number, case_ids: string[], hint: string } | null} */
  let unclassifiedExcluded = null;
  /** @type {SynthesizedTaskPlan | null} */
  let synthesizedTask = null;
  /** @type {PlanSynthesisWarning[]} */
  let taskPlanWarnings = [];
  /** @type {string | null} */
  let taskPlanMarkdown = null;

  if (planId !== undefined) {
    const planCasesCtx = {
      ...ctx,
      options: {
        ...(priorityFilters.length > 0 && { priority: priorityFilters }),
        ...(riskFilters.length > 0 && { risk: riskFilters }),
        ...(dispositionFilters.length > 0 && { disposition: dispositionFilters }),
        ...(featureFilters.length > 0 && { feature: featureFilters }),
      },
    };
    const planActions = planMode(PLAN_DEFAULT_DEPS).actions;
    if (!planActions) {
      return refuse("plan", { code: "execute_invalid_payload", hint: "Plan mode actions are unavailable." });
    }
    const planRes = await planActions.cases.run([planId], planCasesCtx);
    if (planRes.exit !== 0) {
      const firstRefusal = Array.isArray(planRes.json.refusals) && planRes.json.refusals.length > 0
        ? /** @type {ExecuteRefusal} */ (planRes.json.refusals[0])
        : { code: "execute_invalid_payload", hint: `Failed to evaluate release plan \`${planId}\`.` };
      return refuse("plan", firstRefusal);
    }
    const planCases = /** @type {PlanCaseRow[]} */ (Array.isArray(planRes.json.cases) ? planRes.json.cases : []);
    testHints = /** @type {PlanTestHint[]} */ (Array.isArray(planRes.json.test_hints) ? planRes.json.test_hints : []);
    const planWarnings = Array.isArray(planRes.json.warnings) ? planRes.json.warnings : [];
    const unclWarn = planWarnings.find((w) => isPlainObject(w) && w.code === "unclassified_cases_excluded");
    if (
      unclWarn &&
      typeof unclWarn.count === "number" &&
      Array.isArray(unclWarn.case_ids) &&
      typeof unclWarn.hint === "string"
    ) {
      unclassifiedExcluded = {
        count: unclWarn.count,
        case_ids: [...unclWarn.case_ids],
        hint: unclWarn.hint,
      };
      if (!warnings.includes("unclassified_cases_excluded")) {
        warnings.push("unclassified_cases_excluded");
      }
    }
    for (const row of planCases) {
      if (row.disposition === "verified_skip") continue;
      const node = lookup(working.graph, row.id);
      if (node?.kind !== "case") continue;
      rawScheduled.push({
        node,
        priority: row.priority ?? node.priority ?? null,
        risk_tier: row.risk_tier ?? null,
        inclusion_sources: Array.isArray(row.inclusion_sources) ? [...row.inclusion_sources] : null,
        disposition: row.disposition === "automated_conditional" ? "automated_conditional" : "manual_required",
      });
    }
  } else if (taskId !== undefined) {
    const auditRes = loadActiveAuditDoc(deps, ctx.root, taskId, { archivedCode: "audit_archived_immutable" });
    if (!auditRes.ok) return refuse("plan", auditRes.refusal);

    const siblings = loadActiveAudits(deps, ctx.root, taskId);
    const rawTaskPlan = synthesizeTaskPlan({
      targetGraph: working.graph,
      audit: auditRes.doc,
      siblingAudits: siblings.audits,
      depth: taskDepth,
      featureFilters,
    });
    const scrub = makeScrubber(deps, ctx.root);
    synthesizedTask = scrubSynthesizedTaskPlan(rawTaskPlan, scrub);
    testHints = synthesizedTask.test_hints;

    const filtered = filterPlanCases({
      cases: synthesizedTask.cases,
      priorityFilters,
      riskFilters,
      dispositionFilters,
      featureFilters,
    });
    if (filtered.unclassifiedWarning !== null) {
      unclassifiedExcluded = {
        count: filtered.unclassifiedWarning.count,
        case_ids: filtered.unclassifiedWarning.case_ids,
        hint: filtered.unclassifiedWarning.hint,
      };
    }

    taskPlanWarnings = sortPlanWarnings([
      ...siblings.warnings.map((w) => ({ ...w, hint: scrub(w.hint) })),
      ...synthesizedTask.warnings,
      ...(filtered.unclassifiedWarning ? [filtered.unclassifiedWarning] : []),
    ]);
    for (const w of taskPlanWarnings) {
      if (!warnings.includes(w.code)) warnings.push(w.code);
    }

    const qaDirty = isQaDirDirty(deps, repo);
    taskPlanMarkdown = scrub(
      renderTaskPlanMarkdown({
        plan: { ...synthesizedTask, warnings: taskPlanWarnings },
        head_sha: headCommit,
        qa_dirty: qaDirty,
        generated_at: deps.now().toISOString(),
      }),
    );

    for (const row of filtered.cases) {
      if (row.disposition === "verified_skip") continue;
      const node = lookup(working.graph, row.id);
      if (node?.kind !== "case") continue;
      rawScheduled.push({
        node,
        priority: row.priority ?? node.priority ?? null,
        risk_tier: row.risk_tier ?? null,
        inclusion_sources: Array.isArray(row.inclusion_sources) ? [...row.inclusion_sources] : null,
        disposition: row.disposition === "automated_conditional" ? "automated_conditional" : "manual_required",
        impact_context: row.impact_context,
      });
    }
  } else {
    const selectedCases = selectScopeCases(working.graph, positionals, featureFilters);
    testHints = collectActiveAuditTestHints(deps, ctx.root);
    const pSet = new Set(priorityFilters);
    /** @type {string[]} */
    const excludedUnclassifiedIds = [];

    for (const node of selectedCases) {
      if (pSet.size > 0) {
        if (node.priority === null) {
          if (!pSet.has("unclassified")) {
            excludedUnclassifiedIds.push(node.id);
            continue;
          }
        } else if (!pSet.has(node.priority)) {
          continue;
        }
      }
      rawScheduled.push({
        node,
        priority: node.priority,
        risk_tier: null,
        inclusion_sources: null,
        disposition: node.automates.length > 0 ? "automated_conditional" : "manual_required",
      });
    }

    if (excludedUnclassifiedIds.length > 0) {
      excludedUnclassifiedIds.sort(byCodeUnit);
      unclassifiedExcluded = {
        count: excludedUnclassifiedIds.length,
        case_ids: excludedUnclassifiedIds,
        hint: `${excludedUnclassifiedIds.length} unclassified Test Case(s) have no static priority and were excluded by \`--priority\`. Classify them via \`/qa-design\` or pass \`--priority unclassified\`.`,
      };
      if (!warnings.includes("unclassified_cases_excluded")) {
        warnings.push("unclassified_cases_excluded");
      }
    }

    /** @type {Readonly<Record<CasePriority, number>>} */
    const staticRank = { P0: 0, P1: 1, P2: 2, P3: 3 };
    rawScheduled.sort((a, b) => {
      const pA = a.priority !== null ? (staticRank[a.priority] ?? 99) : 99;
      const pB = b.priority !== null ? (staticRank[b.priority] ?? 99) : 99;
      return pA - pB || byCodeUnit(a.node.id, b.node.id);
    });
  }

  const conventions = readConventionsTopics(deps, ctx.root, EXECUTE_CONVENTIONS_TOPICS);
  const emptyAccessSet = { shared: null, local: null, notes: [], all: [], refusal: null };
  if (taskId !== undefined && synthesizedTask !== null && rawScheduled.length === 0) {
    const localSummary = summarizeLocalState(ctx.root, ctx.overlay ?? emptyOverlayState(ctx.project), emptyAccessSet);
    return {
      exit: 0,
      json: {
        mode: "execute",
        action: "plan",
        ok: true,
        run_dir: null,
        task_id: taskId,
        task_plan_path: null,
        commit_sha: headCommit,
        dirty,
        warnings,
        target: null,
        local: localSummary,
        unclassified_cases_excluded: unclassifiedExcluded,
        other_target_excluded: null,
        automated: [],
        manual_queue: [],
        cases: [],
        uncovered_impacts: synthesizedTask.uncovered_impacts,
        excluded_by_depth: synthesizedTask.excluded_by_depth,
        excluded_by_feature_count: synthesizedTask.excluded_by_feature_count,
        task_plan_warnings: taskPlanWarnings,
        conventions,
        follow_ups: [],
      },
    };
  }

  const targetRes = partitionCasesByTarget(ctx, execConfig, rawScheduled, explicitTarget);
  if (!targetRes.ok) return refuse("plan", targetRes.refusal);
  const target = targetRes.target;
  const scheduled = targetRes.scheduled;
  const otherTargetExcluded = targetRes.other_target_excluded;
  if (otherTargetExcluded !== null && !warnings.includes("other_target_excluded")) {
    warnings.push("other_target_excluded");
  }

  if (taskId !== undefined && synthesizedTask !== null && scheduled.length === 0) {
    const localSummary = summarizeLocalState(ctx.root, ctx.overlay ?? emptyOverlayState(ctx.project), emptyAccessSet);
    return {
      exit: 0,
      json: {
        mode: "execute",
        action: "plan",
        ok: true,
        run_dir: null,
        task_id: taskId,
        task_plan_path: null,
        commit_sha: headCommit,
        dirty,
        warnings,
        target: { slug: target.slug, origin: target.origin },
        local: localSummary,
        unclassified_cases_excluded: unclassifiedExcluded,
        other_target_excluded: otherTargetExcluded,
        automated: [],
        manual_queue: [],
        cases: [],
        uncovered_impacts: synthesizedTask.uncovered_impacts,
        excluded_by_depth: synthesizedTask.excluded_by_depth,
        excluded_by_feature_count: synthesizedTask.excluded_by_feature_count,
        task_plan_warnings: taskPlanWarnings,
        conventions,
        follow_ups: [],
      },
    };
  }

  const accessSet = deps.readAccessSet(ctx.root, { checkStanding: false, validate: false });
  if (accessSet.refusal !== null) return refuse("plan", accessSet.refusal);
  const accessNotes = accessSet.notes;
  const sharedAccessNotes = (accessSet.shared?.access_notes ?? []).map((e) => ({
    ...e.data,
    key: e.key,
    rel: e.rel,
    source: e.source,
    line: e.line,
  }));
  const sharedNoteKeys = new Set(sharedAccessNotes.map((n) => n.key));
  const localNoteKeys = new Set((accessSet.local?.access_notes ?? []).map((e) => e.key));
  const sharedTargetUrl = (ctx.sharedProject ?? ctx.project).targets[target.slug];
  let sharedOrigin = null;
  if (sharedTargetUrl) {
    try {
      sharedOrigin = new URL(sharedTargetUrl).origin;
    } catch {
      sharedOrigin = null;
    }
  }
  /** @type {Map<string, Map<string, { rawBlock: string }>>} */
  const rawBlockCache = new Map();
  /** @param {string} relPath @param {string} caseId @returns {string} */
  const getRawCaseBlock = (relPath, caseId) => {
    let fileMap = rawBlockCache.get(relPath);
    if (!fileMap) {
      try {
        const text = deps.fs.readFile(join(ctx.root, ...relPath.split("/")), "utf8");
        fileMap = extractRawCaseBlocks(relPath, text);
      } catch {
        fileMap = new Map();
      }
      rawBlockCache.set(relPath, fileMap);
    }
    return fileMap.get(caseId)?.rawBlock ?? "";
  };

  const automatedEntries = scheduled.filter((s) => s.disposition === "automated_conditional");
  const manualEntries = scheduled.filter((s) => s.disposition === "manual_required");

  /** @type {ManualQueueItem[]} */
  const manualQueue = [];
  let usedLocalManualNote = false;
  for (let i = 0; i < manualEntries.length; i++) {
    const entry = manualEntries[i];
    const c = entry.node;
    const rawBlock = getRawCaseBlock(c.path, c.id);
    const { verifiesRules, ruleFeatures } = collectCaseRuleContext(working.graph, c.id);
    const noNoteRefusal = buildLocalNoAccessNoteRefusal({
      target,
      sharedOrigin,
      accessNotes,
      sharedAccessNotes,
      rawBlock,
      caseTitle: c.title,
      verifiesRules,
      optRole,
      optDefaultRole,
      optUnauthenticated,
    });
    if (noNoteRefusal !== null) {
      return refuse("plan", { ...noNoteRefusal, case_id: c.id });
    }
    const roleRes = resolveCaseRole({
      notes: accessNotes,
      targetOrigin: target.origin,
      caseText: rawBlock,
      caseTitle: c.title,
      verifiesRules,
      ...(optRole !== undefined && { role: optRole }),
      ...(optDefaultRole !== undefined && { defaultRole: optDefaultRole }),
      ...(optUnauthenticated && { unauthenticated: true }),
    });
    if (!roleRes.ok) {
      return refuse("plan", { ...roleRes.refusal, case_id: c.id });
    }
    const { resolution } = roleRes;
    if (resolution.note !== null && localNoteKeys.has(resolution.note.key)) {
      usedLocalManualNote = true;
    }
    const noteIsHeaderOnly = resolution.note !== null && isHeaderOnly(resolution.note);
    const targetMode = execConfig.execute.target_modes[target.slug];
    const resolvedCaseMode = requestedMode === "browser"
      ? "browser"
      : requestedMode === "api"
        ? "api"
        : (noteIsHeaderOnly || targetMode === "api" ? "api" : "browser");

    manualQueue.push({
      id: `ex_${i + 1}`,
      case_id: c.id,
      feature: c.feature,
      path: c.path,
      title: c.title,
      priority: entry.priority,
      risk_tier: entry.risk_tier,
      inclusion_sources: entry.inclusion_sources,
      target: target.slug,
      origin: target.origin,
      mode: resolvedCaseMode,
      role: resolution.role,
      note_key: resolution.note?.key ?? null,
      ...(resolution.note !== null && { note_in_shared: sharedNoteKeys.has(resolution.note.key) }),
      resolution_tier: resolution.tier,
      kind: resolution.kind,
      cap: 10 + 5 * countActionCapUnits(rawBlock),
      rule_features: ruleFeatures,
      ...(entry.impact_context !== undefined && { impact_context: entry.impact_context }),
      status: "queued",
    });
  }

  // Lazy Playwright CLI check: only when mode === "browser" or (mode === "auto" && browserManualCases.length > 0).
  const browserManualCases = manualQueue.filter((m) => m.mode === "browser");
  /** @type {string | null} */
  let playwrightCli = null;
  if (requestedMode === "browser" || (requestedMode === "auto" && browserManualCases.length > 0)) {
    const platformContext = deps.platformContext ? { env: ctx.env, ...deps.platformContext } : { env: ctx.env };
    const cli = deps.playwrightCliVersion(ctx.env, platformContext);
    if (cli.status === "missing") {
      return refuse("plan", {
        code: "playwright_unavailable",
        upgrade: UPGRADE_PLAYWRIGHT_CLI,
        hint: `\`playwright-cli\` is not on PATH. Install it with \`${UPGRADE_PLAYWRIGHT_CLI}\`.`,
      });
    }
    if (cli.status === "refused") {
      return refuse("plan", {
        code: "playwright_unavailable",
        check: cli.refusal.code,
        hint: cli.refusal.message,
      });
    }
    if (cli.status === "old") {
      return refuse("plan", {
        code: "playwright_unavailable",
        ...(cli.found && { found: cli.found }),
        ...(cli.failure && { failure: cli.failure }),
        minimum: MIN_PLAYWRIGHT_CLI,
        upgrade: UPGRADE_PLAYWRIGHT_CLI,
        hint: `\`playwright-cli\` ${cli.found ?? ""} is older than ${MIN_PLAYWRIGHT_CLI}. Upgrade with \`${UPGRADE_PLAYWRIGHT_CLI}\`.`,
      });
    }
    playwrightCli = cli.version;
  }

  // Create `<run-dir>` under `$TMPDIR/qa-skills/runs/<run-id>/` only after all preflight checks pass.
  const runId = deps.newRunId();
  const runDir = join(deps.tmpdir(), "qa-skills", "runs", runId);
  deps.fs.mkdir(runDir, { recursive: true });

  /** @type {string | null} */
  let taskPlanPath = null;
  if (taskId !== undefined && taskPlanMarkdown !== null) {
    taskPlanPath = join(runDir, "task-plan.md");
    deps.fs.writeFile(taskPlanPath, taskPlanMarkdown);
  }

  // Execute `automated_conditional` cases via leaf `code-index.mjs` + `stack.mjs` + `runners/index.mjs` + `test-runner.mjs`.
  /** @type {Array<ExecutionAutomationEntry & { case_ids: string[], failure_kind?: "target_unreachable" | "test_failure" }>} */
  const automatedResults = [];
  /** @type {Set<string>} */
  const failedCaseIds = new Set();
  let ranAnySelection = false;

  if (automatedEntries.length > 0) {
    /** @type {Map<string, Set<string>>} */
    const casesByAutKey = new Map();
    for (const entry of automatedEntries) {
      for (const autKey of entry.node.automates) {
        let set = casesByAutKey.get(autKey);
        if (!set) {
          set = new Set();
          casesByAutKey.set(autKey, set);
        }
        set.add(entry.node.id);
      }
    }
    const sortedAutKeys = [...casesByAutKey.keys()].sort(byCodeUnit);
    const adapter = resolveAdapter(runnerConfig.stack, repo.top).adapter;
    const codeIndex = adapter
      ? buildCodeIndex(
          repo.top,
          runnerConfig.module_paths,
          runnerConfig.annotation_map,
          adapter,
          keyPatterns({ autPattern: ctx.project.automationKey }),
        )
      : null;

    /** @type {KnownSecretInput[]} */
    let knownSecrets = [];
    try {
      knownSecrets = withTrimmedSecrets(deps.scrub.loadKnownSecrets(ctx.root).entries);
    } catch {
      knownSecrets = [];
    }

    const platformContext = deps.platformContext ? { env: ctx.env, ...deps.platformContext } : undefined;
    let invocation = 1;
    for (const autKey of sortedAutKeys) {
      const caseIds = [...(casesByAutKey.get(autKey) ?? [])].sort(byCodeUnit);
      const fn = codeIndex?.functions.find((f) => f.automationKeys.some((k) => k.key === autKey)) ?? null;
      const finishedAt = deps.now().toISOString();

      if (!runnerConfig.test_runner) {
        automatedResults.push({
          key: autKey,
          status: "blocked",
          finished_at: finishedAt,
          diagnostics: ["Set `test_runner` in `project.md` with `/qa-init` so Automations can run."],
          case_ids: caseIds,
        });
        continue;
      }
      if (!fn) {
        automatedResults.push({
          key: autKey,
          status: "blocked",
          finished_at: finishedAt,
          diagnostics: [`Automation key \`@${autKey}\` was not found in the code index.`],
          case_ids: caseIds,
        });
        continue;
      }

      const titles = [...fn.classes.map((cls) => cls.name), fn.name];
      /** @type {AutomationSelection} */
      const selection = {
        id: autKey,
        stack: runnerConfig.stack?.root ?? ".",
        file: fn.file,
        line: fn.line,
        titles,
        package: fn.package,
        literal: !fn.parameterised && titles.every((t) => t.length > 0 && t.trim() === t && !/[›>\r\n]|\$\{/.test(t)),
        tagged: (runnerConfig.annotation_map.automation_key ?? []).includes("tag"),
      };
      const outDir = join(runDir, "automation", String(invocation++));
      deps.fs.mkdir(outDir, { recursive: true });
      ranAnySelection = true;
      const outcome = deps.runSelection({
        selection,
        runner: runnerConfig.test_runner,
        root: ctx.root,
        repo: repo.top,
        dir: outDir,
        origin: target.origin,
        env: ctx.env,
        retries: runnerConfig.automation_retries,
        ...(platformContext && { context: platformContext }),
      });
      const evaluated = automationResult(
        selection,
        outcome.parsed,
        outcome.selector || displaySelector(selection),
        runnerConfig.test_runner.target_env.length === 0,
        knownSecrets,
      );
      const targetUnreachable = isTargetUnreachableOutcome(outcome.parsed, evaluated, target.origin);
      if (targetUnreachable) {
        if (!warnings.includes("target_unreachable")) warnings.push("target_unreachable");
        automatedResults.push({
          key: autKey,
          status: "blocked",
          failure_kind: "target_unreachable",
          finished_at: deps.now().toISOString(),
          diagnostics: evaluated.diagnostics,
          case_ids: caseIds,
        });
      } else {
        if (evaluated.result === "failed") {
          for (const cid of caseIds) failedCaseIds.add(cid);
        }
        automatedResults.push({
          key: autKey,
          status: evaluated.result,
          ...(evaluated.result === "failed" && { failure_kind: "test_failure" }),
          finished_at: deps.now().toISOString(),
          diagnostics: evaluated.diagnostics,
          case_ids: caseIds,
        });
      }
    }
  }

  /** @type {string[]} */
  const followUps = failedCaseIds.size > 0
    ? [`/qa-codefix --run ${runDir}`, `/qa-bug --run ${runDir}`]
    : [];

  // Initialize `dispatch.json` exclusively via `../execute-state.mjs`.
  const dispatchState = newRunState({
    units: manualQueue.map((item) => ({ id: item.id })),
    chain: ["inherit"],
    cap: execConfig.concurrency_cap,
  });
  saveState(runDir, dispatchState);

  const usedLocalAutoNote = ranAnySelection && filterNotesByOrigin(accessNotes, target.origin).some((n) => n.source === "local");
  const localOverride = target.source === "local" || usedLocalManualNote || usedLocalAutoNote;
  const originAliases = localOriginAliases(ctx.sharedProject ?? ctx.project, ctx.project);
  const localSummary = summarizeLocalState(ctx.root, ctx.overlay ?? emptyOverlayState(ctx.project), accessSet);

  /** @type {ExecuteRunManifest} */
  const runManifest = {
    version: 2,
    run_id: runId,
    root: resolve(ctx.root),
    commit_sha: headCommit,
    dirty,
    warnings,
    target: { slug: target.slug, origin: target.origin },
    target_source: target.source,
    ...(localOverride && { local_override: true }),
    ...(originAliases.length > 0 && { local_origin_aliases: originAliases }),
    allowed_origins: target.allowedOrigins,
    mode: requestedMode,
    plan_id: planId ?? null,
    task_id: taskId ?? null,
    ...(taskPlanPath !== null && { task_plan_path: taskPlanPath }),
    ...(synthesizedTask !== null && { uncovered_impacts: synthesizedTask.uncovered_impacts }),
    created_at: deps.now().toISOString(),
    playwright_cli: playwrightCli,
    concurrency_cap: execConfig.concurrency_cap,
    automated: automatedResults,
    manual_queue: manualQueue,
    follow_ups: followUps,
    test_hints: testHints,
  };
  writeJsonAtomic(join(runDir, RUN_FILE), runManifest);

  return {
    exit: 0,
    json: {
      mode: "execute",
      action: "plan",
      ok: true,
      run_dir: runDir,
      ...(taskId !== undefined &&
        synthesizedTask !== null && {
          task_id: taskId,
          task_plan_path: taskPlanPath,
          uncovered_impacts: synthesizedTask.uncovered_impacts,
          excluded_by_depth: synthesizedTask.excluded_by_depth,
          excluded_by_feature_count: synthesizedTask.excluded_by_feature_count,
          task_plan_warnings: taskPlanWarnings,
        }),
      commit_sha: headCommit,
      dirty,
      warnings,
      target: { slug: target.slug, origin: target.origin },
      local: localSummary,
      unclassified_cases_excluded: unclassifiedExcluded,
      other_target_excluded: otherTargetExcluded,
      automated: automatedResults,
      manual_queue: manualQueue.map((item) => ({
        id: item.id,
        case_id: item.case_id,
        feature: item.feature,
        priority: item.priority,
        risk_tier: item.risk_tier,
        inclusion_sources: item.inclusion_sources,
        target: item.target,
        mode: item.mode,
        role: item.role,
        note_key: item.note_key,
        resolution: item.kind,
      })),
      conventions,
      follow_ups: followUps,
    },
  };
}

/**
 * Loads `<runDir>/run.json` and `dispatch.json` (`loadState`), mapping errors to `run_dir_invalid`.
 * @param {ExecuteDeps} deps
 * @param {string} rawDir
 * @param {string} cwd
 * @param {string} action
 * @returns {{ ok: true, runDir: string, manifest: ExecuteRunManifest, state: ExecuteDispatchState } | { ok: false, result: V2Result }}
 */
function loadRunAndDispatch(deps, rawDir, cwd, action) {
  const runDir = resolve(cwd, rawDir);
  if (!deps.fs.exists(runDir)) {
    return {
      ok: false,
      result: refuse(action, {
        code: "run_dir_invalid",
        dir: runDir,
        hint: `Run directory \`${runDir}\` does not exist; run \`qa.mjs execute plan\` first.`,
      }),
    };
  }
  const runRead = readRunFile(runDir, RUN_FILE, {
    by: "execute plan",
    restart: "execute plan",
    missing: `no ${RUN_FILE} in ${runDir}: run \`execute plan\` first`,
  });
  if (
    runRead.error ||
    !isPlainObject(runRead.value) ||
    runRead.value.version !== 2 ||
    typeof runRead.value.run_id !== "string" ||
    !Array.isArray(runRead.value.manual_queue)
  ) {
    return {
      ok: false,
      result: refuse(action, {
        code: "run_dir_invalid",
        dir: runDir,
        hint: runRead.error ?? `Invalid \`${RUN_FILE}\` in \`${runDir}\`.`,
      }),
    };
  }
  if (runRead.value.plan_id != null && runRead.value.task_id != null) {
    return {
      ok: false,
      result: refuse(action, {
        code: "run_dir_invalid",
        dir: runDir,
        hint: `Invalid \`${RUN_FILE}\` in \`${runDir}\`: \`plan_id\` and \`task_id\` cannot both be set.`,
      }),
    };
  }
  /** @type {ExecuteDispatchState} */
  let state;
  try {
    state = loadState(runDir);
  } catch (err) {
    if (isExecuteStateError(err)) {
      return {
        ok: false,
        result: refuse(action, {
          code: "run_dir_invalid",
          dir: runDir,
          hint: err.message,
        }),
      };
    }
    throw err;
  }
  return {
    ok: true,
    runDir,
    manifest: /** @type {ExecuteRunManifest} */ (runRead.value),
    state,
  };
}

/**
 * Builds `<run-dir>/brief.md` with scrubbed Case prose, `## White-Box Test Hints`,
 * conventions, and `qa.mjs tester` instructions.
 * @param {{
 *   manifest: ExecuteRunManifest,
 *   item: ManualQueueItem,
 *   caseProse: string,
 *   hints: readonly PlanTestHint[],
 *   conventionsSections: readonly ConventionsSection[],
 *   loginUser?: string | null,
 *   runDir: string,
 *   scrub: (text: unknown) => string,
 * }} input
 * @returns {string}
 */
function renderExecutionBrief({ manifest, item, caseProse, hints, conventionsSections, loginUser = null, runDir, scrub }) {
  const roleLabel = item.role ?? "-";
  const cliRoleArg = /\s/.test(roleLabel) ? JSON.stringify(roleLabel) : roleLabel;
  const qaMjsPath = join(import.meta.dirname, "..", "..", "qa.mjs");
  const lines = [
    `# Execution ${item.id} — ${item.case_id}`,
    "",
    "```yaml",
    `execution_id: ${item.id}`,
    `run_id: ${manifest.run_id}`,
    `case_id: ${item.case_id}`,
    `feature: ${item.feature}`,
    `target: ${item.target}`,
    `origin: ${item.origin}`,
    `mode: ${item.mode}`,
    `role: ${JSON.stringify(roleLabel)}`,
    `resolution: ${item.kind}`,
    `note_key: ${item.note_key === null ? "null" : item.note_key}`,
    `cap: ${item.cap}`,
    "```",
    "",
    "## Test Case",
    "",
    scrub(caseProse || `Case \`${item.case_id}\`: ${item.title}`),
    "",
  ];

  const impactEntries = item.impact_context ?? [];
  const uncoveredCount = manifest.uncovered_impacts?.length ?? 0;
  if (manifest.task_id != null && (impactEntries.length > 0 || uncoveredCount > 0)) {
    lines.push("## Impact Context", "");
    for (const entry of impactEntries) {
      const affectsText = entry.affects.length > 0 ? entry.affects.join(", ") : "none";
      const viaRulesText = entry.via_rules.length > 0 ? `; via ${entry.via_rules.join(", ")}` : "";
      lines.push(`- ${scrub(entry.impact_id)} [${scrub(entry.tier)}]: ${scrub(entry.summary)} (affects: ${scrub(affectsText)}${scrub(viaRulesText)})`);
    }
    if (uncoveredCount > 0) {
      const planPointer = manifest.task_plan_path ?? join(runDir, "task-plan.md");
      lines.push(`- Uncovered impacts (${uncoveredCount}): see \`${planPointer}\`.`);
    }
    lines.push("");
  }

  lines.push(
    "## White-Box Test Hints",
    "",
  );

  if (hints.length === 0) {
    lines.push("None.");
  } else {
    for (const h of hints) {
      lines.push(`- [${scrub(h.task_id)} ${scrub(h.finding_id)}] ${scrub(h.text)}`);
    }
  }

  if (conventionsSections.length > 0) {
    lines.push("", "## Team Conventions");
    for (const section of conventionsSections) {
      lines.push("", `#${section.heading}`, "", section.text);
    }
  }

  if (typeof loginUser === "string" && loginUser.trim() !== "") {
    lines.push(
      "",
      "## Role",
      "",
      `- Login identifier (\`identifiers.user\`): \`${scrub(loginUser.trim())}\` (use \`fill-password <ref>\` for the password; never ask for or print credentials).`,
    );
  }

  lines.push(
    "",
    "## Tester CLI",
    "",
    `- Browser: \`node "${qaMjsPath}" tester do ${item.id} ${cliRoleArg} <command> [<arg>...] --root "${manifest.root}" --dir "${runDir}"\``,
    `- HTTP: \`node "${qaMjsPath}" tester request ${item.id} ${cliRoleArg} <METHOD> <url> --root "${manifest.root}" --dir "${runDir}"\``,
    `- Report: \`node "${qaMjsPath}" tester report ${item.id} --root "${manifest.root}" --dir "${runDir}" --input <draft-file>\``,
    "",
    "## Report Grammar",
    "",
    "Open the report draft with a fenced `yaml` block, followed only by labeled paragraphs (no headings or extra code fences after the `yaml` block):",
    "",
    "```yaml",
    "result: passed # passed | failed | blocked",
    "reached: 1 # non-negative integer count of steps reached",
    "reason: \"...\" # required non-empty string when result is blocked; omit otherwise",
    "```",
    "",
    "- When `result` is `passed`, open body paragraphs with `**Seen.**` and `**Evidence.**` only (omit `**Expected.**` and `**Why.**`).",
    "- When `result` is `failed`, include non-empty `**Expected.**` and `**Seen.**`, plus optional `**Evidence.**` (omit `**Why.**`).",
    "- When `result` is `blocked`, include non-empty `**Why.**`, plus optional `**Evidence.**` (omit `**Expected.**` and `**Seen.**`).",
    "",
  );

  return lines.join("\n");
}

/**
 * Best-effort teardown of any open browser sessions recorded on an Execution guard.
 * @param {ExecuteDeps} deps
 * @param {string} qaRoot
 * @param {string} execDir
 * @param {ExecutionGuard} guard
 * @param {Record<string, string | undefined>} env
 * @param {{ markClosed?: boolean }} [options]
 */
function closeGuardBrowsers(deps, qaRoot, execDir, guard, env, { markClosed = false } = {}) {
  try {
    const loaded = deps.scrub.loadKnownSecrets(qaRoot);
    const knownSecrets = withTrimmedSecrets(loaded.entries);
    const headerNames = loaded.headerNames;
    let changed = false;
    for (const sess of guard.sessions ?? []) {
      if (sess.kind === "browser" && sess.setup) {
        try {
          closeBrowserSession(execDir, sess.name, env, undefined, knownSecrets, headerNames);
        } catch {
          // Best-effort browser session teardown.
        }
        sess.setup = false;
        changed = true;
      }
    }
    if (markClosed && !guard.closed) {
      guard.closed = true;
      changed = true;
    }
    if (changed) {
      writeGuard(execDir, guard);
    }
  } catch {
    // Best-effort guard closure.
  }
}

/**
 * Executes `qa.mjs execute next --dir <run-dir>`.
 * @param {ExecuteDeps} deps
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runNext(deps, ctx) {
  const rawDir = readOptionalStringOption(ctx, "dir", "next");
  if (rawDir === undefined) {
    throw usageError("`execute next` requires `--dir <run-dir>`.", { mode: "execute", action: "next" });
  }
  const loaded = loadRunAndDispatch(deps, rawDir, ctx.cwd, "next");
  if (!loaded.ok) return loaded.result;
  const { runDir, manifest, state } = loaded;

  const accessSet = deps.readAccessSet(manifest.root, { checkStanding: false, validate: false });
  if (accessSet.refusal !== null) return refuse("next", accessSet.refusal);
  const noLoginNoteKeys = new Set(accessSet.notes.filter((n) => isNoLogin(n)).map((n) => n.key));
  /** @param {ManualQueueItem} queueItem */
  const needsNoteLock = (queueItem) =>
    queueItem.kind !== "unauthenticated" && queueItem.note_key !== null && !noLoginNoteKeys.has(queueItem.note_key);

  const byId = new Map(manifest.manual_queue.map((item) => [item.id, item]));
  const room = state.cap - inFlight(state).length;
  const candidate = room > 0
    ? state.units.find((u) => {
        if (u.status !== "queued") return false;
        const item = byId.get(u.id);
        if (!item) return false;
        return !needsNoteLock(item) || (item.note_key !== null && !state.locks[item.note_key]);
      })
    : undefined;

  if (!candidate) {
    const anyPending = state.units.some((u) => u.status === "queued" || u.status === "in_flight");
    return {
      exit: 0,
      json: {
        mode: "execute",
        action: "next",
        ok: true,
        done: !anyPending,
        execution: null,
      },
    };
  }

  const item = /** @type {ManualQueueItem} */ (byId.get(candidate.id));
  if (needsNoteLock(item) && item.note_key !== null) {
    state.locks[item.note_key] = { mode: "exclusive", holders: [item.id] };
  }
  launch(state, candidate, deps.now().getTime());
  saveState(runDir, state);

  item.status = "in_flight";
  writeJsonAtomic(join(runDir, RUN_FILE), manifest);

  // Initialize `<run-dir>/executions/<id>/guard.json` so `qa.mjs tester` works immediately.
  const notes = accessSet.notes;
  /** @type {ParsedAccessNote | null} */
  const note = item.note_key ? notes.find((n) => n.key === item.note_key) ?? null : null;
  const loginUser = cliLoginUser(note);
  const roleLabel = item.role ?? "-";
  const slug = slugOf(roleLabel);
  const execDir = executionDir(runDir, item.id);
  deps.fs.mkdir(execDir, { recursive: true });
  /** @type {ExecutionGuard} */
  const guard = {
    id: item.id,
    run: manifest.run_id,
    origin: item.origin,
    root: manifest.root,
    ...(manifest.allowed_origins.length > 0 && { allowed_origins: manifest.allowed_origins }),
    cap: item.cap,
    used: 0,
    stopped: null,
    sessions: [
      {
        role: roleLabel,
        slug,
        name: `${manifest.run_id}-${item.id}-${slug}`,
        acc: item.note_key,
        setup: false,
        login_url: loginUrlOf(
          { identifiers: isMap(note?.identifiers) ? note.identifiers : undefined },
          item.origin,
        ),
        kind: item.mode === "api" ? "header-only" : "browser",
        ...(note?.header_via !== undefined && { header: true }),
        ...(loginUser && { user: /** @type {string} */ (loginUser) }),
      },
    ],
    log: [],
  };
  writeGuard(execDir, guard);

  let caseProse = "";
  try {
    const fileText = deps.fs.readFile(join(manifest.root, ...item.path.split("/")), "utf8");
    caseProse = extractRawCaseBlocks(item.path, fileText).get(item.case_id)?.rawBlock ?? "";
  } catch {
    caseProse = "";
  }

  const featureSet = new Set([item.feature, ...item.rule_features]);
  const matchingHints = manifest.test_hints.filter(
    (h) => h.features.length === 0 || h.features.some((f) => featureSet.has(f)),
  );
  const { scrub, scrubConventions } = createConventionsScrubber(deps, manifest.root);
  const conventionsSections = readConventionsTopics(deps, manifest.root, EXECUTE_CONVENTIONS_TOPICS, scrubConventions);
  const briefPath = join(runDir, "brief.md");
  deps.fs.writeFile(
    briefPath,
    renderExecutionBrief({
      manifest,
      item,
      caseProse,
      hints: matchingHints,
      conventionsSections,
      loginUser: loginUser ?? null,
      runDir,
      scrub,
    }),
  );

  return {
    exit: 0,
    json: {
      mode: "execute",
      action: "next",
      ok: true,
      done: false,
      execution: {
        id: item.id,
        note_key: item.note_key,
        role: item.role,
        resolution: item.kind,
        target: item.target,
        mode: item.mode,
        brief_path: briefPath,
        case_ids: [item.case_id],
      },
    },
  };
}

/**
 * Executes `qa.mjs execute record --dir <run-dir> --input <file>`.
 * @param {ExecuteDeps} deps
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runRecord(deps, ctx) {
  const rawDir = readOptionalStringOption(ctx, "dir", "record");
  if (rawDir === undefined) {
    throw usageError("`execute record` requires `--dir <run-dir>`.", { mode: "execute", action: "record" });
  }
  const rawInputOpt = readOptionalStringOption(ctx, "input", "record");
  if (rawInputOpt === undefined) {
    throw usageError("`execute record` requires `--input <file>`.", { mode: "execute", action: "record" });
  }

  const loaded = loadRunAndDispatch(deps, rawDir, ctx.cwd, "record");
  if (!loaded.ok) return loaded.result;
  const { runDir, manifest, state } = loaded;

  /** @type {unknown} */
  let payload;
  try {
    payload = JSON.parse(ctx.readInput());
  } catch (err) {
    if (isUsageError(err)) throw err;
    return refuse("record", {
      code: "execute_invalid_payload",
      hint: "`--input` file must contain valid JSON `{ execution_id, status, cases, summary?, report_path? }`.",
    });
  }

  if (
    !isPlainObject(payload) ||
    typeof payload.execution_id !== "string" ||
    payload.execution_id.trim() === "" ||
    typeof payload.status !== "string" ||
    !VALID_RECORD_STATUSES.has(payload.status) ||
    !Array.isArray(payload.cases) ||
    payload.cases.length === 0
  ) {
    return refuse("record", {
      code: "execute_invalid_payload",
      hint: "`execute record` requires `{ execution_id, status: passed|failed|blocked|incomplete, cases: [...] }`.",
    });
  }

  const executionId = payload.execution_id.trim();
  const status = /** @type {"passed" | "failed" | "blocked" | "incomplete"} */ (payload.status);
  const item = manifest.manual_queue.find((m) => m.id === executionId);
  const unit = state.units.find((u) => u.id === executionId);
  if (!item || !unit || unit.status !== "in_flight") {
    return refuse("record", {
      code: "execute_invalid_payload",
      execution_id: executionId,
      hint: `Execution \`${executionId}\` is not currently in flight in \`${runDir}\`.`,
    });
  }

  if (payload.summary !== undefined && typeof payload.summary !== "string") {
    return refuse("record", {
      code: "execute_invalid_payload",
      field: "summary",
      hint: "`summary` must be a string when provided.",
    });
  }

  if (payload.report_path !== undefined) {
    if (typeof payload.report_path !== "string" || payload.report_path.trim() === "") {
      return refuse("record", {
        code: "execute_invalid_payload",
        field: "report_path",
        hint: "`report_path` must be a non-empty file path when provided.",
      });
    }
    const absReport = resolve(ctx.cwd, payload.report_path.trim());
    if (!deps.fs.exists(absReport)) {
      return refuse("record", {
        code: "execute_invalid_payload",
        field: "report_path",
        path: payload.report_path,
        hint: `Report file \`${payload.report_path}\` does not exist.`,
      });
    }
    /** @type {string} */
    let text;
    try {
      text = deps.fs.readFile(absReport, "utf8");
      if (text.trim() === "") {
        return refuse("record", {
          code: "execute_invalid_payload",
          field: "report_path",
          hint: `Report file \`${payload.report_path}\` is empty.`,
        });
      }
    } catch {
      return refuse("record", {
        code: "execute_invalid_payload",
        field: "report_path",
        hint: `Report file \`${payload.report_path}\` cannot be read.`,
      });
    }
    const execDirForReport = executionDir(runDir, executionId);
    /** @type {ExecutionGuard | null} */
    let guard = null;
    try {
      guard = readGuard(execDirForReport);
    } catch (err) {
      return refuse("record", {
        code: "execute_invalid_payload",
        field: "report_path",
        hint: err instanceof Error ? err.message : `Cannot read execution guard in \`${execDirForReport}\`.`,
      });
    }
    if (guard !== null) {
      const reportCheck = validateTesterReportContent(text, guard);
      if (!reportCheck.ok) {
        return refuse("record", {
          code: "execute_invalid_payload",
          field: "report_path",
          problems: reportCheck.problems,
          hint: reportCheck.problems[0]?.message ?? "Report file does not match the v2 Tester report format.",
        });
      }
    }
  }

  /** @type {Array<{ id: string, status: "passed" | "failed" | "blocked" | "incomplete", seen: string | null, actual: string | null }>} */
  const recordedCases = [];
  for (const rawCase of payload.cases) {
    if (
      !isPlainObject(rawCase) ||
      typeof rawCase.id !== "string" ||
      !CASE_ID.test(rawCase.id) ||
      rawCase.id !== item.case_id ||
      typeof rawCase.status !== "string" ||
      !VALID_RECORD_STATUSES.has(rawCase.status) ||
      (rawCase.seen !== undefined && rawCase.seen !== null && typeof rawCase.seen !== "string") ||
      (rawCase.actual !== undefined && rawCase.actual !== null && typeof rawCase.actual !== "string")
    ) {
      return refuse("record", {
        code: "execute_invalid_payload",
        execution_id: executionId,
        hint: `Each \`cases[]\` entry must specify \`id: ${item.case_id}\`, valid \`status\`, and optional \`seen\`/\`actual\` strings.`,
      });
    }
    for (const field of /** @type {const} */ (["seen", "actual"])) {
      const value = rawCase[field];
      if (typeof value === "string" && value.length > EXECUTION_TEXT_MAX) {
        return refuse("record", {
          code: "execute_invalid_payload",
          execution_id: executionId,
          case_id: item.case_id,
          field,
          length: value.length,
          max: EXECUTION_TEXT_MAX,
          hint: `\`${field}\` exceeds ${EXECUTION_TEXT_MAX} characters (${value.length}); summarize concisely within ${EXECUTION_TEXT_MAX} characters.`,
        });
      }
    }
    recordedCases.push({
      id: rawCase.id,
      status: /** @type {"passed" | "failed" | "blocked" | "incomplete"} */ (rawCase.status),
      seen: typeof rawCase.seen === "string" ? rawCase.seen : null,
      actual: typeof rawCase.actual === "string" ? rawCase.actual : null,
    });
  }

  // Release Access note lock and settle dispatch unit via `../dispatch.mjs` + `../execute-state.mjs`.
  settle(state, unit, { status, usable: true, retryable: false }, deps.now().getTime());
  for (const [acc, held] of Object.entries(state.locks)) {
    held.holders = held.holders.filter((h) => h !== executionId);
    if (held.holders.length === 0) delete state.locks[acc];
  }
  saveState(runDir, state);

  item.status = "recorded";
  item.result_status = status;
  item.recorded_cases = recordedCases;
  item.summary = typeof payload.summary === "string" ? payload.summary : null;
  item.finished_at = deps.now().toISOString();
  writeJsonAtomic(join(runDir, RUN_FILE), manifest);

  const execDir = executionDir(runDir, executionId);
  try {
    const guard = readGuard(execDir);
    if (guard) {
      closeGuardBrowsers(deps, ctx.root, execDir, guard, ctx.env, { markClosed: true });
    }
  } catch {
    // Best-effort guard closure on record.
  }

  const remaining = state.units.filter((u) => u.status === "queued" || u.status === "in_flight").length;

  return {
    exit: 0,
    json: {
      mode: "execute",
      action: "record",
      ok: true,
      execution_id: executionId,
      status,
      remaining,
    },
  };
}

/**
 * Executes `qa.mjs execute ingest --dir <run-dir>`.
 * Stamps `ExecutionDoc.commit_sha` from `manifest.commit_sha` (pinning the QA/automation repository HEAD, ADR-0085).
 * @param {ExecuteDeps} deps
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runIngest(deps, ctx) {
  const rawDir = readOptionalStringOption(ctx, "dir", "ingest");
  if (rawDir === undefined) {
    throw usageError("`execute ingest` requires `--dir <run-dir>`.", { mode: "execute", action: "ingest" });
  }
  const loaded = loadRunAndDispatch(deps, rawDir, ctx.cwd, "ingest");
  if (!loaded.ok) return loaded.result;
  const { runDir, manifest } = loaded;

  const repo = deps.git.repositoryOf(ctx.root);
  const currentHead = repo ? deps.git.resolveCommit(repo.top, "HEAD") : null;
  const dirtyNow = !repo || !currentHead || currentHead !== manifest.commit_sha || isNonQaWorkingTreeDirty(deps, repo, currentHead);
  const finalDirty = Boolean(manifest.dirty || dirtyNow);

  const scrub = makeScrubber(deps, ctx.root);
  const aliases = manifest.local_origin_aliases ?? [];
  const scrubCommitted = (/** @type {unknown} */ text) => aliasOrigins(scrub(text), aliases);
  const finishedAt = deps.now().toISOString();

  /** @type {ExecutionAutomationEntry[]} */
  const automations = manifest.automated.map((a) => ({
    key: scrubCommitted(a.key),
    status: a.status,
    finished_at: a.finished_at,
    diagnostics: a.diagnostics.map((d) => scrubCommitted(d)).filter(Boolean),
  }));

  /** @type {ExecutionCaseEntry[]} */
  const cases = [];
  for (const item of manifest.manual_queue) {
    const committedNoteKey = item.note_in_shared === false || item.note_key === null
      ? null
      : scrubCommitted(item.note_key);
    if (item.status === "recorded" && item.recorded_cases && item.recorded_cases.length > 0) {
      for (const rc of item.recorded_cases) {
        cases.push({
          id: rc.id,
          status: rc.status,
          finished_at: item.finished_at ?? finishedAt,
          note_key: committedNoteKey,
          seen: rc.seen === null ? null : scrubCommitted(rc.seen),
          actual: rc.actual === null ? null : scrubCommitted(rc.actual),
        });
      }
    } else {
      cases.push({
        id: item.case_id,
        status: "incomplete",
        finished_at: finishedAt,
        note_key: committedNoteKey,
        seen: null,
        actual: null,
      });
    }
  }

  const rendered = renderExecution({
    run_id: manifest.run_id,
    commit_sha: manifest.commit_sha,
    finished_at: finishedAt,
    target: scrubCommitted(manifest.target.slug),
    mode: manifest.mode,
    dirty: finalDirty,
    plan_id: manifest.plan_id === null ? null : scrubCommitted(manifest.plan_id),
    ...(manifest.task_id != null && { task_id: scrubCommitted(manifest.task_id) }),
    ...(manifest.local_override === true && { local_override: true }),
    automations,
    cases,
  });
  if (!rendered.ok) {
    return refuse("ingest", rendered.refusal);
  }

  const relPath = `executions/${manifest.run_id}.md`;
  const writeRes = deps.fs.writeQa({
    root: ctx.root,
    writes: [{ path: relPath, content: rendered.text, absent: true }],
  });
  if (!writeRes.ok) {
    return refuse("ingest", writeRes.refusal);
  }

  for (const item of manifest.manual_queue) {
    const execDir = executionDir(runDir, item.id);
    try {
      const guard = readGuard(execDir);
      if (guard) {
        closeGuardBrowsers(deps, ctx.root, execDir, guard, ctx.env, { markClosed: true });
      }
    } catch {
      // Best-effort browser session teardown on ingest.
    }
  }

  return {
    exit: 0,
    json: {
      mode: "execute",
      action: "ingest",
      ok: true,
      run_id: manifest.run_id,
      execution_path: relPath,
      dirty: finalDirty,
      commit_sha: manifest.commit_sha,
      automations: automations.length,
      cases: cases.length,
    },
  };
}

/**
 * Checks whether `outPath` resolves inside any forbidden `baseDirs` (such as `.qa/` or a
 * repository root) or traverses an unsafe/dangling symlink.
 * @param {ExecuteDeps} deps
 * @param {readonly string[]} baseDirs
 * @param {string} outPath
 * @returns {boolean}
 */
function isProofOutForbidden(deps, baseDirs, outPath) {
  for (const baseDir of baseDirs) {
    if (resolvesInside(baseDir, outPath)) return true;
    const resolved = resolveRealPath(baseDir, outPath);
    if ("error" in resolved) return true;
  }
  try {
    if (deps.fs.lstat(outPath).isSymbolicLink()) return true;
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException} */ (err)?.code;
    if (code !== "ENOENT") return true;
  }
  return false;
}

/**
 * Atomically writes UTF-8 text to `outPath` via temp + rename.
 * @param {ExecuteDeps} deps
 * @param {string} outPath
 * @param {string} text
 * @returns {void}
 */
function writeTextFileAtomic(deps, outPath, text) {
  deps.fs.mkdir(dirname(outPath), { recursive: true });
  const temp = `${outPath}.tmp.${process.pid}`;
  try {
    deps.fs.writeFile(temp, text);
    deps.fs.rename(temp, outPath);
  } catch (err) {
    try {
      deps.fs.rm(temp, { force: true });
    } catch {
      // Ignore cleanup failure.
    }
    throw err;
  }
}

/**
 * Atomically writes `ProofPayload` JSON to `outPath` via `writeTextFileAtomic`.
 * @param {ExecuteDeps} deps
 * @param {string} outPath
 * @param {ProofPayload} proof
 * @returns {void}
 */
function writeProofFileAtomic(deps, outPath, proof) {
  writeTextFileAtomic(deps, outPath, `${JSON.stringify(proof, null, 2)}\n`);
}

const OUT_REFUSAL_CODES = new Set(["ELOOP", "EISDIR", "EPERM", "EACCES", "ENXIO"]);

/**
 * Writes an explicit `--out <file>` task-plan file atomically with `O_NOFOLLOW | O_NONBLOCK`
 * and target `lstatSync` checks without altering parent directory permissions or UID checks.
 * @param {ExecuteDeps} deps
 * @param {string} outPath
 * @param {string} text
 * @param {NodeJS.Platform} platform
 * @returns {WriteHtmlSnapshotResult}
 */
function defaultWriteTaskPlanOut(deps, outPath, text, platform) {
  /** @type {import("node:fs").Stats | undefined} */
  let existing;
  try {
    existing = lstatSync(outPath, { throwIfNoEntry: false });
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException} */ (err)?.code;
    if (code && OUT_REFUSAL_CODES.has(code)) {
      return {
        ok: false,
        refusal: {
          code: "snapshot_refused",
          path: outPath,
          os_error: code,
          hint: `Refusing \`--out\` target \`${outPath}\`: ${code}.`,
        },
      };
    }
    throw err;
  }

  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    const target_kind = existing.isSymbolicLink() ? "symlink" : existing.isDirectory() ? "directory" : "not_regular_file";
    return {
      ok: false,
      refusal: {
        code: "snapshot_refused",
        path: outPath,
        target_kind,
        hint: `Refusing \`--out\` target \`${outPath}\`: target is a ${target_kind}.`,
      },
    };
  }

  if (platform !== "win32" && existing) {
    /** @type {number | undefined} */
    let checkFd;
    try {
      checkFd = openSync(outPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const st = fstatSync(checkFd);
      if (!st.isFile()) {
        return {
          ok: false,
          refusal: {
            code: "snapshot_refused",
            path: outPath,
            target_kind: "not_regular_file",
            hint: `Refusing \`--out\` target \`${outPath}\`: target is not a regular file.`,
          },
        };
      }
    } catch (err) {
      const code = /** @type {NodeJS.ErrnoException} */ (err)?.code;
      if (code && OUT_REFUSAL_CODES.has(code)) {
        return {
          ok: false,
          refusal: {
            code: "snapshot_refused",
            path: outPath,
            os_error: code,
            ...(code === "ELOOP" && { target_kind: "symlink" }),
            hint: `Refusing \`--out\` target \`${outPath}\`: ${code}.`,
          },
        };
      }
      throw err;
    } finally {
      if (checkFd !== undefined) closeSync(checkFd);
    }
  }

  if (platform !== "win32" && deps.fs.writeFile === writeFileSync) {
    deps.fs.mkdir(dirname(outPath), { recursive: true });
    const temp = `${outPath}.tmp.${process.pid}.${randomUUID()}`;
    /** @type {number | undefined} */
    let fd;
    try {
      fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
      writeFileSync(fd, text, { encoding: "utf8" });
      closeSync(fd);
      fd = undefined;
      renameSync(temp, outPath);
      return { ok: true, path: outPath };
    } catch (err) {
      const code = /** @type {NodeJS.ErrnoException} */ (err)?.code;
      if (code && OUT_REFUSAL_CODES.has(code)) {
        return {
          ok: false,
          refusal: {
            code: "snapshot_refused",
            path: outPath,
            os_error: code,
            hint: `Refusing \`--out\` target \`${outPath}\`: ${code}.`,
          },
        };
      }
      throw err;
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // Ignore close error.
        }
      }
      try {
        rmSync(temp, { force: true });
      } catch {
        // Ignore temp cleanup failure.
      }
    }
  }

  writeTextFileAtomic(deps, outPath, text);
  return { ok: true, path: outPath };
}

/**
 * Executes `qa.mjs execute proof --execution <path>... [--out <file>]`.
 * Resulting proof `commit_sha` reflects the QA/automation repository commit pinned by each `ExecutionDoc` (ADR-0085).
 * @param {ExecuteDeps} deps
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runProof(deps, ctx) {
  const execPaths = readValuesOption(ctx, "execution", "proof");
  if (execPaths.length === 0) {
    throw usageError("`execute proof` requires at least one `--execution <path>`.", {
      mode: "execute",
      action: "proof",
    });
  }
  const outOpt = readOptionalStringOption(ctx, "out", "proof");

  /** @type {ExecutionDoc[]} */
  const docs = [];
  for (const rawPath of execPaths) {
    const cwdCandidate = resolve(ctx.cwd, rawPath);
    const qaCandidate = resolve(ctx.root, rawPath);
    const absPath = deps.fs.exists(cwdCandidate) || !deps.fs.exists(qaCandidate) ? cwdCandidate : qaCandidate;
    /** @type {string} */
    let rawText;
    try {
      rawText = deps.fs.readFile(absPath, "utf8");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return refuse("proof", {
        code: "proof_invalid",
        path: rawPath,
        hint: `Cannot read execution record \`${rawPath}\`: ${msg}`,
      });
    }
    const parsed = parseExecution(rawText);
    if (!parsed.ok) {
      return refuse("proof", {
        code: "proof_invalid",
        path: rawPath,
        cause: parsed.refusal.code,
        hint: parsed.refusal.hint,
      });
    }
    docs.push(parsed.doc);
  }

  const merged = mergeExecutionProofs(docs);
  if (!merged.ok) {
    return refuse("proof", merged.refusal);
  }

  if (outOpt === undefined) {
    return {
      exit: 0,
      json: {
        mode: "execute",
        action: "proof",
        ok: true,
        proof: merged.proof,
      },
    };
  }

  const absOut = resolve(ctx.cwd, outOpt);
  if (isProofOutForbidden(deps, [ctx.root], absOut)) {
    return refuse("proof", {
      code: "proof_out_in_qa",
      out_path: outOpt,
      hint: "Refusing `--out` inside `.qa/` or via an unsafe symlink; write proof JSON outside `.qa/` (such as `/tmp/proof.json`).",
    });
  }

  writeProofFileAtomic(deps, absOut, merged.proof);

  return {
    exit: 0,
    json: {
      mode: "execute",
      action: "proof",
      ok: true,
      out_path: absOut,
      cases: merged.proof.cases.length,
      automations: merged.proof.automations.length,
    },
  };
}

/**
 * The `execute` mode for `qa.mjs` (`task-plan`, `plan`, `next`, `record`, `ingest`, `proof`).
 * @param {ExecuteDeps} [deps]
 * @returns {V2Mode}
 */
export function executeMode(deps = EXECUTE_DEFAULT_DEPS) {
  return {
    usage: "execute <task-plan <task-id> [--depth <direct|regression|full>] [--feature <slug>...] [--out <file>] | plan [--plan <release-id> | --task <task-id> | <scope...>] | next --dir <run-dir> | record --dir <run-dir> --input <file> | ingest --dir <run-dir> | proof --execution <path>... [--out <file>]>",
    actions: {
      "task-plan": {
        usage: "execute task-plan <task-id> [--depth <direct|regression|full>] [--feature <slug>...] [--out <file>]",
        options: {
          depth: "value",
          feature: "values",
          out: "value",
        },
        positionals: { min: 1, max: 1 },
        run: (args, ctx) => runTaskPlan(deps, args, ctx),
      },
      plan: {
        usage: "execute plan [--plan <release-id> | --task <task-id> [--depth <direct|regression|full>] | <scope...>] [--risk <high|medium|baseline>]... [--priority <P0|P1|P2|P3|unclassified>...] [--disposition <manual_required|automated_conditional|verified_skip>]... [--feature <slug>...] [--target <name>] [--mode <auto|browser|api>] [--role <name> | --default-role <name> | --unauthenticated]",
        options: {
          plan: "value",
          task: "value",
          depth: "value",
          risk: "values",
          priority: "values",
          disposition: "values",
          feature: "values",
          target: "value",
          mode: "value",
          role: "value",
          "default-role": "value",
          unauthenticated: "flag",
        },
        positionals: { min: 0, max: Infinity },
        run: (args, ctx) => runPlan(deps, args, ctx),
      },
      next: {
        usage: "execute next --dir <run-dir>",
        options: { dir: "value" },
        positionals: { min: 0, max: 0 },
        run: (_args, ctx) => runNext(deps, ctx),
      },
      record: {
        usage: "execute record --dir <run-dir> --input <file>",
        options: { dir: "value", input: "value" },
        positionals: { min: 0, max: 0 },
        run: (_args, ctx) => runRecord(deps, ctx),
      },
      ingest: {
        usage: "execute ingest --dir <run-dir>",
        options: { dir: "value" },
        positionals: { min: 0, max: 0 },
        run: (_args, ctx) => runIngest(deps, ctx),
      },
      proof: {
        usage: "execute proof --execution <path>... [--out <file>]",
        options: { execution: "values", out: "value" },
        positionals: { min: 0, max: 0 },
        run: (_args, ctx) => runProof(deps, ctx),
      },
    },
  };
}
