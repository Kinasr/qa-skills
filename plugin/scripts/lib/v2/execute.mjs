// @ts-check
// Plan-driven execution `execute` mode engine for `qa.mjs` (Wave 4 PR 3):
// implements `plan`, `run`, `next`, `record`, `release`, `status`, `ingest`, and `proof` using `plan.mjs` synthesis,
// `role-resolve.mjs` Role resolution (one login per actor of a Case), `run-journal.mjs` for the
// Run's whole state and its Access-note locks (a Case takes all its notes together). `plan` fixes what
// will run and starts none of the project's processes; `run` runs the Automations (ADR-0095) with the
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
import { basename, dirname, join, resolve } from "node:path";
import { cliLoginUser, isHeaderOnly, isNoLogin, needsBrowserLogin } from "../access-note.mjs";
import { readAccessNotes, readAccessSet } from "../access-read.mjs";
import { buildCodeIndex, keyPatterns } from "../code-index.mjs";
import { aliasOrigins, scrubText, stripAnsi, stripUrlQueries } from "../credentials.mjs";
import { isMap, parseYaml } from "../dialect.mjs";
import { REPORT_FILE, closeBrowserSession, closeGuard, executionDir, loginUrlOf, namedSessions, projectUploads, readGuard, sweepStaleRequestFiles, withExecutionLock, withTrimmedSecrets, writeGuard } from "../execution-guard.mjs";
import { isLockBusyError } from "../file-lock.mjs";
import { inspectRepository, inspectRepoWithFallback, repositoryOf, resolveCommit, runGitBuffer, scrubGitStderr } from "../git.mjs";
import { loadKnownSecrets } from "../header-credential.mjs";
import { searchKeys } from "../key-search.mjs";
import { splitFile } from "../markdown.mjs";
import { resolveRealPath, resolvesInside } from "../paths.mjs";
import { MIN_PLAYWRIGHT_CLI, UPGRADE_PLAYWRIGHT_CLI, playwrightCliVersion } from "../playwright-version.mjs";
import { portOf } from "../port-range.mjs";
import { newRunId } from "../run-dir.mjs";
import { RUN_BUDGET_MINUTES, agentAssistedRunnerProblem, defaultRunnerConfig } from "../runners/descriptors.mjs";
import { aloneInCheckout, isBuildInProgressError } from "../runners/build-lock.mjs";
import { displaySelector, runSelection } from "../runners/index.mjs";
import { isAgentAssisted, resolveAdapter, testRunnerMatchesStack, unavailableText } from "../stack.mjs";
import { automationResult, rowResults, selectionAt } from "../test-runner.mjs";
import { TESTER_ALLOWED } from "../tester-command.mjs";
import { unreadableTypedPassword } from "../typed-secret.mjs";
import { isUsageError, usageError } from "./args.mjs";
import { loadActiveAuditDoc } from "./audit.mjs";
import { parseAudit } from "./audit-parse.mjs";
import { isAuditPath, isValidTaskId } from "./audit-schema.mjs";
import { caseDigest } from "./case-digest.mjs";
import { createConventionsScrubber, readConventionsTopics } from "./conventions.mjs";
import { BRIEF_FILE, loginId, renderExecutionBrief } from "./execution-brief.mjs";
import { runInstance, runNameProblem, scrubInstance, testedBuild } from "./execution-instance.mjs";
import { parseExecution, renderExecution } from "./execution-parse.mjs";
import { deriveResult } from "./execution-result.mjs";
import { EXECUTION_MODES, isValidExecutionMode } from "./execution-schema.mjs";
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
import { mergeExecutionProofs, newestResults } from "./proof-merge.mjs";
import { extractRawCaseBlocks } from "./proof-verify.mjs";
import { repeatTable } from "./repeat-table.mjs";
import { filterNotesByOrigin, resolveCaseRole } from "./role-resolve.mjs";
import { resultLines, worstStatus } from "./row-results.mjs";
import { createRun, cutOffTooOften, finishAutomation, heldNotes, isFinished, isRunJournalError, isWorkedOn, markDirty, openRun, requeueExecution, settleExecution, startAutomation, takeExecution, workAlone } from "./run-journal.mjs";
import { toPosix } from "./schema.mjs";
import { DEFAULT_CONCURRENCY_CAP, validateExecutionSettings } from "./schema-guard.mjs";
import { typedMask } from "./scrub.mjs";
import { readTestedCheckouts } from "./source-repo.mjs";
import { readPortOption, resolveTarget, samePortReminder } from "./target-instance.mjs";
import { TASK_PLAN_DEPTHS, renderTaskPlanMarkdown, synthesizeTaskPlan } from "./task-plan.mjs";
import { writeQaV2 } from "./write-qa.mjs";

/** @import { ParsedAccessNote } from "../access-read.mjs" */
/** @import { ConventionsTopic } from "../conventions-parse.mjs" */
/** @import { KnownSecretInput, OriginAlias } from "../credentials.mjs" */
/** @import { ExecutionGuard, ExecutionLogEntry, ExecutionSession } from "../execution-guard.mjs" */
/** @import { PlatformContext } from "../platform.mjs" */
/** @import { TestRunner } from "../runners/descriptors.mjs" */
/** @import { AutomationSelection } from "../test-runner.mjs" */
/** @import { AuditDoc } from "./audit-parse.mjs" */
/** @import { ExecutionAutomationEntry, ExecutionCaseEntry, ExecutionDoc, ExecutionMode } from "./execution-schema.mjs" */
/** @import { AutomationResult } from "../test-runner.mjs" */
/** @import { ExecutionInstance } from "./execution-instance.mjs" */
/** @import { TargetInstance } from "./target-instance.mjs" */
/** @import { Graph } from "./graph.mjs" */
/** @import { IndexDeps } from "./graph-index.mjs" */
/** @import { WriteHtmlSnapshotResult } from "./html-snapshot.mjs" */
/** @import { V2Context, V2Mode, V2Result } from "./modes.mjs" */
/** @import { CaseNode, RuleNode } from "./parse.mjs" */
/** @import { PlanSynthesisWarning, PlanTestHint, UncoveredImpactItem } from "./plan-engine.mjs" */
/** @import { Disposition, InclusionSource, PlanCaseRow, PriorityFilterValue, ProofPayload, RiskTier } from "./plan-schema.mjs" */
/** @import { RepeatRow } from "./repeat-table.mjs" */
/** @import { RoleActor, RoleResolution, VerifiesRuleContext } from "./role-resolve.mjs" */
/** @import { ManualQueueItem, NotesOf, PinnedTest, RecordedCase, Run, RunLogin, RunPlan, RunResultStatus, RunRow, UnfinishedAutomation, Wait } from "./run-journal.mjs" */
/** @import { CasePriority } from "./schema.mjs" */
/** @import { ImpactContextEntry, SynthesizedTaskPlan, TaskPlanDepth } from "./task-plan.mjs" */

/**
 * Refusal codes owned by `execute` mode.
 * @type {readonly string[]}
 */
