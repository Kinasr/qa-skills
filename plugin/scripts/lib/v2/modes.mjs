// @ts-check
// The v2 modes table (D7, Technical Plan §5). Its own small types rather than v1's
// `CommandRegistry`: options are `value`, `values`, or `flag` only (a subset of v1's `OptionSpec`, so
// lint-skills reads the spec unchanged), and `ctx` is v2's. Modes: `check`, `graph`, `mint`,
// `impact`, `probe`, `audit`, `feature`, `plan`, `init`, `access`, `ask`, `show`, `design`,
// `execute`, `tester`, `bug`, `adopt`, `codegen`, `codefix`, `sync`, `publish`, `next`, `conventions`, `drift`.
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { scrubText } from "../credentials.mjs";
import { loadKnownSecrets } from "../header-credential.mjs";
import { ACCESS_DEFAULT_DEPS, accessMode } from "./access.mjs";
import { ADOPT_DEFAULT_DEPS, adoptMode } from "./adopt.mjs";
import { ASK_DEFAULT_DEPS, askMode } from "./ask.mjs";
import { AUDIT_DEFAULT_DEPS, auditMode } from "./audit.mjs";
import {
  compileBindAutomatesPatches,
  compileCasePatches,
  compileRulePatches,
  normalizeBindAutomates,
  normalizeDeleteCases,
  normalizeRetireRules,
  normalizeUpsertCases,
  normalizeUpsertRules,
} from "./block-patch.mjs";
import { BUG_DEFAULT_DEPS, bugMode } from "./bug.mjs";
import { CODEFIX_DEFAULT_DEPS, codefixMode } from "./codefix.mjs";
import { automationKeysInCode } from "../code-index.mjs";
import { repositoryOf } from "../git.mjs";
import { prefixFits, prefixRule, resolveAutomationKeyMode } from "../keys.mjs";
import { CODEGEN_DEFAULT_DEPS, codegenMode, readAutomationProjectConfig, readProjectRawText, resolveRepoTop } from "./codegen.mjs";
import { CONVENTIONS_DEFAULT_DEPS, conventionsMode } from "./conventions.mjs";
import { DESIGN_DEFAULT_DEPS, designMode } from "./design.mjs";
import { DRIFT_DEFAULT_DEPS, driftMode } from "./drift.mjs";
import { EXECUTE_DEFAULT_DEPS, executeMode } from "./execute.mjs";
import { FEATURE_DEFAULT_DEPS, featureMode } from "./feature.mjs";
import { byDiagnostic, inbound, lookup, outbound } from "./graph.mjs";
import { loadWorkingGraph } from "./graph-index.mjs";
import { capDiagnostics, countBySeverity, lintGraph } from "./graph-lint.mjs";
import { ORDERING, search } from "./graph-search.mjs";
import { DEFAULT_DEPS, checkAnnotations, explain, isAnnotations, makeRunDir, prepareRun } from "./impact.mjs";
import { toCheckJson, toExplainJson, toJson, toPagedJson, toSummaryJson } from "./impact-json.mjs";
import { IMPACT_VERDICTS_PATH, mergeImpactVerdicts, parseImpactVerdicts, renderImpactVerdicts, resolveCandidateVerdicts } from "./impact-verdicts.mjs";
import { INIT_DEFAULT_DEPS, initMode } from "./init.mjs";
import { NEXT_DEFAULT_DEPS, nextMode } from "./next.mjs";
import { PLAN_DEFAULT_DEPS, planMode } from "./plan.mjs";
import { PROBE_DEFAULT_DEPS, probeMode } from "./probe.mjs";
import { PUBLISH_DEFAULT_DEPS, publishMode } from "./publish.mjs";
import { SHOW_DEFAULT_DEPS, showMode } from "./show.mjs";
import { SYNC_DEFAULT_DEPS, syncMode } from "./sync.mjs";
import { TESTER_DEFAULT_DEPS, testerMode } from "./tester.mjs";
import { CASE_ID, RULE_ID, automationKeySweepRegex, drawAutomationKeys, drawId } from "./keys.mjs";
import { normalizeText, parseFile } from "./parse.mjs";
import { isSafeRelativePath, resolvesInside } from "../paths.mjs";
import { LINT_CODES, classifyFeaturePath, featurePathRefusal, inGraph, toPosix } from "./schema.mjs";
import { checkAutomationKeys, checkCaseFields, requireWriteSchemaVersion } from "./schema-guard.mjs";
import { writeQaV2 } from "./write-qa.mjs";
import { parseNonNegativeIntOption, parsePositiveIntOption, usageError } from "./args.mjs";

