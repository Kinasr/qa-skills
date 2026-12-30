// @ts-check
// The v2 impact engine (Technical Plan §4, ADR-0081): read the base at a git ref and the target in
// the working tree or at a ref, refuse unless both graphs are complete, compare Rules by ID, walk
// `dependency` edges forward over the union of both graphs, and return every case an inbound edge
// reaches, with every reason. Git, the run folder and the file system are passed in as `deps`, so
// tests need no module patching. `computeImpact`, `explain` and `checkAnnotations` are pure.
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { inspectRepository, inspectRepoWithFallback, readQaAtResult, repositoryOf, resolveRef, scrubGitStderr } from "../git-tree-raw.mjs";
import { newRunDir } from "../run-dir.mjs";
import { buildGraph, byCodeUnit, collectImpactedCases, compareArrays, findCycles, forwardClosure, lookup, outbound, union } from "./graph.mjs";
import { loadWorkingGraph, scanRefFeatureFiles, scanWorkingFeatureFiles } from "./graph-index.mjs";
import { lintGraph } from "./graph-lint.mjs";
import { parseFile } from "./parse.mjs";
import { createParseCache } from "./parse-cache.mjs";
import { compareRules } from "./rule-compare.mjs";
import { LINT_CODES, MIN_V2_SCHEMA_VERSION, SCHEMA_VERSION, inGraph } from "./schema.mjs";
import { readProject } from "./schema-guard.mjs";
import { writeQaV2 } from "./write-qa.mjs";

/** @import { EdgeOrigin, Graph } from "./graph.mjs" */
/** @import { IndexDeps, Provenance } from "./graph-index.mjs" */
/** @import { ParseCache } from "./parse-cache.mjs" */
/** @import { ChangedRule } from "./rule-compare.mjs" */
/** @import { ImpactAction } from "./schema.mjs" */
/** @import { Project } from "./schema-guard.mjs" */
/** @import { Repository } from "../git-tree-raw.mjs" */

/**
 * A refusal: its code, facts and hint.
 * @typedef {{ code: string, hint: string, [fact: string]: unknown }} Refusal
 * @typedef {"base" | "target"} Side
 * @typedef {{
 *   repositoryOf: typeof repositoryOf,
 *   inspectRepository?: typeof inspectRepository,
 *   resolveRef: typeof resolveRef,
 *   readQaAtResult: (repo: Repository | null, commit: string | null | undefined) => { ok: true, files: Map<string, string>, blobShas?: Map<string, string>, symlinks?: Set<string> } | { ok: false, error: string },
 *   newRunDir: typeof newRunDir,
 *   fs?: IndexDeps,
 *   writeQa?: typeof writeQaV2,
 *   parseCache?: ParseCache | null,
 * }} ImpactDeps
 * @typedef {{ path: string, content: string }} ProposedWrite
 * @typedef {{ writes?: readonly ProposedWrite[], deletes?: readonly string[] }} ProposedOverlay
 * @typedef {{ graph: Graph, project: Project, unreadable: string[] }} LoadedSide
 * @typedef {LoadedSide & { commit: string }} RefSide
 * @typedef {{
 *   action: ImpactAction,
 *   trigger_rule: string,
 *   via_rule: string,
 *   edge: "verifies" | "requires" | "observed_via",
 *   hop: number,
 *   path: string[],
 *   edge_origin: EdgeOrigin,
 *   path_origins: EdgeOrigin[],
 * }} Reason
 * @typedef {{ case: string, feature: string, path: string, primary_action: ImpactAction, min_hop: number, reasons: Reason[] }} Candidate
 * @typedef {{
 *   changed_rules: ChangedRule[],
 *   candidates: Candidate[],
 *   by_action: Record<ImpactAction, string[]>,
 *   uncovered_affected_rules: string[],
 *   warnings: Array<{ code: "depends_cycle", ids: string[] }>,
 *   counts: { changed_rules: number, reached_rules: number, candidates: number },
 *   union: Graph,
 *   target: Graph,
 * }} ImpactResult
 * @typedef {{
 *   base: { ref: string, commit: string },
 *   baseGraph: Graph,
 *   target: { ref: string | null, commit: string | null, working_tree: boolean, proposed?: true },
 *   index: Provenance | null,
 *   result: ImpactResult,
 * }} PreparedRun
 */

