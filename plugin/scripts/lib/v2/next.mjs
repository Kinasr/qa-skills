// @ts-check
// Ecosystem summary `next` mode engine for `qa.mjs`:
// `next summary [--html]` aggregates `lintGraph` uncovered Rules, open `.qa/audits/`, open
// `.qa/plans/`, latest `.qa/executions/`, unpublished `.qa/bugs/`, and unautomated Case counts
// (informational only). When `--html` is set, pre-scrubs via `loadKnownSecrets` + `scrubText` and
// writes a zero-JS strict-CSP ADR-0032 `"next"` snapshot (`key: null`) under `$TMPDIR/qa-skills/`.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { scrubText } from "../credentials.mjs";
import { resolveCommit, runGit } from "../git.mjs";
import { repositoryOf } from "../git-tree-raw.mjs";
import { loadKnownSecrets } from "../header-credential.mjs";
import { usageError } from "./args.mjs";
import { parseAudit } from "./audit-parse.mjs";
import { derivePendingSettlements, isAuditPath } from "./audit-schema.mjs";
import { parseBug } from "./bug-parse.mjs";
import { isBugPath } from "./bug-schema.mjs";
import { parseExecution } from "./execution-parse.mjs";
import { isExecutionPath } from "./execution-schema.mjs";
import { byCodeUnit, lookup } from "./graph.mjs";
import { loadWorkingGraph } from "./graph-index.mjs";
import { lintGraph } from "./graph-lint.mjs";
import { writeHtmlSnapshot } from "./html-snapshot.mjs";
import { isValidFeatureSlug } from "./id-rules.mjs";
import { parsePlan } from "./plan-parse.mjs";
import { isOpenPlanPath } from "./plan-schema.mjs";
import { featureStatusRefusal, safeReaddirEntries } from "./publish.mjs";
import { makeScrubber, readProvenanceMeta } from "./show.mjs";
import { renderNextHtml } from "./view-html.mjs";

/** @import { KnownSecretInput } from "../credentials.mjs" */
/** @import { IndexDeps } from "./graph-index.mjs" */
/** @import { V2Context, V2Mode, V2Result } from "./modes.mjs" */
/** @import { CaseNode, RuleNode } from "./parse.mjs" */
/** @import {
 *   NextViewBug,
 *   NextViewExecution,
 *   NextViewModel,
 *   NextViewOpenAudit,
 *   NextViewOpenPlan,
 *   NextViewUncoveredRule,
 *   ViewMeta,
 * } from "./view-html.mjs" */

/**
 * Refusal codes owned by `next` mode.
 * @type {readonly string[]}
 */
export const NEXT_REFUSAL_CODES = Object.freeze([
  "feature_unknown",
  "feature_rules_missing",
  "snapshot_failed",
]);

/**
 * Structured refusal returned by `next` operations.
 * @typedef {{ code: string, hint: string, [fact: string]: unknown }} NextRefusal
 */

/**
 * File-system dependencies for `nextMode`.
 * @typedef {IndexDeps & {
 *   exists: (path: string) => boolean,
 * }} NextFsDeps
 */

/**
 * Git metadata dependencies for `nextMode` ADR-0032 provenance banners.
 * @typedef {{
 *   repositoryOf: (dir: string) => { top: string, prefix: string } | null,
 *   resolveCommit: (repoDir: string, ref: string) => string | null,
 *   runGit: (dir: string, args: readonly string[]) => { status: number | null, stdout: string, stderr: string },
 * }} NextGitDeps
 */

/**
 * Secret loading and text scrubbing dependencies for `nextMode`.
 * @typedef {{
 *   loadKnownSecrets: (root: string) => { entries: KnownSecretInput[], headerNames: string[] },
 *   scrubText: (text: unknown, entries?: readonly KnownSecretInput[], headerNames?: readonly string[]) => string,
 * }} NextScrubDeps
 */

/**
 * Snapshot writer dependency for `nextMode`.
 * @typedef {(input: { qaRoot: string, page: "next", key: null, scopeKey: string, html: string, env?: Record<string, string | undefined> }) => { ok: true, path: string } | { ok: false, refusal: NextRefusal }} NextSnapshotFn
 */

