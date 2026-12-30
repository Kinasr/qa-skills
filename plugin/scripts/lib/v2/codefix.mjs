// @ts-check
// Automation repair `codefix` mode engine for `qa.mjs`:
// `codefix brief [--run <dir> | --execution <path>] [--case <tc_8>]` reads failing automations
// from `<run-dir>` or `.qa/executions/<run-id>.md` (`execution-parse.mjs` / `run-journal.mjs`),
// resolves `loadWorkingGraph` claims and `.qa/conventions.md`;
// `codefix verify --input <file>` validates and applies `source_edits` under `../edit-guard.mjs` +
// `../secret-scan.mjs`, then verifies repaired tests via `../runners/index.mjs` +
// `../test-proof.mjs`. On an agent-assisted stack (ADR-0089) tests are found by `../key-search.mjs`.
// Uniform `noGitCommit`: zero `pr.mjs` / `pr-git.mjs` / `--pr` automation.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildCodeIndex, keyPatterns } from "../code-index.mjs";
import { checkEdits } from "../edit-guard.mjs";
import { repositoryOf } from "../git.mjs";
import { loadKnownSecrets } from "../header-credential.mjs";
import { scrubText } from "../credentials.mjs";
import { searchKeys } from "../key-search.mjs";
import { isPort } from "../port-range.mjs";
import { newRunId } from "../run-dir.mjs";
import { addedCredential } from "../secret-scan.mjs";
import { isAgentAssisted, resolveAdapter } from "../stack.mjs";
import { proveSelection } from "../test-proof.mjs";
import { isUsageError, usageError } from "./args.mjs";
import {
  applySourceEdits,
  createScrubber,
  guardSourceEdits,
  isPlainObject,
  parseSourceEditsPayload,
  readAutomationProjectConfig,
  readProjectRawText,
  readTextKeys,
  resolveConfiguredStack,
  resolveRepoTop,
  resolveSourceEdits,
  rollbackSourceEdits,
  snapshotSourceEdits,
} from "./codegen.mjs";
import { readConventionsTopics } from "./conventions.mjs";
import { runInstance } from "./execution-instance.mjs";
import { parseExecution } from "./execution-parse.mjs";
import { byCodeUnit, lookup, outbound } from "./graph.mjs";
import { loadWorkingGraph } from "./graph-index.mjs";
import { agentAssistedFacts, failedProofText, proveKeys, selectFoundKeys, testCommand } from "./key-proof.mjs";
import { rowNamesByKey } from "./row-results.mjs";
import { isFinished, openRun } from "./run-journal.mjs";
import { CASE_ID } from "./keys.mjs";
import { extractRawCaseBlocks } from "./proof-verify.mjs";
import { PORT_FIELD_HINT, resolveTarget, samePortReminder } from "./target-instance.mjs";

/** @import { KeyPatterns } from "../code-index.mjs" */
/** @import { ConventionsTopic } from "../conventions-parse.mjs" */
/** @import { KnownSecretInput } from "../credentials.mjs" */
/** @import { RunnerOptions } from "../runners/index.mjs" */
/** @import { ScannedEdit } from "../secret-scan.mjs" */
/** @import { StackAdapter } from "../stack.mjs" */
/** @import { AutomationSelection } from "../test-runner.mjs" */
/** @import { AutomationProjectConfig, ProjectStackConfig, ShallowCodeIndex, ShallowGuardInput, ShallowGuardResult, ShallowResolvedStack } from "./codegen.mjs" */
/** @import { ExecutionAutomationRow, ExecutionDoc } from "./execution-schema.mjs" */
/** @import { IndexDeps, WorkingGraph } from "./graph-index.mjs" */
/** @import { KeyProofDeps } from "./key-proof.mjs" */
/** @import { V2Context, V2Mode, V2Result } from "./modes.mjs" */
/** @import { CaseNode, RuleNode } from "./parse.mjs" */
/** @import { TargetInstance } from "./target-instance.mjs" */

/**
 * Refusal codes owned by `codefix` mode.
 * @type {readonly string[]}
 */