/** @type {ImpactDeps} */
export const DEFAULT_DEPS = { repositoryOf, inspectRepository, resolveRef, readQaAtResult, newRunDir };

/** @type {readonly ImpactAction[]} */
export const ACTION_RANK = Object.freeze(["logic_regression", "setup_review", "assertion_review"]);

/** @param {ImpactAction} action */
const rank = (action) => ACTION_RANK.indexOf(action);

// `--base` and `--target` refusals share their wording; only the code and the side differ.
const UNAVAILABLE = { base: "base_ref_unavailable", target: "target_ref_unavailable" };
const SHALLOW_HINT = "In a shallow clone, fetch more history with `git fetch --deepen=<n>` or `git fetch --unshallow`.";

/**
 * The graph of `.qa/` at a git ref, following "Reading a ref" in Technical Plan §4: resolve the
 * ref, read `.qa/` with one `ls-tree` and one `cat-file --batch`, check `project.md`, then parse
 * the allowlisted files. Never falls back to an empty tree.
 * @param {Repository | null} repo
 * @param {string} ref
 * @param {Side} side
 * @param {Pick<ImpactDeps, "resolveRef" | "readQaAtResult" | "parseCache">} [deps]
 * @param {string | null} [gitError]
 * @returns {RefSide | { refusal: Refusal }}
 */
export function loadRefGraph(repo, ref, side, deps = DEFAULT_DEPS, gitError = null) {
  const code = UNAVAILABLE[side];
  if (!repo) {
    return {
      refusal: {
        code,
        ref,
        ...(gitError && { git_error: gitError }),
        hint: gitError
          ? `\`impact\` reads refs from git, and this .qa/ is not inside a git repository (${gitError}). Run it from a git checkout.`
          : "`impact` reads refs from git, and this .qa/ is not inside a git repository. Run it from a git checkout.",
      },
    };
  }
  const commit = deps.resolveRef(repo.top, ref);
  if (!commit) {
    return { refusal: { code, ref, hint: `\`${ref}\` does not name a commit here. Check the name, or fetch it (\`git fetch origin <ref>\`). ${SHALLOW_HINT}` } };
  }
  const read = deps.readQaAtResult(repo, commit);
  if (!read.ok) return { refusal: { code, ref, hint: `git could not read .qa/ at \`${ref}\` (${read.error}). ${SHALLOW_HINT}` } };
  const projectText = read.files.get("project.md") ?? null;
  const project = readProject(projectText);
  if ("refusal" in project) {
    if (side === "base") {
      const declared = projectText === null ? null : project.refusal.declared ?? null;
      const hint = projectText === null
        ? `\`${ref}\` has no v2 .qa/ (no project.md). Pass a base that already holds the v2 .qa/ tree.`
        : `.qa/ at \`${ref}\` does not match schema_version ${MIN_V2_SCHEMA_VERSION}..${SCHEMA_VERSION} (${project.refusal.code}). Pass a base that already holds the v2 .qa/ tree.`;
      return { refusal: { code: "base_schema_mismatch", ref, commit, cause: project.refusal.code, declared, supported: SCHEMA_VERSION, hint } };
    }
    return { refusal: { ...project.refusal, side, ref } };
  }
  const scan = scanRefFeatureFiles(read.files, read.symlinks ?? new Set(), { side, ref, commit });
  if (!scan.ok) return { refusal: scan.refusal };
  const cache = deps.parseCache ?? null;
  const fragments = [...read.files]
    .filter(([path]) => inGraph(path))
    .map(([path, text]) => (cache ? cache.parse(path, text, read.blobShas?.get(path)) : parseFile(path, text)));
  return { graph: buildGraph(fragments), project: project.project, unreadable: [], commit };
}

