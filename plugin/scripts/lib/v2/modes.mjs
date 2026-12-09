// @ts-check
// The v2 modes table (D7, Technical Plan §5). Its own small types rather than v1's
// `CommandRegistry`: options are `value`, `values`, or `flag` only (a subset of v1's `OptionSpec`, so
// lint-skills reads the spec unchanged), and `ctx` is v2's. Modes: `check`, `graph`, `mint`,
// `impact`, `probe`, `audit`, `feature`, `plan`, `init`, `access`, `ask`, `show`, `design`,
// `execute`, `tester`, `bug`, `codegen`, `codefix`, `sync`, `publish`, `next`.
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { ACCESS_DEFAULT_DEPS, accessMode } from "./access.mjs";
import { ASK_DEFAULT_DEPS, askMode } from "./ask.mjs";
import { AUDIT_DEFAULT_DEPS, auditMode } from "./audit.mjs";
import { BUG_DEFAULT_DEPS, bugMode } from "./bug.mjs";
import { CODEFIX_DEFAULT_DEPS, codefixMode } from "./codefix.mjs";
import { CODEGEN_DEFAULT_DEPS, codegenMode } from "./codegen.mjs";
import { DESIGN_DEFAULT_DEPS, designMode } from "./design.mjs";
import { EXECUTE_DEFAULT_DEPS, executeMode } from "./execute.mjs";
import { FEATURE_DEFAULT_DEPS, featureMode } from "./feature.mjs";
import { byDiagnostic, inbound, lookup, outbound } from "./graph.mjs";
import { loadWorkingGraph } from "./graph-index.mjs";
import { countBySeverity, lintGraph } from "./graph-lint.mjs";
import { ORDERING, search } from "./graph-search.mjs";
import { DEFAULT_DEPS, checkAnnotations, explain, isAnnotations, makeRunDir, prepareRun } from "./impact.mjs";
import { toCheckJson, toExplainJson, toJson } from "./impact-json.mjs";
import { INIT_DEFAULT_DEPS, initMode } from "./init.mjs";
import { NEXT_DEFAULT_DEPS, nextMode } from "./next.mjs";
import { PLAN_DEFAULT_DEPS, planMode } from "./plan.mjs";
import { PROBE_DEFAULT_DEPS, probeMode } from "./probe.mjs";
import { PUBLISH_DEFAULT_DEPS, publishMode } from "./publish.mjs";
import { SHOW_DEFAULT_DEPS, showMode } from "./show.mjs";
import { SYNC_DEFAULT_DEPS, syncMode } from "./sync.mjs";
import { TESTER_DEFAULT_DEPS, testerMode } from "./tester.mjs";
import { CASE_ID, RULE_ID, drawId } from "./keys.mjs";
import { normalizeText, parseFile } from "./parse.mjs";
import { resolvesInside } from "../paths.mjs";
import { LINT_CODES, classifyFeaturePath, featurePathRefusal, toPosix } from "./schema.mjs";
import { checkAutomationKeys, requireWriteSchemaVersion } from "./schema-guard.mjs";
import { usageError } from "./args.mjs";

/** @import { WorkingGraph } from "./graph-index.mjs" */
/** @import { ImpactDeps, PreparedRun, Refusal } from "./impact.mjs" */
/** @import { LocalOverlayState } from "./local-overlay.mjs" */
/** @import { Project } from "./schema-guard.mjs" */