export const EXECUTE_REFUSAL_CODES = Object.freeze([
  "target_required",
  "target_unknown",
  "target_port_undeclared",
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
  "run_busy",
  "run_in_progress",
  "build_in_progress",
  "run_commit_changed",
  "case_text_unreadable",
  "execution_not_in_flight",
  "execution_busy",
  "execution_acted",
  "report_invalid",
  "execute_invalid_payload",
  "password_unavailable",
  "playwright_unavailable",
  "not_a_git_repo",
  "unborn_head",
  "execution_dirty_tree",
  "proof_commit_mismatch",
  "rerun_nothing",
  "rerun_instance_mismatch",
  "execution_other_instance",
  "invalid_input",
  "source_repo_unavailable",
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

const DEFAULT_AUTOMATION_RETRIES = 2;
/** The `test_runner` settings a Run keeps. Anything else in the map is not a setting. */
const RUNNER_SETTINGS = ["tool", "dir", "launcher", "task", "args", "command", "target_env", "timeout_minutes"];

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
 * The front matter of `project.md`, or `null` when there is none to read.
 * @param {string | null | undefined} projectRawText
 * @returns {Record<string, unknown> | null}
 */
function projectFrontmatter(projectRawText) {
  if (typeof projectRawText !== "string" || projectRawText.trim() === "") return null;
  const doc = splitFile(normalizeText(projectRawText));
  if (!doc.frontmatter) return null;
  const parsed = parseYaml(doc.frontmatter.text, doc.frontmatter.firstLine);
  return parsed.errors.length === 0 && isMap(parsed.data) ? parsed.data : null;
}

/**
 * Parses PR 3 `execute` and `concurrency_cap` slices from `.qa/project.md` raw text.
 * `execute plan` first refuses what `validateExecutionSettings` finds, so a default here only
 * stands in for a setting left out.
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
    concurrency_cap: DEFAULT_CONCURRENCY_CAP,
  };
  const data = projectFrontmatter(projectRawText);
  if (data === null) return defaults;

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
  const d = projectFrontmatter(projectRawText);
  if (d === null) return empty;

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
 * Reads one audit file, or says in a warning why it was skipped.
 * @param {{ fs: Pick<ExecuteFsDeps, "readFile"> }} deps
 * @param {string} qaRoot
 * @param {string} relPath
 * @param {{ label: "Sibling audit" | "Archived audit", allowArchived: boolean }} options
 * @returns {{ doc: AuditDoc } | { warning: PlanSynthesisWarning }}
 */
function readAudit(deps, qaRoot, relPath, { label, allowArchived }) {
  /** @param {string} cause @param {string} what */
  const skipped = (cause, what) => ({
    warning: { code: allowArchived ? "archived_audit_invalid" : "sibling_audit_invalid", path: relPath, cause, hint: `${label} \`.qa/${relPath}\` ${what} and was skipped.` },
  });
  /** @type {string} */
  let text;
  try {
    text = deps.fs.readFile(join(qaRoot, relPath), "utf8");
  } catch {
    return skipped("read_failed", "could not be read");
  }
  const parsed = parseAudit(text, { allowArchived });
  if (!parsed.ok) return skipped(parsed.refusal.code, `is malformed (${parsed.refusal.code})`);
  if (parsed.doc.task_id !== basename(relPath, ".md")) return skipped("task_id_mismatch", "task_id does not match its filename");
  return { doc: parsed.doc };
}

/**
 * Scans active `.qa/audits/*.md` files once (skipping `excludeTaskId` and subdirectories),
 * degrading malformed or unreadable sibling audits to `sibling_audit_invalid` warnings.
 * @param {{ fs: Pick<ExecuteFsDeps, "exists" | "readFile" | "readdir"> }} deps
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

    const read = readAudit(deps, qaRoot, relPath, { label: "Sibling audit", allowArchived: false });
    if ("warning" in read) warnings.push(read.warning);
    else audits.push(read.doc);
  }

  return { audits, warnings };
}

/**
 * Every archived audit at `.qa/audits/archive/<release-id>/<TASK-ID>.md`, in path order. One that
 * cannot be read, a symbolic link included, becomes a warning naming it, and the rest are still
 * returned.
 * @param {{ fs: Pick<ExecuteFsDeps, "exists" | "readFile" | "readdir"> }} deps
 * @param {string} qaRoot
 * @returns {{ audits: AuditDoc[], warnings: PlanSynthesisWarning[] }}
 */
export function loadArchivedAudits(deps, qaRoot) {
  /** @type {AuditDoc[]} */
  const audits = [];
  /** @type {PlanSynthesisWarning[]} */
  const warnings = [];
  /** @param {string} relDir */
  const list = (relDir) => {
    try {
      return deps.fs.readdir(join(qaRoot, relDir), { withFileTypes: true }).sort((a, b) => byCodeUnit(a.name, b.name));
    } catch {
      warnings.push({ code: "archived_audit_invalid", path: relDir, cause: "read_failed", hint: `Archive folder \`.qa/${relDir}\` could not be read and was skipped.` });
      return [];
    }
  };
  /** @param {string} relPath */
  const linked = (relPath) => {
    warnings.push({ code: "archived_audit_invalid", path: relPath, cause: "symlink", hint: `Archived audit path \`.qa/${relPath}\` is a symbolic link and was skipped.` });
  };
  if (!deps.fs.exists(join(qaRoot, "audits/archive"))) return { audits, warnings };
  for (const release of list("audits/archive")) {
    if (release.isSymbolicLink?.()) linked(`audits/archive/${release.name}`);
    if (!release.isDirectory()) continue;
    for (const entry of list(`audits/archive/${release.name}`)) {
      const name = entry.name.toLowerCase();
      if (!name.endsWith(".md") || name === "plan.md") continue;
      if (entry.isSymbolicLink?.()) linked(`audits/archive/${release.name}/${entry.name}`);
      if (!entry.isFile()) continue;
      const read = readAudit(deps, qaRoot, `audits/archive/${release.name}/${entry.name}`, { label: "Archived audit", allowArchived: true });
      if ("warning" in read) warnings.push(read.warning);
      else audits.push(read.doc);
    }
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
 * Validates all configured `execute.feature_targets` against `ctx.project.targets`,
 * resolves the execution target, and partitions `scheduled` cases when `--target` is passed.
 * @template {{ node: CaseNode }} T
 * @param {V2Context} ctx
 * @param {ExecuteProjectConfig} execConfig
 * @param {readonly T[]} scheduled
 * @param {string | undefined} explicitTarget
 * @param {number | undefined} port
 * @returns {{
 *   ok: true,
 *   target: TargetInstance,
 *   scheduled: T[],
 *   other_target_excluded: { count: number, targets: string[], case_ids: string[] } | null,
 * } | { ok: false, refusal: ExecuteRefusal }}
 */
function partitionCasesByTarget(ctx, execConfig, scheduled, explicitTarget, port) {
  const targetRes = resolveTarget(ctx, {
    ...(explicitTarget !== undefined && { target: explicitTarget }),
    ...(port !== undefined && { port }),
    features: scheduled.map((s) => s.node.feature),
    featureTargets: execConfig.execute.feature_targets,
    defaultTarget: execConfig.execute.default_target,
    defaultTargetKey: "execute.default_target",
    mixed: "refuse",
  });
  if (!targetRes.ok) return targetRes;
  const { target } = targetRes;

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
      target,
      scheduled: [...scheduled],
      other_target_excluded: null,
    };
  }

  const { slug } = target;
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
    target,
    scheduled: kept,
    other_target_excluded: otherTargetExcluded,
  };
}

/**
 * Checks whether a Target at a local origin or on a declared port lacks any covering Access note in
 * use and, if so, returns `target_origin_no_access_note` (refusing credential bridging across origins).
 * @param {{
 *   target: TargetInstance,
 *   sharedOrigin: string | null,
 *   accessNotes: readonly ParsedAccessNote[],
 *   sharedAccessNotes: readonly ParsedAccessNote[],
 *   rawBlock: string,
 *   caseTitle: string,
 *   verifiesRules: readonly VerifiesRuleContext[],
 *   optRole: string | undefined,
 *   optDefaultRole: string | undefined,
 *   optUnauthenticated: boolean,
 *   row?: Readonly<Record<string, string>>,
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
  row,
}) {
  if (target.source !== "local" && !target.declared) return null;
  if (filterNotesByOrigin(accessNotes, target.origin).length > 0) return null;

  const sharedRes = sharedOrigin
    ? resolveCaseRole({
        notes: sharedAccessNotes,
        targetOrigin: sharedOrigin,
        caseText: rawBlock,
        caseTitle,
        verifiesRules,
        ...(row && { row }),
      })
    : null;

  if (optRole === undefined && optDefaultRole === undefined && sharedRes?.ok && sharedRes.resolution.tier === "case_unauthenticated") {
    return null;
  }
  // The Roles a Case names come before any flag.
  const led = sharedRes?.ok && sharedRes.resolution.tier === "case_actor_lead" ? sharedRes.resolution : null;

  const roleBound =
    optRole !== undefined ||
    optDefaultRole !== undefined ||
    (sharedRes !== null &&
      (sharedRes.ok
        ? ["flag_role", "case_actor_lead", "case_prose", "rule_prose", "flag_default_role"].includes(sharedRes.resolution.tier)
        : sharedRes.refusal.code === "role_ambiguous"));

  if (optUnauthenticated && !roleBound) return null;

  const originFile = target.source === "local" ? ".qa/project.local.md" : ".qa/project.md";
  const sharedNote = sharedOrigin && sharedOrigin !== target.origin
    ? ((sharedRes?.ok ? sharedRes.resolution.note : null) ?? filterNotesByOrigin(sharedAccessNotes, sharedOrigin)[0] ?? null)
    : null;
  const skeletonRole = led
    ? (led.actors.find((actor) => actor.kind === "role")?.role ?? led.role)
    : (optRole ?? optDefaultRole ?? (sharedRes?.ok ? sharedRes.resolution.role : null));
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
    origin_file: originFile,
    ...(sharedNote && sharedOrigin ? { shared_note: sharedNote.key, shared_origin: sharedOrigin } : {}),
    hint: [
      `Target \`${target.slug}\` resolves to \`${target.origin}\` (from \`${originFile}\`), and no Access note matches that origin.`,
      ...(sharedNote && sharedOrigin
        ? [`Shared note \`${sharedNote.key}\` (for \`${sharedOrigin}\`) is not used because credentials are never carried across origins.`]
        : []),
      `Add a note to \`.qa/access.local.md\`, for example:\n${skeleton}`,
      ...(!roleBound ? ["If this Case requires no login, re-run with `--unauthenticated`."] : []),
    ].join(" "),
  };
}

/**
 * The logins a Case's actors need, as the Run keeps them.
 * @param {readonly RoleActor[]} actors
 * @param {ReadonlySet<string>} sharedNoteKeys
 * @returns {RunLogin[]}
 */
function loginsOf(actors, sharedNoteKeys) {
  return actors.map(({ role, kind, note }) => ({
    role,
    kind,
    note_key: note?.key ?? null,
    ...(note !== null && { note_in_shared: sharedNoteKeys.has(note.key) }),
  }));
}

/**
 * One login for each session, in the order first needed: the rows of a Case share them.
 * @param {readonly RunLogin[]} logins
 * @returns {RunLogin[]}
 */
function joinedLogins(logins) {
  return [...new Map(logins.map((login) => [loginId(login), login])).values()];
}

/**
 * Whether every actor logs in with a Header credential alone, so the Case needs no browser. A
 * signed-out actor beside one may still have steps on a page.
 * @param {readonly RoleActor[]} actors
 * @returns {boolean}
 */
function headerOnlyActors(actors) {
  return actors.length > 0 && actors.every(({ note }) => note !== null && isHeaderOnly(note));
}

/**
 * The logins that API-only Cases can't use, because only a browser can sign in with them. The plan goes
 * on: a Case says only in its prose that a step sends no credential, and such a step still works.
 * @param {readonly ManualQueueItem[]} queue
 * @param {readonly ParsedAccessNote[]} notes
 * @returns {{ logins: { role: string | null, access: string, case_ids: string[] }[], hint: string } | null}
 */
function apiLoginsMissing(queue, notes) {
  const browserOnly = new Set(notes.filter((note) => needsBrowserLogin(note)).map((note) => note.key));
  /** @type {Map<string, { role: string | null, access: string, case_ids: string[] }>} */
  const missing = new Map();
  for (const item of queue) {
    if (item.status !== "queued" || item.mode !== "api") continue;
    for (const { role, note_key: access } of item.logins) {
      if (access === null || !browserOnly.has(access)) continue;
      const found = missing.get(access) ?? { role, access, case_ids: [] };
      if (!found.case_ids.includes(item.case_id)) found.case_ids.push(item.case_id);
      missing.set(access, found);
    }
  }
  if (missing.size === 0) return null;
  return {
    logins: [...missing.values()],
    hint: "These Access notes sign in only through a browser, and these Test Cases run without one. A step that needs the login will be blocked; a step that sends no credential still works. Add `header_via` to the note with `/qa-access`, or plan again with `--mode browser`.",
  };
}

/**
 * The name the Tester calls each login's session by: its Role. Without one it is `-` when the Case
 * has one login, else `signed-out` or `default`.
 * @param {readonly RunLogin[]} logins
 * @returns {string[]}
 */
function sessionLabels(logins) {
  return logins.map((login) => login.role ?? (logins.length === 1 ? "-" : login.kind === "unauthenticated" ? "signed-out" : "default"));
}

/**
 * The Execution guard's sessions, one for each login.
 * @param {readonly RunLogin[]} logins
 * @param {{ run: string, item: ManualQueueItem, mode: ExecutionMode, notes: readonly ParsedAccessNote[] }} context
 * @returns {ExecutionSession[]}
 */
function sessionsOf(logins, { run, item, mode, notes }) {
  const labels = sessionLabels(logins);
  const sessions = logins.map((login, i) => {
    const note = login.note_key ? notes.find((n) => n.key === login.note_key) ?? null : null;
    const loginUser = cliLoginUser(note);
    const headerOnly = item.mode === "api" || (mode === "auto" && note !== null && isHeaderOnly(note));
    return {
      role: labels[i],
      acc: login.note_key,
      setup: false,
      login_url: loginUrlOf({ identifiers: isMap(note?.identifiers) ? note.identifiers : undefined }, item.origin),
      kind: /** @type {"browser" | "header-only"} */ (headerOnly ? "header-only" : "browser"),
      ...(note?.header_via !== undefined && { header: true }),
      ...(loginUser && { user: /** @type {string} */ (loginUser) }),
    };
  });
  return namedSessions(run, item.id, sessions);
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
  const rerunPaths = readValuesOption(ctx, "rerun", "plan");
  const sourceCount = [planId !== undefined, taskId !== undefined, rerunPaths.length > 0, positionals.length > 0].filter(Boolean).length;
  if (sourceCount > 1) {
    throw usageError("Pass at most one of `--plan <release-id>`, `--task <task-id>`, `--rerun <path>`, or `<scope...>`, not multiple.", {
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
  if (rerunPaths.length > 0 && (priorityFilters.length > 0 || featureFilters.length > 0)) {
    throw usageError("`--rerun` takes its Test Cases from the records, so `--priority` and `--feature` don't apply.", {
      mode: "execute",
      action: "plan",
      option: priorityFilters.length > 0 ? "priority" : "feature",
    });
  }
  const requestedTarget = readOptionalStringOption(ctx, "target", "plan");
  const requestedPort = readPortOption(ctx.options.port, { mode: "execute", action: "plan" });
  const rawSources = readValuesOption(ctx, "source", "plan");
  const runName = readOptionalStringOption(ctx, "run-name", "plan") ?? null;
  if (rawSources.length > 0 && runName !== null) {
    throw usageError("`--run-name` is for a run whose branch isn't known, so it can't be combined with `--source`.", { mode: "execute", action: "plan", option: "run-name" });
  }
  const nameProblem = runName === null ? null : runNameProblem(runName);
  if (nameProblem !== null) throw usageError(nameProblem, { mode: "execute", action: "plan", option: "run-name" });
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

  // Pin `ExecutionDoc.commit_sha` / `Run.commit_sha` to the QA/automation repository HEAD (ADR-0085).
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
  const invalidSetting = validateExecutionSettings(projectFrontmatter(projectRawText) ?? {});
  if (invalidSetting !== null) return refuse("plan", invalidSetting);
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
  /** @type {Map<string, ReadonlySet<string>> | null} */
  let rerunRows = null;
  /** @type {ReadonlySet<string> | null} */
  let rerunKeys = null;
  /** @type {RecordedInstance | null} */
  let recorded = null;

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
  } else if (rerunPaths.length > 0) {
    const selected = selectRerun(deps, ctx, rerunPaths, { graph: working.graph, headCommit });
    if (!selected.ok) return refuse("plan", selected.refusal);
    rerunRows = selected.rows;
    rerunKeys = selected.keys;
    recorded = selected.recorded;
    if (recorded.port !== null && requestedTarget !== undefined && requestedTarget !== recorded.target) {
      return refuse("plan", rerunMismatch(recorded, `Target \`${requestedTarget}\``));
    }
    testHints = collectActiveAuditTestHints(deps, ctx.root);
    for (const [disposition, nodes] of /** @type {const} */ ([["manual_required", selected.manual], ["automated_conditional", selected.automated]])) {
      for (const node of nodes) rawScheduled.push({ node, priority: node.priority, risk_tier: null, inclusion_sources: null, disposition });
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
      },
    };
  }

  // A re-run stays where its records were made.
  const recordedPort = recorded?.port ?? null;
  const targetRes = partitionCasesByTarget(
    ctx,
    execConfig,
    rawScheduled,
    requestedTarget ?? (recordedPort === null ? undefined : recorded?.target),
    requestedPort ?? recordedPort ?? undefined,
  );
  if (!targetRes.ok) return refuse("plan", targetRes.refusal);
  const target = targetRes.target;
  if (recorded !== null && (recordedPort === null ? target.port !== null : portOf(target.origin) !== recordedPort)) {
    return refuse("plan", rerunMismatch(recorded, `port ${portOf(target.origin)}`));
  }
  if (target.port === null && (rawSources.length > 0 || runName !== null)) {
    const field = runName !== null ? "run-name" : "source";
    return refuse("plan", { code: "invalid_input", field, hint: `\`--${field}\` is only for a run on another Target instance, and this one is at the normal origin \`${target.origin}\`.` });
  }
  const originAliases = localOriginAliases(ctx.sharedProject ?? ctx.project, ctx.project);
  /** @type {ExecutionInstance | null} */
  let instance = null;
  if (target.port !== null) {
    const tested = readTestedCheckouts(rawSources, ctx.project, ctx.cwd);
    if (!tested.ok) return refuse("plan", tested.refusal);
    const scrub = makeScrubber(deps, ctx.root);
    instance = scrubInstance({ port: target.port, checkouts: tested.checkouts, run_name: runName }, (text) => aliasOrigins(scrub(text), originAliases));
  }
  const shownTarget = { slug: target.slug, origin: target.origin, ...(target.port !== null && { port: target.port }) };
  const instanceFacts = {
    ...(instance !== null && { tested_build: testedBuild(instance, taskId) }),
    ...(recordedPort !== null && { reminder: samePortReminder(target) }),
  };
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
        target: shownTarget,
        ...instanceFacts,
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

  // A Tester gets only the text pinned below, so a Case without any can't be planned.
  const noText = manualEntries.map((entry) => entry.node).filter((node) => node.text === "" || getRawCaseBlock(node.path, node.id) === "");
  if (noText.length > 0) {
    return refuse("plan", {
      code: "case_text_unreadable",
      case_ids: noText.map((node) => node.id),
      hint: `A Tester would get no steps for ${noText.map((node) => `\`${node.id}\` (\`.qa/${node.path}\`)`).join(", ")}: the text below its \`yaml\` block is empty or can't be read. Write the Test Case's text, or leave it out of the scope, then plan again.`,
    });
  }
  const { scrub: scrubCaseText } = createConventionsScrubber(deps, ctx.root);

  /** @type {ManualQueueItem[]} */
  const manualQueue = [];
  /** @type {string[]} */
  const roleNotApplied = [];
  let usedLocalManualNote = false;
  for (let i = 0; i < manualEntries.length; i++) {
    const entry = manualEntries[i];
    const c = entry.node;
    const rawBlock = getRawCaseBlock(c.path, c.id);
    const { verifiesRules, ruleFeatures } = collectCaseRuleContext(working.graph, c.id);
    // A Case that repeats for a table resolves each row on its own, so one missing login blocks one
    // row. A re-run keeps only the rows still to pass.
    const table = repeatTable(c, ctx.project.version);
    const only = rerunRows?.get(c.id);
    /** @type {Array<{ row: RepeatRow | null, resolution: RoleResolution }>} */
    const resolved = [];
    for (const row of table ? table.rows.filter((r) => !only || only.has(r.name)) : [null]) {
      const rowValues = row ? { row: row.values } : {};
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
        ...rowValues,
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
        ...rowValues,
      });
      if (!roleRes.ok) {
        return refuse("plan", { ...roleRes.refusal, case_id: c.id, ...(row && { row: row.name }) });
      }
      resolved.push({ row, resolution: roleRes.resolution });
    }
    const runnable = resolved.filter(({ resolution }) => resolution.blocked.length === 0);
    const primary = (runnable[0] ?? resolved[0]).resolution;
    const blocked = runnable.length > 0 ? "" : [...new Set(resolved.flatMap(({ resolution }) => resolution.blocked))].join("; ");
    const actors = runnable.flatMap(({ resolution }) => resolution.actors);
    const logins = joinedLogins(loginsOf(actors, sharedNoteKeys));
    /** @type {RunRow[] | null} */
    const rows = table && resolved.map(({ row, resolution }) => {
      const { name, values, outcome } = /** @type {RepeatRow} */ (row);
      const reason = resolution.blocked.join("; ");
      return { name, values: Object.fromEntries(Object.entries(values).map(([column, value]) => [column, scrubCaseText(value)])), outcome, logins: reason ? [] : loginsOf(resolution.actors, sharedNoteKeys), ...(reason && { blocked: reason }) };
    });
    if (logins.some((login) => login.note_key !== null && localNoteKeys.has(login.note_key))) {
      usedLocalManualNote = true;
    }
    if (resolved.some(({ resolution }) => resolution.role_flag_ignored)) roleNotApplied.push(c.id);
    const targetMode = execConfig.execute.target_modes[target.slug];
    const resolvedCaseMode = requestedMode === "browser"
      ? "browser"
      : requestedMode === "api"
        ? "api"
        : (headerOnlyActors(actors) || targetMode === "api" ? "api" : "browser");
    // Each row repeats the Steps, and returning to the Preconditions costs a few actions too.
    const repeats = Math.max(1, rows ? runnable.length : 1);

    manualQueue.push({
      id: `ex_${i + 1}`,
      case_id: c.id,
      feature: c.feature,
      title: c.title,
      case_text: scrubCaseText(rawBlock),
      case_digest: caseDigest(rawBlock),
      priority: entry.priority,
      risk_tier: entry.risk_tier,
      inclusion_sources: entry.inclusion_sources,
      target: target.slug,
      origin: target.origin,
      mode: resolvedCaseMode,
      role: primary.role,
      note_key: logins[0]?.note_key ?? null,
      ...(logins[0]?.note_in_shared !== undefined && { note_in_shared: logins[0].note_in_shared }),
      resolution_tier: primary.tier,
      kind: primary.kind,
      logins,
      ...(rows && { rows }),
      ...(blocked && { blocked }),
      // Each further login costs a few actions of its own.
      cap: 10 + 5 * countActionCapUnits(rawBlock) * repeats + 5 * (repeats - 1) + 5 * Math.max(0, logins.length - 1),
      rule_features: ruleFeatures,
      ...(entry.impact_context !== undefined && { impact_context: entry.impact_context }),
      status: blocked ? "blocked" : "queued",
    });
  }

  const blockedItems = manualQueue.filter((m) => m.status === "blocked");
  const blockedCases = blockedItems.length > 0
    ? {
        count: blockedItems.length,
        case_ids: blockedItems.map((m) => m.case_id),
        hint: "Each needs a login that is not set up for this target. They are recorded as blocked; add the Access notes with `/qa-access`, then run them again.",
      }
    : null;
  if (blockedCases !== null) warnings.push("cases_blocked");
  const blockedRowList = manualQueue.flatMap((m) => (m.rows ?? []).flatMap((row) => (row.blocked ? [{ case_id: m.case_id, row: row.name, reason: row.blocked }] : [])));
  const blockedRows = blockedRowList.length > 0
    ? {
        count: blockedRowList.length,
        rows: blockedRowList,
        hint: "Each row needs a login that is not set up for this target. The other rows run. Add the Access notes with `/qa-access`, then re-run these with `--rerun <execution-path>`.",
      }
    : null;
  if (blockedRows !== null) warnings.push("rows_blocked");
  const roleFlagNotApplied = roleNotApplied.length > 0
    ? {
        role: /** @type {string} */ (optRole),
        case_ids: roleNotApplied,
        hint: `\`--role ${optRole}\` applies only to Test Cases that name no Role; these keep the Roles they name.`,
      }
    : null;
  if (roleFlagNotApplied !== null) warnings.push("role_flag_not_applied");
  const apiLoginMissing = apiLoginsMissing(manualQueue, accessNotes);
  if (apiLoginMissing !== null) warnings.push("api_login_missing");

  // Lazy Playwright CLI check: only when mode === "browser" or (mode === "auto" && browserManualCases.length > 0).
  const browserManualCases = manualQueue.filter((m) => m.status === "queued" && m.mode === "browser");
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

  /** @type {Map<string, Set<string>>} */
  const casesByAutKey = new Map();
  for (const entry of automatedEntries) {
    for (const autKey of entry.node.automates) {
      if (rerunKeys && !rerunKeys.has(autKey)) continue;
      let set = casesByAutKey.get(autKey);
      if (!set) {
        set = new Set();
        casesByAutKey.set(autKey, set);
      }
      set.add(entry.node.id);
    }
  }
  const sortedAutKeys = [...casesByAutKey.keys()].sort(byCodeUnit);
  const caseIdsOf = (/** @type {string} */ autKey) => [...(casesByAutKey.get(autKey) ?? [])].sort(byCodeUnit);
  const localSummary = summarizeLocalState(ctx.root, ctx.overlay ?? emptyOverlayState(ctx.project), accessSet);
  // A "Repeat for" table's rows are matched by name against what the test reports.
  const rowNamesOf = (/** @type {string} */ autKey) => [...new Set(caseIdsOf(autKey).flatMap((id) => {
    const node = lookup(working.graph, id);
    return node?.kind === "case" ? repeatTable(node, ctx.project.version)?.rows.map((row) => row.name) ?? [] : [];
  }))];
  const pinned = pinTests(ctx, { repoTop: repo.top, config: runnerConfig, keys: sortedAutKeys, rowNamesOf });
  if (pinned.notFound.length > 0) warnings.push("automation_keys_not_found");

  /** @type {RunPlan} */
  const runPlanned = {
    run_id: runId,
    root: resolve(ctx.root),
    commit_sha: headCommit,
    dirty,
    warnings,
    target: { slug: target.slug, origin: target.origin },
    target_source: target.source,
    ...(instance !== null && { instance }),
    ...((target.source === "local" || usedLocalManualNote) && { local_override: true }),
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
    codefix_supported: pinned.codefixSupported,
    automated: [...pinned.tests].map(([key, test]) => ({ key, case_ids: caseIdsOf(key), status: "pending", test })),
    manual_queue: manualQueue,
    test_hints: testHints,
    conventions,
  };
  createRun(runDir, runPlanned);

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
      target: shownTarget,
      ...instanceFacts,
      local: localSummary,
      unclassified_cases_excluded: unclassifiedExcluded,
      other_target_excluded: otherTargetExcluded,
      blocked_cases: blockedCases,
      blocked_rows: blockedRows,
      automations_not_found: pinned.notFound.length > 0
        ? {
            count: pinned.notFound.length,
            keys: pinned.notFound,
            hint: "No test in the project's test code has these keys, so `execute run` will record them as blocked. Correct the key in the code or in the Test Case, then plan again.",
          }
        : null,
      role_not_applied: roleFlagNotApplied,
      api_login_missing: apiLoginMissing,
      testers: testersAtOnce(manualQueue, execConfig.concurrency_cap),
      automated: [...pinned.tests].map(([key, test]) => ({ key, case_ids: caseIdsOf(key), status: "pending", ...("problem" in test && { problem: test.problem }) })),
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
        logins: item.logins.map((login) => ({ role: login.role, note_key: login.note_key, resolution: login.kind })),
        ...(item.blocked !== undefined && { blocked: item.blocked }),
        ...(item.rows && { rows: item.rows.map((row) => ({ name: row.name, roles: row.logins.map((login) => login.role), ...(row.blocked && { blocked: row.blocked }) })) }),
      })),
      conventions,
    },
  };
}