/** @param {string} text */
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

/** @type {IndexDeps} */
const DEFAULT_INDEX_FS = { readFile: readFileSync, readdir: readdirSync, lstatSync };

/**
 * Checks folder-level and file-level case collisions across `features/` paths and existing
 * `features/` directories on disk when building an in-memory proposed target graph.
 * @param {string} qaRoot
 * @param {IndexDeps} fsDeps
 * @param {readonly string[]} paths
 * @returns {Refusal | null}
 */
function checkProposedCaseCollisions(qaRoot, fsDeps, paths) {
  /** @type {Map<string, Map<string, string[]>>} */
  const folderSpellings = new Map();
  /** @type {Map<string, string[]>} */
  const fileLower = new Map();
  /** @type {Set<string>} */
  const touchedFolders = new Set();

  for (const relPath of paths) {
    const parts = relPath.split("/");
    if (parts.length !== 3 || parts[0] !== "features") continue;
    const [, folder, leaf] = parts;
    touchedFolders.add(folder);
    const fKey = folder.toLowerCase();
    const spellings = folderSpellings.get(fKey) ?? new Map();
    spellings.set(folder, [...(spellings.get(folder) ?? []), relPath]);
    folderSpellings.set(fKey, spellings);

    const fileKey = `${fKey}/${leaf.toLowerCase()}`;
    fileLower.set(fileKey, [...(fileLower.get(fileKey) ?? []), relPath]);
  }

  /** @type {Set<string>} */
  const colliding = new Set();
  for (const spellings of folderSpellings.values()) {
    if (spellings.size < 2) continue;
    for (const ps of spellings.values()) for (const p of ps) colliding.add(p);
  }
  for (const ps of fileLower.values()) {
    if (ps.length < 2) continue;
    for (const p of ps) colliding.add(p);
  }

  try {
    const featureDirents = fsDeps.readdir(join(qaRoot, "features"), { withFileTypes: true });
    for (const folder of touchedFolders) {
      for (const entry of featureDirents) {
        if (entry.name !== folder && entry.name.toLowerCase() === folder.toLowerCase() && !/\.md$/i.test(entry.name)) {
          colliding.add(`features/${entry.name}`);
        }
      }
    }
  } catch {
    // Missing `.qa/features/` on disk is valid (may be introduced by `--proposed`)
  }

  if (colliding.size === 0) return null;
  const sorted = [...colliding].sort(byCodeUnit);
  return {
    code: "proposed_invalid",
    side: "target",
    path: sorted[0],
    paths: sorted,
    hint: "A feature folder or file has conflicting letter casings between working files and `--proposed` entries.",
  };
}

/**
 * Loads the target graph with an in-memory `proposed` writes/deletes overlay applied on top
 * of working `.qa/features/`, never writing to disk.
 * @param {string} qaRoot
 * @param {ProposedOverlay} proposed
 * @param {ImpactDeps} [deps]
 * @returns {(LoadedSide & { provenance: Provenance }) | { refusal: Refusal }}
 */
