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
import { caseSectionRanges } from "../case-sections.mjs";
import { extractPriorityRubricOverrides, parseConventions } from "../conventions-parse.mjs";
import { splitFile } from "../markdown.mjs";
import { isSafeRelativePath, resolvesInside } from "../paths.mjs";
import { isUsageError, usageError } from "./args.mjs";
import { collectUntouchedFragments, lintModifiedFeatures } from "./feature.mjs";
import { buildGraph, byCodeUnit, byDiagnostic, inbound, lookup, outbound } from "./graph.mjs";
import { classifyFeatureStatus, loadWorkingGraph } from "./graph-index.mjs";
import { lintGraph } from "./graph-lint.mjs";
import { WINDOWS_RESERVED_STEM_REGEX, isValidFeatureSlug } from "./id-rules.mjs";
import { CASE_ID } from "./keys.mjs";
import { canonicalText, normalizeText, parseFile } from "./parse.mjs";
import { extractRawCaseBlocks } from "./proof-verify.mjs";
import {
  CASE_PRIORITY_VALUES,
  DEFAULT_PRIORITY_RUBRIC,
  LINT_CODES,
  PASSTHROUGH_WRITE_CODES,
  featurePathRefusal,
  fileKind,
  stripCaseYamlKeys,
  toPosix,
} from "./schema.mjs";
import { checkAutomationKeys, requireWriteSchemaVersion } from "./schema-guard.mjs";
import { writeQaV2 } from "./write-qa.mjs";

/** @import { ConventionsSection, ConventionsTopic } from "../conventions-parse.mjs" */
/** @import { CaseNode, Diagnostic, Fragment, RuleNode } from "./parse.mjs" */
/** @import { IndexDeps, WorkingGraph } from "./graph-index.mjs" */
/** @import { V2Context, V2Mode, V2Result } from "./modes.mjs" */
/** @import { CasePriority } from "./schema.mjs" */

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
  "write_failed",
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
 *   writeQa: (input: { root: string, writes: readonly DesignWriteEntry[], deletes?: readonly string[] }) => DesignWriteResult,
 * }} DesignFsDeps
 */

/**
 * Injectable dependencies for `designMode`.
 * @typedef {{
 *   fs: DesignFsDeps,
 *   loadWorkingGraph: typeof loadWorkingGraph,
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
 *   summary: string,
 *   sections: Array<{ kind: import("../case-sections.mjs").CaseSectionKind, text: string }>,
 * }} ExtractedCaseProse
 */

const DESIGN_CONVENTIONS_TOPICS = /** @type {readonly ConventionsTopic[]} */ (["general", "test-design"]);
const MAX_SUMMARY_CHARS = 240;
const DEFAULT_CLASSIFY_LIMIT = 50;
const MAX_CLASSIFY_LIMIT = 200;
const CASE_HEADING = /^### (.*)$/;
const CASE_SECTION_BOUNDARY = /^#{1,2}(?:\s|$)/;