/**
 * How many Testers a planned Run has at work at once, for the engineer to know before confirming, or null
 * when it needs none.
 * @param {readonly ManualQueueItem[]} queue
 * @param {number} cap
 * @returns {{ at_once: number, hint: string } | null}
 */
function testersAtOnce(queue, cap) {
  const waiting = queue.filter((item) => item.status === "queued").length;
  if (waiting === 0) return null;
  const atOnce = Math.min(cap, waiting);
  return {
    at_once: atOnce,
    hint: `${atOnce === 1 ? "One Tester works at a time." : `Up to ${atOnce} Testers work at once, fewer while they need the same account.`} An account is used by one Test Case of this Run at a time. The application's data is not protected: ${atOnce === 1 ? "another Run" : "Testers at work together, or another Run,"} can change the same records.`,
  };
}

/**
 * Fixes how each Automation's test will be run, from the project's test code and settings, without
 * starting anything. `notFound` lists the keys no test has.
 * @param {V2Context} ctx
 * @param {{
 *   repoTop: string,
 *   config: ReturnType<typeof readRunnerProjectSlice>,
 *   keys: readonly string[],
 *   rowNamesOf: (key: string) => string[],
 * }} input
 * @returns {{ tests: Map<string, PinnedTest>, notFound: string[], codefixSupported: boolean }}
 */
