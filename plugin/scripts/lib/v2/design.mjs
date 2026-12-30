// @ts-check
// Test design `design` mode engine for `qa.mjs`:
// `design brief <feature>` enforces the feature-has-Rules gate (`zero_rules`, `feature_unknown`)
// and returns Rules, `lintGraph` uncovered Rules, `.qa/conventions.md` sections, and capped
// sibling Case summaries; `design write --input <file>` composes `parseFile`,
// `extractRawCaseBlocks`, and `caseSectionRanges`, enforces frozen `CASE_KEYS` and `V1_KEYS`
// rejection plus touched-scope `lintGraph` + `checkAutomationKeys`, and writes atomically via
// `writeQaV2`.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { caseSectionRanges, markFences } from "../case-sections.mjs";
import { scrubText } from "../credentials.mjs";
import { loadKnownSecrets } from "../header-credential.mjs";
import { isSafeRelativePath, resolvesInside } from "../paths.mjs";
import { isUsageError, parseNonNegativeIntOption, parsePositiveIntOption, usageError } from "./args.mjs";
import { isAuditPath } from "./audit-schema.mjs";
import { parseAudit } from "./audit-parse.mjs";
import {
  compileCasePatches,
  normalizeDeleteCases,
  normalizeExpectHashes,
  normalizeUpsertCases,
  rewriteBlockYamlKeys,
} from "./block-patch.mjs";
import { scanBlocks } from "./block-scan.mjs";
import { createConventionsScrubber, readConventionsTopics, readPriorityRubric } from "./conventions.mjs";
import { collectUntouchedFragments, lintModifiedFeatures, makeReadQaText } from "./feature.mjs";
import { buildGraph, byCodeUnit, byDiagnostic, inbound, lookup, outbound } from "./graph.mjs";
import { classifyFeatureStatus, loadWorkingGraph, scanWorkingFeatureFiles } from "./graph-index.mjs";
import { lintGraph } from "./graph-lint.mjs";
import { WINDOWS_RESERVED_STEM_REGEX, isValidFeatureSlug } from "./id-rules.mjs";
import { CASE_ID } from "./keys.mjs";
import { canonicalText, normalizeText, parseFile } from "./parse.mjs";
import { collectCaseNeighborhood, resolveImpactTargets } from "./plan-engine.mjs";
import { parsePlan } from "./plan-parse.mjs";
import { isOpenPlanPath } from "./plan-schema.mjs";
import { extractRawCaseBlocks } from "./proof-verify.mjs";
import {
  CASE_PRIORITY_VALUES,
  LINT_CODES,
  PASSTHROUGH_WRITE_CODES,
  featurePathRefusal,
  fileKind,
  toPosix,
} from "./schema.mjs";
import { checkAutomationKeys, requireWriteSchemaVersion } from "./schema-guard.mjs";
import { writeQaV2 } from "./write-qa.mjs";

/** @import { ConventionsTopic } from "../conventions-parse.mjs" */
/** @import { KnownSecretInput } from "../credentials.mjs" */
/** @import { AuditDoc } from "./audit-parse.mjs" */
/** @import { CompileCasePatchesResult, NormalizedCasePatch, PatchError } from "./block-patch.mjs" */
/** @import { ScannedBlock } from "./block-scan.mjs" */
/** @import { Graph } from "./graph.mjs" */
/** @import { IndexDeps, WorkingGraph } from "./graph-index.mjs" */
/** @import { V2Context, V2Mode, V2Result } from "./modes.mjs" */
/** @import { CaseNode, Diagnostic, Fragment, RuleNode } from "./parse.mjs" */
/** @import { OpenPlanDoc } from "./plan-schema.mjs" */
/** @import { RawCaseBlock } from "./proof-verify.mjs" */
/** @import { CasePriority } from "./schema.mjs" */
/** @import { Project } from "./schema-guard.mjs" */

/**
 * Refusal codes owned by `design` mode.
 * @type {readonly string[]}
 */
export const DESIGN_REFUSAL_CODES = Object.freeze([
  "zero_rules",
  "feature_unknown",
  "feature_rules_missing",
  "reserved_rules_filename",
  "case_not_found",
  "design_invalid_payload",
  "design_lint_failed",
  "secret_detected",
  "write_failed",
  "concurrent_modification",
]);

/**
 * Structured refusal returned by `design` operations.
 * @typedef {{ code: string, hint: string, [fact: string]: unknown }} DesignRefusal
 */

/**
 * One `.qa/`-relative scenario file write entry passed to `design write`.
 * @typedef {{ path: string, content: string }} DesignWriteEntry
 */

/**
 * Shallow `.qa/` write result at the `design` dependency seam.
 * @typedef {{ ok: true, written: string[], deleted: string[] } | { ok: false, refusal: DesignRefusal }} DesignWriteResult
 */

/**
 * File-system and transactional writer dependencies for `designMode`.
 * @typedef {IndexDeps & {
 *   exists: (path: string) => boolean,
 *   writeQa: (input: { root: string, writes: readonly DesignWriteEntry[], deletes?: readonly string[], expect_hashes?: Readonly<Record<string, string | null>> }) => DesignWriteResult,
 * }} DesignFsDeps
 */

/**
 * Secret loading and text scrubbing dependencies for `designMode`.
 * @typedef {{
 *   loadKnownSecrets: (root: string) => { entries: KnownSecretInput[], headerNames: string[] },
 *   scrubText: (text: unknown, entries?: readonly KnownSecretInput[], headerNames?: readonly string[]) => string,
 * }} DesignScrubDeps
 */

/**
 * Injectable dependencies for `designMode`.
 * @typedef {{
 *   fs: DesignFsDeps,
 *   loadWorkingGraph: typeof loadWorkingGraph,
 *   scrub: DesignScrubDeps,
 * }} DesignDeps
 */

/**
 * Capped sibling Test Case summary returned by `design brief`.
 * @typedef {{
 *   id: string,
 *   title: string,
 *   priority: CasePriority | null,
 *   verifies: string[],
 *   requires: string[],
 *   observed_via: string[],
 *   automation?: "never",
 *   summary: string,
 * }} DesignSiblingCase
 */

/**
 * Counts of Test Cases across static priorities and unclassified cases.
 * @typedef {{ P0: number, P1: number, P2: number, P3: number, unclassified: number }} PriorityCounts
 */

/**
 * Parsed case block summary and section partition extracted from raw scenario Markdown.
 * @typedef {{
 *   id: string,
 *   lead: string,
 *   summary: string,
 *   sections: Array<{ kind: import("../case-sections.mjs").CaseSectionKind, text: string }>,
 * }} ExtractedCaseProse
 */

/**
 * Diagnostic emitted during `design write` validation, combining graph/parser diagnostics with
 * preservation, prose/section, and active-deletion checks.
 * @typedef {Diagnostic & { hint?: string, missing_sections?: string[], automates?: string[], plans?: string[] }} DesignWriteDiagnostic
 */

const DESIGN_CONVENTIONS_TOPICS = /** @type {readonly ConventionsTopic[]} */ (["general", "test-design"]);
const MAX_SUMMARY_CHARS = 240;
const DEFAULT_CLASSIFY_LIMIT = 50;
const MAX_CLASSIFY_LIMIT = 200;
const CASE_LEAD_RE = /^As\s+[^,\s][^,\n]*,\s*\S/;
const DESIGN_WRITE_KEYS = new Set([
  "writes",
  "deletes",
  "upsert_cases",
  "modify",
  "delete",
  "confirm_delete_active",
  "expect_hashes",
]);
const PRESERVED_PATCH_LAYOUT_CODES = new Set([
  "path_traversal",
  "legacy_feature_layout",
  "invalid_rules_filename",
  "reserved_rules_filename",
  "path_case_collision",
]);
const REQUIRED_CASE_SECTIONS = /** @type {const} */ ([
  { kind: "preconditions", label: "**Preconditions.**" },
  { kind: "steps", label: "**Steps.**" },
  { kind: "expected", label: "**Expected result.**" },
]);
/** @type {Readonly<Record<string, string>>} */
const DESIGN_WRITE_DIAGNOSTIC_HINTS = Object.freeze({
  case_delete_active:
    "Test Case has active `automates:` bindings or open release plan references; pass `confirm_delete_active: true` or `--confirm-delete-active` to delete it.",
  case_modify_undeclared:
    "Existing Test Case was modified without declaring its ID in `modify`; add the `tc_<8>` ID to `modify` or restore the original block verbatim.",
  case_delete_undeclared:
    "Existing Test Case was removed without declaring its ID in `delete`; add the `tc_<8>` ID to `delete` or keep the existing block.",
  case_lead_invalid:
    "Start each new or modified Test Case prose lead with `As <Role>, <action...>`.",
  case_sections_missing:
    "Include non-empty `**Preconditions.**`, `**Steps.**`, and `**Expected result.**` sections in each new or modified Test Case.",
});

/** @type {DesignDeps} */
export const DESIGN_DEFAULT_DEPS = {
  fs: {
    exists: existsSync,
    readFile: readFileSync,
    readdir: readdirSync,
    writeQa: writeQaV2,
  },
  loadWorkingGraph,
  scrub: {
    loadKnownSecrets: (root) => loadKnownSecrets(root, undefined, { verifyIgnored: false }),
    scrubText,
  },
};

/**
 * Builds an exit-1 JSON refusal for `design` mode.
 * @param {DesignRefusal} refusal
 * @returns {V2Result}
 */
