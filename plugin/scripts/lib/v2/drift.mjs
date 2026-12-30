// @ts-check
// `drift`: the read-only check a pull request runs (ADR-0087). It puts the existing graph lint, code
// binding, impact, verdict and unaudited-code logic behind one exit code, comparing each repository
// with its own merge base. It uses no model and never writes in `.qa/` or changes a repository.
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { scrubText, stripUrlQueries } from "../credentials.mjs";
import { isMap, parseYaml } from "../dialect.mjs";
import { inspectRepository, resolveCommit, runGit, runGitBuffer, scrubGitStderr } from "../git.mjs";
import { readQaAtResult, resolveRef } from "../git-tree-raw.mjs";
import { loadKnownSecrets } from "../header-credential.mjs";
import { splitFile } from "../markdown.mjs";
import { unavailableText } from "../stack.mjs";
import { usageError } from "./args.mjs";
import { readAutomationProjectConfig, readProjectRawText } from "./codegen.mjs";
import { resolveDeclaredBranch, selectQaBranch, selectQaDefaultBranch } from "./drift-branch.mjs";
import { matchAuditedCode } from "./drift-code.mjs";
import { compareLinks } from "./drift-links.mjs";
import { renderDriftMarkdown, settleFindings } from "./drift-report.mjs";
import { isProofOutForbidden, loadActiveAudits, loadArchivedAudits, writeTextFileAtomic } from "./execute.mjs";
import { lookup } from "./graph.mjs";
import { loadWorkingGraph } from "./graph-index.mjs";
import { lintGraph } from "./graph-lint.mjs";
import { checkComplete, computeImpact, loadRefGraph } from "./impact.mjs";
import { impactVerdictStatus } from "./impact-verdicts.mjs";
import { normalizeText } from "./parse.mjs";
import { createParseCache } from "./parse-cache.mjs";
import { PRE_CUTOVER_BASE_CAUSES, auditedPathsBySlug, collectKnownAuditSlugs, diffSourceRepo, loadPersistedImpactVerdicts, parseSourceBaseOptions } from "./plan.mjs";
import { LINT_CODES } from "./schema.mjs";
import { isValidBranchName, validateAutomationFrontmatter } from "./schema-guard.mjs";
import { makeScrubber } from "./show.mjs";
import { localSourcePathAliases, resolveSourceRepos, sameRepoSlug } from "./source-repo.mjs";
import { SYNC_DEFAULT_DEPS, buildCodeSyncSummary } from "./sync.mjs";

/** @import { KnownSecretInput, SourcePathAlias } from "../credentials.mjs" */
/** @import { Repository } from "../git.mjs" */
/** @import { BaseChoice, BaseRefusal, QaBranchChoice, RunGit } from "./drift-branch.mjs" */
/** @import { PossiblyAffected } from "./drift-code.mjs" */
/** @import { DriftChangedLinks } from "./drift-links.mjs" */
/** @import { DriftAffected, DriftComparison, DriftFinding, DriftFindings, DriftReport } from "./drift-report.mjs" */
/** @import { ExecuteFsDeps } from "./execute.mjs" */
/** @import { Graph } from "./graph.mjs" */
/** @import { WorkingGraph } from "./graph-index.mjs" */
/** @import { RefSide, Refusal } from "./impact.mjs" */
/** @import { V2Context, V2Mode, V2Result } from "./modes.mjs" */
/** @import { ParseCache } from "./parse-cache.mjs" */
/** @import { ResolvedSourceRepo } from "./source-repo.mjs" */
/** @import { SyncDeps } from "./sync.mjs" */

/**
 * Git reads for `drift`. Every call must leave the repository untouched.
 * @typedef {{
 *   inspectRepository: typeof inspectRepository,
 *   resolveCommit: (repoDir: string, ref: string) => string | null,
 *   resolveRef: typeof resolveRef,
 *   readQaAtResult: typeof readQaAtResult,
 *   runGit: RunGit,
 *   runGitBuffer: (dir: string, args: readonly string[]) => { status: number | null, stdout: Buffer, stderr: Buffer },
 * }} DriftGitDeps
 */