export function loadProposedGraph(qaRoot, proposed, deps = DEFAULT_DEPS) {
  const fsDeps = deps.fs ?? DEFAULT_INDEX_FS;
  let projectText = null;
  try {
    projectText = fsDeps.readFile(join(qaRoot, "project.md"), "utf8");
  } catch {
    projectText = null;
  }
  const projectRead = readProject(projectText);
  if ("refusal" in projectRead) return { refusal: { ...projectRead.refusal, side: "target" } };

  const scan = scanWorkingFeatureFiles(qaRoot, fsDeps);
  if (!scan.ok) return { refusal: { ...scan.refusal, side: "target" } };

  const writes = proposed.writes ?? [];
  const deletes = proposed.deletes ?? [];
  const exactDeletes = new Set(deletes);
  /** @type {Set<string>} */
  const caseOnlyDiskColliding = new Set();
  for (const w of writes) {
    const wLower = w.path.toLowerCase();
    for (const relPath of scan.files) {
      if (relPath !== w.path && relPath.toLowerCase() === wLower && !exactDeletes.has(relPath)) {
        caseOnlyDiskColliding.add(relPath);
        caseOnlyDiskColliding.add(w.path);
      }
    }
  }
  for (const d of deletes) {
    const dLower = d.toLowerCase();
    for (const relPath of scan.files) {
      if (relPath !== d && relPath.toLowerCase() === dLower) {
        caseOnlyDiskColliding.add(relPath);
        caseOnlyDiskColliding.add(d);
      }
    }
  }
  if (caseOnlyDiskColliding.size > 0) {
    const sorted = [...caseOnlyDiskColliding].sort(byCodeUnit);
    return {
      refusal: {
        code: "proposed_invalid",
        side: "target",
        path: sorted[0],
        paths: sorted,
        hint: "A feature folder or file has conflicting letter casings between working files and `--proposed` entries.",
      },
    };
  }
  const touchedLower = new Set([
    ...writes.map((w) => w.path.toLowerCase()),
    ...deletes.map((d) => d.toLowerCase()),
  ]);

  /** @type {string[]} */
  const unreadable = [...scan.unreadable];
  /** @type {Map<string, string>} */
  const files = new Map();
  for (const relPath of scan.files) {
    if (touchedLower.has(relPath.toLowerCase())) continue;
    try {
      files.set(relPath, fsDeps.readFile(join(qaRoot, ...relPath.split("/")), "utf8"));
    } catch {
      unreadable.push(relPath);
    }
  }
  for (const w of writes) {
    files.set(w.path, w.content);
  }

  const collision = checkProposedCaseCollisions(qaRoot, fsDeps, [...files.keys()]);
  if (collision !== null) return { refusal: collision };

  const validated = scanRefFeatureFiles(files, new Set(), { side: "target" });
  if (!validated.ok) return { refusal: validated.refusal };

  const orderedEntries = validated.files
    .map((p) => /** @type {[string, string]} */ ([p, /** @type {string} */ (files.get(p))]));
  const cache = deps.parseCache ?? null;
  const graph = buildGraph(orderedEntries.map(([path, text]) => (cache ? cache.parse(path, text) : parseFile(path, text))));
  const digest = sha256(orderedEntries.map(([path, text]) => `${path}\u0000${sha256(text)}\n`).join(""));

  return {
    graph,
    project: projectRead.project,
    unreadable: unreadable.sort(byCodeUnit),
    provenance: { format_version: 1, source_digest: digest, rebuilt: true },
  };
}

/**
 * The target graph: the working tree under `qaRoot`, `.qa/` at `ref`, or an in-memory `proposed` overlay.
 * @param {{ qaRoot: string } | { repo: Repository | null, ref: string } | { qaRoot: string, proposed: ProposedOverlay }} where
 * @param {ImpactDeps} [deps]
 * @returns {(LoadedSide & { provenance?: Provenance, commit?: string }) | { refusal: Refusal }}
 */
export function loadTargetGraph(where, deps = DEFAULT_DEPS) {
  if ("ref" in where) return loadRefGraph(where.repo, where.ref, "target", deps);
  if ("proposed" in where) return loadProposedGraph(where.qaRoot, where.proposed, deps);
  const working = loadWorkingGraph(where.qaRoot, deps.fs, { parseCache: deps.parseCache ?? null });
  if ("refusal" in working) return { refusal: { ...working.refusal, side: "target" } };
  return working;
}

/**
 * The codes that make a graph incomplete (R1): every local error, `id_duplicate` and
 * `ref_unresolved`. Cycles, info codes and the project-level codes never refuse.
 * @param {string} code
 * @returns {boolean}
 */
const blocks = (code) => (LINT_CODES[code].layer === "local" && LINT_CODES[code].severity === "error") || code === "id_duplicate" || code === "ref_unresolved" || code === "feature_rules_missing";