export const CODEFIX_REFUSAL_CODES = Object.freeze([
  "run_or_execution_required",
  "failing_item_not_found",
  "target_required",
  "target_unknown",
  "target_port_undeclared",
  "stack_unconfigured",
  "edit_guard_blocked",
  "secret_detected",
  "proof_failed",
]);

/**
 * Structured refusal returned by `codefix` operations.
 * @typedef {{ code: string, hint: string, [fact: string]: unknown }} CodefixRefusal
 */

/**
 * One failing automation item returned by `codefix brief`. `rows` names the "Repeat for" rows that
 * did not pass.
 * @typedef {{
 *   key: string,
 *   status: string,
 *   finished_at: string,
 *   diagnostics: string[],
 *   case_ids: string[],
 *   rows?: ExecutionAutomationRow[],
 *   file?: string,
 *   line?: number,
 *   name?: string,
 *   class?: string,
 * }} CodefixFailingItem
 */

/**
 * File-system dependencies for `codefixMode`.
 * @typedef {IndexDeps & {
 *   exists: (path: string) => boolean,
 *   mkdir: (path: string, options: { recursive: boolean }) => string | undefined,
 *   writeFile: (path: string, content: string) => void,
 *   rm: (path: string, options?: { force?: boolean, recursive?: boolean }) => void,
 * }} CodefixFsDeps
 */

/**
 * Injectable dependencies for `codefixMode`.
 * @typedef {{
 *   fs: CodefixFsDeps,
 *   repositoryOf: (dir: string) => { top: string, prefix: string } | null,
 *   loadKnownSecrets: (root: string) => { entries: KnownSecretInput[], headerNames: string[] },
 *   scrubText: (text: unknown, entries?: readonly KnownSecretInput[], headerNames?: readonly string[]) => string,
 *   loadWorkingGraph: typeof loadWorkingGraph,
 *   resolveAdapter: (stack: ProjectStackConfig | null, repo: string) => ShallowResolvedStack,
 *   buildCodeIndex: (repo: string, modulePaths: readonly string[], annotationMap: Record<string, string[]>, adapter: unknown, patterns: KeyPatterns) => ShallowCodeIndex,
 *   searchKeys: typeof searchKeys,
 *   checkEdits: (input: ShallowGuardInput) => ShallowGuardResult,
 *   addedCredential: (edits: readonly ScannedEdit[], knownSecrets?: readonly KnownSecretInput[]) => { path: string, at_line: number } | null,
 *   tmpdir: KeyProofDeps["tmpdir"],
 *   newRunId: KeyProofDeps["newRunId"],
 *   proveSelection: KeyProofDeps["proveSelection"],
 *   platformContext?: KeyProofDeps["platformContext"],
 * }} CodefixDeps
 */

/** @type {CodefixDeps} */
export const CODEFIX_DEFAULT_DEPS = {
  fs: {
    exists: existsSync,
    readFile: readFileSync,
    readdir: readdirSync,
    mkdir: mkdirSync,
    writeFile: writeFileSync,
    rm: rmSync,
  },
  repositoryOf,
  tmpdir,
  newRunId,
  loadKnownSecrets: (root) => loadKnownSecrets(root, undefined, { verifyIgnored: false }),
  scrubText,
  loadWorkingGraph,
  resolveAdapter,
  buildCodeIndex: (repo, modulePaths, annotationMap, adapter, patterns) =>
    buildCodeIndex(repo, modulePaths, annotationMap, /** @type {StackAdapter} */ (adapter), patterns),
  searchKeys,
  checkEdits: (input) =>
    checkEdits(/** @type {import("../edit-guard.mjs").GuardInput} */ (input)),
  addedCredential,
  proveSelection: (options, repeats) =>
    proveSelection(/** @type {RunnerOptions & { knownSecrets?: readonly KnownSecretInput[] }} */ (options), repeats),
};

const CODEFIX_CONVENTIONS_TOPICS = /** @type {readonly ConventionsTopic[]} */ (["general", "test-code"]);
const FAILING_STATUSES = new Set(["failed", "flaky"]);

/**
 * Builds an exit-1 JSON refusal for `codefix` mode.
 * @param {string} action
 * @param {CodefixRefusal} refusal
 * @returns {V2Result}
 */
