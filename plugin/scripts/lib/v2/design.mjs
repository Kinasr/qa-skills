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
import { parseConventions } from "../conventions-parse.mjs";
import { isSafeRelativePath, resolvesInside } from "../paths.mjs";
import { isUsageError, usageError } from "./args.mjs";
import { collectUntouchedFragments } from "./feature.mjs";
import { buildGraph, byCodeUnit, byDiagnostic, inbound, outbound } from "./graph.mjs";
import { loadWorkingGraph } from "./graph-index.mjs";
import { lintGraph } from "./graph-lint.mjs";
import { WINDOWS_RESERVED_STEM_REGEX, isValidFeatureSlug } from "./id-rules.mjs";
import { canonicalText, normalizeText, parseFile } from "./parse.mjs";
import { extractRawCaseBlocks } from "./proof-verify.mjs";
import { LINT_CODES, fileKind, toPosix } from "./schema.mjs";
import { checkAutomationKeys } from "./schema-guard.mjs";
import { writeQaV2 } from "./write-qa.mjs";

/** @import { ConventionsSection, ConventionsTopic } from "../conventions-parse.mjs" */
/** @import { Diagnostic, Fragment, RuleNode } from "./parse.mjs" */
/** @import { IndexDeps, WorkingGraph } from "./graph-index.mjs" */
/** @import { V2Context, V2Mode, V2Result } from "./modes.mjs" */

/**
 * Refusal codes owned by `design` mode.
 * @type {readonly string[]}
 */
export const DESIGN_REFUSAL_CODES = Object.freeze([
  "zero_rules",
  "feature_unknown",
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
 *   verifies: string[],
 *   requires: string[],
 *   observed_via: string[],
 *   summary: string,
 * }} DesignSiblingCase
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
 * Whether `feature` exists in the working graph or on disk under `.qa/features/`.
 * @param {DesignDeps} deps
 * @param {string} qaRoot
 * @param {WorkingGraph} working
 * @param {string} feature
 * @returns {boolean}
 */
function featureExists(deps, qaRoot, working, feature) {
  if (working.graph.nodes.some((n) => n.feature === feature)) return true;
  return (
    deps.fs.exists(join(qaRoot, "features", `${feature}.md`)) ||
    deps.fs.exists(join(qaRoot, "features", feature))
  );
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

  if (!featureExists(deps, ctx.root, working, feature)) {
    return refuse({
      code: "feature_unknown",
      feature,
      hint: `Feature \`${feature}\` was not found under \`.qa/features/\`.`,
    });
  }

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

  const caseNodes = working.graph.nodes
    .filter((n) => n.kind === "case" && n.feature === feature)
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
  if (DESIGN_REFUSAL_CODES.includes(refusal.code)) return refusal;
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

  for (const feature of normalized.features) {
    if (!featureExists(deps, ctx.root, working, feature)) {
      return refuse({
        code: "feature_unknown",
        feature,
        hint: `Feature \`${feature}\` was not found under \`.qa/features/\`.`,
      });
    }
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

  const modifiedPaths = new Set(normalized.writes.map((w) => w.path));
  const untouchedFragments = collectUntouchedFragments(ctx.root, deps.fs, modifiedPaths);
  const nextGraph = buildGraph([...untouchedFragments, ...nextFragments]);
  const allDiagnostics = [
    ...lintGraph(nextGraph, working.project),
    ...checkAutomationKeys(nextFragments.flatMap((f) => f.nodes), working.project),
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
 * The `design` mode for `qa.mjs` (`brief <feature>`, `write --input <file>`).
 * @param {DesignDeps} [deps]
 * @returns {V2Mode}
 */
export function designMode(deps = DESIGN_DEFAULT_DEPS) {
  return {
    usage: "design <brief <feature> | write --input <file>>",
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
    },
  };
}