/**
 * Injectable dependencies for `nextMode`.
 * @typedef {{
 *   fs: NextFsDeps,
 *   git: NextGitDeps,
 *   now: () => Date,
 *   scrub: NextScrubDeps,
 *   snapshot: NextSnapshotFn,
 *   loadWorkingGraph: typeof loadWorkingGraph,
 * }} NextDeps
 */

const LATEST_EXECUTIONS_LIMIT = 10;

/** @type {NextDeps} */
export const NEXT_DEFAULT_DEPS = {
  fs: {
    exists: existsSync,
    readFile: readFileSync,
    readdir: readdirSync,
  },
  git: {
    repositoryOf,
    resolveCommit,
    runGit,
  },
  now: () => new Date(),
  scrub: {
    loadKnownSecrets: (root) => loadKnownSecrets(root, undefined, { verifyIgnored: false }),
    scrubText,
  },
  snapshot: writeHtmlSnapshot,
  loadWorkingGraph,
};

/**
 * Builds an exit-1 JSON refusal for `next` mode.
 * @param {string} action
 * @param {NextRefusal} refusal
 * @returns {V2Result}
 */
function refuse(action, refusal) {
  return { exit: 1, json: { mode: "next", action, ok: false, refusals: [refusal] } };
}

/**
 * Scrubs all string fields inside a `NextViewModel` before passing to `renderNextHtml`.
 * @param {(value: unknown) => string} scrub
 * @param {NextViewModel} model
 * @returns {NextViewModel}
 */
function scrubNextModel(scrub, model) {
  return {
    uncovered_rules: (model.uncovered_rules ?? []).map((r) =>
      typeof r === "string"
        ? scrub(r)
        : {
            id: scrub(r.id),
            ...(r.feature !== undefined && { feature: scrub(r.feature) }),
            ...(r.title !== undefined && { title: scrub(r.title) }),
            ...(r.path !== undefined && { path: scrub(r.path) }),
          },
    ),
    open_audits: (model.open_audits ?? []).map((a) => ({
      task_id: scrub(a.task_id),
      status: scrub(a.status),
      ...(a.open_risks !== undefined && { open_risks: { ...a.open_risks } }),
      ...(a.pending_settlements !== undefined && { pending_settlements: a.pending_settlements }),
      ...(a.path !== undefined && { path: scrub(a.path) }),
    })),
    open_plans: (model.open_plans ?? []).map((p) => ({
      release_id: scrub(p.release_id),
      ...(p.status !== undefined && { status: scrub(p.status) }),
      ...(p.tasks !== undefined && { tasks: p.tasks.map(scrub) }),
      ...(p.path !== undefined && { path: scrub(p.path) }),
    })),
    latest_executions: (model.latest_executions ?? []).map((e) => ({
      run_id: scrub(e.run_id),
      ...(e.finished_at !== undefined && { finished_at: scrub(e.finished_at) }),
      ...(e.target !== undefined && { target: scrub(e.target) }),
      ...(e.mode !== undefined && { mode: scrub(e.mode) }),
      ...(e.dirty !== undefined && { dirty: e.dirty }),
      ...(e.passed !== undefined && { passed: e.passed }),
      ...(e.failed !== undefined && { failed: e.failed }),
      ...(e.blocked !== undefined && { blocked: e.blocked }),
      ...(e.path !== undefined && { path: scrub(e.path) }),
    })),
    unpublished_bugs: (model.unpublished_bugs ?? []).map((b) => ({
      id: scrub(b.id),
      ...(b.status !== undefined && { status: scrub(b.status) }),
      ...(b.provenance !== undefined && { provenance: scrub(b.provenance) }),
      ...(b.case !== undefined && { case: b.case === null ? null : scrub(b.case) }),
      ...(b.features !== undefined && { features: b.features.map(scrub) }),
      ...(b.path !== undefined && { path: scrub(b.path) }),
    })),
    unautomated_cases: model.unautomated_cases ?? 0,
    ...(model.by_priority !== undefined && { by_priority: { ...model.by_priority } }),
    unclassified_cases: model.unclassified_cases ?? 0,
  };
}