/** @import { NormalizedBindPatch, NormalizedCasePatch, NormalizedRulePatch, PatchError } from "./block-patch.mjs" */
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
    const diagnostics = [...fragment.diagnostics, ...ctx.project.diagnostics, ...checkAutomationKeys(fragment.nodes, ctx.project), ...checkCaseFields(fragment.nodes, ctx.project)].sort(byDiagnostic);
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
  usage: "graph <build | lookup <id> | search <query...> | lint [--full-diagnostics]>",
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
      usage: "graph lint [--full-diagnostics]",
      options: { "full-diagnostics": "flag" },
      positionals: { min: 0, max: 0 },
      run: (_args, ctx) => withGraph("graph", ctx, ({ graph: g, unreadable, project }) => {
        const allDiagnostics = lintGraph(g, project);
        const counts = countBySeverity(allDiagnostics);
        if (ctx.options["full-diagnostics"] === true) {
          return { diagnostics: allDiagnostics, counts, unreadable };
        }
        const { diagnostics, omitted } = capDiagnostics(allDiagnostics);
        return {
          diagnostics,
          ...(omitted.length > 0 && { diagnostics_omitted: omitted }),
          counts,
          unreadable,
        };
      }),
    },
  },
};

/**
 * Parses and validates the common `--count` option (`1..100`) shared by `mint` actions.
 * @param {V2Context} ctx
 * @param {string} action
 * @returns {number}
 */
function parseMintCount(ctx, action) {
  const raw = ctx.options.count;
  const count = raw === undefined ? 1 : /^\d+$/.test(String(raw)) ? Number(raw) : NaN;
  if (!(count >= 1 && count <= 100)) {
    throw usageError("`--count` takes a whole number from 1 to 100.", { mode: "mint", action, count: raw });
  }
  return count;
}

/**
 * One `mint` action for `rule` or `case`. Every ID the parser saw, duplicates and blocks it
 * rejected included, is taken, so `mint` never refuses on an incomplete graph.
 * @param {"rule" | "case"} kind
 * @returns {V2Action}
 */