function refuse(refusal) {
  return { exit: 1, json: { mode: "design", ok: false, refusals: [refusal] } };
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
 * The refusal for a feature that cannot be designed against (absent, or scenarios without
 * `rules.md`), or `null` when it has a `rules.md`.
 * @param {WorkingGraph} working
 * @param {string} feature
 * @returns {DesignRefusal | null}
 */
function featureStatusRefusal(working, feature) {
  const status = classifyFeatureStatus(working.graph, feature);
  if (status === "absent") {
    return { code: "feature_unknown", feature, hint: `Feature \`${feature}\` was not found under \`.qa/features/\`.` };
  }
  if (status === "rules_missing") {
    return {
      code: "feature_rules_missing",
      feature,
      hint: `Feature \`${feature}\` has scenario files but no \`features/${feature}/rules.md\`; run \`/qa-deep-dive ${feature}\` first.`,
    };
  }
  return null;
}

/**
 * Counts Test Cases by static priority (`P0`–`P3`) and `unclassified`.
 * @param {readonly CaseNode[]} cases
 * @returns {PriorityCounts}
 */
function countByPriority(cases) {
  /** @type {PriorityCounts} */
  const counts = { P0: 0, P1: 0, P2: 0, P3: 0, unclassified: 0 };
  for (const c of cases) {
    if (c.priority === null) counts.unclassified++;
    else counts[c.priority]++;
  }
  return counts;
}

/**
 * Extracts prose lines after a `### tc_<8>` heading and optional fenced YAML metadata block,
 * tracking code fences so `caseSectionRanges` only matches unfenced bold section labels.
 * @param {string} rawBlock
 * @returns {Array<{ text: string, labelEligible: boolean }>}
 */
function extractProseLines(rawBlock) {
  const lines = normalizeText(rawBlock).split("\n");
  let idx = 1;
  while (idx < lines.length && lines[idx].trim() === "") idx++;
  if (idx < lines.length && /^```yaml\s*$/.test(lines[idx])) {
    idx++;
    while (idx < lines.length && !/^```\s*$/.test(lines[idx])) idx++;
    if (idx < lines.length) idx++;
  }
  return markFences(lines.slice(idx));
}

/**
 * Extracts `### tc_<8>` case summaries and section ranges from a scenario file using
 * `extractRawCaseBlocks` and `caseSectionRanges`.
 * @param {string} relPath
 * @param {string} content
 * @returns {Map<string, ExtractedCaseProse>}
 */
function extractCaseProseMap(relPath, content) {
  const blocks = extractRawCaseBlocks(relPath, content);
  /** @type {Map<string, ExtractedCaseProse>} */
  const out = new Map();
  for (const [id, block] of blocks) {
    const proseLines = extractProseLines(block.rawBlock);
    const ranges = caseSectionRanges(proseLines);
    const sections = ranges
      .map(({ kind, start, end, labelEnd }) => {
        const first = proseLines[start].text.slice(labelEnd);
        const body = [first, ...proseLines.slice(start + 1, end).map((l) => l.text)].join("\n").trim();
        return { kind, text: body };
      })
      .filter((s) => s.text.length > 0);
    const lead = sections.filter((s) => s.kind === "lead").map((s) => s.text).join("\n\n");
    const canonicalLead = canonicalText(lead);
    const summary = canonicalLead.length > MAX_SUMMARY_CHARS
      ? `${canonicalLead.slice(0, MAX_SUMMARY_CHARS - 3)}...`
      : canonicalLead;
    out.set(id, { id, lead, summary, sections });
  }
  return out;
}

/**
 * Reads scenario prose only for `caseNodes` and builds capped sibling Test Case summaries.
 * @param {DesignDeps} deps
 * @param {string} root
 * @param {Graph} graph
 * @param {readonly CaseNode[]} caseNodes
 * @returns {DesignSiblingCase[]}
 */
export function buildSiblingCases(deps, root, graph, caseNodes) {
  /** @type {Map<string, ExtractedCaseProse>} */
  const proseByCaseId = new Map();
  for (const relPath of new Set(caseNodes.map((c) => c.path))) {
    try {
      const content = deps.fs.readFile(join(root, ...relPath.split("/")), "utf8");
      for (const [id, parsedCase] of extractCaseProseMap(relPath, content)) {
        proseByCaseId.set(id, parsedCase);
      }
    } catch {
      // Unreadable scenario files leave summary empty; `loadWorkingGraph` reports unreadables.
    }
  }
  return caseNodes.map((c) => ({
    id: c.id,
    title: c.title,
    priority: c.priority,
    verifies: outbound(graph, c.id, "verifies").map((e) => e.to).sort(byCodeUnit),
    requires: outbound(graph, c.id, "requires").map((e) => e.to).sort(byCodeUnit),
    observed_via: outbound(graph, c.id, "observed_via").map((e) => e.to).sort(byCodeUnit),
    ...(c.automation && { automation: c.automation }),
    summary: proseByCaseId.get(c.id)?.summary ?? "",
  }));
}

/**
 * One Rule of a Feature as a brief lists it.
 * @typedef {{
 *   id: string,
 *   feature: string,
 *   path: string,
 *   line: number,
 *   title: string,
 *   statement: string,
 *   elaboration?: string,
 *   depends_on: string[],
 *   covered: boolean,
 * }} BriefRule
 */

/**
 * The Rules of `feature` in ID order, each with whether a case verifies it.
 * @param {WorkingGraph} working
 * @param {string} feature
 * @returns {BriefRule[]}
 */
export function buildBriefRules(working, feature) {
  const uncovered = new Set(
    lintGraph(working.graph, working.project).filter((d) => d.code === "rule_uncovered").flatMap((d) => d.ids),
  );
  return working.graph.nodes
    .filter(/** @returns {n is RuleNode} */ (n) => n.kind === "rule" && n.feature === feature)
    .sort((a, b) => byCodeUnit(a.id, b.id))
    .map((r) => ({
      id: r.id,
      feature: r.feature,
      path: r.path,
      line: r.line,
      title: r.title,
      statement: r.statement,
      ...(r.elaboration && { elaboration: r.elaboration }),
      depends_on: inbound(working.graph, r.id, "dependency").map((e) => e.from).sort(byCodeUnit),
      covered: !uncovered.has(r.id),
    }));
}

/**
 * Executes `qa.mjs design brief <feature> [--summary-only] [--limit <n>] [--offset <m>]`.
 * @param {DesignDeps} deps
 * @param {readonly string[]} args
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runBrief(deps, args, ctx) {
  const summaryOnly = ctx.options["summary-only"] === true;
  const limit = parsePositiveIntOption(ctx.options.limit, {
    mode: "design",
    action: "brief",
    option: "limit",
    defaultValue: undefined,
  });
  const offsetOpt = parseNonNegativeIntOption(ctx.options.offset, {
    mode: "design",
    action: "brief",
    option: "offset",
    defaultValue: undefined,
  });
  if (summaryOnly && (limit !== undefined || offsetOpt !== undefined)) {
    throw usageError("Cannot combine `--summary-only` with `--limit` or `--offset`.", {
      mode: "design",
      action: "brief",
    });
  }

  const feature = args[0].trim();
  if (!isValidFeatureSlug(feature)) {
    return refuse({
      code: "feature_unknown",
      feature,
      hint: `Unknown or invalid feature slug \`${feature}\`.`,
    });
  }

  const working = deps.loadWorkingGraph(ctx.root, deps.fs);
  if ("refusal" in working) return refuse(working.refusal);

  const statusRefusal = featureStatusRefusal(working, feature);
  if (statusRefusal) return refuse(statusRefusal);

  if (!working.graph.nodes.some((n) => n.kind === "rule" && n.feature === feature)) {
    return refuse({
      code: "zero_rules",
      feature,
      hint: `Feature \`${feature}\` has zero Rules (\`rule_<8>\`); run \`/qa-deep-dive ${feature}\` first before designing Test Cases.`,
    });
  }

  const rules = buildBriefRules(working, feature);
  const uncoveredRules = rules.filter((r) => !r.covered).map((r) => r.id).sort(byCodeUnit);
  const { scrubConventions } = createConventionsScrubber(deps, ctx.root);
  const conventions = readConventionsTopics(deps, ctx.root, DESIGN_CONVENTIONS_TOPICS, scrubConventions);
  const rubric = readPriorityRubric(deps, ctx.root, scrubConventions);

  const caseNodes = working.graph.nodes
    .filter(/** @returns {n is CaseNode} */ (n) => n.kind === "case" && n.feature === feature)
    .sort((a, b) => byCodeUnit(a.id, b.id));

  if (summaryOnly) {
    return {
      exit: 0,
      json: {
        mode: "design",
        action: "brief",
        ok: true,
        feature,
        summary_only: true,
        rules_count: rules.length,
        uncovered_rules: uncoveredRules,
        uncovered_rules_count: uncoveredRules.length,
        sibling_cases_count: caseNodes.length,
        by_priority: countByPriority(caseNodes),
        conventions,
        rubric,
      },
    };
  }

  if (limit !== undefined || offsetOpt !== undefined) {
    const offset = offsetOpt ?? 0;
    const pageCaseNodes = limit !== undefined ? caseNodes.slice(offset, offset + limit) : caseNodes.slice(offset);
    const siblingCases = buildSiblingCases(deps, ctx.root, working.graph, pageCaseNodes);
    return {
      exit: 0,
      json: {
        mode: "design",
        action: "brief",
        ok: true,
        feature,
        rules,
        uncovered_rules: uncoveredRules,
        conventions,
        rubric,
        total_sibling_cases: caseNodes.length,
        offset,
        ...(limit !== undefined && { limit }),
        has_more: offset + pageCaseNodes.length < caseNodes.length,
        sibling_cases: siblingCases,
      },
    };
  }

  const siblingCases = buildSiblingCases(deps, ctx.root, working.graph, caseNodes);

  return {
    exit: 0,
    json: {
      mode: "design",
      action: "brief",
      ok: true,
      feature,
      rules,
      uncovered_rules: uncoveredRules,
      conventions,
      rubric,
      sibling_cases: siblingCases,
    },
  };
}