function pinTests(ctx, { repoTop, config, keys, rowNamesOf }) {
  /** @type {Map<string, PinnedTest>} */
  const tests = new Map();
  /** @type {string[]} */
  const notFound = [];
  if (keys.length === 0) return { tests, notFound, codefixSupported: false };

  const { stack, test_runner: settings, module_paths, annotation_map } = config;
  const resolved = resolveAdapter(stack, repoTop);
  const { adapter } = resolved;
  const agentAssisted = isAgentAssisted(config, resolved);
  // Only the bound keys are looked for, so the project's key pattern has nothing to add.
  const found = agentAssisted
    ? searchKeys(repoTop, module_paths, { pattern: { test: (key) => keys.includes(key) }, known: keys, qaRoot: ctx.root }).found
    : [];
  const functions = adapter
    ? buildCodeIndex(repoTop, module_paths, annotation_map, adapter, keyPatterns({ autPattern: ctx.project.automationKey })).functions
    : [];
  const stackRoot = stack?.root ?? ".";
  /** @param {string} key @returns {AutomationSelection | null} */
  const selectionOf = (key) => {
    const fn = functions.find((f) => f.automationKeys.some((k) => k.key === key));
    if (!fn) {
      const place = found.find((f) => f.key === key);
      return place ? selectionAt(key, stackRoot, place) : null;
    }
    const titles = [...fn.classes.map((cls) => cls.name), fn.name];
    return {
      id: key,
      stack: stackRoot,
      file: fn.file,
      line: fn.line,
      titles,
      package: fn.package,
      literal: !fn.parameterised && titles.every((t) => t.length > 0 && t.trim() === t && !/[›>\r\n]|\$\{/.test(t)),
      tagged: (annotation_map.automation_key ?? []).includes("tag"),
    };
  };

  /** @type {string | null} */
  let unreadable = null;
  if (resolved.unavailable) unreadable = `The test code can't be read: ${unavailableText(resolved.unavailable)}`;
  else if (!adapter && !agentAssisted) unreadable = "Set `stack` and `module_paths` in `project.md` with `/qa-init` so Automations can be found.";
  const noRunner = settings === null
    ? "Set `test_runner` in `project.md` with `/qa-init` so Automations can run."
    : agentAssisted ? agentAssistedRunnerProblem(settings) : null;
  const runner = /** @type {TestRunner} */ (Object.fromEntries(Object.entries(settings ?? {}).filter(([name]) => RUNNER_SETTINGS.includes(name))));

  for (const key of keys) {
    const selection = selectionOf(key);
    if (selection === null && unreadable === null) notFound.push(key);
    const problem = noRunner ?? unreadable;
    if (problem !== null) tests.set(key, { problem });
    else if (selection === null) tests.set(key, { problem: `Automation key \`@${key}\` was not found in the ${agentAssisted ? "test files" : "code index"}.` });
    else tests.set(key, { selection, runner, retries: config.automation_retries, row_names: rowNamesOf(key) });
  }
  // `/qa-codefix` repairs agent-assisted tests, and refuses another stack its runner tool doesn't fit.
  return { tests, notFound, codefixSupported: agentAssisted || testRunnerMatchesStack(settings?.tool, stack) };
}

/**
 * Executes `qa.mjs execute run --dir <run-dir>`: runs the Automations that have no result yet, one test
 * process per key, exactly as `execute plan` fixed them, and saves each result before the next one
 * starts. One that an earlier call was cut off in is started again once. It is the only call at work on
 * its Run and, with Gradle or Maven, the only such test run in its checkout.
 *
 * Only the repository that holds `.qa/` and the tests is compared with the plan. A `source_repos`
 * checkout is not: a Run tests a running application, and no plan pins its source (ADR-0085).
 * @param {ExecuteDeps} deps
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runRun(deps, ctx) {
  const loaded = loadRun(ctx, "run");
  if (!loaded.ok) return loaded.result;
  const work = () => runWaiting(deps, ctx, loaded);
  const repo = deps.git.repositoryOf(loaded.run.root);
  // Every Automation of a Run has the same runner.
  const tool = loaded.run.automated.flatMap((a) => (!isFinished(a) && "runner" in a.test ? [a.test.runner.tool] : []))[0];
  return repo && tool ? aloneInCheckout({ tool, repoTop: repo.top }, work) : work();
}

/**
 * Runs the waiting Automations of a Run, for `execute run`.
 * @param {ExecuteDeps} deps
 * @param {V2Context} ctx
 * @param {{ runDir: string, run: Run }} opened
 * @returns {V2Result}
 */
function runWaiting(deps, ctx, { runDir, run }) {
  const accessSet = deps.readAccessSet(run.root, { checkStanding: false, validate: false });
  if (accessSet.refusal !== null) return refuse("run", accessSet.refusal);
  const localNote = filterNotesByOrigin(accessSet.notes, run.target.origin).some((n) => n.source === "local");
  /** @type {KnownSecretInput[]} */
  let knownSecrets = [];
  try {
    knownSecrets = withTrimmedSecrets(deps.scrub.loadKnownSecrets(run.root).entries);
  } catch {
    knownSecrets = [];
  }

  const waiting = run.automated.flatMap((automation, i) => (isFinished(automation) ? [] : [{ automation, dir: join(runDir, "automation", String(i + 1)) }]));
  /** @type {Set<string>} */
  const ran = new Set();
  const began = deps.now().getTime();
  for (;;) {
    // Before each test, and after the last: what a test ran against is what the record says.
    const repo = deps.git.repositoryOf(run.root);
    const head = repo && deps.git.resolveCommit(repo.top, "HEAD");
    if (!repo || head !== run.commit_sha) {
      // The test that just ran may have run on either commit.
      if (ran.size > 0) markDirty(runDir, "working_tree_dirty");
      const left = waiting.length;
      return refuse("run", {
        code: "run_commit_changed",
        expected: run.commit_sha,
        actual: head,
        done: run.automated.length - left,
        left,
        hint: head
          ? "The repository is on another commit than when this Run was planned, and one record never mixes two commits. Plan again with `qa.mjs execute plan`."
          : "The repository's `HEAD` can't be read, so the tests can't be matched to the commit this Run was planned on. Plan again with `qa.mjs execute plan`.",
      });
    }
    if (isNonQaWorkingTreeDirty(deps, repo, head)) markDirty(runDir, "working_tree_dirty");

    if (deps.now().getTime() - began >= RUN_BUDGET_MINUTES * 60_000) break;
    const next = waiting.shift();
    if (!next) break;
    ran.add(next.automation.key);
    runAutomation(deps, ctx, { runDir, run, repoTop: repo.top, ...next, knownSecrets, localNote });
  }

  const saved = openRun(runDir);
  if (!saved.ok) return refuse("run", { code: "run_dir_invalid", dir: runDir, hint: saved.hint });
  const finished = saved.run.automated.filter(isFinished);
  const keysOf = (/** @type {string} */ status) => finished.filter((a) => a.status === status).map((a) => a.key);
  const now = finished.filter((a) => ran.has(a.key));
  const unknownRows = now.flatMap(({ key, unknown_rows: names }) => (names ? [{ key, names }] : []));
  const failed = keysOf("failed");
  const working = deps.loadWorkingGraph(run.root, deps.fs);
  return {
    exit: 0,
    json: {
      mode: "execute",
      action: "run",
      ok: true,
      run_dir: runDir,
      done: finished.length,
      left: saved.run.automated.length - finished.length,
      failed,
      blocked: keysOf("blocked"),
      dirty: saved.run.dirty,
      warnings: saved.run.warnings,
      automated: now.map(({ unknown_rows: _names, ...result }) => result),
      ...(unknownRows.length > 0 && { unknown_rows: unknownRows }),
      ...("refusal" in working ? {} : summaryOf(working.graph, working.project.version, { automations: now })),
      follow_ups: failed.length > 0 ? [...(run.codefix_supported ? [`/qa-codefix --run ${runDir}`] : []), `/qa-bug --run ${runDir}`] : [],
    },
  };
}

/**
 * Runs one Automation's test and saves its result, or saves why there is nothing to run.
 * @param {ExecuteDeps} deps
 * @param {V2Context} ctx
 * @param {{
 *   runDir: string,
 *   run: Run,
 *   repoTop: string,
 *   automation: UnfinishedAutomation,
 *   dir: string,
 *   knownSecrets: readonly KnownSecretInput[],
 *   localNote: boolean,
 * }} input `dir` is for this Automation's own files. `localNote`: a local Access note covers the Target.
 * @returns {void}
 */
function runAutomation(deps, ctx, { runDir, run, repoTop, automation, dir: ownDir, knownSecrets, localNote }) {
  const { key, test } = automation;
  const at = () => deps.now().toISOString();
  if (cutOffTooOften(automation)) {
    finishAutomation(runDir, key, { status: "blocked", finished_at: at(), diagnostics: ["Interrupted twice: each time the test was started, `execute run` was stopped before it had a result."] });
    return;
  }
  if ("problem" in test) {
    finishAutomation(runDir, key, { status: "blocked", finished_at: at(), diagnostics: [test.problem] });
    return;
  }
  const { selection, runner, retries, row_names: rowNames } = test;
  // Each start has a folder of its own, so a report from one that was cut off is never read.
  const dir = join(ownDir, String(startAutomation(runDir, key, at()).start));
  deps.fs.mkdir(dir, { recursive: true });
  const { parsed, selector } = deps.runSelection({
    selection,
    runner,
    root: run.root,
    repo: repoTop,
    dir,
    origin: run.target.origin,
    env: ctx.env,
    retries,
    ...(rowNames.length > 0 && { namesRows: true }),
    ...(deps.platformContext && { context: { env: ctx.env, ...deps.platformContext } }),
  });
  const evaluated = automationResult(selection, parsed, selector || displaySelector(selection), runner.target_env.length === 0, knownSecrets);
  if (isTargetUnreachableOutcome(parsed, evaluated, run.target.origin)) {
    finishAutomation(
      runDir,
      key,
      { status: "blocked", failure_kind: "target_unreachable", finished_at: at(), diagnostics: evaluated.diagnostics },
      { warnings: ["target_unreachable"], local_override: localNote },
    );
    return;
  }
  // A run that failed as a whole has one result: its rows say nothing about it.
  const namesRows = rowNames.length > 0 && !parsed.reason && Object.keys(parsed.instances).length > 0;
  const reported = namesRows ? rowResults(parsed, rowNames, knownSecrets) : null;
  const unknown = reported?.unknown ?? [];
  const rows = reported?.rows ?? null;
  const status = rows
    ? /** @type {AutomationResult["result"]} */ (worstStatus([evaluated.result, ...rows.map((row) => row.status)]))
    : evaluated.result;
  finishAutomation(runDir, key, {
    status,
    ...(status === "failed" && { failure_kind: "test_failure" }),
    finished_at: at(),
    diagnostics: evaluated.diagnostics,
    ...(rows && { rows }),
    ...(reported && !rows && { rows_not_reported: true }),
    ...(unknown.length > 0 && { unknown_rows: unknown }),
  }, { warnings: unknown.length > 0 ? ["unknown_rows"] : [], local_override: localNote });
}

/**
 * Reads and parses the execution records at `paths`, each from the current folder or from `.qa/`.
 * @param {ExecuteDeps} deps
 * @param {V2Context} ctx
 * @param {readonly string[]} paths
 * @returns {{ ok: true, docs: ExecutionDoc[] } | { ok: false, refusal: ExecuteRefusal }}
 */
function readExecutionRecords(deps, ctx, paths) {
  /** @type {ExecutionDoc[]} */
  const docs = [];
  for (const rawPath of paths) {
    const cwdCandidate = resolve(ctx.cwd, rawPath);
    const qaCandidate = resolve(ctx.root, rawPath);
    const absPath = deps.fs.exists(cwdCandidate) || !deps.fs.exists(qaCandidate) ? cwdCandidate : qaCandidate;
    /** @type {string} */
    let rawText;
    try {
      rawText = deps.fs.readFile(absPath, "utf8");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, refusal: { code: "proof_invalid", path: rawPath, hint: `Cannot read execution record \`${rawPath}\`: ${msg}` } };
    }
    const parsed = parseExecution(rawText);
    if (!parsed.ok) {
      return { ok: false, refusal: { code: "proof_invalid", path: rawPath, cause: parsed.refusal.code, hint: parsed.refusal.hint } };
    }
    docs.push(parsed.doc);
  }
  return { ok: true, docs };
}