function refuse(action, refusal) {
  return { exit: 1, json: { mode: "codefix", action, ok: false, refusals: [refusal] } };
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
    throw usageError(`\`--${name}\` requires a non-empty value.`, { mode: "codefix", action, option: name });
  }
  return raw.trim();
}

/**
 * The Automation keys the graph's cases hold.
 * @param {WorkingGraph["graph"]} graph
 * @returns {string[]}
 */
const boundKeys = (graph) => graph.nodes.flatMap((n) => (n.kind === "case" ? n.automates : []));

/**
 * Best-effort code index lookup used by `codefix brief` when stack and adapter are configured.
 * @param {CodefixDeps} deps
 * @param {string} repoTop
 * @param {AutomationProjectConfig} config
 * @param {import("./schema-guard.mjs").Project} project
 * @returns {ShallowCodeIndex | null}
 */
function tryBuildCodeIndex(deps, repoTop, config, project) {
  if (!config.stack || config.module_paths.length === 0) return null;
  const resolved = deps.resolveAdapter(config.stack, repoTop);
  if (!resolved.adapter) return null;
  const patterns = keyPatterns({
    autPattern: project.automationKey,
    autRecipe: config.aut_recipe,
  });
  return deps.buildCodeIndex(repoTop, config.module_paths, config.annotation_map, resolved.adapter, patterns);
}

/**
 * Collects failing automation entries from the Run in `<run-dir>`.
 * @param {CodefixDeps} deps
 * @param {V2Context} ctx
 * @param {string} rawRunDir
 * @param {WorkingGraph["graph"]} graph
 * @returns {{ ok: true, runId: string, target: string | null, port: number | null, items: Array<{ key: string, status: string, finished_at: string, diagnostics: string[], case_ids: string[], rows?: ExecutionAutomationRow[] }> } | { ok: false, refusal: CodefixRefusal }}
 */
function loadFailingFromRunDir(deps, ctx, rawRunDir, graph) {
  const opened = openRun(resolve(ctx.cwd, rawRunDir));
  if (!opened.ok) return { ok: false, refusal: { code: "run_or_execution_required", dir: rawRunDir, hint: opened.hint } };
  const { run } = opened;
  /** @type {Map<string, Set<string>>} */
  const graphCasesByAut = new Map();
  for (const node of graph.nodes) {
    if (node.kind !== "case") continue;
    for (const k of node.automates) {
      let set = graphCasesByAut.get(k);
      if (!set) {
        set = new Set();
        graphCasesByAut.set(k, set);
      }
      set.add(node.id);
    }
  }

  const items = run.automated
    .filter(isFinished)
    .filter((entry) => typeof entry.key === "string" && FAILING_STATUSES.has(entry.status))
    .map((entry) => {
      const key = entry.key.trim();
      const rawCaseIds = (entry.case_ids ?? []).filter((id) => CASE_ID.test(id));
      return {
        key,
        status: entry.status,
        finished_at: entry.finished_at ?? "",
        diagnostics: entry.diagnostics ?? [],
        case_ids: [...new Set([...rawCaseIds, ...(graphCasesByAut.get(key) ?? [])])].sort(byCodeUnit),
        ...(entry.rows && { rows: entry.rows }),
      };
    });

  /** @type {number | null} */
  let port;
  try {
    port = runInstance(run)?.port ?? null;
  } catch (err) {
    return { ok: false, refusal: { code: "run_or_execution_required", dir: rawRunDir, hint: err instanceof Error ? err.message : String(err) } };
  }
  return { ok: true, runId: run.run_id.trim(), target: run.target?.slug ?? null, port, items };
}

/**
 * Collects failing automation entries from a committed `.qa/executions/<run-id>.md` file.
 * @param {CodefixDeps} deps
 * @param {V2Context} ctx
 * @param {string} rawExecPath
 * @param {WorkingGraph["graph"]} graph
 * @returns {{ ok: true, runId: string, target: string | null, port: number | null, items: Array<{ key: string, status: string, finished_at: string, diagnostics: string[], case_ids: string[], rows?: ExecutionAutomationRow[] }> } | { ok: false, refusal: CodefixRefusal }}
 */
