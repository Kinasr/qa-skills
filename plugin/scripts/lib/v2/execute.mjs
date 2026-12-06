// @ts-check
// Plan-driven execution `execute` mode engine for `qa.mjs` (Wave 4 PR 3):
// implements `plan`, `next`, `record`, `ingest`, and `proof` using `plan.mjs` synthesis,
// `role-resolve.mjs` 3-tier Role resolution, `../execute-state.mjs` per-Access-note locking,
// leaf `code-index.mjs` + `stack.mjs` + `runners/index.mjs` + `test-runner.mjs` automation
// execution, scrubbed `W-xx [resolved:test-hint]` brief injection, write-once `.qa/executions/`
// persistence via `writeQaV2`, and deterministic `proof-merge.mjs` proof export.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { cliLoginUser, isHeaderOnly } from "../access-note.mjs";
import { readAccessNotes, readAccessSet } from "../access-read.mjs";
import { buildCodeIndex, keyPatterns } from "../code-index.mjs";
import { aliasOrigins, scrubText, stripUrlQueries } from "../credentials.mjs";
import { isMap, parseYaml } from "../dialect.mjs";
import { inFlight, launch, settle } from "../dispatch.mjs";
import { isExecuteStateError, loadState, newRunState, saveState } from "../execute-state.mjs";
import { closeBrowserSession, executionDir, loginUrlOf, readGuard, slugOf, withTrimmedSecrets, writeGuard } from "../execution-guard.mjs";
import { repositoryOf, resolveCommit, runGitBuffer } from "../git.mjs";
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
import { parseAudit } from "./audit-parse.mjs";
import { isAuditPath } from "./audit-schema.mjs";
import { readConventionsTopics } from "./design.mjs";
import { parseExecution, renderExecution } from "./execution-parse.mjs";
import { EXECUTION_MODES, isValidExecutionMode } from "./execution-schema.mjs";
import { byCodeUnit, collectUpstreamRuleAncestors, lookup, outbound } from "./graph.mjs";
import { loadWorkingGraph } from "./graph-index.mjs";
import { checkComplete } from "./impact.mjs";
import { CASE_ID, RULE_ID } from "./keys.mjs";
import { emptyOverlayState, localOriginAliases, summarizeLocalState } from "./local-overlay.mjs";
import { normalizeText } from "./parse.mjs";
import { PLAN_DEFAULT_DEPS, planMode } from "./plan.mjs";
import { PRIORITIES } from "./plan-schema.mjs";
import { mergeExecutionProofs } from "./proof-merge.mjs";
import { extractRawCaseBlocks } from "./proof-verify.mjs";
import { filterNotesByOrigin, resolveCaseRole } from "./role-resolve.mjs";
import { inGraph, toPosix } from "./schema.mjs";
import { validateTesterReportContent } from "./tester.mjs";
import { writeQaV2 } from "./write-qa.mjs";

/** @import { ParsedAccessNote } from "../access-read.mjs" */
/** @import { KnownSecretInput, OriginAlias } from "../credentials.mjs" */
/** @import { ExecuteDispatchState } from "../execute-state.mjs" */
/** @import { ExecutionGuard } from "../execution-guard.mjs" */
/** @import { PlatformContext } from "../platform.mjs" */
/** @import { TestRunner } from "../runners/descriptors.mjs" */
/** @import { AutomationSelection } from "../test-runner.mjs" */
/** @import { AuditDoc } from "./audit-parse.mjs" */
/** @import { ExecutionAutomationEntry, ExecutionCaseEntry, ExecutionDoc, ExecutionMode } from "./execution-schema.mjs" */
/** @import { Graph } from "./graph.mjs" */
/** @import { IndexDeps } from "./graph-index.mjs" */
/** @import { V2Context, V2Mode, V2Result } from "./modes.mjs" */
/** @import { CaseNode, RuleNode } from "./parse.mjs" */
/** @import { PlanCaseRow, PlanTestHint } from "./plan-engine.mjs" */
/** @import { Priority, ProofPayload } from "./plan-schema.mjs" */
/** @import { VerifiesRuleContext } from "./role-resolve.mjs" */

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
 *   priority: Priority,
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
 *   status: "queued" | "in_flight" | "recorded",
 *   result_status?: "passed" | "failed" | "blocked" | "incomplete",
 *   recorded_cases?: Array<{ id: string, status: "passed" | "failed" | "blocked" | "incomplete", seen: string | null, actual: string | null }>,
 *   summary?: string | null,
 *   finished_at?: string,
 * }} ManualQueueItem
 */