/**
 * Validates and deduplicates an optional `tc_<8>[]` ID list (`modify` or `delete`) from a `design write` payload.
 * @param {unknown} raw
 * @param {"modify" | "delete"} field
 * @returns {{ ok: true, ids: Set<string> } | { ok: false, refusal: DesignRefusal }}
 */
function normalizeCaseIdList(raw, field) {
  /** @type {Set<string>} */
  const ids = new Set();
  if (raw === undefined) return { ok: true, ids };
  if (!Array.isArray(raw)) {
    return {
      ok: false,
      refusal: {
        code: "design_invalid_payload",
        field,
        hint: `\`${field}\` must be an array of \`tc_<8>\` Test Case IDs.`,
      },
    };
  }
  for (const id of raw) {
    if (typeof id !== "string" || !CASE_ID.test(id)) {
      const display = typeof id === "string" ? id : (JSON.stringify(id) ?? String(id));
      return {
        ok: false,
        refusal: {
          code: "design_invalid_payload",
          field,
          hint: `Invalid Test Case ID \`${display}\` in \`${field}\`; expected \`tc_<8>\`.`,
        },
      };
    }
    ids.add(id);
  }
  return { ok: true, ids };
}

/**
 * Maps a `block-patch.mjs` `PatchError` into a `DesignRefusal`.
 * @param {PatchError} error
 * @returns {DesignRefusal}
 */
export function mapDesignPatchError(error) {
  if (error.kind === "conflict") {
    const diag = {
      code: error.code,
      severity: "error",
      path: error.path ?? "",
      line: 1,
      ids: error.id ? [error.id] : (error.ids ?? []),
      related: [],
      hint: error.hint,
    };
    return { code: "design_lint_failed", diagnostics: [diag], hint: error.hint };
  }
  if (error.kind === "render_error") {
    if (error.diagnostics && error.diagnostics.length > 0) {
      const diagnostics = error.diagnostics.map((d) => ({
        ...d,
        hint: resolveDesignWriteHint(/** @type {DesignWriteDiagnostic} */ (d)),
      }));
      return { code: "design_lint_failed", diagnostics, hint: diagnostics[0].hint };
    }
    return {
      code: "design_invalid_payload",
      hint: error.hint,
      ...(error.path !== undefined && { path: error.path }),
    };
  }
  if (error.kind === "not_found") {
    const caseIds = error.ids ?? (error.id ? [error.id] : undefined);
    return {
      code: "case_not_found",
      ...(caseIds !== undefined && { case_ids: caseIds }),
      ...(error.path !== undefined && { path: error.path }),
      hint: error.hint,
    };
  }
  if (error.kind === "layout") {
    const code = PRESERVED_PATCH_LAYOUT_CODES.has(error.code) ? error.code : "design_invalid_payload";
    return {
      code,
      hint: error.hint,
      ...(error.field !== undefined && { field: error.field }),
      ...(error.path !== undefined && { path: error.path }),
      ...(error.paths !== undefined && { paths: error.paths }),
      ...(error.id !== undefined && { case_id: error.id }),
    };
  }
  const caseIds = error.ids ?? (error.id ? [error.id] : undefined);
  return {
    code: "design_invalid_payload",
    hint: error.hint,
    ...(error.field !== undefined && { field: error.field }),
    ...(error.path !== undefined && { path: error.path }),
    ...(error.paths !== undefined && { paths: error.paths }),
    ...(caseIds !== undefined && { case_ids: caseIds }),
  };
}

/**
 * Validates one `.qa/`-relative scenario path (`features/<feature>/<scenario>.md`) for
 * `design write` (`writes`, `deletes`, or `upsert_cases`), enforcing layout, feature slug,
 * cross-platform stem, case-insensitive uniqueness (while allowing repeated exact-case paths
 * across `upsert_cases`), and `.qa/` containment.
 * @param {string} root
 * @param {string} rawPath
 * @param {Map<string, { field: "writes" | "deletes" | "upsert_cases", path: string }>} seenByLower
 * @param {"writes" | "deletes" | "upsert_cases"} field
 * @returns {{ ok: true, path: string, feature: string } | { ok: false, refusal: DesignRefusal }}
 */
function validateScenarioPath(root, rawPath, seenByLower, field) {
  if (!isSafeRelativePath(rawPath)) {
    return {
      ok: false,
      refusal: {
        code: "design_invalid_payload",
        path: rawPath,
        hint: `Unsafe path \`${rawPath}\`.`,
      },
    };
  }
  const relPath = toPosix(rawPath);
  const layout = featurePathRefusal(relPath, { rejectRules: true });
  if (layout) return { ok: false, refusal: layout };
  const kind = fileKind(relPath);
  if (!kind || kind.kind !== "case") {
    return {
      ok: false,
      refusal: {
        code: "design_invalid_payload",
        path: relPath,
        hint: `Path \`${relPath}\` is not allowed in \`design write\`; each entry in \`${field}\` must be a \`.qa/\`-relative scenario file \`features/<feature>/<scenario>.md\`.`,
      },
    };
  }
  if (!isValidFeatureSlug(kind.feature)) {
    return {
      ok: false,
      refusal: {
        code: "feature_unknown",
        feature: kind.feature,
        path: relPath,
        hint: `Unknown or invalid feature slug \`${kind.feature}\`.`,
      },
    };
  }
  const stem = relPath.split("/")[2].slice(0, -".md".length);
  if (stem.includes("..") || stem.endsWith(".") || WINDOWS_RESERVED_STEM_REGEX.test(stem)) {
    return {
      ok: false,
      refusal: {
        code: "design_invalid_payload",
        path: relPath,
        hint: `Scenario filename \`${stem}.md\` is not cross-platform safe.`,
      },
    };
  }
  const lower = relPath.toLowerCase();
  const prev = seenByLower.get(lower);
  if (prev !== undefined) {
    if (field === "upsert_cases" && prev.field === "upsert_cases") {
      if (prev.path !== relPath) {
        return {
          ok: false,
          refusal: {
            code: "path_case_collision",
            path: relPath,
            paths: [prev.path, relPath].sort(byCodeUnit),
            hint: `Mixed casing for scenario path \`${relPath}\` vs \`${prev.path}\` in \`upsert_cases\`.`,
          },
        };
      }
    } else {
      return {
        ok: false,
        refusal: {
          code: "design_invalid_payload",
          path: relPath,
          hint:
            prev.field === field
              ? `Duplicate or overlapping scenario path \`${relPath}\` in \`writes\`/\`deletes\`.`
              : `Path \`${relPath}\` cannot appear in both \`${prev.field}\` and \`${field}\`.`,
        },
      };
    }
  } else {
    seenByLower.set(lower, { field, path: relPath });
  }
  if (!resolvesInside(root, relPath)) {
    return {
      ok: false,
      refusal: {
        code: "write_failed",
        path: relPath,
        hint: `Path \`${relPath}\` traverses a symlink or resolves outside \`.qa/\`.`,
      },
    };
  }
  return { ok: true, path: relPath, feature: kind.feature };
}

/**
 * Normalizes and validates `{ writes?, deletes?, upsert_cases?, modify?, delete?, confirm_delete_active?, expect_hashes? }` for `design write`.
 * @param {string} root
 * @param {unknown} payload
 * @returns {{
 *   ok: true,
 *   writes: DesignWriteEntry[],
 *   deletes: string[],
 *   upsertCases: NormalizedCasePatch[],
 *   writeFeatures: string[],
 *   modifyIds: Set<string>,
 *   deleteIds: Set<string>,
 *   confirmDeleteActive: boolean,
 *   expectHashes: Record<string, string | null> | undefined,
 * } | { ok: false, refusal: DesignRefusal }}
 */