/**
 * Where a re-run's records were made; `port` is null at the normal origins.
 * @typedef {{ target: string, port: number | null }} RecordedInstance
 */

/**
 * The refusal of a re-run that asks for another place than its records.
 * @param {RecordedInstance} recorded
 * @param {string} asked
 * @returns {ExecuteRefusal}
 */
function rerunMismatch({ target, port }, asked) {
  const where = port === null ? "at the Target's normal origin" : `on port ${port} of Target \`${target}\``;
  return { code: "rerun_instance_mismatch", recorded_target: target, recorded_port: port, hint: `These records were made ${where}, and this re-run asks for ${asked}. Results of different instances are never combined: leave \`--target\` and \`--port\` out, or name the Test Cases to run them elsewhere.` };
}

/**
 * What is still to pass after the records at `paths`, by newest result. A Case a Tester ran is run by
 * a Tester again: the rows of its table that did not pass, or the whole Case when it has no table or
 * failed outside its rows. A Case whose linked test failed, was blocked or never ran runs that test again.
 * Results of another commit, or of another Target instance, are never combined.
 * @param {ExecuteDeps} deps
 * @param {V2Context} ctx
 * @param {readonly string[]} paths
 * @param {{ graph: Graph, headCommit: string }} at
 * @returns {{ ok: true, manual: CaseNode[], automated: CaseNode[], rows: Map<string, ReadonlySet<string>>, keys: ReadonlySet<string>, recorded: RecordedInstance } | { ok: false, refusal: ExecuteRefusal }}
 */
function selectRerun(deps, ctx, paths, { graph, headCommit }) {
  const read = readExecutionRecords(deps, ctx, paths);
  if (!read.ok) return read;
  for (const doc of read.docs) {
    if (doc.dirty) {
      return { ok: false, refusal: { code: "execution_dirty_tree", run_id: doc.run_id, hint: `Execution record \`${doc.run_id}\` was captured on a dirty working tree, so its results can't be kept. Run the Test Cases again.` } };
    }
    if (doc.commit_sha.toLowerCase() !== headCommit.toLowerCase()) {
      return { ok: false, refusal: { code: "proof_commit_mismatch", run_id: doc.run_id, expected: headCommit, actual: doc.commit_sha, hint: `Execution record \`${doc.run_id}\` is of another commit, and results of different commits are never combined. Run the Test Cases again.` } };
    }
  }
  const [recorded, ...others] = read.docs.map((doc) => ({ target: doc.target, port: doc.instance?.port ?? null }));
  const other = others.find(({ target, port }) => port !== recorded.port || (port !== null && target !== recorded.target));
  if (other) {
    return { ok: false, refusal: { ...rerunMismatch(recorded, ""), hint: "These records were made on different Target instances, whose results are never combined. Re-run the records of one instance at a time." } };
  }
  const newest = newestResults(read.docs);
  /** @type {CaseNode[]} */
  const manual = [];
  /** @type {Map<string, ReadonlySet<string>>} */
  const rows = new Map();
  for (const [id, { status, rows: results }] of [...newest.cases].sort((a, b) => byCodeUnit(a[0], b[0]))) {
    const node = lookup(graph, id);
    if (node?.kind !== "case") continue;
    const table = repeatTable(node, ctx.project.version)?.rows ?? [];
    const left = table.filter((row) => results.get(row.name) !== "passed");
    if (left.length === 0 && status === "passed") continue;
    manual.push(node);
    if (left.length > 0) rows.set(id, new Set(left.map((row) => row.name)));
  }
  const keys = new Set([...newest.automations].filter(([, status]) => status === null || status === "failed" || status === "blocked").map(([key]) => key));
  const automated = graph.nodes
    .filter((node) => node.kind === "case")
    .filter((node) => node.automates.some((key) => keys.has(key)))
    .sort((a, b) => byCodeUnit(a.id, b.id));
  if (manual.length === 0 && automated.length === 0) {
    return { ok: false, refusal: { code: "rerun_nothing", hint: "No Test Case in these records is failed, blocked or unfinished. Name the Test Cases to run them again." } };
  }
  return { ok: true, manual, automated, rows, keys, recorded };
}

/**
 * The report lines of a result set, as an output field when there are any.
 * @param {Graph} graph
 * @param {number} version
 * @param {Parameters<typeof resultLines>[2]} results
 * @returns {{ results?: string[] }}
 */
function summaryOf(graph, version, results) {
  const lines = resultLines(graph, version, results);
  return lines.length > 0 ? { results: lines } : {};
}

/**
 * Opens the Run `--dir` names, for one `execute` action.
 * @param {V2Context} ctx
 * @param {"run" | "next" | "record" | "release" | "status" | "ingest"} action
 * @returns {{ ok: true, runDir: string, run: Run } | { ok: false, result: V2Result }}
 */
function loadRun(ctx, action) {
  const rawDir = readOptionalStringOption(ctx, "dir", action);
  if (rawDir === undefined) {
    throw usageError(`\`execute ${action}\` requires \`--dir <run-dir>\`.`, { mode: "execute", action });
  }
  const runDir = resolve(ctx.cwd, rawDir);
  const opened = openRun(runDir);
  if (!opened.ok) return { ok: false, result: refuse(action, { code: "run_dir_invalid", dir: runDir, hint: opened.hint }) };
  return { ok: true, runDir, run: opened.run };
}

/**
 * Runs an action that must be the only one at work on the Run `--dir` names.
 * @param {V2Context} ctx
 * @param {"run" | "release" | "ingest"} action
 * @param {() => V2Result} fn Opens the Run itself: it may have changed until now.
 * @returns {V2Result}
 */
function aloneOnRun(ctx, action, fn) {
  const loaded = loadRun(ctx, action);
  return loaded.ok ? changingRun(action, () => workAlone(loaded.runDir, fn)) : loaded.result;
}

/**
 * Runs an action that changes a Run, and words a change that could not be made as a refusal.
 * @param {"run" | "next" | "record" | "release" | "ingest"} action
 * @param {() => V2Result} run
 * @returns {V2Result}
 */
function changingRun(action, run) {
  try {
    return run();
  } catch (err) {
    if (isRunJournalError(err) || isBuildInProgressError(err)) return refuse(action, { code: err.code, hint: err.message });
    throw err;
  }
}

/**
 * Which Access notes an Execution needs for itself: a note without a login (`via: none`) is shared.
 * @param {readonly ParsedAccessNote[]} notes
 * @returns {NotesOf}
 */
