// @ts-check
// Partition case prose at unfenced bold labels. Unknown labels end an owned section too.
/**
 * @typedef {"lead" | "preconditions" | "steps" | "repeat" | "expected" | "other"} CaseSectionKind
 * @param {Array<{text: string, labelEligible: boolean}>} lines
 * @returns {Array<{kind: CaseSectionKind, start: number, end: number, labelEnd: number}>} Zero-based, end exclusive;
 *   `labelEnd` is the length of the section's leading bold label (and the spaces after it) on its
 *   first line, so a reader can strip the label without parsing it again.
 */
export function caseSectionRanges(lines) {
  /** @type {Array<{kind: CaseSectionKind, start: number, end: number, labelEnd: number}>} */
  const ranges = [];
  /** @type {CaseSectionKind} */
  let kind = "lead";
  let start = 0;
  let labelEnd = 0;
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].labelEligible || !/^\*\*[^*]+\*\*/.test(lines[i].text)) continue;
    if (i > start) ranges.push({ kind, start, end: i, labelEnd });
    const label = /^\*\*(Preconditions|Steps|Repeat for|Expected result)\.\*\*/i.exec(lines[i].text);
    kind = label ? /** @type {CaseSectionKind} */ ({ preconditions: "preconditions", steps: "steps", "repeat for": "repeat", "expected result": "expected" }[label[1].toLowerCase()]) : "other";
    start = i;
    labelEnd = /^\*\*[^*]+\*\*[ \t]*/.exec(lines[i].text)?.[0].length ?? 0;
  }
  if (start < lines.length) ranges.push({ kind, start, end: lines.length, labelEnd });
  return ranges;
}

/**
 * Marks each prose line with whether a section label or other Markdown in it counts: a line inside
 * a fenced code block, or one that opens or closes it, does not.
 * @param {readonly string[]} lines
 * @returns {Array<{text: string, labelEligible: boolean}>}
 */
export function markFences(lines) {
  /** @type {Array<{text: string, labelEligible: boolean}>} */
  const marked = [];
  /** @type {{ char: string, len: number } | null} */
  let fence = null;
  for (const text of lines) {
    if (fence !== null) {
      marked.push({ text, labelEligible: false });
      const close = /^\s*(`+|~+)\s*$/.exec(text);
      if (close && close[1][0] === fence.char && close[1].length >= fence.len) fence = null;
      continue;
    }
    const open = /^\s*(`{3,}|~{3,})(.*)$/.exec(text);
    if (open && !(open[1][0] === "`" && open[2].includes("`"))) {
      fence = { char: open[1][0], len: open[1].length };
      marked.push({ text, labelEligible: false });
      continue;
    }
    marked.push({ text, labelEligible: true });
  }
  return marked;
}
