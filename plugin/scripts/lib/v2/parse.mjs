// @ts-check
// The v2 pure parser (ADR-0077): one Rules file or scenario file in, its nodes, edges and local
// diagnostics out. No I/O, and no project input, so a later per-file cache can wrap it. The block
// grammar is Technical Plan §1 of docs/designs/v2-wave1-schema-index-impact.md.
import { parseYaml } from "../dialect.mjs";
import { normalizeText, splitFile } from "../markdown.mjs";
import { CASE_KEYS, LINT_CODES, RULE_KEYS, V1_KEYS, fileKind, toPosix } from "./schema.mjs";
import { CASE_ID, RULE_ID } from "./keys.mjs";

export { normalizeText };

/** @import { CasePriority } from "./schema.mjs" */

/**
 * A diagnostic: where it points (`path` relative to `.qa/` with `/`, 1-based `line`), the IDs it
 * concerns, and the other places it spans as `"path:line"` strings.
 * @typedef {{ code: string, severity: "error" | "warning" | "info", path: string, line: number, ids: string[], related: string[] }} Diagnostic
 */

/**
 * @typedef {{ id: string, kind: "rule", feature: string, path: string, line: number, title: string, statement: string, elaboration: string }} RuleNode
 * @typedef {{ id: string, kind: "case", feature: string, path: string, line: number, title: string, priority: CasePriority | null, automates: string[] }} CaseNode
 * @typedef {RuleNode | CaseNode} GraphNode
 * @typedef {{ type: "dependency" | "verifies" | "requires" | "observed_via", from: string, to: string }} GraphEdge
 * @typedef {{ nodes: GraphNode[], edges: GraphEdge[], diagnostics: Diagnostic[], source?: { path: string, feature: string, kind: "rule" | "case" } }} Fragment
 */

/**
 * The form Rule text is stored and compared in: NFC, line endings normalized, every whitespace run
 * collapsed to one space, trimmed.
 * @param {string} text
 * @returns {string}
 */
export function canonicalText(text) {
  return normalizeText(text).normalize("NFC").replace(/\s+/g, " ").trim();
}

/**
 * Builds a diagnostic for one of the codes in `LINT_CODES`.
 * @param {string} code
 * @param {string} path
 * @param {number} line
 * @param {string[]} [ids]
 * @param {string[]} [related]
 * @returns {Diagnostic}
 */
export function diagnostic(code, path, line, ids = [], related = []) {
  return { code, severity: LINT_CODES[code].severity, path, line, ids, related };
}

const FENCE_OPEN = /^```yaml\s*$/;
const FENCE_CLOSE = /^```\s*$/;
const HEADING = /^### (.*)$/;
const SECTION_BOUNDARY = /^#{1,2}(?:\s|$)/;
const ELABORATION = /^#### Elaboration\s*$/;

/**
 * Parses one graph file. `relPath` is relative to `.qa/`; a path outside the allowlist yields an
 * empty fragment.
 * @param {string} relPath
 * @param {string} text
 * @returns {Fragment}
 */
export function parseFile(relPath, text) {
  const path = toPosix(relPath);
  /** @type {Fragment} */
  const out = { nodes: [], edges: [], diagnostics: [] };
  const file = fileKind(path);
  if (!file) return out;
  out.source = { path, feature: file.feature, kind: file.kind };
  const normalized = normalizeText(text);
  const lines = normalized.split("\n");
  const split = splitFile(normalized);
  const fences = split.elements.filter((el) => el.kind === "fence");
  const bodyFrom = split.frontmatter ? split.frontmatter.endLine : 0;
  const isFenced = (/** @type {number} */ idx) => fences.some((f) => idx >= f.line - 1 && idx <= f.endLine - 1);
  const starts = split.elements
    .filter((el) => el.kind === "heading" && el.level === 3 && HEADING.test(lines[el.line - 1]))
    .map((el) => el.line - 1);
  /** @type {number[]} */
  const stops = [];
  if (!(lines[0] === "---" && split.frontmatter === null)) {
    for (let i = bodyFrom; i < lines.length; i++) {
      if (!isFenced(i) && SECTION_BOUNDARY.test(lines[i])) stops.push(i);
    }
  }
  /** @type {Set<string>} */
  const seen = new Set();
  starts.forEach((start, n) => {
    const nextStart = n + 1 < starts.length ? starts[n + 1] : lines.length;
    const nextStop = stops.find((s) => s > start) ?? lines.length;
    const end = Math.min(nextStart, nextStop);
    parseBlock(lines, start, end, path, file, seen, out);
  });
  return out;
}