export function normalizeDesignPayload(root, payload) {
  if (!isPlainObject(payload)) {
    return {
      ok: false,
      refusal: {
        code: "design_invalid_payload",
        hint: "`--input` JSON must be `{ writes?, deletes?, upsert_cases?, modify?, delete?, confirm_delete_active?, expect_hashes? }` with at least one operation.",
      },
    };
  }
  for (const key of Object.keys(payload)) {
    if (!DESIGN_WRITE_KEYS.has(key)) {
      return {
        ok: false,
        refusal: {
          code: "design_invalid_payload",
          field: key,
          hint: `Unknown key \`${key}\` in \`design write\` payload; allowed keys are \`writes\`, \`deletes\`, \`upsert_cases\`, \`modify\`, \`delete\`, \`confirm_delete_active\`, \`expect_hashes\`.`,
        },
      };
    }
  }
  if (payload.writes !== undefined && !Array.isArray(payload.writes)) {
    return {
      ok: false,
      refusal: {
        code: "design_invalid_payload",
        field: "writes",
        hint: "`writes` must be an array of `{ path, content }` scenario objects.",
      },
    };
  }
  if (payload.deletes !== undefined && !Array.isArray(payload.deletes)) {
    return {
      ok: false,
      refusal: {
        code: "design_invalid_payload",
        field: "deletes",
        hint: "`deletes` must be an array of `.qa/`-relative scenario paths.",
      },
    };
  }
  if (payload.confirm_delete_active !== undefined && typeof payload.confirm_delete_active !== "boolean") {
    return {
      ok: false,
      refusal: {
        code: "design_invalid_payload",
        field: "confirm_delete_active",
        hint: "`confirm_delete_active` must be a boolean when provided.",
      },
    };
  }

  const expectRes = normalizeExpectHashes(payload.expect_hashes);
  if (!expectRes.ok) {
    return { ok: false, refusal: mapDesignPatchError(expectRes.error) };
  }
  if (expectRes.expectHashes !== undefined) {
    for (const relPath of Object.keys(expectRes.expectHashes)) {
      const layout = featurePathRefusal(relPath);
      if (layout) return { ok: false, refusal: layout };
    }
  }

  const rawWrites = payload.writes ?? [];
  const rawDeletes = payload.deletes ?? [];
  /** @type {Map<string, { field: "writes" | "deletes" | "upsert_cases", path: string }>} */
  const seenByLower = new Map();
  /** @type {Set<string>} */
  const writeFeatures = new Set();
  /** @type {DesignWriteEntry[]} */
  const writes = [];
  /** @type {string[]} */
  const deletes = [];

  for (const entry of rawWrites) {
    if (!isPlainObject(entry) || typeof entry.path !== "string" || typeof entry.content !== "string") {
      return {
        ok: false,
        refusal: {
          code: "design_invalid_payload",
          field: "writes",
          hint: "Each entry in `writes` must have string `path` and `content`.",
        },
      };
    }
    const checked = validateScenarioPath(root, entry.path, seenByLower, "writes");
    if (!checked.ok) return checked;
    writeFeatures.add(checked.feature);
    writes.push({ path: checked.path, content: entry.content });
  }

  for (const rawPath of rawDeletes) {
    if (typeof rawPath !== "string") {
      return {
        ok: false,
        refusal: {
          code: "design_invalid_payload",
          field: "deletes",
          hint: "Each entry in `deletes` must be a string `.qa/`-relative scenario path.",
        },
      };
    }
    const checked = validateScenarioPath(root, rawPath, seenByLower, "deletes");
    if (!checked.ok) return checked;
    deletes.push(checked.path);
  }

  /** @type {NormalizedCasePatch[]} */
  let upsertCases = [];
  if (payload.upsert_cases !== undefined) {
    if (!Array.isArray(payload.upsert_cases)) {
      return {
        ok: false,
        refusal: {
          code: "design_invalid_payload",
          field: "upsert_cases",
          hint: "`upsert_cases` must be an array of case patch objects.",
        },
      };
    }
    for (const entry of payload.upsert_cases) {
      if (isPlainObject(entry) && typeof entry.path === "string") {
        const checked = validateScenarioPath(root, entry.path, seenByLower, "upsert_cases");
        if (!checked.ok) return checked;
        writeFeatures.add(checked.feature);
      }
    }
    const ucRes = normalizeUpsertCases(payload.upsert_cases);
    if (!ucRes.ok) return { ok: false, refusal: mapDesignPatchError(ucRes.error) };
    upsertCases = ucRes.items;
    for (const item of upsertCases) writeFeatures.add(item.feature);
  }

  const modifyRes = normalizeCaseIdList(payload.modify, "modify");
  if (!modifyRes.ok) return modifyRes;
  /** @type {Set<string>} */
  let deleteIds = new Set();
  if (payload.delete !== undefined) {
    const delRes = normalizeDeleteCases(payload.delete);
    if (!delRes.ok) return { ok: false, refusal: mapDesignPatchError(delRes.error) };
    deleteIds = new Set(delRes.ids);
  }

  if (writes.length + deletes.length + upsertCases.length + deleteIds.size === 0) {
    return {
      ok: false,
      refusal: {
        code: "design_invalid_payload",
        hint: "`--input` JSON must include at least one operation in `writes`, `deletes`, `upsert_cases`, or `delete`.",
      },
    };
  }

  const overlap = [...modifyRes.ids].filter((id) => deleteIds.has(id)).sort(byCodeUnit);
  if (overlap.length > 0) {
    return {
      ok: false,
      refusal: {
        code: "design_invalid_payload",
        case_ids: overlap,
        hint: `Test Case ID(s) cannot appear in both \`modify\` and \`delete\`: ${overlap.join(", ")}.`,
      },
    };
  }

  const upsertIdSet = new Set(upsertCases.map((u) => u.id));
  const modifyUpsertOverlap = [...modifyRes.ids].filter((id) => upsertIdSet.has(id)).sort(byCodeUnit);
  if (modifyUpsertOverlap.length > 0) {
    return {
      ok: false,
      refusal: {
        code: "design_invalid_payload",
        case_ids: modifyUpsertOverlap,
        hint: `Test Case ID(s) cannot appear in both \`modify\` and \`upsert_cases\`: ${modifyUpsertOverlap.join(", ")}.`,
      },
    };
  }

  return {
    ok: true,
    writes,
    deletes,
    upsertCases,
    writeFeatures: [...writeFeatures].sort(byCodeUnit),
    modifyIds: modifyRes.ids,
    deleteIds,
    confirmDeleteActive: payload.confirm_delete_active === true,
    expectHashes: expectRes.expectHashes,
  };
}

/**
 * Whether a diagnostic touches any path in `modifiedPaths` (either primary `path` or `related` locations).
 * @param {Diagnostic} d
 * @param {ReadonlySet<string>} modifiedPaths
 * @returns {boolean}
 */
function touchesModified(d, modifiedPaths) {
  if (modifiedPaths.has(d.path)) return true;
  return d.related.some((loc) => modifiedPaths.has(loc.replace(/:\d+$/, "")));
}

/**
 * Maps a `writeQaV2` refusal into `DESIGN_REFUSAL_CODES`.
 * @param {DesignRefusal} refusal
 * @returns {DesignRefusal}
 */
function mapWriteRefusal(refusal) {
  if (DESIGN_REFUSAL_CODES.includes(refusal.code) || PASSTHROUGH_WRITE_CODES.includes(refusal.code)) return refusal;
  return { ...refusal, code: "write_failed" };
}

/**
 * Resolves the user-facing hint for a `design write` diagnostic.
 * @param {DesignWriteDiagnostic} d
 * @returns {string}
 */
function resolveDesignWriteHint(d) {
  return d.hint ?? LINT_CODES[d.code]?.hint ?? DESIGN_WRITE_DIAGNOSTIC_HINTS[d.code] ?? "Fix design lint errors before writing.";
}

/**
 * Collects existing-case preservation (`case_delete_undeclared`, `case_modify_undeclared`) and
 * new/modified prose & section diagnostics (`case_lead_invalid`, `case_sections_missing`) for one
 * staged scenario write.
 * @param {{
 *   path: string,
 *   existingBlocks: ReadonlyMap<string, RawCaseBlock>,
 *   existingRanges: ReadonlyMap<string, { start: number, end: number }>,
 *   nextBlocks: ReadonlyMap<string, RawCaseBlock>,
 *   nextRanges: ReadonlyMap<string, { start: number, end: number }>,
 *   extracted: ReadonlyMap<string, ExtractedCaseProse>,
 *   modifyIds: ReadonlySet<string>,
 *   deleteIds: ReadonlySet<string>,
 * }} input
 * @returns {DesignWriteDiagnostic[]}
 */
function collectWriteCaseDiagnostics({
  path,
  existingBlocks,
  existingRanges,
  nextBlocks,
  nextRanges,
  extracted,
  modifyIds,
  deleteIds,
}) {
  /** @type {DesignWriteDiagnostic[]} */
  const diagnostics = [];

  for (const id of existingBlocks.keys()) {
    if (!nextBlocks.has(id) && !deleteIds.has(id)) {
      diagnostics.push({
        code: "case_delete_undeclared",
        severity: "error",
        path,
        line: (existingRanges.get(id)?.start ?? 0) + 1,
        ids: [id],
        related: [],
      });
    }
  }

  for (const [id, nextBlock] of nextBlocks) {
    const line = (nextRanges.get(id)?.start ?? 0) + 1;
    const existingBlock = existingBlocks.get(id);
    const isUnchangedExisting = existingBlock !== undefined && nextBlock.rawBlock === existingBlock.rawBlock;

    if (existingBlock !== undefined && !isUnchangedExisting && !modifyIds.has(id)) {
      diagnostics.push({
        code: "case_modify_undeclared",
        severity: "error",
        path,
        line,
        ids: [id],
        related: [],
      });
    }

    if (!isUnchangedExisting) {
      const prose = extracted.get(id);
      if (!prose || !CASE_LEAD_RE.test(prose.lead)) {
        diagnostics.push({
          code: "case_lead_invalid",
          severity: "error",
          path,
          line,
          ids: [id],
          related: [],
        });
      }
      const presentKinds = new Set(prose?.sections.map((s) => s.kind) ?? []);
      const missingSections = REQUIRED_CASE_SECTIONS.filter((s) => !presentKinds.has(s.kind)).map((s) => s.label);
      if (missingSections.length > 0) {
        diagnostics.push({
          code: "case_sections_missing",
          severity: "error",
          path,
          line,
          ids: [id],
          related: [],
          missing_sections: missingSections,
          hint: `Test Case \`${id}\` is missing required non-empty section(s): ${missingSections.join(", ")}.`,
        });
      }
    }
  }

  return diagnostics;
}

/**
 * Prose and section diagnostics for the new cases `ids` in one staged scenario file.
 * @param {string} path
 * @param {string} content
 * @param {ReadonlySet<string>} ids
 * @returns {DesignWriteDiagnostic[]}
 */
export function collectNewCaseDiagnostics(path, content, ids) {
  return collectWriteCaseDiagnostics({
    path,
    existingBlocks: new Map(),
    existingRanges: new Map(),
    nextBlocks: new Map([...extractRawCaseBlocks(path, content)].filter(([id]) => ids.has(id))),
    nextRanges: findCaseBlockRanges(normalizeText(content)),
    extracted: extractCaseProseMap(path, content),
    modifyIds: new Set(),
    deleteIds: new Set(),
  });
}