function exclusiveNotes(notes) {
  const noLogin = new Set(notes.filter((n) => isNoLogin(n)).map((n) => n.key));
  return (item) => [...new Set(item.logins.flatMap((login) => login.note_key ?? []))].filter((key) => !noLogin.has(key));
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
    const knownSecrets = [...withTrimmedSecrets(loaded.entries), ...typedMask(guard).entries];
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
 * Why `execute next` has no Execution to start now, in words, and what ends the wait.
 * @param {Wait} wait
 * @returns {string}
 */
function waitHint(wait) {
  const open = wait.open.map((id) => `\`${id}\``).join(", ");
  if (wait.reason === "all_started") return `Every Test Case has been started. These have no result yet: ${open}.`;
  if (wait.reason === "cap_reached") {
    return `This Run allows ${wait.cap === 1 ? "one Tester" : `${wait.cap} Testers`} at once, and these are open: ${open}. The next one can start when one of them has its result.`;
  }
  const held = new Map(wait.cases.flatMap((one) => one.held.map(({ access, held_by }) => [access, held_by])));
  return `Every Test Case that waits needs an account in use: ${[...held].map(([access, by]) => `\`${access}\` is held by \`${by}\``).join(", ")}. The next one can start when the accounts it needs are free.`;
}

/**
 * Executes `qa.mjs execute next --dir <run-dir>`.
 * @param {ExecuteDeps} deps
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runNext(deps, ctx) {
  const loaded = loadRun(ctx, "next");
  if (!loaded.ok) return loaded.result;
  const { runDir, run } = loaded;

  const unpinned = run.manual_queue.filter((queued) => queued.status === "queued" && !queued.case_text?.trim()).map((queued) => queued.case_id);
  if (unpinned.length > 0 || !Array.isArray(run.conventions)) {
    return refuse("next", {
      code: "run_dir_invalid",
      dir: runDir,
      ...(unpinned.length > 0 && { case_ids: unpinned }),
      hint: `The Run in \`${runDir}\` doesn't hold ${unpinned.length > 0 ? `the text of ${unpinned.map((caseId) => `\`${caseId}\``).join(", ")}` : "the team conventions its Testers need"}. Plan again with \`qa.mjs execute plan\`.`,
    });
  }

  const accessSet = deps.readAccessSet(run.root, { checkStanding: false, validate: false });
  if (accessSet.refusal !== null) return refuse("next", accessSet.refusal);
  const { item, wait } = takeExecution(runDir, {
    notesOf: exclusiveNotes(accessSet.notes),
    prepare: (current, taken) => openExecution(deps, { manifest: current, item: taken, notes: accessSet.notes, runDir }),
    at: deps.now().toISOString(),
  });
  return {
    exit: 0,
    json: {
      mode: "execute",
      action: "next",
      ok: true,
      done: item === null && wait === null,
      ...(wait !== null && { waiting: { ...wait, hint: waitHint(wait) } }),
      execution: item && {
        id: item.id,
        note_key: item.note_key,
        role: item.role,
        resolution: item.kind,
        logins: item.logins.map((login) => ({ role: login.role, note_key: login.note_key, resolution: login.kind })),
        target: item.target,
        mode: item.mode,
        brief_path: join(executionDir(runDir, item.id), BRIEF_FILE),
        case_ids: [item.case_id],
      },
    },
  };
}

/**
 * Writes an Execution's guard, so `qa.mjs tester` works at once, and its brief, both in its own folder.
 * @param {ExecuteDeps} deps
 * @param {{ manifest: Run, item: ManualQueueItem, notes: readonly ParsedAccessNote[], runDir: string }} input
 * @returns {void}
 */
function openExecution(deps, { manifest, item, notes, runDir }) {
  const sessions = sessionsOf(item.logins, { run: manifest.run_id, item, mode: manifest.mode, notes });
  const execDir = executionDir(runDir, item.id);
  deps.fs.mkdir(execDir, { recursive: true });
  const uploads = sessions.some((session) => session.kind === "browser") ? projectUploads(manifest.root, item.feature) : {};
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
    sessions,
    ...(Object.keys(uploads).length > 0 && { uploads }),
    log: [],
  };
  writeGuard(execDir, guard);
  const { scrub, scrubConventions } = createConventionsScrubber(deps, manifest.root);
  deps.fs.writeFile(join(execDir, BRIEF_FILE), renderExecutionBrief({ run: manifest, item, guard, notes, runDir, scrub, scrubConventions }));
}

/**
 * What an Execution's folder says about it now. `guard` is null when there is none or it can't be
 * read, and then `guardError` says why. `report` is null when the Tester has saved none.
 * @param {ExecuteDeps} deps
 * @param {string} execDir
 * @returns {{ guard: ExecutionGuard | null, guardError: string | null, report: string | null }}
 */
function readEvidence(deps, execDir) {
  /** @type {ExecutionGuard | null} */
  let guard = null;
  /** @type {string | null} */
  let guardError = null;
  try {
    guard = readGuard(execDir);
    if (guard === null) guardError = `\`${execDir}\` holds no guard.`;
  } catch (err) {
    guardError = err instanceof Error ? err.message : String(err);
  }
  const file = join(execDir, REPORT_FILE);
  /** @type {string | null} */
  let report = null;
  try {
    if (deps.fs.lstat(file).isFile()) report = deps.fs.readFile(file, "utf8");
  } catch {
    // No report, or none that can be read: the result says so.
  }
  return { guard, guardError, report };
}

/**
 * A Case's result with every text masked, as the Run and the record may keep it.
 * @param {RecordedCase} result
 * @param {(text: string) => string} mask
 * @returns {RecordedCase}
 */
function maskResult({ evidence, routes, rows, ...entry }, mask) {
  const text = (/** @type {string | null} */ value) => (value === null ? null : mask(value));
  /** @template {{ expected: string | null, seen: string | null, actual: string | null }} T @param {T} of @returns {T} */
  const masked = (of) => ({ ...of, expected: text(of.expected), seen: text(of.seen), actual: text(of.actual) });
  return { ...masked(entry), evidence: text(evidence), ...(routes && { routes: routes.map((mock) => ({ ...mock, pattern: mask(mock.pattern) })) }), ...(rows && { rows: rows.map(masked) }) };
}

/**
 * What an Execution leaves: its evidence, the mask for what was typed in it, and the result they give.
 * @typedef {ReturnType<typeof readEvidence> & { typed: ReturnType<typeof typedMask>, derived: ReturnType<typeof deriveResult> }} Leaves
 */

/**
 * What an Execution has left so far. Read while `whenIdle` holds it, or it may still change.
 * @param {ExecuteDeps} deps
 * @param {string} runDir
 * @param {Pick<Run, "conventions">} run
 * @param {ManualQueueItem} item
 * @returns {Leaves}
 */
function leavesOf(deps, runDir, { conventions }, item) {
  const evidence = readEvidence(deps, executionDir(runDir, item.id));
  return { ...evidence, typed: typedMask(evidence.guard), derived: deriveResult({ ...evidence, item, conventions }) };
}

/**
 * Refuses every later command of an Execution's Tester. Only while `whenIdle` holds it.
 * @param {string} execDir
 * @param {ExecutionGuard | null} guard One that can't be read refuses its Tester as it is.
 * @returns {void}
 */
function shutOut(execDir, guard) {
  if (guard !== null) closeGuard(execDir, guard);
  // A command that was killed may have left one, with a credential in it.
  sweepStaleRequestFiles(execDir);
}

/**
 * Ends an Execution for its Tester and returns what it leaves. A command of the Tester that is running
 * ends first, for as long as `withExecutionLock` waits; every later one is refused, so the result can't
 * change any more. When `objection` finds a reason in what is there now, nothing is closed and the
 * Tester can go on. Repeating it after a cut-off gives the same.
 * @param {ExecuteDeps} deps
 * @param {string} runDir
 * @param {Pick<Run, "conventions">} run
 * @param {ManualQueueItem} item
 * @param {(leaves: Leaves) => ExecuteRefusal | null} objection
 * @returns {{ refusal: ExecuteRefusal } | ({ refusal: null } & Leaves)}
 */
function endExecution(deps, runDir, run, item, objection) {
  return whenIdle(runDir, item, () => {
    const leaves = leavesOf(deps, runDir, run, item);
    const refusal = objection(leaves);
    if (refusal !== null) return { refusal };
    shutOut(executionDir(runDir, item.id), leaves.guard);
    return { refusal: null, ...leaves };
  });
}

/**
 * Ends every Execution in flight, as `endExecution` does, or none of them.
 * @param {ExecuteDeps} deps
 * @param {string} runDir
 * @param {Run} run
 * @returns {{ refusal: ExecuteRefusal } | { refusal: null, ended: Map<string, Leaves> }} `ended` by Execution id.
 */
function endAll(deps, runDir, run) {
  const open = run.manual_queue.filter((item) => item.status === "in_flight");
  const end = () => {
    /** @type {Map<string, Leaves>} */
    const ended = new Map();
    for (const item of open) {
      const leaves = leavesOf(deps, runDir, run, item);
      const refusal = unmaskableReport(item.id, leaves);
      if (refusal !== null) return { refusal };
      ended.set(item.id, leaves);
    }
    for (const [id, { guard }] of ended) shutOut(executionDir(runDir, id), guard);
    return { refusal: null, ended };
  };
  /** Holds them one inside the other. @param {number} at @returns {ReturnType<typeof endAll>} */
  const holdFrom = (at) => (at === open.length ? end() : whenIdle(runDir, open[at], () => holdFrom(at + 1)));
  return holdFrom(0);
}

/**
 * Runs `fn` while no command of an Execution's Tester is at work, or says that one doesn't end.
 * @template T
 * @param {string} runDir
 * @param {ManualQueueItem} item
 * @param {() => T} fn
 * @returns {T | { refusal: ExecuteRefusal }}
 */
function whenIdle(runDir, item, fn) {
  try {
    return withExecutionLock(executionDir(runDir, item.id), fn);
  } catch (err) {
    if (!isLockBusyError(err)) throw err;
    return {
      refusal: {
        code: "execution_busy",
        execution_id: item.id,
        hint: `A command of the Tester of \`${item.id}\` is still running, so the Execution was left as it is: ${err.message} If that process hangs, stop it, then run this again.`,
      },
    };
  }
}

/**
 * Why a Tester's texts can't be masked now: a password typed in the Execution can't be read any more.
 * @param {string} id
 * @param {Leaves["typed"]} typed
 * @returns {ExecuteRefusal | null}
 */
const passwordUnavailable = (id, { missing }) =>
  (missing === null ? null : { code: "password_unavailable", execution_id: id, access: missing, hint: unreadableTypedPassword(missing) });

/**
 * What stops `release` and `ingest`: a report nobody recorded that can't be masked now.
 * @param {string} id
 * @param {Pick<Leaves, "report" | "typed">} leaves
 * @returns {ExecuteRefusal | null}
 */
const unmaskableReport = (id, { report, typed }) => (report === null ? null : passwordUnavailable(id, typed));

/**
 * The result of an Execution as `summaryOf` takes it, with the rows that were blocked at planning.
 * @param {ManualQueueItem} item
 * @param {RecordedCase} result
 */