/**
 * Injectable dependencies for `driftMode`.
 * @typedef {{
 *   fs: Omit<ExecuteFsDeps, "writeQa">,
 *   git: DriftGitDeps,
 *   sync: SyncDeps,
 *   scrub: {
 *     loadKnownSecrets: (root: string) => { entries: KnownSecretInput[], headerNames: string[] },
 *     scrubText: (text: unknown, entries?: readonly KnownSecretInput[], headerNames?: readonly string[]) => string,
 *   },
 * }} DriftDeps
 */

// `git diff` may rewrite the index to refresh it; this turns that off.
const READ_ONLY_GIT = { GIT_OPTIONAL_LOCKS: "0" };

/** @type {DriftDeps} */
export const DRIFT_DEFAULT_DEPS = {
  fs: {
    exists: existsSync,
    lstat: lstatSync,
    mkdir: mkdirSync,
    readFile: readFileSync,
    readdir: readdirSync,
    writeFile: writeFileSync,
    rename: renameSync,
    rm: rmSync,
  },
  git: {
    inspectRepository,
    resolveCommit,
    resolveRef,
    readQaAtResult,
    runGit: (dir, args) => runGit(dir, args, { env: READ_ONLY_GIT }),
    runGitBuffer: (dir, args) => runGitBuffer(dir, args, { env: READ_ONLY_GIT }),
  },
  sync: SYNC_DEFAULT_DEPS,
  scrub: {
    loadKnownSecrets: (root) => loadKnownSecrets(root, undefined, { verifyIgnored: false }),
    scrubText,
  },
};

const RUN_USAGE = "drift [--base <ref>] [--source <slug>=<path>...] [--source-base <slug>=<ref>...] [--source-branch <name>] [--warn-only] [--out <file>]";
const BRANCH_USAGE = "drift branch --source-branch <name>";
/** The most places a warning lists for one key found by text search. */
const MAX_PLACES = 5;
const HISTORY_HINT = "Fetch more history (`git fetch --unshallow`, or `fetch-depth: 0` in GitHub Actions).";

/**
 * `value` with every string in it passed through `scrub`.
 * @template T
 * @param {T} value
 * @param {(text: string) => string} scrub
 * @returns {T}
 */
function scrubDeep(value, scrub) {
  if (typeof value === "string") return /** @type {T} */ (scrub(value));
  if (Array.isArray(value)) return /** @type {T} */ (value.map((item) => scrubDeep(item, scrub)));
  if (value === null || typeof value !== "object") return value;
  return /** @type {T} */ (Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrubDeep(v, scrub)])));
}

/**
 * The scrubber for everything `drift` prints: secrets, URL queries and local checkout paths.
 * @param {DriftDeps} deps
 * @param {V2Context} ctx
 * @param {Repository | null} repo
 * @param {readonly string[]} sources
 * @returns {(text: string) => string}
 */
function outputScrubber(deps, ctx, repo, sources) {
  /** @type {SourcePathAlias[]} */
  const aliases = [...localSourcePathAliases(ctx.project, sources, ctx.cwd, ctx.root), { slug: "qa", path: ctx.root }];
  if (repo) aliases.push({ slug: "qa", path: repo.top });
  const scrub = makeScrubber(deps, ctx.root, aliases);
  return (text) => scrub(stripUrlQueries(text));
}

/**
 * One `value` option, or `undefined`.
 * @param {V2Context} ctx
 * @param {string} name
 * @returns {string | undefined}
 */
const valueOf = (ctx, name) => /** @type {string | undefined} */ (ctx.options[name]);

/**
 * `--source-branch`, without a leading `refs/heads/`.
 * @param {V2Context} ctx
 * @param {string} action
 * @returns {string | null}
 */