/**
 * The errors that block a staged write, each with its hint: graph lint and Automation-key checks on
 * the graph as it would become, cases without a `priority` (one that never had one may stay so),
 * and the caller's `extra` diagnostics, kept to what `touchedPaths` hold or are named by.
 * @param {{
 *   nextFragments: readonly Fragment[],
 *   untouchedFragments: readonly Fragment[],
 *   project: Project,
 *   existingCases: ReadonlyMap<string, CaseNode>,
 *   touchedPaths: ReadonlySet<string>,
 *   extra: readonly DesignWriteDiagnostic[],
 * }} input
 * @returns {Array<DesignWriteDiagnostic & { hint: string }>}
 */
export function blockingWriteDiagnostics({ nextFragments, untouchedFragments, project, existingCases, touchedPaths, extra }) {
  /** @type {Diagnostic[]} */
  const priorityErrors = [];
  for (const fragment of nextFragments) {
    for (const node of fragment.nodes) {
      if (node.kind !== "case" || node.priority !== null) continue;
      if (fragment.diagnostics.some((d) => d.code === "case_priority_invalid" && d.ids.includes(node.id))) {
        continue;
      }
      const existing = existingCases.get(node.id);
      if (!existing || existing.priority !== null) {
        priorityErrors.push({
          code: "case_priority_missing",
          severity: "error",
          path: node.path,
          line: node.line,
          ids: [node.id],
          related: [],
        });
      }
    }
  }

  const nextGraph = buildGraph([...untouchedFragments, ...nextFragments]);
  /** @type {DesignWriteDiagnostic[]} */
  const allDiagnostics = [
    ...lintGraph(nextGraph, project),
    ...checkAutomationKeys(nextFragments.flatMap((f) => f.nodes), project),
    ...priorityErrors,
    ...extra,
  ];
  const hasStagedAutomates = nextFragments.some((f) =>
    f.nodes.some((n) => n.kind === "case" && n.automates.length > 0),
  );

  /** @type {Set<string>} */
  const seenDiag = new Set();
  return allDiagnostics
    .filter((d) => {
      if (d.severity !== "error") return false;
      if (d.code === "automation_key_pattern_invalid") return hasStagedAutomates;
      return touchesModified(d, touchedPaths);
    })
    .sort(byDiagnostic)
    .filter((d) => {
      const key = JSON.stringify([d.code, d.path, d.line, d.ids, d.related]);
      return seenDiag.has(key) ? false : (seenDiag.add(key), true);
    })
    .map((d) => ({ ...d, hint: resolveDesignWriteHint(d) }));
}

/**
 * Formats a descriptive hint for `case_delete_active`.
 * @param {string} caseId
 * @param {readonly string[]} automates
 * @param {readonly string[]} plans
 * @returns {string}
 */
function buildActiveDeleteHint(caseId, automates, plans) {
  const parts = [];
  if (automates.length > 0) parts.push(`active \`automates:\` binding(s) (${automates.join(", ")})`);
  if (plans.length > 0) parts.push(`open release plan reference(s) (${plans.join(", ")})`);
  return `Test Case \`${caseId}\` has ${parts.join(" and ")}; pass \`confirm_delete_active: true\` or \`--confirm-delete-active\` to delete it.`;
}

/**
 * Loads all valid open `.qa/plans/<release-id>.md` manifests for active-deletion guarding,
 * ignoring missing directories, unreadable files, and malformed or archived plans.
 * @param {string} root
 * @param {DesignFsDeps} fs
 * @returns {OpenPlanDoc[]}
 */
function loadOpenPlansSafe(root, fs) {
  /** @type {Array<{ name: string, isFile(): boolean, isSymbolicLink?(): boolean }>} */
  let entries = [];
  try {
    entries = fs.readdir(join(root, "plans"), { withFileTypes: true });
  } catch {
    return [];
  }
  /** @type {OpenPlanDoc[]} */
  const openPlans = [];
  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink?.() === true) continue;
    if (!isOpenPlanPath(`plans/${entry.name}`)) continue;
    /** @type {string} */
    let text;
    try {
      text = fs.readFile(join(root, "plans", entry.name), "utf8");
    } catch {
      continue;
    }
    const parsed = parsePlan(text, { expectedStatus: "open" });
    if (!parsed.ok || parsed.doc.status !== "open") continue;
    openPlans.push(parsed.doc);
  }
  return openPlans.sort((a, b) => byCodeUnit(a.release_id, b.release_id));
}

/**
 * Builds `case_delete_active` diagnostics for net-deleted Test Cases that still have active
 * `automates:` bindings or references from open release plans. Implicit `baseline` `P0` selection
 * is intentionally excluded so routine cleanup is not blocked by baseline-only releases.
 * @param {{
 *   root: string,
 *   fs: DesignFsDeps,
 *   graph: Graph,
 *   existingCases: ReadonlyMap<string, CaseNode>,
 *   touchedExistingFiles: ReadonlyArray<{ path: string, content: string, existingBlocks: ReadonlyMap<string, RawCaseBlock>, existingRanges: ReadonlyMap<string, { start: number, end: number }> }>,
 *   stagedCaseIds: ReadonlySet<string>,
 * }} input
 * @returns {DesignWriteDiagnostic[]}
 */
function collectActiveDeleteDiagnostics({
  root,
  fs,
  graph,
  existingCases,
  touchedExistingFiles,
  stagedCaseIds,
}) {
  /** @type {Array<{ id: string, path: string, line: number, feature: string, automates: string[], ruleIds: Set<string> }>} */
  const netDeletedCases = [];

  for (const file of touchedExistingFiles) {
    /** @type {Map<string, CaseNode> | null} */
    let parsedFileCases = null;
    const feature = fileKind(file.path)?.feature ?? "";
    for (const id of file.existingBlocks.keys()) {
      if (stagedCaseIds.has(id)) continue;
      let node = existingCases.get(id);
      if (!node || node.path !== file.path) {
        if (parsedFileCases === null) {
          parsedFileCases = new Map(
            parseFile(file.path, file.content).nodes
              .filter(/** @returns {n is CaseNode} */ (n) => n.kind === "case")
              .map((n) => [n.id, n]),
          );
        }
        node = parsedFileCases.get(id);
      }
      const automates = [...(node?.automates ?? [])].sort(byCodeUnit);
      const { ruleIds } = collectCaseNeighborhood(graph, id);
      netDeletedCases.push({
        id,
        path: file.path,
        line: (file.existingRanges.get(id)?.start ?? 0) + 1,
        feature: node?.feature ?? feature,
        automates,
        ruleIds,
      });
    }
  }

  if (netDeletedCases.length === 0) return [];

  const openPlans = loadOpenPlansSafe(root, fs);
  /** @type {Map<string, AuditDoc | null>} */
  const auditCache = new Map();
  /** @param {string} taskId */
  const loadAuditSafe = (taskId) => {
    if (auditCache.has(taskId)) return auditCache.get(taskId) ?? null;
    if (!isAuditPath(`audits/${taskId}.md`)) {
      auditCache.set(taskId, null);
      return null;
    }
    /** @type {string} */
    let text;
    try {
      text = fs.readFile(join(root, "audits", `${taskId}.md`), "utf8");
    } catch {
      auditCache.set(taskId, null);
      return null;
    }
    const parsed = parseAudit(text);
    const doc = parsed.ok ? parsed.doc : null;
    auditCache.set(taskId, doc);
    return doc;
  };

  /** @type {Map<string, Set<string>>} */
  const plansByCaseKey = new Map();
  const caseKey = (/** @type {{ path: string, id: string }} */ item) => `${item.path}\u0000${item.id}`;

  for (const plan of openPlans) {
    /** @type {Set<string>} */
    const referencedCaseIds = new Set(plan.include_cases);
    /** @type {Set<string>} */
    const includedFeatures = new Set(plan.include_features);
    /** @type {Array<{ rulesTouched: Set<string>, scopedRuleFeatures: Set<string>, featuresTouched: Set<string> }>} */
    const auditScopes = [];

    for (const taskId of plan.tasks) {
      const audit = loadAuditSafe(taskId);
      if (!audit) continue;
      const impact = resolveImpactTargets(graph, audit, {
        tiers: ["direct_change", "cross_feature_regression"],
      });
      for (const hit of impact.hits) referencedCaseIds.add(hit.tcId);

      const rulesTouched = new Set(audit.rules_touched);
      /** @type {Set<string>} */
      const scopedRuleFeatures = new Set();
      for (const ruleId of rulesTouched) {
        const ruleNode = lookup(graph, ruleId);
        if (ruleNode?.kind === "rule") scopedRuleFeatures.add(ruleNode.feature);
      }
      auditScopes.push({
        rulesTouched,
        scopedRuleFeatures,
        featuresTouched: new Set(audit.features_touched),
      });
    }

    for (const deleted of netDeletedCases) {
      let referenced = referencedCaseIds.has(deleted.id) || includedFeatures.has(deleted.feature);
      if (!referenced) {
        for (const scope of auditScopes) {
          for (const ruleId of deleted.ruleIds) {
            if (scope.rulesTouched.has(ruleId)) {
              referenced = true;
              break;
            }
          }
          if (referenced) break;
          if (!scope.scopedRuleFeatures.has(deleted.feature) && scope.featuresTouched.has(deleted.feature)) {
            referenced = true;
            break;
          }
        }
      }
      if (referenced) {
        const key = caseKey(deleted);
        let set = plansByCaseKey.get(key);
        if (!set) {
          set = new Set();
          plansByCaseKey.set(key, set);
        }
        set.add(plan.release_id);
      }
    }
  }

  /** @type {DesignWriteDiagnostic[]} */
  const diagnostics = [];
  for (const deleted of netDeletedCases) {
    const plans = [...(plansByCaseKey.get(caseKey(deleted)) ?? [])].sort(byCodeUnit);
    if (deleted.automates.length === 0 && plans.length === 0) continue;
    diagnostics.push({
      code: "case_delete_active",
      severity: "error",
      path: deleted.path,
      line: deleted.line,
      ids: [deleted.id],
      related: [],
      automates: deleted.automates,
      plans,
      hint: buildActiveDeleteHint(deleted.id, deleted.automates, plans),
    });
  }
  return diagnostics;
}