/**
 * Safely reads a UTF-8 file under `.qa/`, returning `null` if unreadable.
 * @param {NextDeps} deps
 * @param {string} absPath
 * @returns {string | null}
 */
function readFileSafe(deps, absPath) {
  try {
    return deps.fs.readFile(absPath, "utf8");
  } catch {
    return null;
  }
}

/**
 * Collects active (non-archived) audits from `.qa/audits/`.
 * @param {NextDeps} deps
 * @param {string} qaRoot
 * @param {string | null} featureScope
 * @returns {NextViewOpenAudit[]}
 */
function collectOpenAudits(deps, qaRoot, featureScope) {
  const auditsDir = join(qaRoot, "audits");
  const entries = safeReaddirEntries(deps.fs, auditsDir)
    .filter((e) => e.isFile() && isAuditPath(`audits/${e.name}`))
    .sort((a, b) => byCodeUnit(a.name, b.name));

  /** @type {NextViewOpenAudit[]} */
  const out = [];
  for (const entry of entries) {
    const rawText = readFileSafe(deps, join(auditsDir, entry.name));
    if (rawText === null) continue;
    const parsed = parseAudit(rawText, { allowArchived: true });
    if (!parsed.ok || parsed.doc.status === "archived") continue;
    if (featureScope !== null && !parsed.doc.features_touched.includes(featureScope)) continue;
    out.push({
      task_id: parsed.doc.task_id,
      status: parsed.doc.status,
      open_risks: { ...parsed.doc.open_risks },
      pending_settlements: derivePendingSettlements(parsed.doc.findings, parsed.doc.verified).length,
      path: `audits/${entry.name}`,
    });
  }

  return out.sort((a, b) => byCodeUnit(a.task_id, b.task_id));
}

/**
 * Collects open release plans from `.qa/plans/`.
 * @param {NextDeps} deps
 * @param {string} qaRoot
 * @returns {NextViewOpenPlan[]}
 */
function collectOpenPlans(deps, qaRoot) {
  const plansDir = join(qaRoot, "plans");
  const entries = safeReaddirEntries(deps.fs, plansDir)
    .filter((e) => e.isFile() && isOpenPlanPath(`plans/${e.name}`))
    .sort((a, b) => byCodeUnit(a.name, b.name));

  /** @type {NextViewOpenPlan[]} */
  const out = [];
  for (const entry of entries) {
    const rawText = readFileSafe(deps, join(plansDir, entry.name));
    if (rawText === null) continue;
    const parsed = parsePlan(rawText, { expectedStatus: "open" });
    if (!parsed.ok || parsed.doc.status !== "open") continue;
    out.push({
      release_id: parsed.doc.release_id,
      status: parsed.doc.status,
      tasks: [...parsed.doc.tasks].sort(byCodeUnit),
      path: `plans/${entry.name}`,
    });
  }

  return out.sort((a, b) => byCodeUnit(a.release_id, b.release_id));
}

/**
 * Collects latest execution records from `.qa/executions/`, newest first.
 * @param {NextDeps} deps
 * @param {string} qaRoot
 * @returns {NextViewExecution[]}
 */