function readSourceBranch(ctx, action) {
  const raw = valueOf(ctx, "source-branch")?.replace(/^refs\/heads\//, "");
  if (raw === undefined) return null;
  if (!isValidBranchName(raw)) throw usageError("`--source-branch` must be a git branch name.", { mode: "drift", action, option: "source-branch" });
  return raw;
}

/** @param {BaseRefusal & { slug?: string }} refusal @returns {DriftFinding} */
const cannotCompare = ({ code, hint, ref, slug }) => ({ code, message: hint, ...(ref !== undefined && { ref }), ...(slug !== undefined && { slug }) });

/** @param {string} path */
const inQa = (path) => `.qa/${path}`;

/**
 * A title inside a finding's message, where a backtick would open a code span.
 * @param {string} title
 */
const plainTitle = (title) => title.replace(/`/g, "'");

/**
 * Puts its title after every Rule ID a finding's message names, from the first graph that has the Rule.
 * @param {DriftFindings} found
 * @param {readonly Graph[]} graphs
 */
function addRuleTitles(found, graphs) {
  for (const finding of Object.values(found).flat()) {
    finding.message = finding.message.replace(/`(rule_[^`]*)`/g, (span, id) => {
      const title = graphs.map((g) => lookup(g, id)).find(Boolean)?.title;
      return title ? `${span} "${plainTitle(title)}"` : span;
    });
  }
}

/**
 * Graph errors and unreadable files are failures; graph warnings and uncovered Rules are warnings.
 * @param {WorkingGraph} working
 * @param {DriftFindings} found
 */
function checkGraph(working, found) {
  for (const path of working.unreadable) {
    found.failures.push({ code: "graph_file_unreadable", message: "This graph file cannot be read.", path: inQa(path) });
  }
  for (const d of lintGraph(working.graph, working.project)) {
    const at = [...d.ids.map((id) => `\`${id}\``), ...(d.related.length ? [`(also ${d.related.map((r) => `\`${inQa(r)}\``).join(", ")})`] : [])].join(" ");
    (d.severity === "error" ? found.failures : found.warnings).push({
      code: d.code,
      message: at ? `${at}: ${LINT_CODES[d.code].hint}` : LINT_CODES[d.code].hint,
      path: inQa(d.path),
      line: d.line,
      ids: d.ids,
    });
  }
}

/**
 * Case-to-test bindings, from the same summary `/qa-sync` reads. A configured stack that cannot be
 * read is never passed over, unless no case is bound to a test and there is nothing to check.
 * @param {DriftDeps} deps
 * @param {V2Context} ctx
 * @param {WorkingGraph} working
 * @param {string} repoTop
 * @param {DriftFindings} found
 */
function checkBindings(deps, ctx, working, repoTop, found) {
  const projectText = readProjectRawText(deps.fs.readFile, ctx.root);
  const frontmatter = splitFile(normalizeText(projectText)).frontmatter;
  const settings = frontmatter ? parseYaml(frontmatter.text, frontmatter.firstLine).data : {};
  const malformed = isMap(settings) ? validateAutomationFrontmatter(settings) : null;
  if (malformed && malformed.field !== "test_runner") {
    found.cannot_run.push({ code: "stack_invalid", message: malformed.hint, path: inQa("project.md") });
    return;
  }
  const config = readAutomationProjectConfig(projectText);
  if (!config.stack) {
    found.skipped.push({ code: "stack_unconfigured", message: "No test stack is configured, so test code was not checked." });
    return;
  }
  const bound = working.graph.nodes.some((n) => n.kind === "case" && n.automates.length > 0);
  /** @param {string} code @param {string} message */
  const unchecked = (code, message) => {
    if (bound) found.cannot_run.push({ code, message });
    else found.skipped.push({ code, message: `${message} No case is bound to a test, so nothing was missed.` });
  };
  if (config.module_paths.length === 0) return unchecked("module_paths_missing", "A test stack is configured without `module_paths`, so test code cannot be found.");

  const sync = buildCodeSyncSummary(deps.sync, ctx.root, working, projectText, null);
  if (sync.reason === "adapter_unavailable") {
    found.cannot_run.push({ code: "parser_unavailable", message: `Test code cannot be read: ${unavailableText(sync.unavailable)}` });
    return;
  }
  if (sync.agent_assisted) found.skipped.push({ code: "stack_agent_assisted", message: String(sync.note) });
  if (sync.reason === "no_code" && !config.module_paths.some((p) => deps.fs.exists(resolve(repoTop, p)))) {
    return unchecked("module_paths_not_found", `None of the \`module_paths\` exist here: ${config.module_paths.map((p) => `\`${p}\``).join(", ")}.`);
  }
  const dead = sync.reason === "no_code"
    ? working.graph.nodes.flatMap((n) => (n.kind === "case" ? n.automates.map((key) => ({ case_id: n.id, path: n.path, key })) : []))
    : sync.dead_automates;

  for (const { case_id, path, key } of dead) {
    found.failures.push({ code: "automation_key_missing", message: `\`${case_id}\` is bound to \`${key}\`, which ${sync.agent_assisted ? "is in no test file" : "no test carries"}.`, path: inQa(path), ids: [case_id] });
  }
  if (sync.agent_assisted) {
    // A text search can't tell a real key from a mention, so what it finds beyond the bound keys only warns.
    for (const { key, functions } of sync.duplicate_keys) {
      const [first] = functions;
      const listed = functions.slice(0, MAX_PLACES).map((f) => `\`${f.file}:${f.line}\``).join(", ");
      const more = functions.length > MAX_PLACES ? ` and ${functions.length - MAX_PLACES} more` : "";
      found.warnings.push({ code: "automation_key_repeated", message: `\`${key}\` is in ${functions.length} places: ${listed}${more}.`, path: first.file, line: first.line });
    }
    for (const { key, file, line } of sync.unclaimed_automations) {
      found.warnings.push({ code: "automation_unclaimed", message: `No case claims \`${key}\`.`, path: file, line });
    }
    return;
  }
  for (const { key, functions } of sync.duplicate_keys) {
    const [first] = functions;
    found.failures.push({ code: "automation_key_duplicate", message: `\`${key}\` is on ${functions.length} tests: ${functions.map((f) => `\`${f.file}:${f.line}\``).join(", ")}.`, path: first.file, line: first.line });
  }
  for (const { key, file, line, name } of sync.malformed_keys) {
    found.failures.push({ code: "automation_key_invalid", message: `\`${key}\` on "${name}" does not match the project's automation-key pattern.`, path: file, line });
  }
  for (const { key, file, line, name } of sync.unclaimed_automations) {
    found.warnings.push({ code: "automation_unclaimed", message: `No case claims \`${key}\` on "${name}".`, path: file, line });
  }
  for (const { file, line, name } of sync.unkeyed_tests ?? []) {
    found.warnings.push({ code: "test_unkeyed", message: `"${name}" has no automation key.`, path: file, line });
  }
}