/**
 * @typedef {"required" | "optional"} ProjectPolicy
 * @typedef {"required" | "report" | "skip"} LocalOverlayPolicy
 * @typedef {Record<string, "value" | "values" | "flag">} V2OptionSpec
 * @typedef {{
 *   root: string,
 *   project: Project,
 *   sharedProject?: Project | null,
 *   overlay?: LocalOverlayState,
 *   options: Record<string, string | string[] | boolean | undefined>,
 *   readInput: () => string,
 *   cwd: string,
 *   env: Record<string, string | undefined>,
 * }} V2Context
 * @typedef {{
 *   root: string,
 *   project: Project | null,
 *   sharedProject?: Project | null,
 *   overlay?: LocalOverlayState,
 *   options: Record<string, string | string[] | boolean | undefined>,
 *   readInput: () => string,
 *   cwd: string,
 *   env: Record<string, string | undefined>,
 * }} V2OptionalProjectContext
 * @typedef {{ exit: number, json: { mode: string | null, ok: boolean, [field: string]: unknown } }} V2Result
 * @typedef {{
 *   usage: string,
 *   options: V2OptionSpec,
 *   tailOptions?: readonly string[],
 *   positionals: { min: number, max: number },
 *   projectPolicy?: "required",
 *   localOverlayPolicy?: LocalOverlayPolicy,
 *   run(args: string[], ctx: V2Context): V2Result | Promise<V2Result>,
 * }} V2RequiredProjectAction
 * @typedef {{
 *   usage: string,
 *   options: V2OptionSpec,
 *   tailOptions?: readonly string[],
 *   positionals: { min: number, max: number },
 *   projectPolicy: "optional",
 *   localOverlayPolicy?: LocalOverlayPolicy,
 *   run(args: string[], ctx: V2OptionalProjectContext): V2Result | Promise<V2Result>,
 * }} V2OptionalProjectAction
 * @typedef {V2RequiredProjectAction | V2OptionalProjectAction} V2Action
 * @typedef {V2Action & { actions?: undefined, defaultAction?: undefined } | { usage: string, projectPolicy?: ProjectPolicy, localOverlayPolicy?: LocalOverlayPolicy, defaultAction?: string, actions: Record<string, V2Action> }} V2Mode
 * @typedef {Record<string, V2Mode>} V2Registry
 */

/**
 * Narrows an optional-project context to a required `V2Context` with a non-null `project`.
 * @param {V2Context | V2OptionalProjectContext} ctx
 * @returns {V2Context}
 */
export function requireProject(ctx) {
  if (ctx.project === null) {
    throw new Error("Expected `.qa/project.md` to be loaded.");
  }
  return /** @type {V2Context} */ (ctx);
}