/**
 * Persisted `<run-dir>/run.json` run manifest owned by `execute`.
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
 *   created_at: string,
 *   playwright_cli: string | null,
 *   concurrency_cap: number,
 *   automated: Array<ExecutionAutomationEntry & { case_ids: string[] }>,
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
  /** @type {{ entries: KnownSecretInput[], headerNames: string[] }} */
  let bundle = { entries: [], headerNames: [] };
  try {
    bundle = deps.scrub.loadKnownSecrets(root);
  } catch {
    // Fall back to baseline 7-pattern and auth-header scrubbing when secrets cannot be loaded.
  }
  const entries = withTrimmedSecrets(bundle.entries);
  return (text) => stripUrlQueries(deps.scrub.scrubText(text ?? "", entries, bundle.headerNames));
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
        });
      }
    }
  }
  return hints;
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
  const uniqueFeatures = [...new Set(scheduledFeatures)];
  /** @type {Set<string>} */
  const mappedTargets = new Set();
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
    }
  }
  if (mappedTargets.size > 1) {
    return {
      ok: false,
      refusal: {
        code: "target_required",
        targets: [...mappedTargets].sort(byCodeUnit),
        hint: `Scheduled features span multiple targets (${[...mappedTargets].sort(byCodeUnit).join(", ")}); split runs with \`--target <name> --feature <slug>\`.`,
      },
    };
  }
  if (mappedTargets.size === 1) {
    const [onlyMapped] = mappedTargets;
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
          c.path === `features/${token}` ||
          (inGraph(`features/${token}`) && c.path === `features/${token}`)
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
 * Executes `qa.mjs execute plan [...]`.
 * @param {ExecuteDeps} deps
 * @param {string[]} positionals
 * @param {V2Context} ctx
 * @returns {Promise<V2Result>}
 */
async function runPlan(deps, positionals, ctx) {
  const planId = readOptionalStringOption(ctx, "plan", "plan");
  if (planId !== undefined && positionals.length > 0) {
    throw usageError("Pass either `--plan <release-id>` or `<scope...>`, not both.", {
      mode: "execute",
      action: "plan",
    });
  }

  const priorityFilters = readValuesOption(ctx, "priority", "plan");
  for (const p of priorityFilters) {
    if (!/** @type {readonly string[]} */ (PRIORITIES).includes(p)) {
      throw usageError(`Invalid \`--priority\` value \`${p}\`; expected one of ${PRIORITIES.join(", ")}.`, {
        mode: "execute",
        action: "plan",
        option: "priority",
      });
    }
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

  const repo = deps.git.repositoryOf(ctx.root);
  if (!repo) {
    return refuse("plan", {
      code: "not_a_git_repo",
      hint: "Execution planning requires a git repository. Run inside a git checkout.",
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

  /** @type {Array<{ node: CaseNode, priority: Priority, disposition: "manual_required" | "automated_conditional" }>} */
  const scheduled = [];
  /** @type {PlanTestHint[]} */
  let testHints = [];

  if (planId !== undefined) {
    const planCasesCtx = {
      ...ctx,
      options: {
        ...(priorityFilters.length > 0 && { priority: priorityFilters }),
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
    for (const row of planCases) {
      if (row.disposition === "verified_skip") continue;
      const node = lookup(working.graph, row.id);
      if (node?.kind !== "case") continue;
      scheduled.push({
        node,
        priority: row.priority,
        disposition: row.disposition === "automated_conditional" ? "automated_conditional" : "manual_required",
      });
    }
  } else {
    const selectedCases = selectScopeCases(working.graph, positionals, featureFilters);
    testHints = collectActiveAuditTestHints(deps, ctx.root);
    for (const node of selectedCases) {
      const priority = /** @type {Priority} */ (node.automates.length > 0 ? "P2" : "P1");
      if (priorityFilters.length > 0 && !priorityFilters.includes(priority)) continue;
      scheduled.push({
        node,
        priority,
        disposition: node.automates.length > 0 ? "automated_conditional" : "manual_required",
      });
    }
  }

  const targetRes = resolveExecuteTarget(
    ctx,
    execConfig,
    scheduled.map((s) => s.node.feature),
    explicitTarget,
  );
  if (!targetRes.ok) return refuse("plan", targetRes.refusal);
  const target = targetRes;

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

  // Execute `automated_conditional` cases via leaf `code-index.mjs` + `stack.mjs` + `runners/index.mjs` + `test-runner.mjs`.
  /** @type {Array<ExecutionAutomationEntry & { case_ids: string[] }>} */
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
      if (evaluated.result === "failed") {
        for (const cid of caseIds) failedCaseIds.add(cid);
      }
      automatedResults.push({
        key: autKey,
        status: evaluated.result,
        finished_at: deps.now().toISOString(),
        diagnostics: evaluated.diagnostics,
        case_ids: caseIds,
      });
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
      commit_sha: headCommit,
      dirty,
      warnings,
      target: { slug: target.slug, origin: target.origin },
      local: localSummary,
      automated: automatedResults,
      manual_queue: manualQueue.map((item) => ({
        id: item.id,
        case_id: item.case_id,
        feature: item.feature,
        priority: item.priority,
        target: item.target,
        mode: item.mode,
        role: item.role,
        note_key: item.note_key,
      })),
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
 * Reads `## Test Data & Execution` from `.qa/conventions.md` if present and non-empty.
 * @param {ExecuteDeps} deps
 * @param {string} qaRoot
 * @returns {string}
 */
function readTestDataConventions(deps, qaRoot) {
  return readConventionsTopics(deps, qaRoot, ["test-data"])[0]?.text.trim() ?? "";
}

/**
 * Builds `<run-dir>/brief.md` with scrubbed Case prose, `## White-Box Test Hints`,
 * conventions, and `qa.mjs tester` instructions.
 * @param {{
 *   manifest: ExecuteRunManifest,
 *   item: ManualQueueItem,
 *   caseProse: string,
 *   hints: readonly PlanTestHint[],
 *   conventionsText: string,
 *   loginUser?: string | null,
 *   runDir: string,
 *   scrub: (text: unknown) => string,
 * }} input
 * @returns {string}
 */
function renderExecutionBrief({ manifest, item, caseProse, hints, conventionsText, loginUser = null, runDir, scrub }) {
  const roleLabel = item.role ?? "-";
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
    `note_key: ${item.note_key === null ? "null" : item.note_key}`,
    `cap: ${item.cap}`,
    "```",
    "",
    "## Test Case",
    "",
    scrub(caseProse || `Case \`${item.case_id}\`: ${item.title}`),
    "",
    "## White-Box Test Hints",
    "",
  ];

  if (hints.length === 0) {
    lines.push("None.");
  } else {
    for (const h of hints) {
      lines.push(`- [${scrub(h.task_id)} ${scrub(h.finding_id)}] ${scrub(h.text)}`);
    }
  }

  if (conventionsText) {
    lines.push("", "## Test Data & Execution Conventions", "", scrub(conventionsText));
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
    `- Browser: \`node "${qaMjsPath}" tester do ${item.id} ${roleLabel} <command> [<arg>...] --root "${manifest.root}" --dir "${runDir}"\``,
    `- HTTP: \`node "${qaMjsPath}" tester request ${item.id} ${roleLabel} <METHOD> <url> --root "${manifest.root}" --dir "${runDir}"\``,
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

  const byId = new Map(manifest.manual_queue.map((item) => [item.id, item]));
  const room = state.cap - inFlight(state).length;
  const candidate = room > 0
    ? state.units.find((u) => {
        if (u.status !== "queued") return false;
        const item = byId.get(u.id);
        if (!item) return false;
        return item.note_key === null || !state.locks[item.note_key];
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
  const accessSet = deps.readAccessSet(manifest.root, { checkStanding: false, validate: false });
  if (accessSet.refusal !== null) return refuse("next", accessSet.refusal);
  if (item.note_key !== null) {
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
  const scrub = makeScrubber(deps, manifest.root);
  const conventionsText = readTestDataConventions(deps, manifest.root);
  const briefPath = join(runDir, "brief.md");
  deps.fs.writeFile(
    briefPath,
    renderExecutionBrief({
      manifest,
      item,
      caseProse,
      hints: matchingHints,
      conventionsText,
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
 * Checks whether `outPath` resolves inside `.qa/` or traverses an unsafe/dangling symlink.
 * @param {ExecuteDeps} deps
 * @param {string} qaRoot
 * @param {string} outPath
 * @returns {boolean}
 */
function isProofOutForbidden(deps, qaRoot, outPath) {
  if (resolvesInside(qaRoot, outPath)) return true;
  const resolved = resolveRealPath(qaRoot, outPath);
  if ("error" in resolved) return true;
  try {
    if (deps.fs.lstat(outPath).isSymbolicLink()) return true;
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException} */ (err)?.code;
    if (code !== "ENOENT") return true;
  }
  return false;
}

/**
 * Atomically writes `ProofPayload` JSON to `outPath` via temp + rename.
 * @param {ExecuteDeps} deps
 * @param {string} outPath
 * @param {ProofPayload} proof
 * @returns {void}
 */
function writeProofFileAtomic(deps, outPath, proof) {
  deps.fs.mkdir(dirname(outPath), { recursive: true });
  const temp = `${outPath}.tmp.${process.pid}`;
  try {
    deps.fs.writeFile(temp, `${JSON.stringify(proof, null, 2)}\n`);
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
 * Executes `qa.mjs execute proof --execution <path>... [--out <file>]`.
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
  if (isProofOutForbidden(deps, ctx.root, absOut)) {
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
 * The `execute` mode for `qa.mjs` (`plan`, `next`, `record`, `ingest`, `proof`).
 * @param {ExecuteDeps} [deps]
 * @returns {V2Mode}
 */
export function executeMode(deps = EXECUTE_DEFAULT_DEPS) {
  return {
    usage: "execute <plan [--plan <release-id> | <scope...>] | next --dir <run-dir> | record --dir <run-dir> --input <file> | ingest --dir <run-dir> | proof --execution <path>... [--out <file>]>",
    actions: {
      plan: {
        usage: "execute plan [--plan <release-id> | <scope...>] [--priority <P0|P1|P2>...] [--feature <slug>...] [--target <name>] [--mode <auto|browser|api>] [--role <name> | --default-role <name> | --unauthenticated]",
        options: {
          plan: "value",
          priority: "values",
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
