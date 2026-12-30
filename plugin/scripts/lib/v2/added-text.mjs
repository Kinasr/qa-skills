// @ts-check
// Whether an edit only added text, for `adopt write` on an agent-assisted stack (ADR-0088), where no
// adapter can tell what an edit did to a test. An edit may add whole lines, or text within a line that
// brings an Automation key to it. Changing, removing or moving what was there is neither.

/**
 * One line and what ends it: `\n`, `\r\n`, or nothing for a last line.
 * @typedef {{ text: string, eol: string }} Line
 */

/**
 * One line to review: its number in the edited file, counted from 1, and its text.
 * @typedef {{ line: number, text: string }} AddedLine
 */

/**
 * @param {string} text
 * @returns {Line[]}
 */
const linesOf = (text) => (text.match(/[^\n]*\n|[^\n]+$/g) ?? []).map((line) => {
  const eol = line.endsWith("\r\n") ? "\r\n" : line.endsWith("\n") ? "\n" : "";
  return { text: line.slice(0, line.length - eol.length), eol };
});

/**
 * Whether `is` is `was` with one run of text inserted.
 * @param {string} was
 * @param {string} is
 * @returns {boolean}
 */
function isInsertion(was, is) {
  if (is.length <= was.length) return false;
  let start = 0;
  while (start < was.length && was[start] === is[start]) start++;
  let end = 0;
  while (end < was.length - start && was[was.length - 1 - end] === is[is.length - 1 - end]) end++;
  return start + end === was.length;
}

/**
 * The lines of `after` a person should review, or the first line of `before` the edit changed, removed
 * or moved. To review are new lines that hold no key, and lines of `before` that got text beside their
 * key, since `assert x` can become `assert x or True`. Blank lines are not listed, and a byte order mark
 * stays where it is.
 * @param {string} before
 * @param {string} after
 * @param {(line: string) => readonly string[]} keysIn the Automation keys written in one line
 * @returns {{ ok: true, review: AddedLine[] } | { ok: false, line: number }}
 */
export function addedText(before, after, keysIn) {
  const mark = before.startsWith("\uFEFF");
  if (mark !== after.startsWith("\uFEFF")) return { ok: false, line: 1 };
  const was = linesOf(mark ? before.slice(1) : before);
  const is = linesOf(mark ? after.slice(1) : after);

  /**
   * How well line `b` of `after` keeps line `a` of `before`: 1 as it was, 0 with a key added to it,
   * -1 not at all. A last line may gain its line ending.
   * @param {Line} a
   * @param {Line} b
   * @returns {-1 | 0 | 1}
   */
  const keeps = (a, b) => {
    if (a.eol !== "" && a.eol !== b.eol) return -1;
    if (a.text === b.text) return 1;
    if (!isInsertion(a.text, b.text)) return -1;
    const had = keysIn(a.text);
    return keysIn(b.text).some((key) => !had.includes(key)) ? 0 : -1;
  };

  // Matching each line as early as it can be finds a match whenever there is one.
  let next = 0;
  for (const [i, line] of was.entries()) {
    while (next < is.length && keeps(line, is[next]) < 0) next++;
    if (next === is.length) return { ok: false, line: i + 1 };
    next++;
  }

  // Of all matches, the one that keeps the most lines as they were decides which lines are new. Line
  // `i` of `before` can only be line `i` to `i + extra` of `after`.
  const extra = is.length - was.length;
  const width = extra + 1;
  const matched = new Uint8Array((was.length + 1) * width);
  let best = new Array(width).fill(0);
  for (let i = 1; i <= was.length; i++) {
    const row = new Array(width).fill(-Infinity);
    for (let d = 0; d <= extra; d++) {
      const kept = keeps(was[i - 1], is[i - 1 + d]);
      const take = kept < 0 ? -Infinity : best[d] + kept;
      const skip = d > 0 ? row[d - 1] : -Infinity;
      row[d] = Math.max(take, skip);
      if (take > -Infinity && take >= skip) matched[i * width + d] = 1;
    }
    best = row;
  }

  /** @type {Map<number, number>} each line of `after` that keeps a line of `before`, with how well */
  const kept = new Map();
  for (let i = was.length, d = extra; i > 0; i--) {
    while (!matched[i * width + d]) d--;
    kept.set(i - 1 + d, keeps(was[i - 1], is[i - 1 + d]));
  }
  const toReview = (/** @type {string} */ text, /** @type {number} */ i) =>
    kept.has(i) ? kept.get(i) === 0 : text.trim() !== "" && keysIn(text).length === 0;
  return { ok: true, review: is.flatMap(({ text }, i) => (toReview(text, i) ? [{ line: i + 1, text }] : [])) };
}