/** @type {V2Action} */
const check = {
  usage: "check <rel-path> [--input <file> | --stdin]",
  options: { input: "value", stdin: "flag" },
  positionals: { min: 1, max: 1 },
  run([relPath], ctx) {
    const path = toPosix(relPath).replace(/^\.\//, "");
    const fromInput = ctx.options.input !== undefined;
    if (fromInput && ctx.options.stdin) throw usageError("Give `--input <file>` or `--stdin`, not both.", { mode: "check" });
    const layout = featurePathRefusal(path);
    if (layout) return { exit: 1, json: { mode: "check", ok: false, refusals: [layout] } };
    if (classifyFeaturePath(path).status !== "graph") {
      return { exit: 0, json: { mode: "check", ok: true, in_graph: false, diagnostics: [] } };
    }
    let text;
    if (fromInput || ctx.options.stdin) text = ctx.readInput();
    else {
      const existing = readExisting(ctx.root, path);
      if (!existing.ok) return { exit: 1, json: { mode: "check", ok: false, refusals: [existing.refusal] } };
      text = existing.content;
    }
    const fragment = parseFile(path, text);
    const diagnostics = [...fragment.diagnostics, ...ctx.project.diagnostics, ...checkAutomationKeys(fragment.nodes, ctx.project)].sort(byDiagnostic);
    const errors = diagnostics.filter((d) => d.severity === "error");
    if (errors.length) {
      return { exit: 1, json: { mode: "check", ok: false, refusals: errors.map((d) => ({ ...d, hint: LINT_CODES[d.code].hint })) } };
    }
    if (fragment.nodes.some((n) => n.kind === "case" && n.priority !== null)) {
      const verCheck = requireWriteSchemaVersion(ctx.project);
      if (!verCheck.ok) {
        return { exit: 1, json: { mode: "check", ok: false, refusals: [{ ...verCheck.refusal, path }] } };
      }
    }
    return { exit: 0, json: { mode: "check", ok: true, in_graph: true, diagnostics } };
  },
};

/**
 * The existing file at `path` (`features/<feature>/<name>.md`) under `.qa/`, for `check` with
 * neither `--input` nor `--stdin`. Each segment is looked up by its exact name in a directory
 * listing, so a case-insensitive file system cannot answer for another casing. A link at any
 * segment refuses `path_traversal`; an on-disk `rules.md` casing variant refuses
 * `invalid_rules_filename` with its own path; a missing file or other casing mismatch is a usage
 * error.
 * @param {string} root
 * @param {string} path
 * @returns {{ ok: true, content: string } | { ok: false, refusal: { code: string, path: string, paths: string[], hint: string } }}
 */
function readExisting(root, path) {
  const missing = () => usageError("No file at that path under .qa/; pass the proposed content with `--input <file>`.", { mode: "check", path });
  const segments = path.split("/");
  let dir = root;
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    const walked = segments.slice(0, i).join("/");
    const rel = (/** @type {string} */ name) => (walked ? `${walked}/${name}` : name);
    /** @type {import("node:fs").Dirent[]} */
    let listing;
    try {
      listing = readdirSync(dir, { withFileTypes: true });
    } catch {
      throw missing();
    }
    const last = i === segments.length - 1;
    if (last && segment === "rules.md") {
      const variant = listing.find((e) => e.name !== segment && e.name.toLowerCase() === segment);
      if (variant) return { ok: false, refusal: layoutFallback(rel(variant.name)) };
    }
    const entry = listing.find((e) => e.name === segment);
    if (!entry) throw missing();
    if (entry.isSymbolicLink()) return { ok: false, refusal: traversal(rel(segment)) };
    dir = join(dir, segment);
  }
  if (!resolvesInside(root, path)) return { ok: false, refusal: traversal(path) };
  try {
    return { ok: true, content: readFileSync(join(root, path), "utf8") };
  } catch {
    throw missing();
  }
}

/**
 * @param {string} path
 * @returns {{ code: string, path: string, paths: string[], hint: string }}
 */
function traversal(path) {
  return { code: "path_traversal", path, paths: [path], hint: "A symbolic link under `.qa/features/` is not followed; replace it with a real folder or file." };
}

/**
 * @param {string} path
 * @returns {{ code: string, path: string, paths: string[], hint: string }}
 */
function layoutFallback(path) {
  return { code: "invalid_rules_filename", path, paths: [path], hint: "Rename the file to lowercase `rules.md`; the name is reserved for Feature Rules in any case." };
}

/**
 * Runs `body` on the working graph, or refuses with the tree's own refusal.
 * @param {string} mode
 * @param {V2Context} ctx
 * @param {(working: WorkingGraph) => Record<string, unknown>} body
 * @returns {V2Result}
 */
function withGraph(mode, ctx, body) {
  const working = loadWorkingGraph(ctx.root);
  if ("refusal" in working) return { exit: 1, json: { mode, ok: false, refusals: [working.refusal] } };
  return { exit: 0, json: { mode, ok: true, ...body(working) } };
}