/** @type {DesignDeps} */
export const DESIGN_DEFAULT_DEPS = {
  fs: {
    exists: existsSync,
    readFile: readFileSync,
    readdir: readdirSync,
    writeQa: writeQaV2,
  },
  loadWorkingGraph,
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
 * Reads selected topic sections from `.qa/conventions.md`, optionally scrubbed of known secrets.
 * @param {{ fs: { exists: (path: string) => boolean, readFile: (path: string, encoding: "utf8") => string } }} deps
 * @param {string} qaRoot
 * @param {readonly ConventionsTopic[]} topics
 * @param {(text: unknown) => string} [scrub]
 * @returns {ConventionsSection[]}
 */
export function readConventionsTopics(deps, qaRoot, topics, scrub) {
  const conventionsPath = join(qaRoot, "conventions.md");
  if (!deps.fs.exists(conventionsPath)) return [];
  /** @type {string} */
  let rawText;
  try {
    rawText = deps.fs.readFile(conventionsPath, "utf8");
  } catch {
    return [];
  }
  const parsed = parseConventions(normalizeText(rawText));
  /** @type {ConventionsSection[]} */
  const out = [];
  for (const topic of topics) {
    const section = parsed.sections[topic];
    if (section && section.text.trim().length > 0) {
      const text = scrub ? scrub(section.text) : section.text;
      out.push({
        id: section.id,
        heading: section.heading,
        line: section.line,
        text,
        bytes: scrub ? Buffer.byteLength(text, "utf8") : section.bytes,
      });
    }
  }
  return out;
}

/**
 * Resolves the effective priority rubric by merging any team tier overrides under
 * `## Test Design` -> `### Priority` / `### Priority Rubric` in `.qa/conventions.md` over
 * `DEFAULT_PRIORITY_RUBRIC`.
 * @param {{ fs: { exists: (path: string) => boolean, readFile: (path: string, encoding: "utf8") => string } }} deps
 * @param {string} qaRoot
 * @returns {Readonly<Record<CasePriority, string>>}
 */
function readPriorityRubric(deps, qaRoot) {
  const conventionsPath = join(qaRoot, "conventions.md");
  if (!deps.fs.exists(conventionsPath)) return DEFAULT_PRIORITY_RUBRIC;
  /** @type {string} */
  let rawText;
  try {
    rawText = deps.fs.readFile(conventionsPath, "utf8");
  } catch {
    return DEFAULT_PRIORITY_RUBRIC;
  }
  const overrides = extractPriorityRubricOverrides(parseConventions(normalizeText(rawText)));
  if (Object.keys(overrides).length === 0) return DEFAULT_PRIORITY_RUBRIC;
  return Object.freeze({ ...DEFAULT_PRIORITY_RUBRIC, ...overrides });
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
  /** @type {Array<{ text: string, labelEligible: boolean }>} */
  const labeled = [];
  /** @type {{ char: string, len: number } | null} */
  let fence = null;
  for (const text of lines.slice(idx)) {
    if (fence !== null) {
      labeled.push({ text, labelEligible: false });
      const close = /^\s*(`+|~+)\s*$/.exec(text);
      if (close && close[1][0] === fence.char && close[1].length >= fence.len) {
        fence = null;
      }
      continue;
    }
    const open = /^\s*(`{3,}|~{3,})(.*)$/.exec(text);
    if (open && !(open[1][0] === "`" && open[2].includes("`"))) {
      fence = { char: open[1][0], len: open[1].length };
      labeled.push({ text, labelEligible: false });
      continue;
    }
    labeled.push({ text, labelEligible: true });
  }
  return labeled;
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
    out.set(id, { id, summary, sections });
  }
  return out;
}

/**
 * Executes `qa.mjs design brief <feature>`.
 * @param {DesignDeps} deps
 * @param {readonly string[]} args
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runBrief(deps, args, ctx) {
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

  const ruleNodes = working.graph.nodes
    .filter((n) => n.kind === "rule" && n.feature === feature)
    .sort((a, b) => byCodeUnit(a.id, b.id));

  if (ruleNodes.length === 0) {
    return refuse({
      code: "zero_rules",
      feature,
      hint: `Feature \`${feature}\` has zero Rules (\`rule_<8>\`); run \`/qa-deep-dive ${feature}\` first before designing Test Cases.`,
    });
  }

  const allDiagnostics = lintGraph(working.graph, working.project);
  const uncoveredAll = new Set(
    allDiagnostics.filter((d) => d.code === "rule_uncovered").flatMap((d) => d.ids),
  );

  const rules = ruleNodes.map((n) => {
    const r = /** @type {RuleNode} */ (n);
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

  const uncoveredRules = rules.filter((r) => !r.covered).map((r) => r.id).sort(byCodeUnit);
  const conventions = readConventionsTopics(deps, ctx.root, DESIGN_CONVENTIONS_TOPICS);
  const rubric = readPriorityRubric(deps, ctx.root);

  const caseNodes = working.graph.nodes
    .filter(/** @returns {n is CaseNode} */ (n) => n.kind === "case" && n.feature === feature)
    .sort((a, b) => byCodeUnit(a.id, b.id));

  /** @type {Map<string, ExtractedCaseProse>} */
  const proseByCaseId = new Map();
  for (const relPath of new Set(caseNodes.map((c) => c.path))) {
    try {
      const content = deps.fs.readFile(join(ctx.root, ...relPath.split("/")), "utf8");
      for (const [id, parsedCase] of extractCaseProseMap(relPath, content)) {
        proseByCaseId.set(id, parsedCase);
      }
    } catch {
      // Unreadable scenario files leave summary empty; `loadWorkingGraph` reports unreadables.
    }
  }

  /** @type {DesignSiblingCase[]} */
  const siblingCases = caseNodes.map((c) => ({
    id: c.id,
    title: c.title,
    priority: c.priority,
    verifies: outbound(working.graph, c.id, "verifies").map((e) => e.to).sort(byCodeUnit),
    requires: outbound(working.graph, c.id, "requires").map((e) => e.to).sort(byCodeUnit),
    observed_via: outbound(working.graph, c.id, "observed_via").map((e) => e.to).sort(byCodeUnit),
    summary: proseByCaseId.get(c.id)?.summary ?? "",
  }));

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
 * Normalizes and validates `{ writes: [{ path, content }] }` for `design write`.
 * @param {string} root
 * @param {unknown} payload
 * @returns {{ ok: true, writes: DesignWriteEntry[], features: string[] } | { ok: false, refusal: DesignRefusal }}
 */
function normalizeDesignPayload(root, payload) {
  if (!isPlainObject(payload) || payload.deletes !== undefined || !Array.isArray(payload.writes) || payload.writes.length === 0) {
    return {
      ok: false,
      refusal: {
        code: "design_invalid_payload",
        hint: "`--input` JSON must be `{ writes: [{ path, content }] }` with at least one scenario write under `features/`.",
      },
    };
  }

  /** @type {Set<string>} */
  const seenLower = new Set();
  /** @type {Set<string>} */
  const features = new Set();
  /** @type {DesignWriteEntry[]} */
  const writes = [];

  for (const entry of payload.writes) {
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
    if (!isSafeRelativePath(entry.path)) {
      return {
        ok: false,
        refusal: {
          code: "design_invalid_payload",
          path: entry.path,
          hint: `Unsafe path \`${entry.path}\`.`,
        },
      };
    }
    const relPath = toPosix(entry.path);
    const layout = featurePathRefusal(relPath, { rejectRules: true });
    if (layout) return { ok: false, refusal: layout };
    const kind = fileKind(relPath);
    if (!kind || kind.kind !== "case") {
      return {
        ok: false,
        refusal: {
          code: "design_invalid_payload",
          path: relPath,
          hint: `Path \`${relPath}\` is not allowed in \`design write\`; each write must be a \`.qa/\`-relative scenario file \`features/<feature>/<scenario>.md\`.`,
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
    if (seenLower.has(lower)) {
      return {
        ok: false,
        refusal: {
          code: "design_invalid_payload",
          path: relPath,
          hint: `Duplicate scenario path \`${relPath}\` in \`writes\`.`,
        },
      };
    }
    seenLower.add(lower);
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
    features.add(kind.feature);
    writes.push({ path: relPath, content: entry.content });
  }

  return { ok: true, writes, features: [...features].sort(byCodeUnit) };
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
 * Executes `qa.mjs design write --input <file>`.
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
      hint: "`--input` file must contain valid JSON `{ writes: [{ path, content }] }`.",
    });
  }

  const normalized = normalizeDesignPayload(ctx.root, payload);
  if (!normalized.ok) return refuse(normalized.refusal);

  const working = deps.loadWorkingGraph(ctx.root, deps.fs);
  if ("refusal" in working) return refuse(working.refusal);

  const writeVer = requireWriteSchemaVersion(working.project);
  if (!writeVer.ok) return refuse(writeVer.refusal);

  for (const feature of normalized.features) {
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

  /** @type {Fragment[]} */
  const nextFragments = [];
  /** @type {Set<string>} */
  const caseIds = new Set();

  for (const w of normalized.writes) {
    const fragment = parseFile(w.path, w.content);
    const extracted = extractCaseProseMap(w.path, w.content);
    if (fragment.diagnostics.length === 0 && extracted.size === 0) {
      return refuse({
        code: "design_invalid_payload",
        path: w.path,
        hint: `Scenario file \`${w.path}\` must contain at least one \`### tc_<8>\` Test Case block.`,
      });
    }
    nextFragments.push(fragment);
    for (const id of extracted.keys()) caseIds.add(id);
  }

  const existingCases = new Map(
    working.graph.nodes
      .filter(/** @returns {n is CaseNode} */ (n) => n.kind === "case")
      .map((n) => [n.id, n]),
  );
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

  const modifiedPaths = new Set(normalized.writes.map((w) => w.path));
  const untouched = collectUntouchedFragments(ctx.root, deps.fs, modifiedPaths);
  if (!untouched.ok) return refuse(untouched.refusal);
  const nextGraph = buildGraph([...untouched.fragments, ...nextFragments]);
  const allDiagnostics = [
    ...lintGraph(nextGraph, working.project),
    ...checkAutomationKeys(nextFragments.flatMap((f) => f.nodes), working.project),
    ...priorityErrors,
  ];

  const hasStagedAutomates = nextFragments.some((f) =>
    f.nodes.some((n) => n.kind === "case" && n.automates.length > 0),
  );

  /** @type {Set<string>} */
  const seenDiag = new Set();
  const blocking = allDiagnostics
    .filter((d) => {
      if (d.severity !== "error") return false;
      if (d.code === "automation_key_pattern_invalid") return hasStagedAutomates;
      return touchesModified(d, modifiedPaths);
    })
    .sort(byDiagnostic)
    .filter((d) => {
      const key = JSON.stringify([d.code, d.path, d.line, d.ids, d.related]);
      return seenDiag.has(key) ? false : (seenDiag.add(key), true);
    });

  if (blocking.length > 0) {
    return refuse({
      code: "design_lint_failed",
      diagnostics: blocking.map((d) => ({
        ...d,
        hint: LINT_CODES[d.code]?.hint ?? "Fix design lint errors before writing.",
      })),
      hint: LINT_CODES[blocking[0].code]?.hint ?? "Fix design lint errors before writing.",
    });
  }

  const writeRes = deps.fs.writeQa({
    root: ctx.root,
    writes: normalized.writes,
  });
  if (!writeRes.ok) return refuse(mapWriteRefusal(writeRes.refusal));

  return {
    exit: 0,
    json: {
      mode: "design",
      action: "write",
      ok: true,
      written: writeRes.written,
      case_ids: [...caseIds].sort(byCodeUnit),
    },
  };
}

/**
 * Parses `--limit <n>` for `design classify-brief` (positive integer, default 50, max 200).
 * @param {unknown} raw
 * @returns {number}
 */
function parseClassifyLimit(raw) {
  if (raw === undefined) return DEFAULT_CLASSIFY_LIMIT;
  const str = String(raw).trim();
  if (!/^[1-9]\d*$/.test(str)) {
    throw usageError(`\`--limit\` must be a whole number from 1 to ${MAX_CLASSIFY_LIMIT}.`, {
      mode: "design",
      action: "classify-brief",
      limit: raw,
    });
  }
  const n = Number(str);
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_CLASSIFY_LIMIT) {
    throw usageError(`\`--limit\` must be a whole number from 1 to ${MAX_CLASSIFY_LIMIT}.`, {
      mode: "design",
      action: "classify-brief",
      limit: raw,
    });
  }
  return n;
}

/**
 * Parses `--offset <m>` for `design classify-brief` (non-negative integer, default 0).
 * @param {unknown} raw
 * @returns {number}
 */
function parseClassifyOffset(raw) {
  if (raw === undefined) return 0;
  const str = String(raw).trim();
  if (!/^\d+$/.test(str)) {
    throw usageError("`--offset` must be a non-negative whole number.", {
      mode: "design",
      action: "classify-brief",
      offset: raw,
    });
  }
  const n = Number(str);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw usageError("`--offset` must be a non-negative whole number.", {
      mode: "design",
      action: "classify-brief",
      offset: raw,
    });
  }
  return n;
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
  const limit = parseClassifyLimit(ctx.options.limit);
  const offset = parseClassifyOffset(ctx.options.offset);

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
  const conventions = readConventionsTopics(deps, ctx.root, DESIGN_CONVENTIONS_TOPICS);
  const rubric = readPriorityRubric(deps, ctx.root);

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
 * lines, matching `parseFile` / `extractRawCaseBlocks` fence and heading boundaries.
 * @param {string} normalized
 * @returns {Map<string, { start: number, end: number }>}
 */
function findCaseBlockRanges(normalized) {
  const lines = normalized.split("\n");
  const split = splitFile(normalized);
  const fences = split.elements.filter((el) => el.kind === "fence");
  const bodyFrom = split.frontmatter ? split.frontmatter.endLine : 0;
  const isFenced = (/** @type {number} */ idx) => fences.some((f) => idx >= f.line - 1 && idx <= f.endLine - 1);
  const starts = split.elements
    .filter((el) => el.kind === "heading" && el.level === 3 && CASE_HEADING.test(lines[el.line - 1]))
    .map((el) => el.line - 1);
  /** @type {number[]} */
  const stops = [];
  if (!(lines[0] === "---" && split.frontmatter === null)) {
    for (let i = bodyFrom; i < lines.length; i++) {
      if (!isFenced(i) && CASE_SECTION_BOUNDARY.test(lines[i])) stops.push(i);
    }
  }
  /** @type {Map<string, { start: number, end: number }>} */
  const ranges = new Map();
  for (let n = 0; n < starts.length; n++) {
    const start = starts[n];
    const nextStart = n + 1 < starts.length ? starts[n + 1] : lines.length;
    const nextStop = stops.find((s) => s > start) ?? lines.length;
    const end = Math.min(nextStart, nextStop);
    const heading = (/** @type {RegExpMatchArray} */ (lines[start].match(CASE_HEADING)))[1].trim();
    const id = heading.split(/\s+/)[0] ?? "";
    if (!CASE_ID.test(id) || ranges.has(id)) continue;
    ranges.set(id, { start, end });
  }
  return ranges;
}

/**
 * Applies a priority update in-place at line 1 inside the leading `yaml` fence of a `### tc_<8>`
 * raw block after stripping any pre-existing `priority:` lines.
 * @param {string} beforeBlock
 * @param {CasePriority} priority
 * @returns {string | null}
 */
function rewriteCaseBlockPriority(beforeBlock, priority) {
  const stripped = stripCaseYamlKeys(beforeBlock, ["priority"]);
  const blockLines = stripped.split("\n");
  let idx = 1;
  while (idx < blockLines.length && blockLines[idx].trim() === "") idx++;
  if (idx >= blockLines.length || !/^```yaml\s*$/.test(blockLines[idx])) {
    return null;
  }
  const open = idx;
  let close = open + 1;
  while (close < blockLines.length && !/^```\s*$/.test(blockLines[close])) close++;
  if (close >= blockLines.length) {
    return null;
  }
  const afterLines = [
    ...blockLines.slice(0, open + 1),
    `priority: ${priority}`,
    ...blockLines.slice(open + 1),
  ];
  const afterBlock = afterLines.join("\n");
  if (stripCaseYamlKeys(beforeBlock, ["priority"]) !== stripCaseYamlKeys(afterBlock, ["priority"])) {
    return null;
  }
  return afterBlock;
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

    const eol = rawContent.includes("\r\n") ? "\r\n" : "\n";
    const normalizedText = normalizeText(rawContent);
    const lines = normalizedText.split("\n");
    const ranges = findCaseBlockRanges(normalizedText);
    const fileUpdates = /** @type {Array<{ id: string, priority: CasePriority }>} */ (updatesByPath.get(relPath));

    /** @type {Array<{ id: string, priority: CasePriority, start: number, end: number }>} */
    const resolved = [];
    for (const u of fileUpdates) {
      const range = ranges.get(u.id);
      if (!range) {
        return refuse({
          code: "case_not_found",
          case_ids: [u.id],
          path: relPath,
          hint: `Could not locate \`### ${u.id}\` block in \`${relPath}\`.`,
        });
      }
      resolved.push({ ...u, ...range });
    }
    resolved.sort((a, b) => b.start - a.start);

    for (const item of resolved) {
      const rawSlice = lines.slice(item.start, item.end).join("\n");
      const beforeBlock = rawSlice.replace(/\n+$/, "");
      const trailingNewlines = rawSlice.slice(beforeBlock.length);
      const afterBlock = rewriteCaseBlockPriority(beforeBlock, item.priority);
      if (afterBlock === null) {
        return refuse({
          code: "design_invalid_payload",
          case_id: item.id,
          path: relPath,
          hint: `Test Case \`${item.id}\` in \`${relPath}\` is missing a closed leading \`yaml\` metadata fence.`,
        });
      }
      const replacementLines = (afterBlock + trailingNewlines).split("\n");
      lines.splice(item.start, item.end - item.start, ...replacementLines);
      updatedIds.push(item.id);
    }

    const nextNormalized = lines.join("\n");
    const nextContent = eol === "\r\n" ? nextNormalized.replace(/\n/g, "\r\n") : nextNormalized;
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
    usage: "design <brief <feature> | write --input <file> | classify-brief [<feature>] [--all] [--summary-only] [--limit <n>] [--offset <m>] | classify-write --input <file>>",
    actions: {
      brief: {
        usage: "design brief <feature>",
        options: {},
        positionals: { min: 1, max: 1 },
        run: (args, ctx) => runBrief(deps, args, ctx),
      },
      write: {
        usage: "design write --input <file>",
        options: { input: "value" },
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