const reportedCase = (item, result) => ({
  id: result.id,
  status: result.status,
  ...(item.rows && { rows: item.rows.map((row) => ({ name: row.name, status: row.blocked ? "blocked" : result.rows?.find((r) => r.name === row.name)?.status ?? "incomplete" })) }),
});

/**
 * Executes `qa.mjs execute record <execution-id> --dir <run-dir>`: records what the Tester's report
 * and the guard say (`execution-result.mjs`, ADR-0096). Nothing else has a say in it.
 * @param {ExecuteDeps} deps
 * @param {string[]} positionals
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runRecord(deps, [executionId], ctx) {
  const loaded = loadRun(ctx, "record");
  if (!loaded.ok) return loaded.result;
  const { runDir, run } = loaded;

  const notInFlight = () => refuse("record", {
    code: "execution_not_in_flight",
    execution_id: executionId,
    hint: `Execution \`${executionId}\` is not in flight in \`${runDir}\`: it has its result, has not started, or is not in this Run. \`execute status\` shows which.`,
  });
  const item = run.manual_queue.find((m) => m.id === executionId);
  if (!item || item.status !== "in_flight") return notInFlight();

  const scrub = makeScrubber(deps, run.root);
  // Without a valid report the Tester can still submit one, so its Execution is not closed.
  const ended = endExecution(deps, runDir, run, item, ({ guard, guardError, typed, derived: { problems } }) => {
    if (guard === null) return { code: "run_dir_invalid", execution_id: executionId, hint: guardError ?? "" };
    // The Run keeps the texts masked: a password typed in this Execution may be gone by `ingest`.
    const unavailable = passwordUnavailable(executionId, typed);
    if (unavailable !== null || problems === null) return unavailable;
    // A YAML problem quotes its line.
    const shown = problems.map((p) => ({ ...p, message: scrub(typed.mask(p.message)) }));
    return {
      code: "report_invalid",
      execution_id: executionId,
      problems: shown,
      hint: `Execution \`${executionId}\` has no valid report, so it stays in flight. ${shown.map((p) => (p.line ? `line ${p.line}: ${p.message}` : p.message)).join(" ")} ${guard.closed
        ? "Its Tester can't submit one any more, because an `execute release` or `execute ingest` was cut off: run that again."
        : "Its Tester has to submit one with `tester report`."}`,
    };
  });
  if (ended.refusal !== null) return refuse("record", ended.refusal);
  const { guard, typed, derived: { result } } = ended;

  const { remaining } = settleExecution(runDir, executionId, { status: result.status, cases: [maskResult(result, (text) => scrub(typed.mask(text)))], at: deps.now().toISOString() });
  // Another `execute record` or `execute release` was first.
  if (remaining === null) return notInFlight();
  if (guard !== null) closeGuardBrowsers(deps, run.root, executionDir(runDir, executionId), guard, ctx.env);

  const working = deps.loadWorkingGraph(run.root, deps.fs);
  return {
    exit: 0,
    json: {
      mode: "execute",
      action: "record",
      ok: true,
      execution_id: executionId,
      status: result.status,
      remaining,
      ...("refusal" in working ? {} : summaryOf(working.graph, working.project.version, { cases: [reportedCase(item, result)] })),
    },
  };
}

/**
 * Executes `qa.mjs execute release <execution-id> --dir <run-dir> [--requeue]`: ends one Execution with
 * what its Tester left, which frees its Access notes. The order makes a cut-off safe to repeat: first the
 * Tester is shut out, then the Run is changed, last the browser is closed. For one that has ended already
 * it closes what is left open and says how it ended.
 * `--requeue` puts the Test Case back in the queue instead, and only when the Tester never acted. That
 * holds for one already recorded too: nothing it did could be repeated.
 * @param {ExecuteDeps} deps
 * @param {string[]} positionals
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runRelease(deps, [executionId], ctx) {
  const loaded = loadRun(ctx, "release");
  if (!loaded.ok) return loaded.result;
  const { runDir, run } = loaded;
  const requeue = ctx.options.requeue === true;

  const item = [...run.manual_queue, ...(run.requeued ?? [])].find((m) => m.id === executionId);
  if (!item || item.status === "queued" || item.status === "blocked") {
    return refuse("release", {
      code: "execution_not_in_flight",
      execution_id: executionId,
      ...(item && { state: item.status }),
      hint: !item
        ? `Execution \`${executionId}\` is not in the Run in \`${runDir}\`. \`execute status\` lists those that are.`
        : item.status === "queued"
          ? `Execution \`${executionId}\` has not started, so it holds no Access note and there is nothing to release. \`execute next\` starts it when its turn comes.`
          : `Execution \`${executionId}\` was blocked at planning and never starts, so there is nothing to release: ${item.blocked}.`,
    });
  }

  const wasOpen = item.status === "in_flight";
  const requeues = requeue && item.status !== "requeued";
  const ended = endExecution(deps, runDir, run, item, (leaves) => {
    if (!requeues) return wasOpen ? unmaskableReport(executionId, leaves) : null;
    const record = `executions/${run.run_id}.md`;
    // Written where `execute ingest` ran, which may be another checkout than the plan's or this one.
    if ([run.root, ctx.root].some((root) => deps.fs.exists(join(root, record)))) {
      return { code: "execution_exists", path: record, hint: `This Run was ingested, and its record \`${record}\` is written once, so a new result could not be added. Plan the Test Case again with \`execute plan\`.` };
    }
    if (!leaves.derived.acted) return null;
    return {
      code: "execution_acted",
      execution_id: executionId,
      hint: `${leaves.guard === null ? `What the Tester of \`${executionId}\` did can't be read, so it may have acted` : `The Tester of \`${executionId}\` acted, or may have`}: running the Test Case again could repeat a change in the application. Nothing was changed. ${wasOpen
        ? "Release it without `--requeue` to end it; after `execute ingest`, `execute plan --rerun` can run it again."
        : "It keeps its result."}`,
    };
  });
  if (ended.refusal !== null) return refuse("release", ended.refusal);
  const { guard, typed, derived } = ended;

  let requeuedAs = item.requeued_as;
  let [result] = item.recorded_cases ?? [];
  if (requeues || wasOpen) {
    const at = deps.now().toISOString();
    if (requeues) {
      requeuedAs = requeueExecution(runDir, executionId, at).requeued_as ?? undefined;
    } else {
      const scrub = makeScrubber(deps, run.root);
      result = maskResult(derived.result, (text) => scrub(typed.mask(text)));
    }
    const changed = requeues ? requeuedAs !== undefined : settleExecution(runDir, executionId, { status: result.status, cases: [result], at }).remaining !== null;
    // Another command ended it first: say how.
    if (!changed) return runRelease(deps, [executionId], ctx);
  }
  if (guard !== null) closeGuardBrowsers(deps, run.root, executionDir(runDir, executionId), guard, ctx.env);

  const answer = { mode: "execute", action: "release", ok: true, execution_id: executionId, case_id: item.case_id };
  if (requeuedAs !== undefined) {
    return {
      exit: 0,
      json: {
        ...answer,
        status: "requeued",
        requeued_as: requeuedAs,
        hint: `Its Tester never acted, and can't any more. The Test Case is back in its place in the queue as \`${requeuedAs}\`, and \`execute next\` gives it when its Access notes are free.`,
      },
    };
  }
  const working = deps.loadWorkingGraph(run.root, deps.fs);
  return {
    exit: 0,
    json: {
      ...answer,
      status: result.status,
      ...(!wasOpen && { already_ended: true }),
      ...(derived.problems !== null && {
        ...(derived.acted && { acted_without_report: true }),
        hint: derived.acted
          ? `Its Tester acted, or may have, and left no valid report, so nobody listed what it created. Look for that in the application, also by the tag \`qa-${run.run_id}\`, before the Test Case runs again.`
          : "Its Tester never acted, so the Test Case has no new result and an earlier one stands. `execute release --requeue` puts it back in the queue.",
      }),
      ...("refusal" in working ? {} : summaryOf(working.graph, working.project.version, { cases: [reportedCase(item, result)] })),
    },
  };
}

/**
 * What the Tester of an Execution last asked for, as the guard logged it: typed text is masked there,
 * and a refused command is shown without its arguments, which nothing has checked.
 * @param {ExecutionLogEntry} entry
 * @param {(text: unknown) => string} scrub
 * @returns {{ n: number, role: string, command: string, status: string }}
 */
function shownCommand({ n, role, cmd, args, status }, scrub) {
  const known = cmd === "request" || TESTER_ALLOWED.some((allowed) => allowed === cmd);
  const words = status === "refused" ? [cmd] : [cmd, ...args];
  return { n, role: scrub(role), command: known ? words.map((word) => scrub(word)).join(" ") : "unknown command", status };
}