/** @type {V2Mode} */
const graph = {
  usage: "graph <build | lookup <id> | search <query...> | lint>",
  actions: {
    build: {
      usage: "graph build",
      options: {},
      positionals: { min: 0, max: 0 },
      run: (_args, ctx) => withGraph("graph", ctx, ({ graph: g, provenance, unreadable, project }) => ({
        index: { ...provenance, unreadable },
        graph: g,
        diagnostics: lintGraph(g, project),
      })),
    },
    lookup: {
      usage: "graph lookup <id>",
      options: {},
      positionals: { min: 1, max: 1 },
      run: ([id], ctx) => withGraph("graph", ctx, ({ graph: g }) => ({
        node: lookup(g, id),
        inbound: inbound(g, id),
        outbound: outbound(g, id),
      })),
    },
    search: {
      usage: "graph search <query...>",
      options: {},
      positionals: { min: 1, max: Infinity },
      run: (args, ctx) => withGraph("graph", ctx, ({ graph: g }) => ({ ordering: ORDERING, results: search(g, args.join(" ")) })),
    },
    lint: {
      usage: "graph lint",
      options: {},
      positionals: { min: 0, max: 0 },
      run: (_args, ctx) => withGraph("graph", ctx, ({ graph: g, unreadable, project }) => {
        const diagnostics = lintGraph(g, project);
        return { diagnostics, counts: countBySeverity(diagnostics), unreadable };
      }),
    },
  },
};

/**
 * One `mint` action. Every ID the parser saw, duplicates and blocks it rejected included, is
 * taken, so `mint` never refuses on an incomplete graph.
 * @param {"rule" | "case"} kind
 * @returns {V2Action}
 */
function mintAction(kind) {
  return {
    usage: `mint ${kind} [--count <n>]`,
    options: { count: "value" },
    positionals: { min: 0, max: 0 },
    run(_args, ctx) {
      const raw = ctx.options.count;
      const count = raw === undefined ? 1 : /^\d+$/.test(String(raw)) ? Number(raw) : NaN;
      if (!(count >= 1 && count <= 100)) throw usageError("`--count` takes a whole number from 1 to 100.", { mode: "mint", count: raw });
      return withGraph("mint", ctx, ({ graph: g }) => {
        const taken = new Set([
          ...g.nodes.map((n) => n.id),
          ...g.edges.flatMap((e) => [e.from, e.to]),
          ...g.diagnostics.flatMap((d) => d.ids).filter((id) => RULE_ID.test(id) || CASE_ID.test(id)),
        ]);
        /** @type {string[]} */
        const ids = [];
        for (let i = 0; i < count; i++) {
          const id = drawId(kind, taken);
          taken.add(id);
          ids.push(id);
        }
        return { kind, ids };
      });
    },
  };
}

/** @type {V2Mode} */
const mint = { usage: "mint <rule | case> [--count <n>]", actions: { rule: mintAction("rule"), case: mintAction("case") } };

/**
 * The refusal result of an `impact` action.
 * @param {Refusal} refusal
 * @returns {V2Result}
 */
const refused = (refusal) => ({ exit: 1, json: { mode: "impact", ok: false, refusals: [refusal] } });

/**
 * Checks `--base` and runs `body` on the computed impact, or refuses. `deps` is the git, run-folder
 * and file-system seam; tests replace it through `impactMode`.
 * @param {V2Context} ctx
 * @param {ImpactDeps} deps
 * @param {(run: PreparedRun) => V2Result} body
 * @returns {V2Result}
 */
function withImpact(ctx, deps, body) {
  const base = ctx.options.base;
  if (typeof base !== "string" || base === "") throw usageError("`--base <ref>` is required: name the ref to compare against, such as the PR's base branch.", { mode: "impact" });
  const target = typeof ctx.options.target === "string" ? ctx.options.target : undefined;
  const run = prepareRun({ qaRoot: ctx.root, base, target }, deps);
  return "refusal" in run ? refused(run.refusal) : body(run);
}

/**
 * Reads the annotation file `--input` names: the parsed annotations, or `annotations_unreadable`
 * with its `problem`. A leading byte-order mark is removed before parsing.
 * @param {V2Context} ctx
 * @returns {{ annotations: import("./impact.mjs").Annotations } | { refusal: Refusal }}
 */