/**
 * The base ref for `.qa/` and its merge base with the checked-out commit.
 * @param {DriftDeps} deps
 * @param {V2Context} ctx
 * @param {Repository} repo
 * @param {string} head
 * @returns {{ ok: true, comparison: DriftComparison, ref: string } | { ok: false, refusal: BaseRefusal }}
 */
function compareQa(deps, ctx, repo, head) {
  const explicit = valueOf(ctx, "base");
  /** @type {BaseChoice} */
  let base;
  if (explicit !== undefined) {
    const commit = deps.git.resolveCommit(repo.top, explicit);
    if (!commit) return { ok: false, refusal: { code: "base_ref_unavailable", ref: explicit, hint: `\`${explicit}\` does not name a commit in the \`.qa/\` repository. Check the name, or fetch it. ${HISTORY_HINT}` } };
    base = { name: explicit, ref: explicit, commit, chosen_by: "base_option", reason: "given with `--base`" };
  } else {
    const selected = selectQaDefaultBranch(deps.git.runGit, repo.top, ctx.project);
    if (!selected.ok) return selected;
    base = selected.base;
  }
  const merged = deps.git.runGit(repo.top, ["merge-base", base.commit, head]);
  const mergeBase = merged.stdout.trim();
  if (merged.status !== 0 || !mergeBase) {
    return { ok: false, refusal: { code: "base_ref_unavailable", ref: base.name, hint: `No merge base between \`${base.name}\` and the checked-out commit in the \`.qa/\` repository. ${HISTORY_HINT}` } };
  }
  return {
    ok: true,
    ref: base.ref,
    comparison: { repository: ".qa/", ref: base.name, commit: base.commit, merge_base: mergeBase, head, chosen_by: base.chosen_by, reason: base.reason },
  };
}

/**
 * The cases reached by Rules changed since the merge base, with a warning for each that has no
 * verdict that still applies, and the Rule links changed since then; `null` when either graph cannot
 * be trusted. `reached` is every such case.
 * @param {DriftDeps} deps
 * @param {V2Context} ctx
 * @param {{ base: RefSide | { refusal: Refusal }, working: WorkingGraph }} at
 * @param {DriftFindings} found
 * @returns {{ affected: DriftAffected, changedLinks: DriftChangedLinks, reached: Set<string> } | null}
 */