function loadFailingFromExecution(deps, ctx, rawExecPath, graph) {
  const cwdCandidate = resolve(ctx.cwd, rawExecPath);
  const qaCandidate = resolve(ctx.root, rawExecPath);
  const absPath = deps.fs.exists(cwdCandidate) || !deps.fs.exists(qaCandidate) ? cwdCandidate : qaCandidate;

  /** @type {string} */
  let rawText;
  try {
    rawText = deps.fs.readFile(absPath, "utf8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      refusal: {
        code: "run_or_execution_required",
        path: rawExecPath,
        hint: `Cannot read execution record \`${rawExecPath}\`: ${msg}`,
      },
    };
  }

  const parsed = parseExecution(rawText);
  if (!parsed.ok) {
    return {
      ok: false,
      refusal: {
        code: "run_or_execution_required",
        path: rawExecPath,
        cause: parsed.refusal.code,
        hint: parsed.refusal.hint,
      },
    };
  }

  /** @type {ExecutionDoc} */
  const doc = parsed.doc;
  /** @type {Map<string, Set<string>>} */
  const graphCasesByAut = new Map();
  for (const node of graph.nodes) {
    if (node.kind !== "case") continue;
    for (const k of node.automates) {
      let set = graphCasesByAut.get(k);
      if (!set) {
        set = new Set();
        graphCasesByAut.set(k, set);
      }
      set.add(node.id);
    }
  }

  const items = doc.automations
    .filter((a) => FAILING_STATUSES.has(a.status))
    .map((a) => ({
      key: a.key,
      status: a.status,
      finished_at: a.finished_at,
      diagnostics: [...a.diagnostics],
      case_ids: [...(graphCasesByAut.get(a.key) ?? [])].sort(byCodeUnit),
      ...(a.rows && { rows: a.rows }),
    }));

  return { ok: true, runId: doc.run_id, target: doc.target, port: doc.instance?.port ?? null, items };
}