function readAnnotations(ctx) {
  const input = ctx.options.input;
  if (typeof input !== "string" || input === "") throw usageError("`--input <file>` is required: name the annotation file.", { mode: "impact" });
  /** @param {"missing" | "unreadable" | "not_json" | "bad_shape"} problem */
  const unreadable = (problem) => ({ refusal: { code: "annotations_unreadable", input, problem, hint: "Write the annotation file as JSON: {\"rules\": [{rule, verdict, reason?}], \"cases\": [{case, verdict, reason?}]}." } });
  let text;
  try {
    text = readFileSync(resolve(ctx.cwd, input), "utf8");
  } catch (error) {
    return unreadable(error instanceof Error && "code" in error && error.code === "ENOENT" ? "missing" : "unreadable");
  }
  let value;
  try {
    value = JSON.parse(normalizeText(text));
  } catch {
    return unreadable("not_json");
  }
  return isAnnotations(value) ? { annotations: value } : unreadable("bad_shape");
}

/**
 * The `impact` mode, over the given git, run-folder and file-system seam.
 * @param {ImpactDeps} deps
 * @returns {V2Mode}
 */
export function impactMode(deps) {
  return {
    usage: "impact <run | explain <case-id> | check-annotations> --base <ref> [--target <ref>]",
    actions: {
      run: {
        usage: "impact run --base <ref> [--target <ref>]",
        options: { base: "value", target: "value" },
        positionals: { min: 0, max: 0 },
        run: (_args, ctx) => withImpact(ctx, deps, (run) => {
          const made = makeRunDir(deps);
          if ("refusal" in made) return refused(made.refusal);
          return { exit: 0, json: toJson(run.result, { base: run.base, target: run.target, index: run.index, dir: made.dir }) };
        }),
      },
      explain: {
        usage: "impact explain <case-id> --base <ref> [--target <ref>]",
        options: { base: "value", target: "value" },
        positionals: { min: 1, max: 1 },
        run: ([caseId], ctx) => withImpact(ctx, deps, (run) => ({ exit: 0, json: toExplainJson(explain(run.result, caseId)) })),
      },
      "check-annotations": {
        usage: "impact check-annotations --base <ref> [--target <ref>] --input <file>",
        options: { base: "value", target: "value", input: "value" },
        positionals: { min: 0, max: 0 },
        run(_args, ctx) {
          const read = readAnnotations(ctx);
          if ("refusal" in read) return refused(read.refusal);
          return withImpact(ctx, deps, (run) => {
            const checked = checkAnnotations(run.result, read.annotations);
            return checked.ok ? { exit: 0, json: toCheckJson(checked) } : refused(checked.refusal);
          });
        },
      },
    },
  };
}

/** @type {V2Registry} */
export const MODES = {
  check,
  graph,
  mint,
  impact: impactMode(DEFAULT_DEPS),
  probe: probeMode(PROBE_DEFAULT_DEPS),
  audit: auditMode(AUDIT_DEFAULT_DEPS),
  feature: featureMode(FEATURE_DEFAULT_DEPS),
  plan: planMode(PLAN_DEFAULT_DEPS),
  init: initMode(INIT_DEFAULT_DEPS),
  access: accessMode(ACCESS_DEFAULT_DEPS),
  ask: askMode(ASK_DEFAULT_DEPS),
  show: showMode(SHOW_DEFAULT_DEPS),
  design: designMode(DESIGN_DEFAULT_DEPS),
  execute: executeMode(EXECUTE_DEFAULT_DEPS),
  tester: testerMode(TESTER_DEFAULT_DEPS),
  bug: bugMode(BUG_DEFAULT_DEPS),
  codegen: codegenMode(CODEGEN_DEFAULT_DEPS),
  codefix: codefixMode(CODEFIX_DEFAULT_DEPS),
  sync: syncMode(SYNC_DEFAULT_DEPS),
  publish: publishMode(PUBLISH_DEFAULT_DEPS),
  next: nextMode(NEXT_DEFAULT_DEPS),
};