/**
 * Executes `qa.mjs design write --input <file> [--confirm-delete-active]`.
 * @param {DesignDeps} deps
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runWrite(deps, ctx) {
  const inputOption = ctx.options.input;
  if (typeof inputOption !== "string" || inputOption.trim() === "") {
    throw usageError("`--input <file>` is required and must be a non-empty file path.", {
      mode: "design",
      action: "write",
    });
  }

  /** @type {unknown} */
  let payload;
  try {
    payload = JSON.parse(ctx.readInput());
  } catch (error) {
    if (isUsageError(error)) throw error;
    return refuse({
      code: "design_invalid_payload",
      hint: "`--input` file must contain valid JSON `{ writes?: [{ path, content }], deletes?: [path] }`.",
    });
  }

  const normalized = normalizeDesignPayload(ctx.root, payload);
  if (!normalized.ok) return refuse(normalized.refusal);

  const working = deps.loadWorkingGraph(ctx.root, deps.fs);
  if ("refusal" in working) return refuse(working.refusal);

  const writeVer = requireWriteSchemaVersion(working.project);
  if (!writeVer.ok) return refuse(writeVer.refusal);

  // Delete-only features intentionally skip `featureStatusRefusal`/`zero_rules` so orphaned
  // scenario files in features lacking `rules.md` can still be deleted via CLI.
  for (const feature of normalized.writeFeatures) {
    const statusRefusal = featureStatusRefusal(working, feature);
    if (statusRefusal) return refuse(statusRefusal);
    const hasRules = working.graph.nodes.some((n) => n.kind === "rule" && n.feature === feature);
    if (!hasRules) {
      return refuse({
        code: "zero_rules",
        feature,
        hint: `Feature \`${feature}\` has zero Rules (\`rule_<8>\`); run \`/qa-deep-dive ${feature}\` first before writing Test Cases.`,
      });
    }
  }

  const scan = scanWorkingFeatureFiles(ctx.root, deps.fs);
  if (!scan.ok) return refuse(scan.refusal);
  const onDiskFiles = new Set(scan.files);

  // When `writes` is non-empty, unknown `delete` IDs must fall through to `unusedDeleteIds`
  // (`design_invalid_payload`, `field: "delete"`) to preserve backwards compatibility.
  const patchDeleteIds =
    normalized.writes.length > 0
      ? [...normalized.deleteIds].filter((id) => lookup(working.graph, id)?.kind === "case")
      : [...normalized.deleteIds];

  /** @type {Extract<CompileCasePatchesResult, { ok: true }> | null} */
  let compiled = null;
  if (normalized.upsertCases.length > 0 || patchDeleteIds.length > 0) {
    /** @type {CompileCasePatchesResult} */
    let compiledRes;
    try {
      compiledRes = compileCasePatches({
        upsertCases: normalized.upsertCases,
        deleteIds: patchDeleteIds,
        graph: working.graph,
        readText: makeReadQaText(ctx.root, deps.fs),
        wholeFileWritePaths: normalized.writes.map((w) => w.path),
        wholeFileDeletePaths: normalized.deletes,
      });
    } catch (error) {
      if (error instanceof Error && "code" in error) {
        return refuse({
          code: "write_failed",
          hint: `Could not read existing scenario file while compiling patch operations: ${error.message}`,
        });
      }
      throw error;
    }
    if (!compiledRes.ok) return refuse(mapDesignPatchError(compiledRes.error));
    compiled = compiledRes;
  }

  const stagedWrites = [
    ...normalized.writes.map((w) => ({ entry: w, isWholeFile: true })),
    ...(compiled?.writes ?? []).map((w) => ({ entry: w, isWholeFile: false })),
  ];
  const allWrites = stagedWrites.map((s) => s.entry);

  /** @type {Fragment[]} */
  const nextFragments = [];
  /** @type {Set<string>} */
  const caseIds = new Set();
  /** @type {DesignWriteDiagnostic[]} */
  const writeCaseDiagnostics = [];
  /** @type {Array<{ path: string, content: string, existingBlocks: ReadonlyMap<string, RawCaseBlock>, existingRanges: ReadonlyMap<string, { start: number, end: number }> }>} */
  const touchedExistingFiles = [];
  /** @type {Set<string>} */
  const droppedExistingIds = new Set();
  /** @type {Set<string>} */
  const wholeFileModifiedExistingIds = new Set();

  for (const { entry: w, isWholeFile } of stagedWrites) {
    const fragment = parseFile(w.path, w.content);
    const extracted = extractCaseProseMap(w.path, w.content);
    if (fragment.diagnostics.length === 0 && extracted.size === 0) {
      return refuse({
        code: "design_invalid_payload",
        path: w.path,
        hint: `Scenario file \`${w.path}\` must contain at least one \`### tc_<8>\` Test Case block.`,
      });
    }

    /** @type {Map<string, RawCaseBlock>} */
    let existingBlocks = new Map();
    /** @type {Map<string, { start: number, end: number }>} */
    let existingRanges = new Map();
    if (onDiskFiles.has(w.path)) {
      /** @type {string} */
      let existingContent;
      try {
        existingContent = deps.fs.readFile(join(ctx.root, ...w.path.split("/")), "utf8");
      } catch {
        return refuse({
          code: "write_failed",
          path: w.path,
          hint: `Could not read existing scenario file \`${w.path}\`.`,
        });
      }
      existingBlocks = extractRawCaseBlocks(w.path, existingContent);
      existingRanges = findCaseBlockRanges(normalizeText(existingContent));
      touchedExistingFiles.push({ path: w.path, content: existingContent, existingBlocks, existingRanges });
    }

    const nextBlocks = extractRawCaseBlocks(w.path, w.content);
    const nextRanges = findCaseBlockRanges(normalizeText(w.content));
    for (const [id, existingBlock] of existingBlocks) {
      const nextBlock = nextBlocks.get(id);
      if (!nextBlock) droppedExistingIds.add(id);
      else if (nextBlock.rawBlock !== existingBlock.rawBlock && isWholeFile) {
        wholeFileModifiedExistingIds.add(id);
      }
    }
    const upsertedIdsForFile = compiled?.upsertedIdsByPath.get(w.path) ?? [];
    const effectiveModifyIds = isWholeFile
      ? normalized.modifyIds
      : new Set([...normalized.modifyIds, ...upsertedIdsForFile]);

    writeCaseDiagnostics.push(
      ...collectWriteCaseDiagnostics({
        path: w.path,
        existingBlocks,
        existingRanges,
        nextBlocks,
        nextRanges,
        extracted,
        modifyIds: effectiveModifyIds,
        deleteIds: normalized.deleteIds,
      }),
    );

    nextFragments.push(fragment);
    for (const id of extracted.keys()) caseIds.add(id);
  }

  const unusedDeleteIds = [...normalized.deleteIds].filter((id) => !droppedExistingIds.has(id)).sort(byCodeUnit);
  if (unusedDeleteIds.length > 0) {
    return refuse({
      code: "design_invalid_payload",
      field: "delete",
      case_ids: unusedDeleteIds,
      hint: `Declared \`delete\` ID(s) did not remove any existing Test Case from \`writes\`: ${unusedDeleteIds.join(", ")}.`,
    });
  }
  const unusedModifyIds = [...normalized.modifyIds].filter((id) => !wholeFileModifiedExistingIds.has(id)).sort(byCodeUnit);
  if (unusedModifyIds.length > 0) {
    return refuse({
      code: "design_invalid_payload",
      field: "modify",
      case_ids: unusedModifyIds,
      hint: `Declared \`modify\` ID(s) did not alter any existing Test Case in \`writes\`: ${unusedModifyIds.join(", ")}.`,
    });
  }

  for (const relPath of normalized.deletes) {
    if (!onDiskFiles.has(relPath)) {
      return refuse({
        code: "design_invalid_payload",
        path: relPath,
        hint: `Scenario file \`${relPath}\` does not exist.`,
      });
    }
    /** @type {string} */
    let existingContent;
    try {
      existingContent = deps.fs.readFile(join(ctx.root, ...relPath.split("/")), "utf8");
    } catch {
      return refuse({
        code: "write_failed",
        path: relPath,
        hint: `Could not read existing scenario file \`${relPath}\`.`,
      });
    }
    touchedExistingFiles.push({
      path: relPath,
      content: existingContent,
      existingBlocks: extractRawCaseBlocks(relPath, existingContent),
      existingRanges: findCaseBlockRanges(normalizeText(existingContent)),
    });
  }

  const existingCases = new Map(
    working.graph.nodes
      .filter(/** @returns {n is CaseNode} */ (n) => n.kind === "case")
      .map((n) => [n.id, n]),
  );
  /** @type {Set<string>} */
  const stagedCaseIds = new Set();
  for (const fragment of nextFragments) {
    for (const node of fragment.nodes) {
      if (node.kind === "case") stagedCaseIds.add(node.id);
    }
  }
  const confirmDeleteActive = Boolean(
    normalized.confirmDeleteActive || ctx.options["confirm-delete-active"] === true,
  );
  const activeDeleteDiagnostics = confirmDeleteActive
    ? []
    : collectActiveDeleteDiagnostics({
        root: ctx.root,
        fs: deps.fs,
        graph: working.graph,
        existingCases,
        touchedExistingFiles,
        stagedCaseIds,
      });

  const touchedPaths = new Set([...allWrites.map((w) => w.path), ...normalized.deletes]);
  const untouched = collectUntouchedFragments(ctx.root, deps.fs, touchedPaths);
  if (!untouched.ok) return refuse(untouched.refusal);
  const blocking = blockingWriteDiagnostics({
    nextFragments,
    untouchedFragments: untouched.fragments,
    project: working.project,
    existingCases,
    touchedPaths,
    extra: [...writeCaseDiagnostics, ...activeDeleteDiagnostics],
  });
  if (blocking.length > 0) {
    return refuse({ code: "design_lint_failed", diagnostics: blocking, hint: blocking[0].hint });
  }

  const writeRes = deps.fs.writeQa({
    root: ctx.root,
    writes: allWrites,
    deletes: normalized.deletes,
    ...(normalized.expectHashes !== undefined && { expect_hashes: normalized.expectHashes }),
  });
  if (!writeRes.ok) return refuse(mapWriteRefusal(writeRes.refusal));

  return {
    exit: 0,
    json: {
      mode: "design",
      action: "write",
      ok: true,
      written: writeRes.written,
      ...(writeRes.deleted.length > 0 && { deleted: writeRes.deleted }),
      case_ids: [...caseIds].sort(byCodeUnit),
    },
  };
}