/**
 * The `graph_incomplete` refusal for one side, or `null` when its graph is complete.
 * @param {Side} side
 * @param {LoadedSide} loaded
 * @param {{ allowRetiredBaseRules?: Graph }} [options]
 * @returns {Refusal | null}
 */
export function checkComplete(side, loaded, options = {}) {
  const allowRetiredBaseRules = side === "target" ? options.allowRetiredBaseRules : undefined;
  const diagnostics = lintGraph(loaded.graph, loaded.project)
    .filter((d) => {
      if (!blocks(d.code)) return false;
      if (
        allowRetiredBaseRules !== undefined
        && d.code === "ref_unresolved"
        && d.ids.length >= 2
        && lookup(loaded.graph, d.ids[0])?.kind === "case"
        && lookup(allowRetiredBaseRules, d.ids[1])?.kind === "rule"
      ) {
        return false;
      }
      return true;
    })
    .map(({ code, path, line, ids }) => ({ code, path, line, ids }));
  if (!diagnostics.length && !loaded.unreadable.length) return null;
  return {
    code: "graph_incomplete",
    side,
    diagnostics,
    unreadable: loaded.unreadable,
    hint: `The ${side} graph is incomplete, so impact cannot be trusted. Run \`qa.mjs graph lint\` and fix the listed files.`,
  };
}

/**
 * @param {Reason} a
 * @param {Reason} b
 * @returns {number}
 */
const byReason = (a, b) => rank(a.action) - rank(b.action) || a.hop - b.hop || byCodeUnit(a.trigger_rule, b.trigger_rule)
  || byCodeUnit(a.via_rule, b.via_rule) || byCodeUnit(a.edge, b.edge) || compareArrays(a.path, b.path);

/**
 * Impact between two complete graphs, following "Comparing Rules" and "Propagation" in Technical
 * Plan §4. Pure: the same graphs give the same result.
 * @param {Graph} base
 * @param {Graph} target
 * @returns {ImpactResult}
 */
export function computeImpact(base, target) {
  const changed = compareRules(base, target);
  const seeds = changed.filter((c) => c.class !== "moved").map((c) => c.id);
  const u = union(base, target);
  const closure = forwardClosure(u, seeds);
  const { reasonsByCase, uncoveredAffectedRules } = collectImpactedCases(u, target, closure);

  /** @type {Candidate[]} */
  const candidates = [...reasonsByCase].map(([id, rawReasons]) => {
    const reasons = rawReasons.map((r) => ({
      action: r.action,
      trigger_rule: r.trigger_rule,
      via_rule: r.via_rule,
      edge: r.edge,
      hop: r.hop,
      path: r.path,
      edge_origin: /** @type {EdgeOrigin} */ (r.edge_origin),
      path_origins: /** @type {EdgeOrigin[]} */ (r.path_origins),
    })).sort(byReason);
    const node = /** @type {import("./parse.mjs").CaseNode} */ (lookup(target, id));
    const primary = reasons[0].action;
    const min_hop = Math.min(...reasons.map((r) => r.hop));
    return { case: id, feature: node.feature, path: node.path, primary_action: primary, min_hop, reasons };
  }).sort((a, b) => rank(a.primary_action) - rank(b.primary_action) || a.min_hop - b.min_hop || byCodeUnit(a.case, b.case));

  /** @type {Record<ImpactAction, string[]>} */
  const by_action = { logic_regression: [], setup_review: [], assertion_review: [] };
  for (const c of candidates) for (const action of new Set(c.reasons.map((r) => r.action))) by_action[action].push(c.case);

  return {
    changed_rules: changed,
    candidates,
    by_action,
    uncovered_affected_rules: uncoveredAffectedRules,
    warnings: findCycles(u).map((ids) => ({ code: /** @type {const} */ ("depends_cycle"), ids })),
    counts: { changed_rules: changed.length, reached_rules: closure.size, candidates: candidates.length },
    union: u,
    target,
  };
}