/**
 * Executes `qa.mjs codefix brief [--run <dir> | --execution <path>] [--case <tc_8>]`.
 * @param {CodefixDeps} deps
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runBrief(deps, ctx) {
  const runOpt = readOptionalStringOption(ctx, "run", "brief");
  const executionOpt = readOptionalStringOption(ctx, "execution", "brief");
  const caseOpt = readOptionalStringOption(ctx, "case", "brief");

  if (runOpt !== undefined && executionOpt !== undefined) {
    throw usageError("Pass either `--run <dir>` or `--execution <path>`, not both.", {
      mode: "codefix",
      action: "brief",
    });
  }
  if (runOpt === undefined && executionOpt === undefined) {
    return refuse("brief", {
      code: "run_or_execution_required",
      hint: "Provide either `--run <dir>` or `--execution <path>` to load failing automations.",
    });
  }
  if (caseOpt !== undefined && !CASE_ID.test(caseOpt)) {
    return refuse("brief", {
      code: "failing_item_not_found",
      case: caseOpt,
      hint: `\`--case\` must match \`tc_<8>\`, got \`${caseOpt}\`.`,
    });
  }

  const working = deps.loadWorkingGraph(ctx.root, deps.fs);
  if ("refusal" in working) return refuse("brief", working.refusal);

  const sourceRes = runOpt !== undefined
    ? loadFailingFromRunDir(deps, ctx, runOpt, working.graph)
    : loadFailingFromExecution(deps, ctx, /** @type {string} */ (executionOpt), working.graph);
  if (!sourceRes.ok) return refuse("brief", sourceRes.refusal);

  const filteredItems = caseOpt !== undefined
    ? sourceRes.items.filter((item) => item.case_ids.includes(caseOpt))
    : sourceRes.items;

  if (filteredItems.length === 0) {
    return refuse("brief", {
      code: "failing_item_not_found",
      run_id: sourceRes.runId,
      ...(caseOpt !== undefined && { case: caseOpt }),
      hint: caseOpt !== undefined
        ? `No failing automation found for case \`${caseOpt}\` in run \`${sourceRes.runId}\`.`
        : `No failing or flaky automations found in run \`${sourceRes.runId}\`.`,
    });
  }

  const projectRawText = readProjectRawText(deps.fs.readFile, ctx.root);
  const config = readAutomationProjectConfig(projectRawText);
  /** @type {Record<string, unknown>} */
  let recordedPort = {};
  if (sourceRes.port !== null) {
    const recorded = verifyTarget(ctx, config, { target: sourceRes.target ?? undefined, port: sourceRes.port });
    if (!recorded.ok) return refuse("brief", recorded.refusal);
    if (recorded.target) recordedPort = { target: recorded.target.slug, port: sourceRes.port, reminder: samePortReminder(recorded.target) };
  }
  const repoTop = resolveRepoTop(deps.repositoryOf, ctx.root);
  const agentAssisted = isAgentAssisted(config, deps.resolveAdapter(config.stack, repoTop));
  /** @type {Record<string, unknown>} */
  let agentFacts = {};
  if (agentAssisted) {
    const stackRes = resolveConfiguredStack(deps, config, repoTop);
    if (!stackRes.ok) return refuse("brief", stackRes.refusal);
    // The target and port the run failed against, unless the project no longer has that target.
    const target = sourceRes.target !== null && Object.hasOwn(ctx.project.targets, sourceRes.target) ? sourceRes.target : undefined;
    const targetRes = verifyTarget(ctx, config, { target, port: sourceRes.port ?? undefined });
    if (!targetRes.ok) return refuse("brief", targetRes.refusal);
    agentFacts = {
      ...agentAssistedFacts(stackRes.stack),
      ...(target !== undefined && { target }),
      test_command: testCommand(stackRes.runner, targetRes.target?.origin ?? ""),
    };
  }
  const foundKeys = agentAssisted
    ? readTextKeys(deps, { repoTop, qaRoot: ctx.root, config, project: working.project, known: [...boundKeys(working.graph), ...filteredItems.map((i) => i.key)] }).found
    : [];
  const codeIndex = tryBuildCodeIndex(deps, repoTop, config, working.project);
  const { scrub, scrubConventions } = createScrubber(deps, ctx.root);

  /** @type {CodefixFailingItem[]} */
  const failingItems = filteredItems
    .slice()
    .sort((a, b) => byCodeUnit(a.key, b.key))
    .map((item) => {
      const fn = codeIndex?.functions.find((f) => f.automationKeys.some((k) => k.key === item.key)) ?? null;
      const place = foundKeys.find((f) => f.key === item.key) ?? null;
      return {
        key: item.key,
        status: item.status,
        finished_at: item.finished_at,
        diagnostics: item.diagnostics.map((d) => scrub(d)),
        case_ids: item.case_ids,
        ...(item.rows && {
          rows: item.rows
            .filter((row) => row.status !== "passed")
            .map((row) => ({ name: row.name, status: row.status, diagnostics: row.diagnostics.map((d) => scrub(d)) })),
        }),
        ...(fn && { file: fn.file, line: fn.line, name: fn.name, class: fn.class }),
        ...(place && { file: place.file, line: place.line }),
      };
    });

  /** @type {Set<string>} */
  const claimCaseIds = new Set();
  for (const item of failingItems) {
    for (const cid of item.case_ids) claimCaseIds.add(cid);
  }
  if (caseOpt !== undefined) claimCaseIds.add(caseOpt);

  /** @type {Map<string, Map<string, { rawBlock: string }>>} */
  const rawBlockCache = new Map();
  /** @param {string} relPath @param {string} caseId @returns {string} */
  const getRawBlock = (relPath, caseId) => {
    let map = rawBlockCache.get(relPath);
    if (!map) {
      try {
        const text = deps.fs.readFile(join(ctx.root, ...relPath.split("/")), "utf8");
        map = extractRawCaseBlocks(relPath, text);
      } catch {
        map = new Map();
      }
      rawBlockCache.set(relPath, map);
    }
    return map.get(caseId)?.rawBlock ?? "";
  };

  const claims = [...claimCaseIds]
    .sort(byCodeUnit)
    .flatMap((caseId) => {
      const node = lookup(working.graph, caseId);
      if (node?.kind !== "case") return [];
      const c = /** @type {CaseNode} */ (node);
      const verifiesIds = outbound(working.graph, c.id, "verifies").map((e) => e.to).sort(byCodeUnit);
      const requiresIds = outbound(working.graph, c.id, "requires").map((e) => e.to).sort(byCodeUnit);
      const observedViaIds = outbound(working.graph, c.id, "observed_via").map((e) => e.to).sort(byCodeUnit);
      const allRuleIds = [...new Set([...verifiesIds, ...requiresIds, ...observedViaIds])].sort(byCodeUnit);
      const rules = allRuleIds.flatMap((id) => {
        const rNode = lookup(working.graph, id);
        if (rNode?.kind !== "rule") return [];
        const r = /** @type {RuleNode} */ (rNode);
        return [{
          id: r.id,
          feature: r.feature,
          title: r.title,
          statement: r.statement,
          ...(r.elaboration && { elaboration: r.elaboration }),
        }];
      });
      return [{
        case_id: c.id,
        feature: c.feature,
        path: c.path,
        title: c.title,
        automates: [...c.automates],
        verifies: verifiesIds,
        requires: requiresIds,
        observed_via: observedViaIds,
        raw_block: getRawBlock(c.path, c.id),
        rules,
      }];
    });

  const conventions = readConventionsTopics(deps, ctx.root, CODEFIX_CONVENTIONS_TOPICS, scrubConventions);

  return {
    exit: 0,
    json: {
      mode: "codefix",
      action: "brief",
      ok: true,
      run_id: sourceRes.runId,
      failing_items: failingItems,
      claims,
      conventions,
      ...agentFacts,
      ...recordedPort,
    },
  };
}