function collectLatestExecutions(deps, qaRoot) {
  const execDir = join(qaRoot, "executions");
  const entries = safeReaddirEntries(deps.fs, execDir)
    .filter((e) => e.isFile() && isExecutionPath(`executions/${e.name}`))
    .sort((a, b) => byCodeUnit(a.name, b.name));

  /** @type {Array<NextViewExecution & { _ts: number }>} */
  const out = [];
  for (const entry of entries) {
    const rawText = readFileSafe(deps, join(execDir, entry.name));
    if (rawText === null) continue;
    const parsed = parseExecution(rawText);
    if (!parsed.ok) continue;

    let passed = 0;
    let failed = 0;
    let blocked = 0;
    for (const a of parsed.doc.automations) {
      if (a.status === "passed") passed++;
      else if (a.status === "failed") failed++;
      else if (a.status === "blocked") blocked++;
    }
    for (const c of parsed.doc.cases) {
      if (c.status === "passed") passed++;
      else if (c.status === "failed") failed++;
      else if (c.status === "blocked") blocked++;
    }

    const ts = Date.parse(parsed.doc.finished_at);
    out.push({
      run_id: parsed.doc.run_id,
      finished_at: parsed.doc.finished_at,
      target: parsed.doc.target,
      mode: parsed.doc.mode,
      dirty: parsed.doc.dirty,
      passed,
      failed,
      blocked,
      path: `executions/${entry.name}`,
      _ts: Number.isFinite(ts) ? ts : 0,
    });
  }

  out.sort((a, b) => b._ts - a._ts || byCodeUnit(a.run_id, b.run_id));
  return out.slice(0, LATEST_EXECUTIONS_LIMIT).map(({ _ts, ...rest }) => rest);
}

/**
 * Collects unpublished bug drafts (`status !== "published"`) from `.qa/bugs/`.
 * @param {NextDeps} deps
 * @param {string} qaRoot
 * @param {import("./graph.mjs").Graph} graph
 * @param {string | null} featureScope
 * @returns {NextViewBug[]}
 */
function collectUnpublishedBugs(deps, qaRoot, graph, featureScope) {
  const bugsDir = join(qaRoot, "bugs");
  const entries = safeReaddirEntries(deps.fs, bugsDir)
    .filter((e) => e.isFile() && isBugPath(`bugs/${e.name}`))
    .sort((a, b) => byCodeUnit(a.name, b.name));

  /** @type {NextViewBug[]} */
  const out = [];
  for (const entry of entries) {
    const rawText = readFileSafe(deps, join(bugsDir, entry.name));
    if (rawText === null) continue;
    const parsed = parseBug(rawText);
    if (!parsed.ok || parsed.doc.status === "published") continue;

    if (featureScope !== null) {
      const caseNode = parsed.doc.case ? lookup(graph, parsed.doc.case) : null;
      const matches =
        parsed.doc.features.includes(featureScope) ||
        (caseNode?.kind === "case" && caseNode.feature === featureScope);
      if (!matches) continue;
    }

    out.push({
      id: parsed.doc.id,
      status: parsed.doc.status,
      provenance: parsed.doc.provenance,
      case: parsed.doc.case,
      features: [...parsed.doc.features].sort(byCodeUnit),
      path: `bugs/${entry.name}`,
    });
  }

  return out.sort((a, b) => byCodeUnit(a.id, b.id));
}

