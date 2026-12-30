// @ts-check
// The v2 pure parser (ADR-0077): one Rules file or scenario file in, its nodes, edges and local
// diagnostics out. No I/O, and no project input, so a later per-file cache can wrap it. The block
// grammar is Technical Plan §1 of docs/designs/v2-wave1-schema-index-impact.md.
import { parseYaml } from "../dialect.mjs";
import { normalizeText } from "../markdown.mjs";
import { scanBlocks } from "./block-scan.mjs";
import { CASE_KEYS, LINT_CODES, RULE_KEYS, V1_KEYS, fileKind, toPosix } from "./schema.mjs";
import { RULE_ID } from "./keys.mjs";
import { parseRepeatSection } from "./repeat-table.mjs";

export { normalizeText };

/** @import { ScannedBlock } from "./block-scan.mjs" */
/** @import { CasePriority } from "./schema.mjs" */

/**
 * A diagnostic: where it points (`path` relative to `.qa/` with `/`, 1-based `line`), the IDs it
 * concerns, and the other places it spans as `"path:line"` strings.
 * @typedef {{ code: string, severity: "error" | "warning" | "info", path: string, line: number, ids: string[], related: string[] }} Diagnostic
 */

/**
 * @typedef {{ id: string, kind: "rule", feature: string, path: string, line: number, title: string, statement: string, elaboration: string }} RuleNode
 * @typedef {{ id: string, kind: "case", feature: string, path: string, line: number, title: string, priority: CasePriority | null, automates: string[], automation?: "never", repeat?: unknown, text: string }} CaseNode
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
 * The statement paragraphs in a Rule's text: runs of lines separated by lines that hold only spaces
 * or tabs, or nothing. A Rule has exactly one. The parser and the block-level writes both ask here,
 * so a statement one accepts is never cut short or refused by the other.
 * @param {string} normalized
 * @returns {string[]}
 */
export function statementParagraphs(normalized) {
  const text = normalized.trim();
  return text === "" ? [] : text.split(/\n(?:[ \t]*\n)+/);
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
  const { lines, blocks } = scanBlocks(text);
  /** @type {Set<string>} */
  const seen = new Set();
  for (const block of blocks) {
    parseBlock(lines, block, path, file, seen, out);
  }
  return out;
}

/**
 * @param {string[]} lines
 * @param {ScannedBlock} block
 * @param {string} path
 * @param {{ kind: "rule" | "case", feature: string }} file
 * @param {Set<string>} seen
 * @param {Fragment} out
 */
function parseBlock(lines, block, path, file, seen, out) {
  const line = block.start + 1;
  const { id, kind, isValidId } = block;
  const title = canonicalText(block.title);
  if (!kind || !isValidId) {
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

  const meta = readMetadata(lines, block.start + 1, block.end, path, id, kind, out);
  if (kind === "case") {
    const bodyLines = meta.bodyStart === null ? [] : lines.slice(meta.bodyStart, block.end);
    const repeat = meta.bodyStart === null ? null : parseRepeatSection(bodyLines, meta.bodyStart, meta.edges.verifies ?? []);
    out.nodes.push({
      id,
      kind,
      feature: file.feature,
      path,
      line,
      title,
      priority: meta.priority,
      automates: meta.automates,
      ...(meta.automation === "never" && { automation: meta.automation }),
      ...(repeat && { repeat }),
      text: bodyLines.join("\n").trim(),
    });
    if (meta.automation === "never" && meta.automates.length > 0) out.diagnostics.push(diagnostic("case_automation_conflict", path, line, [id]));
    for (const [key, targets] of Object.entries(meta.edges)) {
      for (const to of targets) out.edges.push({ type: /** @type {GraphEdge["type"]} */ (key), from: id, to });
    }
    return;
  }
  const body = meta.bodyStart === null ? [] : lines.slice(meta.bodyStart, block.end);
  const elaborationAt = body.findIndex((l) => ELABORATION.test(l));
  const statementLines = elaborationAt < 0 ? body : body.slice(0, elaborationAt);
  const paragraphs = statementParagraphs(statementLines.join("\n"));
  const statement = canonicalText(paragraphs[0] ?? "");
  const elaboration = elaborationAt < 0 ? "" : canonicalText(body.slice(elaborationAt + 1).join("\n"));
  if (meta.bodyStart !== null && !statement) out.diagnostics.push(diagnostic("statement_missing", path, line, [id]));
  if (paragraphs.length > 1) out.diagnostics.push(diagnostic("statement_multiple", path, line, [id]));
  out.nodes.push({ id, kind, feature: file.feature, path, line, title, statement, elaboration });
  for (const from of meta.edges.depends_on ?? []) out.edges.push({ type: "dependency", from, to: id });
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
 * @returns {{ edges: Record<string, string[]>, priority: CasePriority | null, automation: "never" | null, automates: string[], bodyStart: number | null }}
 */
function readMetadata(lines, from, end, path, id, kind, out) {
  /** @type {{ edges: Record<string, string[]>, priority: CasePriority | null, automation: "never" | null, automates: string[], bodyStart: number | null }} */
  const result = { edges: {}, priority: null, automation: null, automates: [], bodyStart: null };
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
        out.diagnostics.push(diagnostic(`case_${key}_invalid`, path, at, [id]));
        reported.add(key);
        continue;
      }
      if (key === "priority") result.priority = /** @type {CasePriority} */ (value);
      else result.automation = /** @type {"never"} */ (value);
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