/**
 * Executes `qa.mjs design classify-brief [<feature>] [--all] [--summary-only] [--limit <n>] [--offset <m>]`.
 * @param {DesignDeps} deps
 * @param {readonly string[]} args
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runClassifyBrief(deps, args, ctx) {
  const feature = args.length > 0 ? args[0].trim() : null;
  if (feature !== null && !isValidFeatureSlug(feature)) {
    return refuse({
      code: "feature_unknown",
      feature,
      hint: `Unknown or invalid feature slug \`${feature}\`.`,
    });
  }

  const all = ctx.options.all === true;
  const summaryOnly = ctx.options["summary-only"] === true;
  const limit = parsePositiveIntOption(ctx.options.limit, {
    mode: "design",
    action: "classify-brief",
    option: "limit",
    defaultValue: DEFAULT_CLASSIFY_LIMIT,
    max: MAX_CLASSIFY_LIMIT,
  });
  const offset = parseNonNegativeIntOption(ctx.options.offset, {
    mode: "design",
    action: "classify-brief",
    option: "offset",
    defaultValue: 0,
  });

  const working = deps.loadWorkingGraph(ctx.root, deps.fs);
  if ("refusal" in working) return refuse(working.refusal);

  if (feature !== null) {
    const statusRefusal = featureStatusRefusal(working, feature);
    if (statusRefusal) return refuse(statusRefusal);
    const hasRules = working.graph.nodes.some((n) => n.kind === "rule" && n.feature === feature);
    if (!hasRules) {
      return refuse({
        code: "zero_rules",
        feature,
        hint: `Feature \`${feature}\` has zero Rules (\`rule_<8>\`); run \`/qa-deep-dive ${feature}\` first before designing Test Cases.`,
      });
    }
  }

  const scopedCases = working.graph.nodes
    .filter(/** @returns {n is CaseNode} */ (n) => {
      if (n.kind !== "case") return false;
      if (feature !== null) return n.feature === feature;
      return classifyFeatureStatus(working.graph, n.feature) === "exists";
    })
    .sort((a, b) => byCodeUnit(a.feature, b.feature) || byCodeUnit(a.id, b.id));

  const byPriority = countByPriority(scopedCases);
  const { scrubConventions } = createConventionsScrubber(deps, ctx.root);
  const conventions = readConventionsTopics(deps, ctx.root, DESIGN_CONVENTIONS_TOPICS, scrubConventions);
  const rubric = readPriorityRubric(deps, ctx.root, scrubConventions);

  if (summaryOnly) {
    /** @type {Map<string, { feature: string, total: number, unclassified: number }>} */
    const byFeatureMap = new Map();
    for (const c of scopedCases) {
      let row = byFeatureMap.get(c.feature);
      if (!row) {
        row = { feature: c.feature, total: 0, unclassified: 0 };
        byFeatureMap.set(c.feature, row);
      }
      row.total++;
      if (c.priority === null) row.unclassified++;
    }
    const byFeature = [...byFeatureMap.values()].sort((a, b) => byCodeUnit(a.feature, b.feature));
    return {
      exit: 0,
      json: {
        mode: "design",
        action: "classify-brief",
        ok: true,
        scope: feature,
        all,
        rubric,
        conventions,
        by_priority: byPriority,
        by_feature: byFeature,
      },
    };
  }

  const matched = all ? scopedCases : scopedCases.filter((c) => c.priority === null);
  const totalMatched = matched.length;
  const pageCases = matched.slice(offset, offset + limit);
  const hasMore = offset + pageCases.length < totalMatched;

  /** @type {Map<string, ExtractedCaseProse>} */
  const proseByCaseId = new Map();
  for (const relPath of new Set(pageCases.map((c) => c.path))) {
    try {
      const content = deps.fs.readFile(join(ctx.root, ...relPath.split("/")), "utf8");
      for (const [id, parsedCase] of extractCaseProseMap(relPath, content)) {
        proseByCaseId.set(id, parsedCase);
      }
    } catch {
      // Unreadable scenario files leave lead_summary empty; `loadWorkingGraph` reports unreadables.
    }
  }

  /** @type {Set<string>} */
  const referencedRuleIds = new Set();
  const cases = pageCases.map((c) => {
    const verifies = outbound(working.graph, c.id, "verifies").map((e) => e.to).sort(byCodeUnit);
    for (const ruleId of verifies) referencedRuleIds.add(ruleId);
    return {
      id: c.id,
      feature: c.feature,
      path: c.path,
      line: c.line,
      title: c.title,
      current_priority: c.priority,
      verifies,
      automates: [...c.automates].sort(byCodeUnit),
      lead_summary: proseByCaseId.get(c.id)?.summary ?? "",
    };
  });

  /** @type {Record<string, { feature: string, title: string, statement: string }>} */
  const rulesById = {};
  for (const ruleId of [...referencedRuleIds].sort(byCodeUnit)) {
    const node = lookup(working.graph, ruleId);
    if (node?.kind === "rule") {
      rulesById[ruleId] = {
        feature: node.feature,
        title: node.title,
        statement: node.statement,
      };
    }
  }

  return {
    exit: 0,
    json: {
      mode: "design",
      action: "classify-brief",
      ok: true,
      scope: feature,
      all,
      limit,
      offset,
      total_matched: totalMatched,
      has_more: hasMore,
      rubric,
      conventions,
      by_priority: byPriority,
      rules_by_id: rulesById,
      cases,
    },
  };
}

/**
 * Validates and normalizes the JSON payload for `design classify-write --input <file>`.
 * @param {unknown} payload
 * @returns {{ ok: true, overwrite: boolean, updates: Array<{ id: string, priority: CasePriority }> } | { ok: false, refusal: DesignRefusal }}
 */
function normalizeClassifyPayload(payload) {
  if (!isPlainObject(payload)) {
    return {
      ok: false,
      refusal: {
        code: "design_invalid_payload",
        hint: "`--input` JSON must be `{ overwrite?: boolean, updates: [{ id, priority }] }`.",
      },
    };
  }
  const unknownTop = Object.keys(payload).filter((k) => k !== "overwrite" && k !== "updates");
  if (unknownTop.length > 0) {
    return {
      ok: false,
      refusal: {
        code: "design_invalid_payload",
        fields: unknownTop,
        hint: `Unexpected top-level key(s) in \`classify-write\` payload: ${unknownTop.join(", ")}.`,
      },
    };
  }
  if (payload.overwrite !== undefined && typeof payload.overwrite !== "boolean") {
    return {
      ok: false,
      refusal: {
        code: "design_invalid_payload",
        field: "overwrite",
        hint: "`overwrite` must be a boolean when provided.",
      },
    };
  }
  if (!Array.isArray(payload.updates) || payload.updates.length === 0) {
    return {
      ok: false,
      refusal: {
        code: "design_invalid_payload",
        field: "updates",
        hint: "`updates` must be a non-empty array of `{ id, priority }` objects.",
      },
    };
  }

  /** @type {Set<string>} */
  const seenIds = new Set();
  /** @type {Array<{ id: string, priority: CasePriority }>} */
  const updates = [];

  for (let i = 0; i < payload.updates.length; i++) {
    const entry = payload.updates[i];
    if (!isPlainObject(entry)) {
      return {
        ok: false,
        refusal: {
          code: "design_invalid_payload",
          field: `updates[${i}]`,
          hint: `\`updates[${i}]\` must be an object \`{ id, priority }\`.`,
        },
      };
    }
    const unknownItem = Object.keys(entry).filter((k) => k !== "id" && k !== "priority");
    if (unknownItem.length > 0) {
      return {
        ok: false,
        refusal: {
          code: "design_invalid_payload",
          field: `updates[${i}]`,
          hint: `Unexpected key(s) in \`updates[${i}]\`: ${unknownItem.join(", ")}.`,
        },
      };
    }
    if (typeof entry.id !== "string" || !CASE_ID.test(entry.id)) {
      return {
        ok: false,
        refusal: {
          code: "design_invalid_payload",
          field: `updates[${i}].id`,
          hint: `Invalid Test Case ID \`${String(entry.id)}\`; expected \`tc_<8>\`.`,
        },
      };
    }
    if (seenIds.has(entry.id)) {
      return {
        ok: false,
        refusal: {
          code: "design_invalid_payload",
          case_id: entry.id,
          hint: `Duplicate Test Case ID \`${entry.id}\` in \`updates\`.`,
        },
      };
    }
    seenIds.add(entry.id);
    if (
      typeof entry.priority !== "string" ||
      !CASE_PRIORITY_VALUES.includes(/** @type {CasePriority} */ (entry.priority))
    ) {
      return {
        ok: false,
        refusal: {
          code: "design_invalid_payload",
          field: `updates[${i}].priority`,
          case_id: entry.id,
          hint: `Invalid priority \`${String(entry.priority)}\` for \`${entry.id}\`; expected P0, P1, P2, or P3.`,
        },
      };
    }
    updates.push({
      id: entry.id,
      priority: /** @type {CasePriority} */ (entry.priority),
    });
  }

  return { ok: true, overwrite: payload.overwrite === true, updates };
}

