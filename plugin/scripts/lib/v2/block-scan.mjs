// @ts-check
// Zero-I/O leaf block-boundary scanner for v2 `.qa/features/<f>/{rules,<scenario>}.md` files.
// Shared across `parse.mjs`, `proof-verify.mjs`, `block-patch.mjs`, and `design.mjs` so fence,
// `###` heading, and `#` / `##` section-stop boundaries stay identical across all readers/writers.
import { normalizeText, splitFile } from "../markdown.mjs";
import { CASE_ID, RULE_ID } from "./keys.mjs";

const HEADING = /^### (.*)$/;
const SECTION_BOUNDARY = /^#{1,2}(?:\s|$)/;

/**
 * One scanned `###` block slice in normalized line coordinates `[start, end)`.
 * @typedef {{
 *   id: string,
 *   kind: "rule" | "case" | null,
 *   isValidId: boolean,
 *   title: string,
 *   start: number,
 *   end: number,
 *   rawBlock: string,
 *   trailingNewlines: string,
 * }} ScannedBlock
 */

/**
 * Result of scanning a v2 Rule or Test Case Markdown document.
 * @typedef {{
 *   lines: string[],
 *   blocks: ScannedBlock[],
 *   stops: number[],
 * }} BlockScanResult
 */

/**
 * Scans normalized or raw v2 Feature/Scenario Markdown text into line ranges, block headers, and
 * unfenced `#` / `##` section boundary indices.
 * @param {string} rawOrNormalizedText
 * @param {{ alreadyNormalized?: boolean }} [options]
 * @returns {BlockScanResult}
 */
export function scanBlocks(rawOrNormalizedText, { alreadyNormalized = false } = {}) {
  const normalized = alreadyNormalized ? rawOrNormalizedText : normalizeText(rawOrNormalizedText);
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
  /** @type {ScannedBlock[]} */
  const blocks = starts.map((start, n) => {
    const nextStart = n + 1 < starts.length ? starts[n + 1] : lines.length;
    const nextStop = stops.find((s) => s > start) ?? lines.length;
    const end = Math.min(nextStart, nextStop);
    const heading = (/** @type {RegExpMatchArray} */ (lines[start].match(HEADING)))[1].trim();
    const id = heading.split(/\s+/)[0] ?? "";
    const kind = id.startsWith("rule_") ? "rule" : id.startsWith("tc_") ? "case" : null;
    const isValidId = kind !== null && (kind === "rule" ? RULE_ID : CASE_ID).test(id);
    const title = heading.slice(id.length).trim();
    const rawSlice = lines.slice(start, end).join("\n");
    const rawBlock = rawSlice.replace(/\n+$/, "");
    const trailingNewlines = rawSlice.slice(rawBlock.length);
    return { id, kind, isValidId, title, start, end, rawBlock, trailingNewlines };
  });
  return { lines, blocks, stops };
}