function mintAction(kind) {
  return {
    usage: `mint ${kind} [--count <n>]`,
    options: { count: "value" },
    positionals: { min: 0, max: 0 },
    run(_args, ctx) {
      const count = parseMintCount(ctx, kind);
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

/** @type {V2Action} */
const mintAutomationAction = {
  usage: "mint automation [--count <n>] [--prefix <prefix>]",
  options: { count: "value", prefix: "value" },
  positionals: { min: 0, max: 0 },
  run(_args, ctx) {
    const count = parseMintCount(ctx, "automation");
    const projectRawText = readProjectRawText(readFileSync, ctx.root);
    const config = readAutomationProjectConfig(projectRawText);
    const keyMode = resolveAutomationKeyMode(config.aut_pattern_raw, config.aut_mint_raw);
    if (keyMode.error !== null) {
      return {
        exit: 1,
        json: {
          mode: "mint",
          ok: false,
          refusals: [{ code: "automation_key_invalid", hint: keyMode.error }],
        },
      };
    }

    /** @type {string | undefined} */
    let prefix;
    if (keyMode.kind === "recipe" && keyMode.recipe !== null) {
      const rawPrefix = ctx.options.prefix;
      if (typeof rawPrefix !== "string" || rawPrefix.trim() === "") {
        throw usageError(
          `\`--prefix <prefix>\` is required when \`automation_key_mint\` is configured (${prefixRule(keyMode.recipe)}).`,
          { mode: "mint", action: "automation" },
        );
      }
      prefix = rawPrefix.trim();
      if (!prefixFits(prefix, keyMode.recipe)) {
        throw usageError(
          `\`--prefix\` must be ${prefixRule(keyMode.recipe)}.`,
          { mode: "mint", action: "automation", prefix },
        );
      }
    } else if (ctx.options.prefix !== undefined) {
      throw usageError(
        "`--prefix` applies only when `automation_key_mint` is configured in `.qa/project.md` without `automation_key_pattern`.",
        { mode: "mint", action: "automation" },
      );
    }

    const sweepRegex = automationKeySweepRegex(keyMode);
    if (sweepRegex === null) {
      return {
        exit: 1,
        json: {
          mode: "mint",
          ok: false,
          refusals: [{
            code: "automation_key_not_mintable",
            ...(keyMode.raw !== undefined && { pattern: keyMode.raw }),
            hint: "Configured `automation_key_pattern` cannot be minted automatically; supply keys from your project's minting tool or use `automation_key_mint` / a fixed-prefix pattern such as `aut_[0-9a-z]{8}`.",
          }],
        },
      };
    }

    const working = loadWorkingGraph(ctx.root);
    if ("refusal" in working) {
      return { exit: 1, json: { mode: "mint", ok: false, refusals: [working.refusal] } };
    }

    /** @type {Set<string>} */
    const taken = new Set();
    for (const node of working.graph.nodes) {
      if (node.kind === "case") {
        for (const key of node.automates) taken.add(key);
      }
    }
    for (const diag of working.graph.diagnostics) {
      for (const id of diag.ids) taken.add(id);
    }
    if (config.module_paths.length > 0) {
      const repoTop = resolveRepoTop(repositoryOf, ctx.root);
      for (const codeKey of automationKeysInCode(repoTop, config.module_paths, sweepRegex)) {
        taken.add(codeKey);
      }
    }

    const drawn = drawAutomationKeys({ count, mode: keyMode, prefix, taken });
    if (!drawn.ok) {
      return { exit: 1, json: { mode: "mint", ok: false, refusals: [drawn.refusal] } };
    }
    return { exit: 0, json: { mode: "mint", ok: true, kind: "automation", ids: drawn.ids } };
  },
};

/** @type {V2Mode} */
const mint = {
  usage: "mint <rule | case | automation> [--count <n>] [--prefix <prefix>]",
  actions: {
    rule: mintAction("rule"),
    case: mintAction("case"),
    automation: mintAutomationAction,
  },
};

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
 * @param {{ proposed?: import("./impact.mjs").ProposedOverlay }} [extra]
 * @returns {V2Result}
 */
function withImpact(ctx, deps, body, extra = {}) {
  const base = ctx.options.base;
  if (typeof base !== "string" || base === "") throw usageError("`--base <ref>` is required: name the ref to compare against, such as the PR's base branch.", { mode: "impact" });
  const target = typeof ctx.options.target === "string" ? ctx.options.target : undefined;
  const run = prepareRun({ qaRoot: ctx.root, base, target, ...(extra.proposed !== undefined && { proposed: extra.proposed }) }, deps);
  return "refusal" in run ? refused(run.refusal) : body(run);
}

/**
 * Checks whether a value is a plain JSON object (non-null, non-array).
 * @param {unknown} v
 * @returns {v is Record<string, unknown>}
 */
function isPlainJsonObject(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** @type {ReadonlySet<string>} */
const PROPOSED_GRAPH_KEYS = new Set([
  "writes",
  "deletes",
  "upsert_rules",
  "retire",
  "upsert_cases",
  "delete",
  "bind_automates",
]);

/** @type {ReadonlySet<string>} */
const PROPOSED_IGNORED_KEYS = new Set([
  "settlements",
  "dismiss_impacts",
  "decisions",
  "modify",
  "confirm_delete_active",
  "expect_hashes",
]);

/** @type {ReadonlySet<string>} */
const PRESERVED_PROPOSED_LAYOUT_CODES = new Set([
  "path_traversal",
  "legacy_feature_layout",
  "invalid_rules_filename",
]);

/**
 * Maps a `block-patch.mjs` `PatchError` to a `--proposed` `Refusal`.
 * @param {PatchError} error
 * @returns {{ refusal: Refusal }}
 */
function mapProposedPatchError(error) {
  const code =
    error.kind === "layout" && PRESERVED_PROPOSED_LAYOUT_CODES.has(error.code)
      ? error.code
      : "proposed_invalid";
  return {
    refusal: {
      code,
      hint: error.hint,
      ...(error.field !== undefined && { field: error.field }),
      ...(error.path !== undefined && { path: error.path }),
      ...(error.paths !== undefined && { paths: error.paths }),
      ...(error.id !== undefined && { id: error.id }),
      ...(error.ids !== undefined && { ids: error.ids }),
    },
  };
}

/**
 * Reads and validates `--proposed <file>` (`{ writes?, deletes?, upsert_rules?, retire?, upsert_cases?, delete?, bind_automates? }`).
 * @param {V2Context} ctx
 * @param {string} filePath
 * @param {ImpactDeps} deps
 * @returns {{ proposed: import("./impact.mjs").ProposedOverlay } | { refusal: Refusal }}
 */
function readProposed(ctx, filePath, deps) {
  /** @param {"missing" | "unreadable" | "not_json" | "bad_shape"} problem */
  const unreadable = (problem) => ({
    refusal: {
      code: "proposed_unreadable",
      input: filePath,
      problem,
      hint: "Pass a JSON file with `writes`, `deletes`, `upsert_rules`, `retire`, `upsert_cases`, `delete`, or `bind_automates` under `.qa/features/`.",
    },
  });

  let text;
  try {
    text = readFileSync(resolve(ctx.cwd, filePath), "utf8");
  } catch (error) {
    return unreadable(error instanceof Error && "code" in error && error.code === "ENOENT" ? "missing" : "unreadable");
  }

  let raw;
  try {
    raw = JSON.parse(normalizeText(text));
  } catch {
    return unreadable("not_json");
  }

  if (!isPlainJsonObject(raw)) {
    return unreadable("bad_shape");
  }
  const hasGraphKey = [...PROPOSED_GRAPH_KEYS].some((k) => raw[k] !== undefined);
  if (!hasGraphKey) {
    return unreadable("bad_shape");
  }
  for (const key of Object.keys(raw)) {
    if (!PROPOSED_GRAPH_KEYS.has(key) && !PROPOSED_IGNORED_KEYS.has(key)) {
      return {
        refusal: {
          code: "proposed_invalid",
          field: key,
          hint: `Unknown key \`${key}\` in \`--proposed\` payload.`,
        },
      };
    }
  }
  if (raw.writes !== undefined && !Array.isArray(raw.writes)) {
    return unreadable("bad_shape");
  }
  if (raw.deletes !== undefined && !Array.isArray(raw.deletes)) {
    return unreadable("bad_shape");
  }

  /** @type {Set<string>} */
  const seenLower = new Set();
  /** @type {import("./impact.mjs").ProposedWrite[]} */
  const writes = [];
  for (const item of raw.writes ?? []) {
    if (!isPlainJsonObject(item) || typeof item.path !== "string" || typeof item.content !== "string") {
      return unreadable("bad_shape");
    }
    const checked = validateProposedRelPath(item.path, seenLower);
    if ("refusal" in checked) return checked;
    writes.push({ path: checked.relPath, content: item.content });
  }

  /** @type {string[]} */
  const deletes = [];
  for (const item of raw.deletes ?? []) {
    if (typeof item !== "string") return unreadable("bad_shape");
    const checked = validateProposedRelPath(item, seenLower);
    if ("refusal" in checked) return checked;
    deletes.push(checked.relPath);
  }

  /** @type {NormalizedRulePatch[]} */
  let upsertRules = [];
  if (raw.upsert_rules !== undefined) {
    const upRes = normalizeUpsertRules(raw.upsert_rules);
    if (!upRes.ok) return mapProposedPatchError(upRes.error);
    upsertRules = upRes.items;
  }

  /** @type {string[]} */
  let retireIds = [];
  if (raw.retire !== undefined) {
    const retRes = normalizeRetireRules(raw.retire, new Set(upsertRules.map((u) => u.id)));
    if (!retRes.ok) return mapProposedPatchError(retRes.error);
    retireIds = retRes.ids;
  }

  /** @type {NormalizedCasePatch[]} */
  let upsertCases = [];
  if (raw.upsert_cases !== undefined) {
    const ucRes = normalizeUpsertCases(raw.upsert_cases);
    if (!ucRes.ok) return mapProposedPatchError(ucRes.error);
    upsertCases = ucRes.items;
  }

  /** @type {string[]} */
  let deleteCaseIds = [];
  if (raw.delete !== undefined) {
    const delRes = normalizeDeleteCases(raw.delete);
    if (!delRes.ok) return mapProposedPatchError(delRes.error);
    deleteCaseIds = delRes.ids;
  }

  /** @type {NormalizedBindPatch[]} */
  let bindAutomates = [];
  if (raw.bind_automates !== undefined) {
    const bindRes = normalizeBindAutomates(raw.bind_automates);
    if (!bindRes.ok) return mapProposedPatchError(bindRes.error);
    bindAutomates = bindRes.items;
  }

  const hasPatchOps =
    upsertRules.length > 0 ||
    retireIds.length > 0 ||
    upsertCases.length > 0 ||
    deleteCaseIds.length > 0 ||
    bindAutomates.length > 0;
  if (!hasPatchOps) {
    return { proposed: { writes, deletes } };
  }

  const working = loadWorkingGraph(ctx.root, deps.fs);
  if ("refusal" in working) return { refusal: { ...working.refusal, side: "target" } };

  const readFn = deps.fs?.readFile ?? readFileSync;
  /** @param {string} relPath */
  const readText = (relPath) => {
    try {
      return readFn(join(ctx.root, ...relPath.split("/")), "utf8");
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        return null;
      }
      throw error;
    }
  };

  const wholeFileWritePaths = writes.map((w) => w.path);
  const wholeFilePaths = [...wholeFileWritePaths, ...deletes];
  /** @type {import("./impact.mjs").ProposedWrite[]} */
  const compiledWrites = [];

  try {
    if (upsertRules.length > 0 || retireIds.length > 0) {
      const ruleRes = compileRulePatches({
        upsertRules,
        retireIds,
        graph: working.graph,
        readText,
        wholeFilePaths,
      });
      if (!ruleRes.ok) return mapProposedPatchError(ruleRes.error);
      compiledWrites.push(...ruleRes.writes);
    }

    if (upsertCases.length > 0 || deleteCaseIds.length > 0) {
      const caseRes = compileCasePatches({
        upsertCases,
        deleteIds: deleteCaseIds,
        graph: working.graph,
        readText,
        wholeFileWritePaths,
        wholeFileDeletePaths: deletes,
      });
      if (!caseRes.ok) return mapProposedPatchError(caseRes.error);
      compiledWrites.push(...caseRes.writes);
    }

    if (bindAutomates.length > 0) {
      const bindRes = compileBindAutomatesPatches({
        bindAutomates,
        graph: working.graph,
        readText,
        wholeFilePaths: [...wholeFilePaths, ...compiledWrites.map((w) => w.path)],
      });
      if (!bindRes.ok) return mapProposedPatchError(bindRes.error);
      compiledWrites.push(...bindRes.writes);
    }
  } catch (error) {
    if (error instanceof Error && "code" in error) {
      return unreadable("unreadable");
    }
    throw error;
  }

  return { proposed: { writes: [...writes, ...compiledWrites], deletes } };
}

/**
 * Validates one `.qa/`-relative graph path from `--proposed`.
 * @param {string} rawPath
 * @param {Set<string>} seenLower
 * @returns {{ relPath: string } | { refusal: Refusal }}
 */
function validateProposedRelPath(rawPath, seenLower) {
  if (!isSafeRelativePath(rawPath)) {
    return {
      refusal: {
        code: "path_traversal",
        path: rawPath,
        hint: `Proposed path \`${rawPath}\` escapes \`.qa/\`. Use \`.qa/\`-relative paths under \`features/\`.`,
      },
    };
  }
  const relPath = toPosix(rawPath);
  if (relPath.startsWith("./") || !inGraph(relPath)) {
    const layout = featurePathRefusal(relPath);
    if (layout !== null && !relPath.startsWith("./")) return { refusal: layout };
    return {
      refusal: {
        code: "proposed_invalid",
        path: relPath,
        hint: `Proposed path \`${relPath}\` must be a valid \`features/<feature>/{rules,<scenario>}.md\` path.`,
      },
    };
  }
  const lower = relPath.toLowerCase();
  if (seenLower.has(lower)) {
    return {
      refusal: {
        code: "proposed_invalid",
        path: relPath,
        hint: `Duplicate proposed path \`${relPath}\` across \`writes\` and \`deletes\`.`,
      },
    };
  }
  seenLower.add(lower);
  return { relPath };
}

/**
 * Reads existing `.qa/impact/verdicts.json` safely with symlink checks.
 * @param {string} qaRoot
 * @param {ImpactDeps} deps
 * @returns {{ doc: import("./impact-verdicts.mjs").ImpactVerdictsDoc | null } | { refusal: Refusal }}
 */
function loadExistingImpactVerdicts(qaRoot, deps) {
  const lstatFn = deps.fs?.lstatSync ?? lstatSync;
  for (const seg of ["impact", IMPACT_VERDICTS_PATH]) {
    try {
      const st = lstatFn(join(qaRoot, ...seg.split("/")));
      if (st.isSymbolicLink()) {
        return {
          refusal: {
            code: "path_traversal",
            path: seg,
            hint: `Symbolic links under \`.qa/impact/\` are not allowed (\`${seg}\`).`,
          },
        };
      }
    } catch {
      // Missing path is allowed when initializing `.qa/impact/verdicts.json`
    }
  }

  const readFn = deps.fs?.readFile ?? readFileSync;
  let text;
  try {
    text = readFn(join(qaRoot, "impact", "verdicts.json"), "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return { doc: null };
    }
    return {
      refusal: {
        code: "impact_verdicts_invalid",
        path: IMPACT_VERDICTS_PATH,
        hint: "Could not read existing `.qa/impact/verdicts.json`.",
      },
    };
  }
  if (!resolvesInside(qaRoot, IMPACT_VERDICTS_PATH)) {
    return {
      refusal: {
        code: "path_traversal",
        path: IMPACT_VERDICTS_PATH,
        hint: "`.qa/impact/verdicts.json` resolves outside `.qa/`.",
      },
    };
  }
  const parsed = parseImpactVerdicts(text);
  return parsed.ok ? { doc: parsed.doc } : { refusal: parsed.refusal };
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
    usage: "impact <run | explain <case-id> | check-annotations> --base <ref> [--target <ref>] [--proposed <file>]",
    actions: {
      run: {
        usage: "impact run --base <ref> [--target <ref>] [--proposed <file>] [--summary-only] [--limit <n>] [--offset <m>]",
        options: { base: "value", target: "value", proposed: "value", "summary-only": "flag", limit: "value", offset: "value" },
        positionals: { min: 0, max: 0 },
        run(_args, ctx) {
          const summaryOnly = ctx.options["summary-only"] === true;
          const limit = parsePositiveIntOption(ctx.options.limit, {
            mode: "impact",
            action: "run",
            option: "limit",
            defaultValue: undefined,
          });
          const offsetOpt = parseNonNegativeIntOption(ctx.options.offset, {
            mode: "impact",
            action: "run",
            option: "offset",
            defaultValue: undefined,
          });
          if (summaryOnly && (limit !== undefined || offsetOpt !== undefined)) {
            throw usageError("Cannot combine `--summary-only` with `--limit` or `--offset`.", {
              mode: "impact",
              action: "run",
            });
          }
          if (ctx.options.proposed !== undefined && ctx.options.target !== undefined) {
            throw usageError("Give `--proposed <file>` or `--target <ref>`, not both.", { mode: "impact", action: "run" });
          }
          /** @type {import("./impact.mjs").ProposedOverlay | undefined} */
          let proposed;
          if (ctx.options.proposed !== undefined) {
            if (typeof ctx.options.proposed !== "string" || ctx.options.proposed.trim() === "") {
              throw usageError("`--proposed <file>` requires a non-empty file path.", { mode: "impact", action: "run", option: "proposed" });
            }
            const loaded = readProposed(ctx, ctx.options.proposed.trim(), deps);
            if ("refusal" in loaded) return refused(loaded.refusal);
            proposed = loaded.proposed;
          }
          return withImpact(ctx, deps, (run) => {
            const made = makeRunDir(deps);
            if ("refusal" in made) return refused(made.refusal);
            const echo = { base: run.base, target: run.target, index: run.index, dir: made.dir };
            if (summaryOnly) {
              return { exit: 0, json: toSummaryJson(run.result, echo) };
            }
            if (limit !== undefined || offsetOpt !== undefined) {
              return { exit: 0, json: toPagedJson(run.result, echo, { offset: offsetOpt ?? 0, limit }) };
            }
            return { exit: 0, json: toJson(run.result, echo) };
          }, { proposed });
        },
      },
      explain: {
        usage: "impact explain <case-id> --base <ref> [--target <ref>]",
        options: { base: "value", target: "value" },
        positionals: { min: 1, max: 1 },
        run: ([caseId], ctx) => withImpact(ctx, deps, (run) => ({ exit: 0, json: toExplainJson(explain(run.result, caseId)) })),
      },
      "check-annotations": {
        usage: "impact check-annotations --base <ref> [--target <ref>] --input <file> [--persist]",
        options: { base: "value", target: "value", input: "value", persist: "flag" },
        positionals: { min: 0, max: 0 },
        run(_args, ctx) {
          const persist = ctx.options.persist === true;
          if (persist && ctx.options.target !== undefined) {
            throw usageError("Cannot pass `--persist` with `--target <ref>`; only working-tree annotations can be persisted.", {
              mode: "impact",
              action: "check-annotations",
            });
          }
          const read = readAnnotations(ctx);
          if ("refusal" in read) return refused(read.refusal);
          return withImpact(ctx, deps, (run) => {
            const checked = checkAnnotations(run.result, read.annotations);
            if (!checked.ok) return refused(checked.refusal);
            if (!persist) return { exit: 0, json: toCheckJson(checked) };

            const existing = loadExistingImpactVerdicts(ctx.root, deps);
            if ("refusal" in existing) return refused(existing.refusal);

            const known = loadKnownSecrets(ctx.root, undefined, { verifyIgnored: false });
            /** @param {string} text */
            const scrub = (text) => scrubText(text, known.entries, known.headerNames);
            const incoming = resolveCandidateVerdicts(run.result, run.baseGraph, read.annotations, {
              baseRef: run.base.ref,
              baseCommit: run.base.commit,
              scrub,
            });
            const mergedDoc = mergeImpactVerdicts(existing.doc, incoming, run.result.target, scrub);
            const rendered = renderImpactVerdicts(mergedDoc);
            if (!rendered.ok) return refused(rendered.refusal);

            const writeFn = deps.writeQa ?? writeQaV2;
            const writeRes = writeFn({
              root: ctx.root,
              writes: [{ path: IMPACT_VERDICTS_PATH, content: rendered.text }],
            });
            if (!writeRes.ok) return refused(writeRes.refusal);

            return {
              exit: 0,
              json: toCheckJson({
                ...checked,
                persisted: true,
                verdicts_path: IMPACT_VERDICTS_PATH,
                persisted_dismissed: incoming.filter((v) => v.verdict === "dismissed").length,
                persisted_confirmed: incoming.filter((v) => v.verdict === "confirmed").length,
              }),
            };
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
  adopt: adoptMode(ADOPT_DEFAULT_DEPS),
  codegen: codegenMode(CODEGEN_DEFAULT_DEPS),
  codefix: codefixMode(CODEFIX_DEFAULT_DEPS),
  sync: syncMode(SYNC_DEFAULT_DEPS),
  publish: publishMode(PUBLISH_DEFAULT_DEPS),
  next: nextMode(NEXT_DEFAULT_DEPS),
  conventions: conventionsMode(CONVENTIONS_DEFAULT_DEPS),
  drift: driftMode(DRIFT_DEFAULT_DEPS),
};