/**
 * Why one case is or is not a candidate: its `reasons[]` (one shortest path per trigger Rule, via
 * Rule and edge), or an empty list with `why`.
 * @param {ImpactResult} result
 * @param {string} caseId
 * @returns {{ case: string, reasons: Reason[], why?: "no_inbound_edge" | "not_downstream" | "not_in_target" }}
 */
export function explain(result, caseId) {
  const row = result.candidates.find((c) => c.case === caseId);
  if (row) return { case: caseId, reasons: row.reasons };
  if (lookup(result.target, caseId)?.kind !== "case") return { case: caseId, reasons: [], why: "not_in_target" };
  const edges = outbound(result.union, caseId).filter((e) => e.type !== "dependency");
  return { case: caseId, reasons: [], why: edges.length ? "not_downstream" : "no_inbound_edge" };
}

/**
 * @typedef {{ verdict: unknown, reason?: unknown }} Verdict
 * @typedef {{ rules: Array<Verdict & { rule: string }>, cases: Array<Verdict & { case: string }> }} Annotations
 * @typedef {{ kind: "rule" | "case", id: string, problem: "bad_verdict" | "empty_reason" | "duplicate" }} InvalidEntry
 */

/**
 * The shape problem of a parsed annotation file, or `null` when it has the documented shape:
 * `{rules: [{rule, verdict, reason?}], cases: [{case, verdict, reason?}]}`, IDs and any reason
 * being strings. Verdict values are checked later, as `bad_verdict`.
 * @param {unknown} value
 * @returns {value is Annotations}
 */
export function isAnnotations(value) {
  /** @param {unknown} v @returns {v is Record<string, unknown>} */
  const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
  /** @param {unknown} list @param {"rule" | "case"} key */
  const entries = (list, key) => Array.isArray(list) && list.every((e) => isObject(e) && typeof e[key] === "string" && "verdict" in e
    && (e.reason === undefined || typeof e.reason === "string"));
  return isObject(value) && entries(value.rules, "rule") && entries(value.cases, "case");
}

/**
 * Checks the skill's annotations against the recomputed candidates ("Skill-layer contract" in
 * Technical Plan §4): counts on success, or the `annotations_invalid` refusal.
 * @param {ImpactResult} result
 * @param {Annotations} annotations
 * @returns {{ ok: true, candidates: number, rules_checked: number } | { ok: false, refusal: Refusal }}
 */
export function checkAnnotations(result, annotations) {
  const triggers = new Set(result.candidates.flatMap((c) => c.reasons.map((r) => r.trigger_rule)));
  const candidates = new Set(result.candidates.map((c) => c.case));
  /** @type {InvalidEntry[]} */
  const invalid = [];
  /** @type {Array<{ kind: "rule" | "case", id: string }>} */
  const unexpected = [];

  /**
   * The valid verdict of each entry by ID; records duplicates, bad verdicts, empty reasons and
   * entries naming what is not a trigger or a candidate.
   * @param {"rule" | "case"} kind
   * @param {Array<{ id: string, verdict: unknown, reason?: unknown }>} list
   * @param {Set<string>} known
   */
  const verdicts = (kind, list, known) => {
    /** @type {Map<string, "confirmed" | "dismissed">} */
    const out = new Map();
    const seen = new Set();
    for (const { id, verdict, reason } of list) {
      if (seen.has(id)) {
        invalid.push({ kind, id, problem: "duplicate" });
        continue;
      }
      seen.add(id);
      if (!known.has(id)) unexpected.push({ kind, id });
      if (verdict !== "confirmed" && verdict !== "dismissed") invalid.push({ kind, id, problem: "bad_verdict" });
      else if (verdict === "dismissed" && !(typeof reason === "string" && reason.trim())) invalid.push({ kind, id, problem: "empty_reason" });
      else out.set(id, verdict);
    }
    return out;
  };
  const ruleVerdicts = verdicts("rule", annotations.rules.map((e) => ({ ...e, id: e.rule })), triggers);
  const caseVerdicts = verdicts("case", annotations.cases.map((e) => ({ ...e, id: e.case })), candidates);

  const missing = result.candidates.filter((c) => {
    if (caseVerdicts.has(c.case)) return false;
    const own = [...new Set(c.reasons.map((r) => r.trigger_rule))].map((id) => ruleVerdicts.get(id));
    return !own.includes("confirmed") && !own.every((v) => v === "dismissed");
  }).map((c) => c.case).sort(byCodeUnit);

  if (missing.length || unexpected.length || invalid.length) {
    /** @param {{ kind: string, id: string }} a @param {{ kind: string, id: string }} b */
    const byEntry = (a, b) => byCodeUnit(a.kind, b.kind) || byCodeUnit(a.id, b.id);
    return {
      ok: false,
      refusal: {
        code: "annotations_invalid",
        missing,
        unexpected: unexpected.sort(byEntry),
        invalid: invalid.sort(byEntry),
        hint: "Give every candidate a verdict (its own, or through its trigger Rules), name only trigger Rules and candidates, and give every dismissal a reason.",
      },
    };
  }
  return { ok: true, candidates: result.candidates.length, rules_checked: triggers.size };
}

