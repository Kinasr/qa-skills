// @ts-check
// Read-only `show` mode engine for `qa.mjs` (Wave 4 PR 1): inspects a single feature or whole
// working graph (`rules`, `cases`, `uncovered_rules`, `lint_diagnostics`, `summary`) and, when
// `--html` is set, writes a scrubbed zero-JS ADR-0032 HTML snapshot under `$TMPDIR/qa-skills/`
// with lean stdout, or `--summary-only` for per-feature breakdown without `rules`/`cases`. `--limit`
// and `--offset` return one page of the Rules and Test Cases.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { aliasSourcePaths, scrubText } from "../credentials.mjs";
import { resolveCommit, runGit } from "../git.mjs";
import { repositoryOf } from "../git-tree-raw.mjs";
import { loadKnownSecrets } from "../header-credential.mjs";
import { byCodeUnit, inbound, outbound } from "./graph.mjs";
import { parseNonNegativeIntOption, parsePositiveIntOption, usageError } from "./args.mjs";
import { classifyFeatureStatus, loadWorkingGraph } from "./graph-index.mjs";
import { capDiagnostics, lintGraph, scopeDiagnosticsToFeature } from "./graph-lint.mjs";
import { writeHtmlSnapshot } from "./html-snapshot.mjs";
import { isValidFeatureSlug } from "./id-rules.mjs";
import { renderShowHtml } from "./view-html.mjs";

/** @import { KnownSecretInput, SourcePathAlias } from "../credentials.mjs" */
/** @import { Graph } from "./graph.mjs" */
/** @import { IndexDeps } from "./graph-index.mjs" */
/** @import { V2Context, V2Mode, V2Result } from "./modes.mjs" */
/** @import { CasePriority } from "./schema.mjs" */
/** @import { ShowViewModel, ViewMeta } from "./view-html.mjs" */

/**
 * Per-feature aggregate counts for `show --summary-only`.
 * @typedef {{
 *   feature: string,
 *   rules: number,
 *   cases: number,
 *   uncovered_rules: number,
 *   automated_cases: number,
 *   by_priority: { P0: number, P1: number, P2: number, P3: number, unclassified: number },
 * }} ShowFeatureSummary
 */

/**
 * Refusal codes owned by `show` mode.
 * @type {readonly string[]}
 */
export const SHOW_REFUSAL_CODES = Object.freeze([
  "feature_unknown",
  "snapshot_failed",
]);

/**
 * Structured refusal returned by `show` operations.
 * @typedef {{ code: string, hint: string, [fact: string]: unknown }} ShowRefusal
 */

/**
 * File-system dependencies for `showMode`.
 * @typedef {IndexDeps & {
 *   exists: (path: string) => boolean,
 * }} ShowFsDeps
 */

/**
 * Git metadata dependencies for `showMode` ADR-0032 provenance banners.
 * @typedef {{
 *   repositoryOf: (dir: string) => { top: string, prefix: string } | null,
 *   resolveCommit: (repoDir: string, ref: string) => string | null,
 *   runGit: (dir: string, args: readonly string[]) => { status: number | null, stdout: string, stderr: string },
 * }} ShowGitDeps
 */

/**
 * Secret loading and text scrubbing dependencies for `showMode`.
 * @typedef {{
 *   loadKnownSecrets: (root: string) => { entries: KnownSecretInput[], headerNames: string[] },
 *   scrubText: (text: unknown, entries?: readonly KnownSecretInput[], headerNames?: readonly string[]) => string,
 * }} ShowScrubDeps
 */

/**
 * Snapshot writer dependency for `showMode`.
 * @typedef {(input: { qaRoot: string, page: "show", key: string | null, scopeKey: string, html: string, env?: Record<string, string | undefined> }) => { ok: true, path: string } | { ok: false, refusal: ShowRefusal }} ShowSnapshotFn
 */