/**
 * Executes `qa.mjs next summary [--html]`.
 * @param {NextDeps} deps
 * @param {readonly string[]} args
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runSummary(deps, args, ctx) {
  const optFeature = typeof ctx.options.feature === "string" ? ctx.options.feature.trim() : null;
  const posFeature = args.length > 0 ? args[0].trim() : null;
  if (optFeature !== null && posFeature !== null && optFeature !== posFeature) {
    throw usageError("Give either a positional `<feature>` or `--feature <slug>`, not two different features.", {
      mode: "next",
      action: "summary",
    });
  }
  const feature = posFeature ?? optFeature;
  if (feature !== null && !isValidFeatureSlug(feature)) {
    return refuse("summary", {
      code: "feature_unknown",
      feature,
      hint: `Unknown or invalid feature slug \`${feature}\`.`,
    });
  }

  const working = deps.loadWorkingGraph(ctx.root, deps.fs);
  if ("refusal" in working) return refuse("summary", working.refusal);

  if (feature !== null) {
    const statusRefusal = featureStatusRefusal(working, feature);
    if (statusRefusal) return refuse("summary", statusRefusal);
  }

  const diagnostics = lintGraph(working.graph, working.project);
  const uncoveredIds = [...new Set(
    diagnostics.filter((d) => d.code === "rule_uncovered").flatMap((d) => d.ids),
  )].sort(byCodeUnit);

  /** @type {NextViewUncoveredRule[]} */
  const uncoveredRules = [];
  for (const id of uncoveredIds) {
    const node = lookup(working.graph, id);
    if (node?.kind !== "rule") continue;
    const ruleNode = /** @type {RuleNode} */ (node);
    if (feature !== null && ruleNode.feature !== feature) continue;
    uncoveredRules.push({
      id: ruleNode.id,
      feature: ruleNode.feature,
      title: ruleNode.title,
      path: ruleNode.path,
    });
  }

  const openAudits = collectOpenAudits(deps, ctx.root, feature);
  const openPlans = collectOpenPlans(deps, ctx.root);
  const latestExecutions = collectLatestExecutions(deps, ctx.root);
  const unpublishedBugs = collectUnpublishedBugs(deps, ctx.root, working.graph, feature);
  const scopedCases = working.graph.nodes
    .filter(
      /** @returns {n is CaseNode} */
      (n) => n.kind === "case" && (feature === null || n.feature === feature),
    );
  const unautomatedCases = scopedCases.filter((n) => n.automates.length === 0).length;
  const byPriority = { P0: 0, P1: 0, P2: 0, P3: 0, unclassified: 0 };
  for (const c of scopedCases) {
    if (c.priority === null) byPriority.unclassified++;
    else byPriority[c.priority]++;
  }
  const unclassifiedCases = byPriority.unclassified;

  /** @type {string | null} */
  let snapshotPath = null;
  if (ctx.options.html === true) {
    const scrub = makeScrubber(deps, ctx.root);
    const { headSha, qaDirty } = readProvenanceMeta(deps, ctx.root);
    /** @type {NextViewModel} */
    const rawModel = {
      uncovered_rules: uncoveredRules,
      open_audits: openAudits,
      open_plans: openPlans,
      latest_executions: latestExecutions,
      unpublished_bugs: unpublishedBugs,
      unautomated_cases: unautomatedCases,
      by_priority: byPriority,
      unclassified_cases: unclassifiedCases,
    };
    const scrubbedModel = scrubNextModel(scrub, rawModel);
    /** @type {ViewMeta} */
    const meta = {
      generatedAt: deps.now().toISOString(),
      headSha: scrub(headSha),
      qaDirty,
      qaRoot: scrub(ctx.root),
      archived: false,
      refreshCommand: scrub(
        feature === null
          ? "node plugin/scripts/qa.mjs next summary --html"
          : `node plugin/scripts/qa.mjs next summary ${feature} --html`,
      ),
    };
    const html = renderNextHtml(scrubbedModel, meta);
    const snapRes = deps.snapshot({
      qaRoot: ctx.root,
      page: "next",
      key: null,
      scopeKey: feature ?? "all",
      html,
      ...(ctx.env !== undefined && { env: ctx.env }),
    });
    if (!snapRes.ok) {
      return refuse("summary", { ...snapRes.refusal, code: "snapshot_failed" });
    }
    snapshotPath = snapRes.path;
  }

  return {
    exit: 0,
    json: {
      mode: "next",
      action: "summary",
      ok: true,
      uncovered_rules: uncoveredRules,
      open_audits: openAudits,
      open_plans: openPlans,
      latest_executions: latestExecutions,
      unpublished_bugs: unpublishedBugs,
      unautomated_cases: unautomatedCases,
      by_priority: byPriority,
      unclassified_cases: unclassifiedCases,
      snapshot_path: snapshotPath,
    },
  };
}

/**
 * The `next` mode for `qa.mjs` (`summary [--html]`).
 * @param {NextDeps} [deps]
 * @returns {V2Mode}
 */
export function nextMode(deps = NEXT_DEFAULT_DEPS) {
  return {
    usage: "next summary [<feature>] [--feature <slug>] [--html]",
    defaultAction: "summary",
    actions: {
      summary: {
        usage: "next summary [<feature>] [--feature <slug>] [--html]",
        options: { html: "flag", feature: "value" },
        positionals: { min: 0, max: 1 },
        run: (args, ctx) => runSummary(deps, args, ctx),
      },
    },
  };
}