function checkAffectedCases(deps, ctx, { base, working }, found) {
  if (checkComplete("target", working)) {
    found.skipped.push({ code: "affected_cases_unknown", message: "Affected cases were not worked out, because the checked-out graph has errors." });
    return null;
  }
  if ("refusal" in base) {
    const { code, cause, hint } = base.refusal;
    if (code === "base_ref_unavailable") found.cannot_run.push({ code, message: hint });
    else if (typeof cause === "string" && PRE_CUTOVER_BASE_CAUSES.includes(cause)) {
      found.skipped.push({ code: "base_graph_absent", message: "The merge base has no v2 `.qa/`, so there are no earlier Rules to compare with." });
    } else found.skipped.push({ code: "base_graph_broken", message: `The merge base's \`.qa/\` cannot be read (${code}), so affected cases were not worked out.` });
    return null;
  }
  if (checkComplete("base", base)) {
    found.skipped.push({ code: "base_graph_broken", message: "The merge base's graph has errors, so affected cases were not worked out." });
    return null;
  }

  const stored = loadPersistedImpactVerdicts(deps, ctx.root);
  if (!stored.ok) found.failures.push({ code: stored.refusal.code, message: stored.refusal.hint, path: inQa("impact/verdicts.json") });
  const verdicts = new Map((stored.ok ? stored.verdicts : []).map((v) => [v.case, v]));
  const impact = computeImpact(base.graph, working.graph);
  /** @type {DriftAffected} */
  const affected = {
    changed_rules: impact.changed_rules.filter((r) => r.class !== "moved").map((r) => r.id),
    without_verdict: [],
    dismissed: 0,
    confirmed: 0,
  };
  for (const candidate of impact.candidates) {
    const triggers = new Set(candidate.reasons.map((r) => r.trigger_rule));
    const entry = verdicts.get(candidate.case);
    const status = entry && impactVerdictStatus(entry, { baseGraph: base.graph, targetGraph: working.graph, changedTriggers: triggers });
    if (entry && status === "fresh") {
      affected[entry.verdict]++;
      continue;
    }
    affected.without_verdict.push(candidate.case);
    const title = lookup(working.graph, candidate.case)?.title ?? "";
    found.warnings.push({
      code: "case_affected",
      message: `\`${candidate.case}\` ${plainTitle(title)}: reached by ${[...triggers].map((id) => `\`${id}\``).join(", ")}${entry ? "; its stored verdict no longer applies" : ""}.`,
      path: inQa(candidate.path),
      ids: [candidate.case, ...triggers],
    });
  }
  return { affected, changedLinks: compareLinks(base.graph, working.graph), reached: new Set(impact.candidates.map((c) => c.case)) };
}

/**
 * The base ref for one source repository: `--source-base`, the `.qa/` base in a monorepo, its
 * `default_branch`, or the existing default-branch lookup.
 * @param {ResolvedSourceRepo} repo
 * @param {string | undefined} explicit
 * @param {{ comparison: DriftComparison, ref: string } | null} qa
 * @returns {{ ok: true, base: Omit<BaseChoice, "commit"> } | { ok: false, refusal: BaseRefusal } | null} `null` when it follows a `.qa/` base that is itself unknown.
 */
function selectSourceBase(repo, explicit, qa) {
  if (explicit !== undefined) return { ok: true, base: { name: explicit, ref: explicit, chosen_by: "source_base_option", reason: "given with `--source-base`" } };
  if (repo.same_repo) {
    return qa && { ok: true, base: { name: qa.comparison.ref, ref: qa.ref, chosen_by: "qa_base", reason: "the same repository as `.qa/`" } };
  }
  const found = resolveDeclaredBranch(/** @type {string} */ (repo.top), repo.default_branch, {
    setting: `\`default_branch\` of \`${repo.slug}\` in \`.qa/project.md\``,
    option: `\`--source-base ${repo.slug}=<ref>\``,
  });
  if (!found.ok) return found;
  return {
    ok: true,
    base: repo.default_branch !== null
      ? { name: found.name, ref: found.ref, chosen_by: "source_default_branch", reason: "its `default_branch` in `.qa/project.md`" }
      : { name: found.name, ref: found.ref, chosen_by: "remote_default", reason: "the repository's default branch" },
  };
}