/**
 * Injectable dependencies for `showMode`.
 * @typedef {{
 *   fs: ShowFsDeps,
 *   git: ShowGitDeps,
 *   now: () => Date,
 *   scrub: ShowScrubDeps,
 *   snapshot: ShowSnapshotFn,
 *   loadWorkingGraph: typeof loadWorkingGraph,
 * }} ShowDeps
 */

/** @type {ShowDeps} */
export const SHOW_DEFAULT_DEPS = {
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
 * Builds an exit-1 JSON refusal for `show` mode.
 * @param {ShowRefusal} refusal
 * @returns {V2Result}
 */
function refuse(refusal) {
  return { exit: 1, json: { mode: "show", ok: false, refusals: [refusal] } };
}

/**
 * Builds a scrubber function using `.qa/auth` + Access note secrets (falling back to baseline)
 * and optional source repository checkout path aliases (`<source:<slug>>`).
 * @param {{ scrub: ShowScrubDeps }} deps
 * @param {string} root
 * @param {readonly SourcePathAlias[]} [sourcePathAliases]
 * @returns {(value: unknown) => string}
 */
export function makeScrubber(deps, root, sourcePathAliases = []) {
  /** @type {{ entries: KnownSecretInput[], headerNames: string[] }} */
  let bundle = { entries: [], headerNames: [] };
  try {
    bundle = deps.scrub.loadKnownSecrets(root);
  } catch {
    // Fall back to baseline 7-pattern and auth-header scrubbing if secrets cannot be loaded.
  }
  return (value) => aliasSourcePaths(deps.scrub.scrubText(value, bundle.entries, bundle.headerNames), sourcePathAliases);
}

/**
 * Reads git `HEAD` SHA and `.qa/` dirty flag for ADR-0032 provenance banners.
 * @param {{ git: ShowGitDeps }} deps
 * @param {string} root
 * @returns {{ headSha: string, qaDirty: boolean }}
 */
export function readProvenanceMeta(deps, root) {
  const repo = deps.git.repositoryOf(root);
  const headSha = repo ? (deps.git.resolveCommit(repo.top, "HEAD") ?? "none") : "none";
  let qaDirty = false;
  if (repo) {
    const relQa = repo.prefix.replace(/\\/g, "/").replace(/\/+$/, "") || ".";
    const statusRes = deps.git.runGit(repo.top, ["status", "--porcelain", "-z", "--", relQa]);
    qaDirty = statusRes.status === 0 && statusRes.stdout.length > 0;
  }
  return { headSha, qaDirty };
}

/**
 * Scrubs all string fields inside a `ShowViewModel` before passing to `renderShowHtml`.
 * @param {(value: unknown) => string} scrub
 * @param {ShowViewModel} model
 * @returns {ShowViewModel}
 */
function scrubShowModel(scrub, model) {
  return {
    feature: model.feature === null ? null : scrub(model.feature),
    ...(model.summary !== undefined && {
      summary: {
        ...model.summary,
        ...(model.summary.by_priority !== undefined && { by_priority: { ...model.summary.by_priority } }),
      },
    }),
    ...(model.rules !== undefined && {
      rules: model.rules.map((r) => ({
        id: scrub(r.id),
        feature: scrub(r.feature),
        ...(r.title !== undefined && { title: scrub(r.title) }),
        ...(r.statement !== undefined && { statement: scrub(r.statement) }),
        ...(r.path !== undefined && { path: scrub(r.path) }),
        ...(r.depends_on !== undefined && { depends_on: r.depends_on.map(scrub) }),
        ...(r.covered !== undefined && { covered: r.covered }),
      })),
    }),
    ...(model.cases !== undefined && {
      cases: model.cases.map((c) => ({
        id: scrub(c.id),
        feature: scrub(c.feature),
        ...(c.title !== undefined && { title: scrub(c.title) }),
        ...(c.path !== undefined && { path: scrub(c.path) }),
        ...(c.priority !== undefined && { priority: c.priority }),
        ...(c.verifies !== undefined && { verifies: c.verifies.map(scrub) }),
        ...(c.requires !== undefined && { requires: c.requires.map(scrub) }),
        ...(c.observed_via !== undefined && { observed_via: c.observed_via.map(scrub) }),
        ...(c.automates !== undefined && { automates: c.automates.map(scrub) }),
      })),
    }),
    ...(model.uncovered_rules !== undefined && { uncovered_rules: model.uncovered_rules.map(scrub) }),
    ...(model.lint_diagnostics !== undefined && {
      lint_diagnostics: model.lint_diagnostics.map((d) => ({
        code: scrub(d.code),
        severity: scrub(d.severity),
        ...(d.path !== undefined && { path: scrub(d.path) }),
        ...(d.line !== undefined && { line: d.line }),
        ...(d.ids !== undefined && { ids: d.ids.map(scrub) }),
        ...(d.message !== undefined && { message: scrub(d.message) }),
      })),
    }),
  };
}

/**
 * Counts Test Cases by static priority bucket (`P0`–`P3` and `unclassified`).
 * @param {readonly { priority: CasePriority | null }[]} cases
 * @returns {{ P0: number, P1: number, P2: number, P3: number, unclassified: number }}
 */
function countCasePriorities(cases) {
  const byPriority = { P0: 0, P1: 0, P2: 0, P3: 0, unclassified: 0 };
  for (const c of cases) {
    if (c.priority === null) byPriority.unclassified++;
    else byPriority[c.priority]++;
  }
  return byPriority;
}

/**
 * Aggregates per-feature rule, case, coverage, automation, and priority counts from full arrays.
 * @param {string | null} feature
 * @param {Graph} graph
 * @param {readonly { feature: string, covered: boolean }[]} rules
 * @param {readonly { feature: string, priority: CasePriority | null, automates: readonly string[] }[]} cases
 * @returns {ShowFeatureSummary[]}
 */
function summarizeByFeature(feature, graph, rules, cases) {
  const featureSlugs = feature !== null
    ? [feature]
    : [...new Set([
        ...(graph.rule_features ?? []),
        ...(graph.case_features ?? []),
        ...rules.map((r) => r.feature),
        ...cases.map((c) => c.feature),
      ])].sort(byCodeUnit);

  /** @type {Map<string, { rules: number, uncovered: number }>} */
  const ruleStats = new Map();
  for (const r of rules) {
    let entry = ruleStats.get(r.feature);
    if (!entry) ruleStats.set(r.feature, (entry = { rules: 0, uncovered: 0 }));
    entry.rules += 1;
    if (!r.covered) entry.uncovered += 1;
  }

  /** @type {Map<string, typeof cases[number][]>} */
  const casesByFeature = new Map();
  for (const c of cases) {
    let list = casesByFeature.get(c.feature);
    if (!list) casesByFeature.set(c.feature, (list = []));
    list.push(c);
  }

  return featureSlugs.map((slug) => {
    const rStats = ruleStats.get(slug) ?? { rules: 0, uncovered: 0 };
    const fCases = casesByFeature.get(slug) ?? [];
    return {
      feature: slug,
      rules: rStats.rules,
      cases: fCases.length,
      uncovered_rules: rStats.uncovered,
      automated_cases: fCases.filter((c) => c.automates.length > 0).length,
      by_priority: countCasePriorities(fCases),
    };
  });
}

/**
 * Reads `--limit` and `--offset`, or `null` when neither is given and everything is returned.
 * @param {V2Context} ctx
 * @returns {{ offset: number, limit?: number } | null}
 */
function readPage(ctx) {
  const at = { mode: "show", action: null };
  const limit = parsePositiveIntOption(ctx.options.limit, { ...at, option: "limit", defaultValue: undefined });
  const offset = parseNonNegativeIntOption(ctx.options.offset, { ...at, option: "offset", defaultValue: undefined });
  if (limit === undefined && offset === undefined) return null;
  for (const flag of ["summary-only", "html"]) {
    if (ctx.options[flag] === true) throw usageError(`Cannot combine \`--${flag}\` with \`--limit\` or \`--offset\`.`, at);
  }
  return { offset: offset ?? 0, ...(limit !== undefined && { limit }) };
}

/**
 * One page of the Rules followed by the Test Cases, counted as a single list. `next_offset` is the
 * `--offset` of the next page, present only when there is one.
 * @template R, C
 * @param {readonly R[]} rules
 * @param {readonly C[]} cases
 * @param {{ offset: number, limit?: number }} page
 * @returns {{ total: number, offset: number, limit?: number, has_more: boolean, next_offset?: number, rules: R[], cases: C[] }}
 */
function pageOf(rules, cases, { offset, limit }) {
  const total = rules.length + cases.length;
  const end = limit === undefined ? total : offset + limit;
  return {
    total,
    offset,
    ...(limit !== undefined && { limit }),
    has_more: end < total,
    ...(end < total && { next_offset: end }),
    rules: rules.slice(offset, end),
    cases: cases.slice(Math.max(0, offset - rules.length), Math.max(0, end - rules.length)),
  };
}

/**
 * Executes `qa.mjs show [<feature>] [--html] [--summary-only] [--limit <n>] [--offset <m>]`.
 * @param {ShowDeps} deps
 * @param {readonly string[]} args
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runShow(deps, args, ctx) {
  const page = readPage(ctx);
  const feature = args.length > 0 ? args[0].trim() : null;
  if (feature !== null && !isValidFeatureSlug(feature)) {
    return refuse({
      code: "feature_unknown",
      feature,
      hint: `Unknown or invalid feature slug \`${feature}\`.`,
    });
  }

  const working = deps.loadWorkingGraph(ctx.root, deps.fs);
  if ("refusal" in working) return refuse(working.refusal);

  if (feature !== null) {
    if (classifyFeatureStatus(working.graph, feature) === "absent") {
      return refuse({
        code: "feature_unknown",
        feature,
        hint: `Feature \`${feature}\` was not found under \`.qa/features/\`.`,
      });
    }
  }

  const allDiagnostics = lintGraph(working.graph, working.project);
  const uncoveredAll = new Set(
    allDiagnostics.filter((d) => d.code === "rule_uncovered").flatMap((d) => d.ids),
  );

  const ruleNodes = working.graph.nodes
    .filter((n) => n.kind === "rule" && (feature === null || n.feature === feature))
    .sort((a, b) => byCodeUnit(a.feature, b.feature) || byCodeUnit(a.id, b.id));

  const caseNodes = working.graph.nodes
    .filter((n) => n.kind === "case" && (feature === null || n.feature === feature))
    .sort((a, b) => byCodeUnit(a.feature, b.feature) || byCodeUnit(a.id, b.id));

  const rules = ruleNodes.map((n) => {
    const r = /** @type {import("./parse.mjs").RuleNode} */ (n);
    return {
      id: r.id,
      feature: r.feature,
      path: r.path,
      line: r.line,
      title: r.title,
      statement: r.statement,
      ...(r.elaboration && { elaboration: r.elaboration }),
      depends_on: inbound(working.graph, r.id, "dependency").map((e) => e.from).sort(byCodeUnit),
      covered: !uncoveredAll.has(r.id),
    };
  });

  const cases = caseNodes.map((n) => {
    const c = /** @type {import("./parse.mjs").CaseNode} */ (n);
    return {
      id: c.id,
      feature: c.feature,
      path: c.path,
      line: c.line,
      title: c.title,
      priority: c.priority,
      verifies: outbound(working.graph, c.id, "verifies").map((e) => e.to).sort(byCodeUnit),
      requires: outbound(working.graph, c.id, "requires").map((e) => e.to).sort(byCodeUnit),
      observed_via: outbound(working.graph, c.id, "observed_via").map((e) => e.to).sort(byCodeUnit),
      automates: [...c.automates].sort(byCodeUnit),
    };
  });

  const byPriority = countCasePriorities(cases);

  const uncoveredRules = rules.filter((r) => !r.covered).map((r) => r.id).sort(byCodeUnit);
  const lintDiagnostics = scopeDiagnosticsToFeature(working.graph, allDiagnostics, feature);

  const summary = {
    features: feature !== null
      ? (classifyFeatureStatus(working.graph, feature) === "exists" ? 1 : 0)
      : (working.graph.rule_features ?? []).length,
    rules: rules.length,
    cases: cases.length,
    uncovered_rules: uncoveredRules.length,
    automated_cases: cases.filter((c) => c.automates.length > 0).length,
    by_priority: byPriority,
    errors: lintDiagnostics.filter((d) => d.severity === "error").length,
    warnings: lintDiagnostics.filter((d) => d.severity === "warning").length,
  };

  /** @type {ShowFeatureSummary[]} */
  const byFeature = summarizeByFeature(feature, working.graph, rules, cases);

  if (ctx.options.html === true) {
    const scrub = makeScrubber(deps, ctx.root);
    const { headSha, qaDirty } = readProvenanceMeta(deps, ctx.root);
    /** @type {ShowViewModel} */
    const rawModel = {
      feature,
      summary,
      rules,
      cases,
      uncovered_rules: uncoveredRules,
      lint_diagnostics: lintDiagnostics,
    };
    const scrubbedModel = scrubShowModel(scrub, rawModel);
    /** @type {ViewMeta} */
    const meta = {
      generatedAt: deps.now().toISOString(),
      headSha: scrub(headSha),
      qaDirty,
      qaRoot: scrub(ctx.root),
      archived: false,
      refreshCommand: scrub(feature ? `node plugin/scripts/qa.mjs show ${feature} --html` : "node plugin/scripts/qa.mjs show --html"),
    };
    const html = renderShowHtml(scrubbedModel, meta);
    const snapRes = deps.snapshot({
      qaRoot: ctx.root,
      page: "show",
      key: feature,
      scopeKey: feature ?? "all",
      html,
      ...(ctx.env !== undefined && { env: ctx.env }),
    });
    if (!snapRes.ok) {
      return refuse({ ...snapRes.refusal, code: "snapshot_failed" });
    }
    return {
      exit: 0,
      json: {
        mode: "show",
        ok: true,
        feature,
        summary,
        snapshot_path: snapRes.path,
      },
    };
  }

  const { diagnostics: cappedLint, omitted } = capDiagnostics(lintDiagnostics);

  if (ctx.options["summary-only"] === true) {
    return {
      exit: 0,
      json: {
        mode: "show",
        ok: true,
        feature,
        summary,
        by_feature: byFeature,
        uncovered_rules: uncoveredRules,
        lint_diagnostics: cappedLint,
        ...(omitted.length > 0 && { lint_diagnostics_omitted: omitted }),
        snapshot_path: null,
      },
    };
  }

  return {
    exit: 0,
    json: {
      mode: "show",
      ok: true,
      feature,
      summary,
      ...(page === null ? { rules, cases } : pageOf(rules, cases, page)),
      uncovered_rules: uncoveredRules,
      lint_diagnostics: cappedLint,
      ...(omitted.length > 0 && { lint_diagnostics_omitted: omitted }),
      snapshot_path: null,
    },
  };
}

/**
 * The `show` mode for `qa.mjs` (`show [<feature>] [--html] [--summary-only] [--limit <n>] [--offset <m>]`).
 * @param {ShowDeps} [deps]
 * @returns {V2Mode}
 */
export function showMode(deps = SHOW_DEFAULT_DEPS) {
  return {
    usage: "show [<feature>] [--html] [--summary-only] [--limit <n>] [--offset <m>]",
    options: { html: "flag", "summary-only": "flag", limit: "value", offset: "value" },
    positionals: { min: 0, max: 1 },
    run: (args, ctx) => runShow(deps, args, ctx),
  };
}