/**
 * Executes `qa.mjs execute status --dir <run-dir>`: every Execution of a Run as it is now. It takes
 * no lock and changes nothing.
 * @param {ExecuteDeps} deps
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runStatus(deps, ctx) {
  const loaded = loadRun(ctx, "status");
  if (!loaded.ok) return loaded.result;
  const { runDir, run } = loaded;
  const scrub = makeScrubber(deps, run.root);
  // Access notes that can't be read say nothing about which need no login, so each counts as held.
  const accessSet = deps.readAccessSet(run.root, { checkStanding: false, validate: false });
  const held = heldNotes(run, exclusiveNotes(accessSet.refusal === null ? accessSet.notes : []));

  const executions = [...run.manual_queue, ...(run.requeued ?? [])].map((item) => {
    const execDir = executionDir(runDir, item.id);
    // A queued Execution may have a guard from an `execute next` that was cut off: nothing used it.
    const { guard, guardError, report } = item.started_at === undefined ? { guard: null, guardError: null, report: null } : readEvidence(deps, execDir);
    const last = guard?.log?.at(-1);
    return {
      id: item.id,
      case_id: item.case_id,
      state: item.status,
      started_at: item.started_at ?? null,
      finished_at: item.finished_at ?? null,
      result: item.result_status ?? null,
      ...(item.blocked !== undefined && { blocked: item.blocked }),
      ...(item.requeued_as !== undefined && { requeued_as: item.requeued_as }),
      last_command: last ? shownCommand(last, scrub) : null,
      valid_report: guard !== null && deriveResult({ report, guard, item, conventions: run.conventions }).problems === null,
      held_notes: [...held].flatMap(([note, id]) => (id === item.id ? [note] : [])),
      ...(guardError !== null && { guard_unreadable: true }),
    };
  });
  return {
    exit: 0,
    json: {
      mode: "execute",
      action: "status",
      ok: true,
      run_id: run.run_id,
      target: run.target.slug,
      created_at: run.created_at,
      concurrency_cap: run.concurrency_cap,
      working: isWorkedOn(runDir),
      automations: run.automated.map((a) => ({ key: a.key, status: a.status, started_at: a.started_at ?? null })),
      executions,
    },
  };
}

/**
 * Executes `qa.mjs execute ingest --dir <run-dir>`.
 * An Execution still in flight gets the result its report and guard give, as `execute record` would
 * (`execution-result.mjs`), or what is left to say without a valid report.
 * Stamps `ExecutionDoc.commit_sha` from `manifest.commit_sha` (pinning the QA/automation repository HEAD, ADR-0085).
 * @param {ExecuteDeps} deps
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runIngest(deps, ctx) {
  const loaded = loadRun(ctx, "ingest");
  if (!loaded.ok) return loaded.result;
  const { runDir, run: manifest } = loaded;

  const repo = deps.git.repositoryOf(ctx.root);
  const currentHead = repo ? deps.git.resolveCommit(repo.top, "HEAD") : null;
  const dirtyNow = !repo || !currentHead || currentHead !== manifest.commit_sha || isNonQaWorkingTreeDirty(deps, repo, currentHead);
  const finalDirty = Boolean(manifest.dirty || dirtyNow);

  const scrub = makeScrubber(deps, ctx.root);
  const aliases = manifest.local_origin_aliases ?? [];
  const scrubCommitted = (/** @type {unknown} */ text) => aliasOrigins(scrub(text), aliases);
  const finishedAt = deps.now().toISOString();
  /** @type {ExecutionInstance | null} */
  let instance;
  try {
    instance = runInstance(manifest);
  } catch (err) {
    return refuse("ingest", { code: "run_dir_invalid", dir: runDir, hint: err instanceof Error ? err.message : String(err) });
  }

  /** @type {ExecutionAutomationEntry[]} */
  const automations = manifest.automated.map((a) => (!isFinished(a) ? {
    key: scrubCommitted(a.key),
    status: /** @type {const} */ ("incomplete"),
    finished_at: finishedAt,
    diagnostics: [a.status === "running" ? "It was cut off before it gave a result." : "It did not run."],
  } : {
    key: scrubCommitted(a.key),
    status: a.status,
    finished_at: a.finished_at,
    diagnostics: a.diagnostics.map((d) => scrubCommitted(d)).filter(Boolean),
    // A row's name is the table's own, already in `.qa/`, and results are matched by it.
    ...(a.rows && { rows: a.rows.map((row) => ({ name: row.name, status: row.status, diagnostics: row.diagnostics.map((d) => scrubCommitted(d)).filter(Boolean) })) }),
    ...(a.rows_not_reported && { rows_not_reported: true }),
  }));

  /** @type {ExecutionCaseEntry[]} */
  const cases = [];
  /** Every shared Access note a login used; local-only keys stay out of the record. @param {readonly RunLogin[]} logins */
  const committedNotes = (logins) => {
    const keys = logins.flatMap((login) => (login.note_key !== null && login.note_in_shared !== false ? [scrubCommitted(login.note_key)] : [])).join(", ");
    return { note_key: keys || null };
  };
  const setUp = (/** @type {string} */ reason) => scrubCommitted(`${reason}; set it up with /qa-access`);
  /** What a login missing at planning leaves of a Case or a row. @param {string} reason */
  const neverRan = (reason) => ({ status: /** @type {const} */ ("blocked"), note_key: null, expected: null, seen: null, actual: setUp(reason) });
  /** @type {string[]} */
  const actedWithoutReport = [];
  // All or none: a refusal should cut off no Tester that is still at work.
  const all = endAll(deps, runDir, manifest);
  if (all.refusal !== null) return refuse("ingest", all.refusal);
  /** What the Run says of each Execution ended here, once the record is written. @type {{ id: string, status: RunResultStatus, cases: RecordedCase[] }[]} */
  const settled = [];
  for (const item of manifest.manual_queue) {
    const { blocked } = item;
    if (blocked !== undefined) {
      const rows = item.rows?.map((row) => ({ name: row.name, ...neverRan(row.blocked ?? blocked) }));
      cases.push({ id: item.case_id, ...neverRan(blocked), finished_at: finishedAt, case_digest: item.case_digest, actions: 0, evidence: null, routes: [], ...(rows && { rows }) });
      continue;
    }
    // `execute record` masked its texts already. A report nobody recorded is masked here, or not used.
    const ended = all.ended.get(item.id) ?? null;
    const { guard, report } = ended ?? (item.status === "queued" ? { guard: null, report: null } : readEvidence(deps, executionDir(runDir, item.id)));
    const typed = typedMask(guard);
    const derived = item.recorded_cases?.length
      ? null
      // A queued Execution never acted, whatever a cut-off `execute next` left in its folder.
      : deriveResult({ report, guard: item.status === "queued" ? {} : guard, item, conventions: manifest.conventions });
    if (derived && derived.problems !== null && derived.acted) actedWithoutReport.push(item.case_id);
    if (ended && derived) settled.push({ id: item.id, status: derived.result.status, cases: [maskResult(derived.result, (text) => scrub(typed.mask(text)))] });
    for (const result of derived ? [derived.result] : item.recorded_cases ?? []) {
      const { evidence, rows: ran, ...entry } = maskResult(result, (text) => scrubCommitted(typed.mask(text)));
      const rows = item.rows?.map((row) => {
        if (row.blocked !== undefined) return { name: row.name, ...neverRan(row.blocked) };
        const own = ran?.find((r) => r.name === row.name);
        return { name: row.name, status: own?.status ?? /** @type {const} */ ("incomplete"), ...committedNotes(row.logins), expected: own?.expected ?? null, seen: own?.seen ?? null, actual: own?.actual ?? null };
      });
      cases.push({ ...entry, finished_at: item.finished_at ?? finishedAt, case_digest: item.case_digest, ...committedNotes(item.logins), evidence, ...(rows && { rows }) });
    }
  }

  // Before the record is written, so a refused write leaves no session open either.
  for (const item of [...manifest.manual_queue, ...(manifest.requeued ?? [])]) {
    const execDir = executionDir(runDir, item.id);
    try {
      const guard = readGuard(execDir);
      if (guard) {
        closeGuardBrowsers(deps, manifest.root, execDir, guard, ctx.env, { markClosed: true });
      }
    } catch {
      // Best-effort browser session teardown on ingest.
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
    ...(instance !== null && { instance: scrubInstance(instance, scrubCommitted) }),
    automations,
    cases,
  });
  if (!rendered.ok) {
    return refuse("ingest", rendered.refusal);
  }

  const notRun = automations.filter((a) => a.status === "incomplete").map((a) => a.key);
  const relPath = `executions/${manifest.run_id}.md`;
  const writeRes = deps.fs.writeQa({
    root: ctx.root,
    writes: [{ path: relPath, content: rendered.text, absent: true }],
  });
  if (!writeRes.ok) {
    return refuse("ingest", writeRes.refusal);
  }
  // After the record, so an ingest that is refused or cut off can be repeated and says the same.
  for (const { id, ...ended } of settled) settleExecution(runDir, id, { ...ended, at: finishedAt });
  const working = deps.loadWorkingGraph(ctx.root, deps.fs);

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
      ...(notRun.length > 0 && { automations_not_run: notRun }),
      cases: cases.length,
      ...(actedWithoutReport.length > 0 && {
        acted_without_report: {
          count: actedWithoutReport.length,
          case_ids: actedWithoutReport,
          hint: "Each Tester acted, or may have, and left no valid report. They are recorded as blocked: look for what they left in the application, then run them again.",
        },
      }),
      ...("refusal" in working ? {} : summaryOf(working.graph, working.project.version, { cases, automations })),
    },
  };
}

/**
 * Checks whether `outPath` resolves inside any forbidden `baseDirs` (such as `.qa/` or a
 * repository root) or traverses an unsafe/dangling symlink.
 * @param {{ fs: Pick<ExecuteFsDeps, "lstat"> }} deps
 * @param {readonly string[]} baseDirs
 * @param {string} outPath
 * @returns {boolean}
 */
export function isProofOutForbidden(deps, baseDirs, outPath) {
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
 * @param {{ fs: Pick<ExecuteFsDeps, "mkdir" | "writeFile" | "rename" | "rm"> }} deps
 * @param {string} outPath
 * @param {string} text
 * @returns {void}
 */
export function writeTextFileAtomic(deps, outPath, text) {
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

  const read = readExecutionRecords(deps, ctx, execPaths);
  if (!read.ok) return refuse("proof", read.refusal);
  const { docs } = read;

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
 * The `execute` mode for `qa.mjs` (`task-plan`, `plan`, `run`, `next`, `record`, `release`, `status`, `ingest`, `proof`).
 * @param {ExecuteDeps} [deps]
 * @returns {V2Mode}
 */
export function executeMode(deps = EXECUTE_DEFAULT_DEPS) {
  return {
    usage: "execute <task-plan <task-id> [--depth <direct|regression|full>] [--feature <slug>...] [--out <file>] | plan [--plan <release-id> | --task <task-id> | --rerun <path>... | <scope...>] | run --dir <run-dir> | next --dir <run-dir> | record <execution-id> --dir <run-dir> | release <execution-id> --dir <run-dir> [--requeue] | status --dir <run-dir> | ingest --dir <run-dir> | proof --execution <path>... [--out <file>]>",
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
        usage: "execute plan [--plan <release-id> | --task <task-id> [--depth <direct|regression|full>] | --rerun <execution-path>... | <scope...>] [--risk <high|medium|baseline>]... [--priority <P0|P1|P2|P3|unclassified>...] [--disposition <manual_required|automated_conditional|verified_skip>]... [--feature <slug>...] [--target <name>] [--port <n>] [--source <slug>=<path>... | --run-name <text>] [--mode <auto|browser|api>] [--role <name> | --default-role <name> | --unauthenticated]",
        options: {
          plan: "value",
          task: "value",
          rerun: "values",
          depth: "value",
          risk: "values",
          priority: "values",
          disposition: "values",
          feature: "values",
          target: "value",
          port: "value",
          source: "values",
          "run-name": "value",
          mode: "value",
          role: "value",
          "default-role": "value",
          unauthenticated: "flag",
        },
        positionals: { min: 0, max: Infinity },
        run: (args, ctx) => runPlan(deps, args, ctx),
      },
      run: {
        usage: "execute run --dir <run-dir>",
        options: { dir: "value" },
        positionals: { min: 0, max: 0 },
        run: (_args, ctx) => aloneOnRun(ctx, "run", () => runRun(deps, ctx)),
      },
      next: {
        usage: "execute next --dir <run-dir>",
        options: { dir: "value" },
        positionals: { min: 0, max: 0 },
        run: (_args, ctx) => changingRun("next", () => runNext(deps, ctx)),
      },
      record: {
        usage: "execute record <execution-id> --dir <run-dir>",
        options: { dir: "value" },
        positionals: { min: 1, max: 1 },
        run: (args, ctx) => changingRun("record", () => runRecord(deps, args, ctx)),
      },
      release: {
        usage: "execute release <execution-id> --dir <run-dir> [--requeue]",
        options: { dir: "value", requeue: "flag" },
        positionals: { min: 1, max: 1 },
        // Nothing may ingest the Run while a Test Case goes back in its queue.
        run: (args, ctx) => (ctx.options.requeue === true
          ? aloneOnRun(ctx, "release", () => runRelease(deps, args, ctx))
          : changingRun("release", () => runRelease(deps, args, ctx))),
      },
      status: {
        usage: "execute status --dir <run-dir>",
        options: { dir: "value" },
        positionals: { min: 0, max: 0 },
        run: (_args, ctx) => runStatus(deps, ctx),
      },
      ingest: {
        usage: "execute ingest --dir <run-dir>",
        options: { dir: "value" },
        positionals: { min: 0, max: 0 },
        run: (_args, ctx) => aloneOnRun(ctx, "ingest", () => runIngest(deps, ctx)),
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