/**
 * Finds line index ranges `[start, end)` for every valid `### tc_<8>` block in normalized scenario
 * lines via `scanBlocks`.
 * @param {string} normalized
 * @returns {Map<string, { start: number, end: number }>}
 */
function findCaseBlockRanges(normalized) {
  const { blocks } = scanBlocks(normalized, { alreadyNormalized: true });
  /** @type {Map<string, { start: number, end: number }>} */
  const ranges = new Map();
  for (const block of blocks) {
    if (block.kind !== "case" || !block.isValidId || ranges.has(block.id)) continue;
    ranges.set(block.id, { start: block.start, end: block.end });
  }
  return ranges;
}

/**
 * Executes `qa.mjs design classify-write --input <file>`.
 * @param {DesignDeps} deps
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runClassifyWrite(deps, ctx) {
  const inputOption = ctx.options.input;
  if (typeof inputOption !== "string" || inputOption.trim() === "") {
    throw usageError("`--input <file>` is required and must be a non-empty file path.", {
      mode: "design",
      action: "classify-write",
    });
  }

  /** @type {unknown} */
  let payload;
  try {
    payload = JSON.parse(ctx.readInput());
  } catch (error) {
    if (isUsageError(error)) throw error;
    return refuse({
      code: "design_invalid_payload",
      hint: "`--input` file must contain valid JSON `{ overwrite?: boolean, updates: [{ id, priority }] }`.",
    });
  }

  const normalized = normalizeClassifyPayload(payload);
  if (!normalized.ok) return refuse(normalized.refusal);

  const working = deps.loadWorkingGraph(ctx.root, deps.fs);
  if ("refusal" in working) return refuse(working.refusal);

  const writeVer = requireWriteSchemaVersion(working.project);
  if (!writeVer.ok) return refuse(writeVer.refusal);

  /** @type {string[]} */
  const missingIds = [];
  /** @type {string[]} */
  const classifiedIds = [];
  /** @type {Map<string, Array<{ id: string, priority: CasePriority }>>} */
  const updatesByPath = new Map();

  for (const update of normalized.updates) {
    const node = lookup(working.graph, update.id);
    if (!node || node.kind !== "case") {
      missingIds.push(update.id);
      continue;
    }
    if (node.priority !== null && !normalized.overwrite) {
      classifiedIds.push(update.id);
    }
    const list = updatesByPath.get(node.path) ?? [];
    list.push(update);
    updatesByPath.set(node.path, list);
  }

  if (missingIds.length > 0) {
    const sorted = [...missingIds].sort(byCodeUnit);
    return refuse({
      code: "case_not_found",
      case_ids: sorted,
      hint: `Test Case ID(s) not found in the working graph: ${sorted.join(", ")}.`,
    });
  }

  if (classifiedIds.length > 0) {
    const sorted = [...classifiedIds].sort(byCodeUnit);
    return refuse({
      code: "design_invalid_payload",
      case_ids: sorted,
      hint: `Test Case(s) ${sorted.join(", ")} already have a \`priority\`. Confirm via HITL review and pass \`"overwrite": true\` in the payload to update them.`,
    });
  }

  /** @type {DesignWriteEntry[]} */
  const writes = [];
  /** @type {Fragment[]} */
  const nextFragments = [];
  /** @type {string[]} */
  const updatedIds = [];

  for (const relPath of [...updatesByPath.keys()].sort(byCodeUnit)) {
    const absPath = join(ctx.root, ...relPath.split("/"));
    /** @type {string} */
    let rawContent;
    try {
      rawContent = deps.fs.readFile(absPath, "utf8");
    } catch {
      return refuse({
        code: "write_failed",
        path: relPath,
        hint: `Could not read scenario file \`${relPath}\`.`,
      });
    }

    const hasBom = rawContent.startsWith("\uFEFF");
    const eol = rawContent.includes("\r\n") ? "\r\n" : "\n";
    const normalizedText = normalizeText(rawContent);
    const scanned = scanBlocks(normalizedText, { alreadyNormalized: true });
    const lines = [...scanned.lines];
    /** @type {Map<string, ScannedBlock>} */
    const blockById = new Map();
    for (const block of scanned.blocks) {
      if (block.kind === "case" && block.isValidId && !blockById.has(block.id)) {
        blockById.set(block.id, block);
      }
    }
    const fileUpdates = /** @type {Array<{ id: string, priority: CasePriority }>} */ (updatesByPath.get(relPath));

    /** @type {Array<{ id: string, priority: CasePriority, block: ScannedBlock }>} */
    const resolved = [];
    for (const u of fileUpdates) {
      const block = blockById.get(u.id);
      if (!block) {
        return refuse({
          code: "case_not_found",
          case_ids: [u.id],
          path: relPath,
          hint: `Could not locate \`### ${u.id}\` block in \`${relPath}\`.`,
        });
      }
      resolved.push({ ...u, block });
    }
    resolved.sort((a, b) => b.block.start - a.block.start);

    for (const item of resolved) {
      const strippedBlock = rewriteBlockYamlKeys(item.block.rawBlock, { priority: null });
      const afterBlock =
        strippedBlock === null ? null : rewriteBlockYamlKeys(strippedBlock, { priority: item.priority });
      if (afterBlock === null) {
        return refuse({
          code: "design_invalid_payload",
          case_id: item.id,
          path: relPath,
          hint: `Test Case \`${item.id}\` in \`${relPath}\` is missing a closed leading \`yaml\` metadata fence.`,
        });
      }
      const replacementLines = (afterBlock + item.block.trailingNewlines).split("\n");
      lines.splice(item.block.start, item.block.end - item.block.start, ...replacementLines);
      updatedIds.push(item.id);
    }

    const nextNormalized = lines.join("\n");
    const withEol = eol === "\r\n" ? nextNormalized.replace(/\n/g, "\r\n") : nextNormalized;
    const nextContent = hasBom ? `\uFEFF${withEol}` : withEol;
    writes.push({ path: relPath, content: nextContent });
    nextFragments.push(parseFile(relPath, nextContent));
  }

  const modifiedPaths = new Set(writes.map((w) => w.path));
  const lintRes = lintModifiedFeatures(deps.fs, ctx.root, working, modifiedPaths, nextFragments);
  if (!lintRes.ok) return refuse(lintRes.refusal);
  if (lintRes.blocking.length > 0) {
    return refuse({
      code: "design_lint_failed",
      diagnostics: lintRes.blocking.map((d) => ({
        ...d,
        hint: LINT_CODES[d.code]?.hint ?? "Fix design lint errors before writing.",
      })),
      hint: LINT_CODES[lintRes.blocking[0].code]?.hint ?? "Fix design lint errors before writing.",
    });
  }

  const writeRes = deps.fs.writeQa({ root: ctx.root, writes });
  if (!writeRes.ok) return refuse(mapWriteRefusal(writeRes.refusal));

  const sortedUpdatedIds = [...updatedIds].sort(byCodeUnit);
  return {
    exit: 0,
    json: {
      mode: "design",
      action: "classify-write",
      ok: true,
      updated_count: sortedUpdatedIds.length,
      updated_ids: sortedUpdatedIds,
      written: writeRes.written,
    },
  };
}

/**
 * The `design` mode for `qa.mjs` (`brief <feature>`, `write --input <file>`, `classify-brief`, `classify-write`).
 * @param {DesignDeps} [deps]
 * @returns {V2Mode}
 */
export function designMode(deps = DESIGN_DEFAULT_DEPS) {
  return {
    usage: "design <brief <feature> [--summary-only] [--limit <n>] [--offset <m>] | write --input <file> [--confirm-delete-active] | classify-brief [<feature>] [--all] [--summary-only] [--limit <n>] [--offset <m>] | classify-write --input <file>>",
    actions: {
      brief: {
        usage: "design brief <feature> [--summary-only] [--limit <n>] [--offset <m>]",
        options: { "summary-only": "flag", limit: "value", offset: "value" },
        positionals: { min: 1, max: 1 },
        run: (args, ctx) => runBrief(deps, args, ctx),
      },
      write: {
        usage: "design write --input <file> [--confirm-delete-active]",
        options: { input: "value", "confirm-delete-active": "flag" },
        positionals: { min: 0, max: 0 },
        run: (_args, ctx) => runWrite(deps, ctx),
      },
      "classify-brief": {
        usage: "design classify-brief [<feature>] [--all] [--summary-only] [--limit <n>] [--offset <m>]",
        options: { all: "flag", "summary-only": "flag", limit: "value", offset: "value" },
        positionals: { min: 0, max: 1 },
        run: (args, ctx) => runClassifyBrief(deps, args, ctx),
      },
      "classify-write": {
        usage: "design classify-write --input <file>",
        options: { input: "value" },
        positionals: { min: 0, max: 0 },
        run: (_args, ctx) => runClassifyWrite(deps, ctx),
      },
    },
  };
}