/**
 * Changed application code in every source repository supplied: what no active audit covers, and
 * the Rules and cases that any audit, archived ones included, connects to it.
 * @param {DriftDeps} deps
 * @param {V2Context} ctx
 * @param {readonly string[]} sources
 * @param {ReadonlyMap<string, string>} sourceBases
 * @param {{ comparison: DriftComparison, ref: string } | null} qa
 * @param {{ graph: Graph, reached: ReadonlySet<string> } | null} target the checked-out graph and the cases a changed Rule reaches, or `null` when the graph cannot be read.
 * @param {DriftFindings} found
 * @returns {{ compared: DriftComparison[], possiblyAffected: PossiblyAffected | null }}
 */
function checkSourceCode(deps, ctx, sources, sourceBases, qa, target, found) {
  const resolved = resolveSourceRepos({ project: ctx.project, qaRoot: ctx.root, cwd: ctx.cwd, sourceOverrides: sources });
  if (!resolved.ok) {
    const { code, hint, slug } = resolved.refusal;
    if (code === "invalid_input") throw usageError(hint, { mode: "drift", action: "run", option: "source" });
    found.cannot_run.push({ code, message: hint, ...(slug !== undefined && { slug }) });
    return { compared: [], possiblyAffected: null };
  }
  for (const slug of sourceBases.keys()) {
    if (!Object.hasOwn(resolved.bySlug, slug)) throw usageError(`\`--source-base\` names \`${slug}\`, which is not a source repository here.`, { mode: "drift", action: "run", option: "source-base" });
  }
  for (const w of resolved.warnings) {
    found.warnings.push({ code: w.code, message: `The checkout's remote \`${w.actual}\` is not the configured \`${w.expected}\`.`, slug: w.slug });
  }
  if (resolved.repos.length === 0) {
    found.skipped.push({ code: "source_not_supplied", message: "No application code was supplied, so changed code was not checked." });
    return { compared: [], possiblyAffected: null };
  }

  const { audits, warnings } = loadActiveAudits(deps, ctx.root, "");
  for (const w of warnings) found.warnings.push({ code: "audit_unreadable", message: String(w.hint) });
  const sameRepo = sameRepoSlug(ctx.project);
  const audited = auditedPathsBySlug(audits, collectKnownAuditSlugs(resolved.repos, audits, sameRepo), sameRepo);

  /** @type {DriftComparison[]} */
  const compared = [];
  /** @type {Map<string, readonly string[]>} */
  const changed = new Map();
  for (const repo of resolved.repos) {
    const { slug } = repo;
    if (repo.status !== "resolved" || repo.headSha === null) {
      if (repo.source === "unmapped" && !sourceBases.has(slug)) {
        found.skipped.push({ code: "source_not_supplied", message: `No application code was supplied for \`${slug}\`, so its changes were not checked.`, slug });
      } else {
        found.cannot_run.push({ code: "source_repo_unavailable", message: repo.reason ?? `The checkout of \`${slug}\` cannot be read.`, slug });
      }
      continue;
    }
    const selected = selectSourceBase(repo, sourceBases.get(slug), qa);
    if (selected === null) continue;
    if (!selected.ok) {
      found.cannot_run.push(cannotCompare({ ...selected.refusal, slug }));
      continue;
    }
    const { name, ref, chosen_by, reason } = selected.base;
    const diff = diffSourceRepo(deps, ctx.root, repo, ref);
    if (!diff.ok) {
      found.cannot_run.push({ code: diff.refusal.code, message: scrubGitStderr(diff.refusal.hint), slug, ref: name });
      continue;
    }
    compared.push({ repository: slug, ref: name, commit: diff.baseCommit, merge_base: diff.mergeBase, head: repo.headSha, chosen_by, reason });
    changed.set(slug, diff.changed);
    const known = audited.get(slug);
    for (const path of diff.changed) {
      if (!known?.has(path)) found.warnings.push({ code: "code_unaudited", message: "changed, and no active audit covers it.", path, slug });
    }
  }
  if (!target || compared.length === 0) return { compared, possiblyAffected: null };
  const archived = loadArchivedAudits(deps, ctx.root);
  for (const w of archived.warnings) found.warnings.push({ code: "audit_unreadable", message: String(w.hint) });
  const all = [...audits, ...archived.audits];
  const knownSlugs = collectKnownAuditSlugs(resolved.repos, all, sameRepo);
  return { compared, possiblyAffected: matchAuditedCode({ audits: all, changed, knownSlugs, sameRepo, ...target }) };
}