/**
 * @param {string[]} lines
 * @param {number} start
 * @param {number} end
 * @param {string} path
 * @param {{ kind: "rule" | "case", feature: string }} file
 * @param {Set<string>} seen
 * @param {Fragment} out
 */
function parseBlock(lines, start, end, path, file, seen, out) {
  const line = start + 1;
  const heading = (/** @type {RegExpMatchArray} */ (lines[start].match(HEADING)))[1].trim();
  const id = heading.split(/\s+/)[0] ?? "";
  const title = canonicalText(heading.slice(id.length));
  const kind = id.startsWith("rule_") ? "rule" : id.startsWith("tc_") ? "case" : null;
  if (!kind || !(kind === "rule" ? RULE_ID : CASE_ID).test(id)) {
    out.diagnostics.push(diagnostic("id_malformed", path, line, id ? [id] : []));
    return;
  }
  if (kind !== file.kind) {
    out.diagnostics.push(diagnostic("block_kind_mismatch", path, line, [id]));
    return;
  }
  if (seen.has(id)) {
    out.diagnostics.push(diagnostic("id_duplicate_in_file", path, line, [id]));
    return;
  }
  seen.add(id);

  const meta = readMetadata(lines, start + 1, end, path, id, kind, out);
  if (kind === "case") {
    out.nodes.push({ id, kind, feature: file.feature, path, line, title, priority: meta.priority, automates: meta.automates });
    for (const [key, targets] of Object.entries(meta.edges)) {
      for (const to of targets) out.edges.push({ type: /** @type {GraphEdge["type"]} */ (key), from: id, to });
    }
    return;
  }
  const body = meta.bodyStart === null ? [] : lines.slice(meta.bodyStart, end);
  const elaborationAt = body.findIndex((l) => ELABORATION.test(l));
  const statementLines = elaborationAt < 0 ? body : body.slice(0, elaborationAt);
  const statement = canonicalText(firstParagraph(statementLines));
  const elaboration = elaborationAt < 0 ? "" : canonicalText(body.slice(elaborationAt + 1).join("\n"));
  if (meta.bodyStart !== null && !statement) out.diagnostics.push(diagnostic("statement_missing", path, line, [id]));
  out.nodes.push({ id, kind, feature: file.feature, path, line, title, statement, elaboration });
  for (const from of meta.edges.depends_on ?? []) out.edges.push({ type: "dependency", from, to: id });
}

/**
 * @param {string[]} lines
 * @returns {string}
 */
function firstParagraph(lines) {
  const from = lines.findIndex((l) => l.trim() !== "");
  if (from < 0) return "";
  const to = lines.findIndex((l, i) => i > from && l.trim() === "");
  return lines.slice(from, to < 0 ? lines.length : to).join("\n");
}

/**
 * Reads the fenced metadata block that must follow a heading. `bodyStart` is the line index after
 * the closing fence, or `null` when the block is missing or never closed (its body cannot be found).
 * @param {string[]} lines
 * @param {number} from
 * @param {number} end
 * @param {string} path
 * @param {string} id
 * @param {"rule" | "case"} kind
 * @param {Fragment} out
 * @returns {{ edges: Record<string, string[]>, priority: CasePriority | null, automates: string[], bodyStart: number | null }}
 */