/**
 * The Target a repair is run against: the given one, else the configured default, else the first by
 * name. Null when the project has none and none was asked for.
 * @param {V2Context} ctx
 * @param {AutomationProjectConfig} config
 * @param {{ target: string | undefined, port: number | undefined }} chosen
 * @returns {{ ok: true, target: TargetInstance | null } | { ok: false, refusal: CodefixRefusal }}
 */
function verifyTarget(ctx, config, { target, port }) {
  const def = config.codefix.default_target ?? config.default_target;
  const known = Object.keys(ctx.project.targets).sort(byCodeUnit);
  const slug = target ?? (def !== null && Object.hasOwn(ctx.project.targets, def) ? def : known[0]);
  if (slug === undefined && port === undefined) return { ok: true, target: null };
  return resolveTarget(ctx, { ...(slug !== undefined && { target: slug }), ...(port !== undefined && { port }) });
}

/**
 * The edit guard's refusal of a repair, whose hint names every test the repair disables.
 * @param {import("./codegen.mjs").CodegenRefusal} refusal
 * @returns {CodefixRefusal}
 */
function repairRefusal(refusal) {
  const blocked = /** @type {import("../edit-guard.mjs").GuardRefusal[]} */ (refusal.refusals ?? []);
  const tests = blocked.filter((r) => r.code === "test_disabled")
    .map((r) => `"${r.fn}"${r.class ? ` in "${r.class}"` : ""} (\`${r.path}\`)`);
  if (tests.length === 0) return refusal;
  const disabled = `The repair disables ${tests.join(", ")}. A repair must leave every test running, so that it can't hide another failure. Fix the test without disabling any.`;
  return { ...refusal, hint: tests.length === blocked.length ? disabled : `${refusal.hint} ${disabled}` };
}