/**
 * Whether `choice` is what the `.qa/` repository has checked out: its branch by name, or its commit
 * on a detached checkout.
 * @param {DriftDeps} deps
 * @param {string} repoTop
 * @param {string} head
 * @param {QaBranchChoice} choice
 * @returns {boolean}
 */
function isCheckedOut(deps, repoTop, head, choice) {
  const current = deps.git.runGit(repoTop, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  return current.status === 0 ? current.stdout.trim() === choice.name : head === choice.commit;
}

/**
 * Reads and validates the options that can only be used wrongly, before anything runs.
 * @param {DriftDeps} deps
 * @param {V2Context} ctx
 * @returns {{ sources: readonly string[], sourceBases: Map<string, string>, sourceBranch: string | null, out: string | null }}
 */
function readRunOptions(deps, ctx) {
  /** @param {string} option @param {string} hint */
  const wrong = (option, hint) => usageError(hint, { mode: "drift", action: "run", option });
  const base = valueOf(ctx, "base");
  if (base !== undefined && (/^-|^$|[\s\u0000-\u001f\u007f]|\.\./.test(base))) throw wrong("base", "`--base` must be one git ref.");
  const bases = parseSourceBaseOptions(/** @type {string[] | undefined} */ (ctx.options["source-base"]) ?? []);
  if (!bases.ok) throw wrong("source-base", bases.refusal.hint);
  const sourceBranch = readSourceBranch(ctx, "run");
  const rawOut = valueOf(ctx, "out");
  const out = rawOut === undefined ? null : resolve(ctx.cwd, rawOut);
  if (rawOut === "" || (out !== null && isProofOutForbidden(deps, [ctx.root], out))) {
    throw wrong("out", "`--out` must name a file outside `.qa/`, and not a symbolic link.");
  }
  return { sources: /** @type {string[] | undefined} */ (ctx.options.source) ?? [], sourceBases: bases.bySlug, sourceBranch, out };
}

/**
 * `drift`: every check, then one report.
 * @param {DriftDeps} deps
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runDrift(deps, ctx) {
  const { sources, sourceBases, sourceBranch, out } = readRunOptions(deps, ctx);
  /** @type {DriftFindings} */
  const found = { failures: [], cannot_run: [], warnings: [], skipped: [] };
  const inspected = deps.git.inspectRepository(ctx.root);
  const repo = inspected.ok ? inspected.repo : null;
  const head = repo && deps.git.resolveCommit(repo.top, "HEAD");
  const parseCache = createParseCache();

  /** @type {{ comparison: DriftComparison, ref: string } | null} */
  let qa = null;
  /** @type {DriftReport["qa_branch"]} */
  let qaBranch = null;
  if (!repo || !head) {
    found.cannot_run.push({ code: "git_unavailable", message: inspected.ok ? "The `.qa/` repository has no commit yet." : `\`.qa/\` is not in a git repository that can be read: ${scrubGitStderr(inspected.reason)}` });
  } else {
    const compared = compareQa(deps, ctx, repo, head);
    if (compared.ok) qa = compared;
    else found.cannot_run.push(cannotCompare(compared.refusal));
    if (sourceBranch !== null) {
      const selected = selectQaBranch(deps.git.runGit, repo.top, ctx.project, sourceBranch);
      if (selected.ok) {
        qaBranch = { ...selected.choice, checked_out: isCheckedOut(deps, repo.top, head, selected.choice) };
        if (!qaBranch.checked_out) {
          found.warnings.push({ code: "qa_branch_differs", message: `\`${qaBranch.name}\` is the \`.qa/\` branch for \`${sourceBranch}\`, but a different one is checked out.` });
        }
      } else found.cannot_run.push(cannotCompare(selected.refusal));
    }
  }

  const working = loadWorkingGraph(ctx.root, deps.fs, { parseCache });
  /** @type {ReturnType<typeof checkAffectedCases>} */
  let affected = null;
  /** @type {{ graph: Graph, reached: ReadonlySet<string> } | null} */
  let target = null;
  // Where Rule titles are looked up: the checked-out graph, then the merge base for a Rule it lost.
  /** @type {Graph[]} */
  const titled = [];
  if ("refusal" in working) {
    found.failures.push({ code: working.refusal.code, message: working.refusal.hint, ...(typeof working.refusal.path === "string" && { path: inQa(working.refusal.path) }) });
  } else {
    const base = repo && qa ? loadRefGraph(repo, qa.comparison.merge_base, "base", { ...deps.git, parseCache }) : null;
    titled.push(working.graph, ...(base && "graph" in base ? [base.graph] : []));
    checkGraph(working, found);
    checkBindings(deps, ctx, working, repo?.top ?? resolve(ctx.root, ".."), found);
    if (base) affected = checkAffectedCases(deps, ctx, { base, working }, found);
    target = { graph: working.graph, reached: affected?.reached ?? new Set() };
  }
  const source = checkSourceCode(deps, ctx, sources, sourceBases, qa, target, found);
  addRuleTitles(found, titled);

  const warnOnly = ctx.options["warn-only"] === true;
  const { exit, result, findings } = settleFindings(found, warnOnly);
  /** @type {DriftReport} */
  const report = scrubDeep({
    result,
    warn_only: warnOnly,
    compared: [...(qa ? [qa.comparison] : []), ...source.compared],
    qa_branch: qaBranch,
    affected: affected?.affected ?? null,
    changed_links: affected?.changedLinks ?? null,
    possibly_affected: source.possiblyAffected,
    ...findings,
  }, outputScrubber(deps, ctx, repo, sources));

  if (out !== null) {
    try {
      writeTextFileAtomic(deps, out, renderDriftMarkdown(report));
    } catch (error) {
      const reason = error instanceof Error && "code" in error ? String(error.code) : "unknown error";
      return { exit: 1, json: { mode: "drift", ok: false, refusals: [{ code: "write_failed", hint: `The \`--out\` file could not be written (${reason}).` }] } };
    }
  }
  return { exit, json: { mode: "drift", ok: exit === 0, ...report } };
}