/**
 * Loads both sides and computes impact, or returns the first refusal: the base, then the target,
 * then completeness of the base and of the target.
 * @param {{ qaRoot: string, base: string, target?: string, proposed?: ProposedOverlay }} args
 * @param {ImpactDeps} [deps]
 * @returns {PreparedRun | { refusal: Refusal }}
 */
export function prepareRun({ qaRoot, base, target, proposed }, deps = DEFAULT_DEPS) {
  const inspected = inspectRepoWithFallback(qaRoot, deps.inspectRepository, deps.repositoryOf);
  const repo = inspected.ok ? inspected.repo : null;
  const gitError = !inspected.ok && inspected.reason ? scrubGitStderr(inspected.reason) : null;
  const runCache = deps.parseCache === undefined ? createParseCache() : deps.parseCache;
  const runDeps = { ...deps, parseCache: runCache };
  const baseSide = loadRefGraph(repo, base, "base", runDeps, gitError);
  if ("refusal" in baseSide) return baseSide;
  const targetSide = loadTargetGraph(
    proposed !== undefined
      ? { qaRoot, proposed }
      : target === undefined
        ? { qaRoot }
        : { repo, ref: target },
    runDeps,
  );
  if ("refusal" in targetSide) return targetSide;
  const incomplete =
    checkComplete("base", baseSide)
    ?? checkComplete("target", targetSide, proposed !== undefined ? { allowRetiredBaseRules: baseSide.graph } : {});
  if (incomplete) return { refusal: incomplete };
  return {
    base: { ref: base, commit: baseSide.commit },
    baseGraph: baseSide.graph,
    target: proposed !== undefined
      ? { ref: null, commit: null, working_tree: false, proposed: true }
      : target === undefined
        ? { ref: null, commit: null, working_tree: true }
        : { ref: target, commit: /** @type {string} */ (targetSide.commit), working_tree: false },
    index: targetSide.provenance ?? null,
    result: computeImpact(baseSide.graph, targetSide.graph),
  };
}

/**
 * Makes the run folder `impact run` reports as `dir`: a fresh `qa-impact-v2-*` folder in the OS
 * temp folder, made only after every refusal check has passed. Nothing is written into it.
 * @param {Pick<ImpactDeps, "newRunDir">} [deps]
 * @returns {{ dir: string } | { refusal: Refusal }}
 */
export function makeRunDir(deps = DEFAULT_DEPS) {
  try {
    const run = deps.newRunDir(undefined, "qa-impact-v2-");
    if (run.error !== undefined) throw new Error(run.error);
    return { dir: run.make() };
  } catch (error) {
    return { refusal: { code: "dir_unavailable", error: String(error instanceof Error ? error.message : error), hint: "The run folder could not be created in the OS temp folder; check that it exists and is writable." } };
  }
}