/**
 * Executes `qa.mjs codefix verify --input <file>`.
 * @param {CodefixDeps} deps
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runVerify(deps, ctx) {
  const inputOption = ctx.options.input;
  if (typeof inputOption !== "string" || inputOption.trim() === "") {
    throw usageError("`--input <file>` is required and must be a non-empty file path.", {
      mode: "codefix",
      action: "verify",
    });
  }

  /** @type {unknown} */
  let payload;
  try {
    payload = JSON.parse(ctx.readInput());
  } catch (error) {
    if (isUsageError(error)) throw error;
    return refuse("verify", {
      code: "proof_failed",
      hint: "`--input` file must contain valid JSON `{ source_edits?, test_keys }`.",
    });
  }

  if (!isPlainObject(payload)) {
    return refuse("verify", {
      code: "proof_failed",
      hint: "`--input` JSON must be an object `{ source_edits?, test_keys }`.",
    });
  }
  for (const key of Object.keys(payload)) {
    if (key !== "source_edits" && key !== "test_keys" && key !== "target" && key !== "port" && key !== "repeats" && key !== "flaky") {
      return refuse("verify", {
        code: "proof_failed",
        field: key,
        hint: `Unexpected key \`${key}\` in \`codefix verify\` input.`,
      });
    }
  }

  const sourceEditsRes = parseSourceEditsPayload(payload.source_edits);
  if (!sourceEditsRes.ok) return refuse("verify", sourceEditsRes.refusal);
  const sourceEdits = sourceEditsRes.edits;

  if (
    !Array.isArray(payload.test_keys) ||
    payload.test_keys.length === 0 ||
    !payload.test_keys.every((k) => typeof k === "string" && k.trim() !== "")
  ) {
    return refuse("verify", {
      code: "failing_item_not_found",
      field: "test_keys",
      hint: "`test_keys` must be a non-empty array of automation key strings.",
    });
  }
  const testKeys = [...new Set(payload.test_keys.map((k) => k.trim()))].sort(byCodeUnit);

  /** @type {string | undefined} */
  let requestedTarget;
  if (payload.target !== undefined) {
    if (typeof payload.target !== "string" || payload.target.trim() === "") {
      return refuse("verify", {
        code: "proof_failed",
        field: "target",
        hint: "`target` must be a non-empty string when provided.",
      });
    }
    requestedTarget = payload.target.trim();
  }

  const requestedPort = payload.port;
  if (requestedPort !== undefined && !isPort(requestedPort)) {
    return refuse("verify", { code: "proof_failed", field: "port", hint: PORT_FIELD_HINT });
  }

  if (payload.flaky !== undefined && typeof payload.flaky !== "boolean") {
    return refuse("verify", {
      code: "proof_failed",
      field: "flaky",
      hint: "`flaky` must be a boolean when provided.",
    });
  }
  if (
    payload.repeats !== undefined &&
    (typeof payload.repeats !== "number" || !Number.isInteger(payload.repeats) || payload.repeats < 1 || payload.repeats > 10)
  ) {
    return refuse("verify", {
      code: "proof_failed",
      field: "repeats",
      hint: "`repeats` must be an integer from 1 to 10 when provided.",
    });
  }

  const working = deps.loadWorkingGraph(ctx.root, deps.fs);
  if ("refusal" in working) return refuse("verify", working.refusal);

  const projectRawText = readProjectRawText(deps.fs.readFile, ctx.root);
  const config = readAutomationProjectConfig(projectRawText);
  const repoTop = resolveRepoTop(deps.repositoryOf, ctx.root);

  const stackRes = resolveConfiguredStack(deps, config, repoTop);
  if (!stackRes.ok) return refuse("verify", stackRes.refusal);

  const targetRes = verifyTarget(ctx, config, { target: requestedTarget, port: requestedPort });
  if (!targetRes.ok) return refuse("verify", targetRes.refusal);
  const { target } = targetRes;

  const { entries: knownSecrets, scrub } = createScrubber(deps, ctx.root);

  /** @type {import("./codegen.mjs").SourceEditEntry[]} */
  let resolvedEdits = [];
  if (sourceEdits.length > 0) {
    const resolved = resolveSourceEdits(deps, repoTop, sourceEdits);
    if (!resolved.ok) return refuse("verify", resolved.refusal);
    resolvedEdits = resolved.edits;

    const guardRefusal = guardSourceEdits(deps, {
      repoTop,
      config,
      adapter: stackRes.adapter,
      textKeys: stackRes.agentAssisted
        ? readTextKeys(deps, { repoTop, qaRoot: ctx.root, config, project: working.project, known: [...boundKeys(working.graph), ...testKeys] })
        : null,
      project: working.project,
      edits: resolvedEdits,
      knownSecrets,
    });
    if (guardRefusal !== null) return refuse("verify", repairRefusal(guardRefusal));
  }

  const snapshots = resolvedEdits.length > 0 ? snapshotSourceEdits(deps, repoTop, resolvedEdits) : [];
  /** @type {string[]} */
  let editedSources = [];
  if (resolvedEdits.length > 0) {
    try {
      editedSources = applySourceEdits(deps, repoTop, resolvedEdits);
    } catch (err) {
      rollbackSourceEdits(deps, snapshots);
      const msg = err instanceof Error ? err.message : String(err);
      return refuse("verify", {
        code: "edit_guard_blocked",
        hint: `Failed to apply source edits: ${msg}`,
      });
    }
  }

  let committed = false;
  try {
    /** @param {string} key @param {string} where */
    const notFound = (key, where) => refuse("verify", {
      code: "failing_item_not_found",
      key,
      hint: `Automation key \`@${key}\` was not found in the ${where}.`,
    });

    /** @type {AutomationSelection[]} */
    let selections = [];
    if (stackRes.agentAssisted) {
      const { found } = readTextKeys(deps, { repoTop, qaRoot: ctx.root, config, project: working.project, known: testKeys });
      const picked = selectFoundKeys(testKeys, found, stackRes.stack.root);
      if (picked.missing.length > 0) return notFound(picked.missing[0], "test files");
      selections = picked.selections;
    } else {
      const codeIndex = deps.buildCodeIndex(
        repoTop,
        config.module_paths,
        config.annotation_map,
        stackRes.adapter,
        keyPatterns({ autPattern: working.project.automationKey, autRecipe: config.aut_recipe }),
      );
      for (const key of testKeys) {
        const fn = codeIndex.functions.find((f) => f.automationKeys.some((k) => k.key === key)) ?? null;
        if (!fn) return notFound(key, "code index");
        const titles = [...fn.classes.map((cls) => cls.name), fn.name];
        selections.push({
          id: key,
          stack: stackRes.stack.root,
          file: fn.file,
          line: fn.line,
          titles,
          package: fn.package,
          literal: !fn.parameterised && titles.every((t) => t.length > 0 && t.trim() === t && !/[›>\r\n]|\$\{/.test(t)),
          tagged: (config.annotation_map.automation_key ?? []).includes("tag"),
        });
      }
    }

    const repeats = typeof payload.repeats === "number"
      ? payload.repeats
      : payload.flaky === true
        ? config.codefix.flaky_repeats
        : 1;

    const proofResults = proveKeys(deps, {
      selections,
      runner: stackRes.runner,
      root: ctx.root,
      repo: repoTop,
      origin: target?.origin ?? "",
      env: ctx.env,
      repeats,
      knownSecrets,
      scrub,
      rowNames: rowNamesByKey(working.graph.nodes, ctx.project.version),
    });

    const failed = proofResults.filter((r) => !r.passed);
    if (failed.length > 0) {
      return refuse("verify", {
        code: "proof_failed",
        edited_sources: editedSources,
        proof_results: proofResults,
        hint: stackRes.agentAssisted
          ? `No edit was kept, because every given test must pass. ${failedProofText(failed)}`
          : `Verification failed for ${failed.map((r) => `@${r.key}`).join(", ")}.`,
      });
    }

    committed = true;
    return {
      exit: 0,
      json: {
        mode: "codefix",
        action: "verify",
        ok: true,
        edited_sources: editedSources,
        proof_results: proofResults,
        ...(target?.port != null && { target: target.slug, port: target.port }),
        ...(stackRes.agentAssisted && agentAssistedFacts(stackRes.stack)),
      },
    };
  } finally {
    if (!committed) rollbackSourceEdits(deps, snapshots);
  }
}

/**
 * The `codefix` mode for `qa.mjs` (`brief`, `verify`).
 * @param {CodefixDeps} [deps]
 * @returns {V2Mode}
 */
export function codefixMode(deps = CODEFIX_DEFAULT_DEPS) {
  return {
    usage: "codefix <brief [--run <dir> | --execution <path>] [--case <tc_8>] | verify --input <file>>",
    actions: {
      brief: {
        usage: "codefix brief [--run <dir> | --execution <path>] [--case <tc_8>]",
        options: { run: "value", execution: "value", case: "value" },
        positionals: { min: 0, max: 0 },
        run: (_args, ctx) => runBrief(deps, ctx),
      },
      verify: {
        usage: "codefix verify --input <file>",
        options: { input: "value" },
        positionals: { min: 0, max: 0 },
        run: (_args, ctx) => runVerify(deps, ctx),
      },
    },
  };
}