/**
 * `drift branch`: the `.qa/` branch to check out for an application branch.
 * @param {DriftDeps} deps
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runBranch(deps, ctx) {
  const sourceBranch = readSourceBranch(ctx, "branch");
  if (sourceBranch === null) throw usageError(`Usage: ${BRANCH_USAGE}`, { mode: "drift", action: "branch", option: "source-branch" });
  const inspected = deps.git.inspectRepository(ctx.root);
  const repo = inspected.ok ? inspected.repo : null;
  const scrub = outputScrubber(deps, ctx, repo, []);
  if (!repo) {
    const reason = inspected.ok ? "" : scrubGitStderr(inspected.reason);
    return { exit: 1, json: { mode: "drift", ok: false, refusals: [{ code: "git_unavailable", hint: scrub(`\`.qa/\` is not in a git repository that can be read: ${reason}`) }] } };
  }
  const selected = selectQaBranch(deps.git.runGit, repo.top, ctx.project, sourceBranch);
  if (!selected.ok) return { exit: 1, json: { mode: "drift", ok: false, refusals: [scrubDeep(selected.refusal, scrub)] } };
  return { exit: 0, json: { mode: "drift", ok: true, qa_branch: scrubDeep(selected.choice, scrub) } };
}

/**
 * The `drift` mode for `qa.mjs` (the check itself, and `branch`).
 * @param {DriftDeps} [deps]
 * @returns {V2Mode}
 */
export function driftMode(deps = DRIFT_DEFAULT_DEPS) {
  return {
    usage: `${RUN_USAGE} | branch --source-branch <name>`,
    defaultAction: "run",
    actions: {
      run: {
        usage: RUN_USAGE,
        options: { base: "value", source: "values", "source-base": "values", "source-branch": "value", "warn-only": "flag", out: "value" },
        positionals: { min: 0, max: 0 },
        run: (_args, ctx) => runDrift(deps, ctx),
      },
      branch: {
        usage: BRANCH_USAGE,
        options: { "source-branch": "value" },
        positionals: { min: 0, max: 0 },
        run: (_args, ctx) => runBranch(deps, ctx),
      },
    },
  };
}