function readMetadata(lines, from, end, path, id, kind, out) {
  /** @type {{ edges: Record<string, string[]>, priority: CasePriority | null, automates: string[], bodyStart: number | null }} */
  const result = { edges: {}, priority: null, automates: [], bodyStart: null };
  let open = from;
  while (open < end && lines[open].trim() === "") open++;
  if (open >= end || !FENCE_OPEN.test(lines[open])) {
    out.diagnostics.push(diagnostic("key_missing", path, from, [id]));
    if (kind === "case") {
      out.diagnostics.push(diagnostic("case_priority_missing", path, from, [id]));
    }
    result.bodyStart = open;
    return result;
  }
  let close = open + 1;
  while (close < end && !FENCE_CLOSE.test(lines[close])) close++;
  if (close >= end) {
    out.diagnostics.push(diagnostic("metadata_invalid", path, open + 1, [id]));
    return result;
  }
  result.bodyStart = close + 1;
  const yamlLines = lines.slice(open + 1, close);
  const firstLine = open + 2;
  const parsed = parseYaml(nullEmptyKeys(yamlLines).join("\n"), firstLine);
  if (parsed.errors.length) {
    out.diagnostics.push(diagnostic("metadata_invalid", path, parsed.errors[0].line, [id]));
    return result;
  }
  const specs = kind === "rule" ? RULE_KEYS : CASE_KEYS;
  // Each key gets at most one code; a key that got one is not also reported missing.
  /** @type {Set<string>} */
  const reported = new Set();
  for (const [key, value] of Object.entries(parsed.data)) {
    const at = parsed.keyLines[key] ?? firstLine;
    const spec = specs[key];
    if (!spec) {
      out.diagnostics.push(diagnostic(V1_KEYS.has(key) ? "v1_key_present" : "key_unknown", path, at, [id]));
      continue;
    }
    if (spec.kind === "scalar") {
      if (typeof value !== "string" || !(spec.values ?? []).includes(value)) {
        out.diagnostics.push(diagnostic("case_priority_invalid", path, at, [id]));
        reported.add(key);
        continue;
      }
      result.priority = /** @type {CasePriority} */ (value);
      continue;
    }
    const raw = lines[at - 1] ?? "";
    if (/^[^:]*:\s*\[/.test(raw)) {
      out.diagnostics.push(diagnostic("list_flow_array", path, at, [id]));
      reported.add(key);
      continue;
    }
    if (value === null) continue;
    if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && item !== "")) {
      out.diagnostics.push(diagnostic("value_type_invalid", path, at, [id]));
      reported.add(key);
      continue;
    }
    const items = /** @type {string[]} */ (value);
    if (spec.target === "rule") {
      const bad = items.filter((item) => !RULE_ID.test(item));
      if (bad.length) {
        out.diagnostics.push(diagnostic("edge_target_malformed", path, at, [id, ...bad]));
        reported.add(key);
      }
      result.edges[key] = [...new Set(items.filter((item) => RULE_ID.test(item)))];
    } else {
      result.automates = [...new Set(items)];
    }
  }
  for (const [key, spec] of Object.entries(specs)) {
    if (spec.required && !reported.has(key) && !result.edges[key]?.length) {
      out.diagnostics.push(diagnostic("key_missing", path, open + 1, [id]));
    }
  }
  if (kind === "case" && !reported.has("priority") && !Object.hasOwn(parsed.data, "priority")) {
    out.diagnostics.push(diagnostic("case_priority_missing", path, open + 1, [id]));
  }
  return result;
}

// `key:` with nothing after it and no indented list below counts as absent; `parseYaml` rejects it,
// so it is rewritten as `key: null` before parsing.
/**
 * @param {string[]} yamlLines
 * @returns {string[]}
 */
function nullEmptyKeys(yamlLines) {
  return yamlLines.map((line, i) => {
    if (!/^[A-Za-z_][\w-]*:\s*$/.test(line)) return line;
    const next = yamlLines.slice(i + 1).find((l) => l.trim() !== "");
    return next !== undefined && /^\s/.test(next) ? line : `${line.replace(/\s*$/, "")} null`;
  });
}
