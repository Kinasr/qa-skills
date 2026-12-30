// @ts-check
// The "Repeat for" table of a Test Case: a `**Repeat for.**` section whose Markdown table gives the
// rows the case's Steps are repeated for. Pure and project-independent: the parser attaches what it
// reads to the case node, and only a schema_version 11 project reports the problems.
import { caseSectionRanges, markFences } from "../case-sections.mjs";
import { FIELD_MIN_VERSIONS } from "./schema.mjs";

/** @import { CaseNode } from "./parse.mjs" */

/**
 * One table row. `name` is the first cell and the row's stable key; `values` holds every cell by
 * column name; `outcome` is the named outcome, or `null` without an `Expected` column; `rules` are
 * the `Rule` cell's IDs, `[]` meaning every Rule the case verifies (see `rowRules`).
 * @typedef {{ name: string, line: number, values: Record<string, string>, outcome: string | null, rules: string[] }} RepeatRow
 */

/**
 * A named outcome as defined under Expected result.
 * @typedef {{ name: string, text: string, line: number }} RepeatOutcome
 */

/**
 * One broken table rule: the `LINT_CODES` code, the 1-based file line, and what broke it (a row,
 * column, outcome, Rule or reason).
 * @typedef {{ code: string, line: number, detail: string }} RepeatProblem
 */

/**
 * @typedef {{ line: number, columns: string[], rows: RepeatRow[], outcomes: RepeatOutcome[], problems: RepeatProblem[] }} RepeatSection
 */

/** @typedef {{ text: string, line: number }} SectionLine */

const DELIMITER_CELL = /^:?-+:?$/;
const BULLET = /^ ?[-*+][ \t]+(.*)$/;
const CONTINUATION = /^(?: {2,}|\t)\s*\S/;
const CODE_SPAN = /(`+)(?:(?!\1)[^])+\1/g;
const PLACEHOLDER = /<([A-Za-z][^<>]*)>/g;

/** A cell or name without the backticks and bold markers around it. */
const plain = (/** @type {string} */ text) => text.replace(/\*\*|`/g, "").trim();

/**
 * The cells of one table line, or `null` when the line holds no pipe. `\|` is a literal pipe.
 * @param {string} line
 * @returns {string[] | null}
 */
function cellsOf(line) {
  const text = line.trim();
  if (!/(?:^|[^\\])\|/.test(text)) return null;
  const cells = text.replace(/^\|/, "").replace(/(^|[^\\])\|$/, "$1").split(/(?<!\\)\|/);
  return cells.map((cell) => cell.trim().replace(/\\\|/g, "|"));
}

/**
 * The tables among `lines`: a header line, a delimiter line with as many cells, then every line
 * with a pipe up to the first blank or other line.
 * @param {readonly (SectionLine | null)[]} lines `null` for a line inside a code fence.
 * @returns {Array<{ header: string[], headerLine: number, body: Array<{ cells: string[], line: number }> }>}
 */
function tablesIn(lines) {
  /** @type {Array<{ header: string[], headerLine: number, body: Array<{ cells: string[], line: number }> }>} */
  const tables = [];
  for (let i = 0; i + 1 < lines.length; i++) {
    const head = lines[i];
    const header = head && cellsOf(head.text);
    const under = lines[i + 1];
    const delimiter = under && cellsOf(under.text);
    if (!head || !header || !delimiter || delimiter.length !== header.length || !delimiter.every((c) => DELIMITER_CELL.test(c))) continue;
    /** @type {Array<{ cells: string[], line: number }>} */
    const body = [];
    let end = i + 2;
    for (; end < lines.length; end++) {
      const row = lines[end];
      const cells = row && cellsOf(row.text);
      if (!row || !cells) break;
      body.push({ cells, line: row.line });
    }
    tables.push({ header, headerLine: head.line, body });
    i = end - 1;
  }
  return tables;
}

/**
 * Every `- name: text` bullet, with its indented continuation lines, that says something.
 * @param {readonly (SectionLine | null)[]} lines
 * @returns {RepeatOutcome[]}
 */
function outcomesIn(lines) {
  /** @type {RepeatOutcome[]} */
  const outcomes = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const bullet = line && BULLET.exec(line.text);
    const named = bullet && /^([^:]+):\s*(.*)$/.exec(bullet[1].replace(/\*\*|`/g, ""));
    if (!line || !named) continue;
    const parts = [named[2]];
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j];
      if (!next || !CONTINUATION.test(next.text)) break;
      parts.push(next.text.trim());
    }
    const text = parts.join(" ").trim();
    if (text) outcomes.push({ name: named[1].trim(), text, line: line.line });
  }
  return outcomes;
}

/**
 * The column names each line points to with `<Name>`, outside code spans. Links, HTML closing tags
 * and `<br>` are not placeholders.
 * @param {readonly (SectionLine | null)[]} lines
 * @returns {Array<{ name: string, line: number }>}
 */
function placeholdersIn(lines) {
  return lines.flatMap((line) => {
    if (!line) return [];
    const names = [...line.text.replace(CODE_SPAN, "").matchAll(PLACEHOLDER)]
      .map((m) => m[1])
      .filter((name) => !/[:/@=]/.test(name) && !/^br$/i.test(name));
    return [...new Set(names)].map((name) => ({ name, line: line.line }));
  });
}

/**
 * Reads the "Repeat for" section of one case, or `null` when the case has none.
 * @param {readonly string[]} lines The case's prose, after its yaml block.
 * @param {number} offset The 0-based file line of `lines[0]`.
 * @param {readonly string[]} verifies
 * @returns {RepeatSection | null}
 */
export function parseRepeatSection(lines, offset, verifies) {
  const marked = markFences(lines);
  const ranges = caseSectionRanges(marked);
  const sections = ranges.filter((r) => r.kind === "repeat");
  if (sections.length === 0) return null;
  /**
   * @param {typeof ranges} of
   * @returns {Array<SectionLine | null>}
   */
  const linesOf = (of) => of.flatMap((range) => marked.slice(range.start, range.end).map((l, i) => (l.labelEligible
    ? { text: i === 0 ? l.text.slice(range.labelEnd) : l.text, line: offset + range.start + i + 1 }
    : null)));
  const line = offset + sections[0].start + 1;
  /** @type {RepeatProblem[]} */
  const problems = [];
  /** @type {(code: string, at: number, detail: string) => number} */
  const problem = (code, at, detail) => problems.push({ code: `case_repeat_${code}`, line: at, detail });
  if (sections.length > 1) problem("table_invalid", offset + sections[1].start + 1, "second_section");

  const tables = tablesIn(linesOf(sections.slice(0, 1)));
  if (tables.length === 0) {
    problem("table_invalid", line, "no_table");
    return { line, columns: [], rows: [], outcomes: [], problems };
  }
  if (tables.length > 1) problem("table_invalid", tables[1].headerLine, "second_table");

  const { header: columns, headerLine, body } = tables[0];
  if (columns.some((c) => c === "") || new Set(columns).size !== columns.length) problem("table_invalid", headerLine, "column_name");
  if (body.length === 0) problem("table_invalid", headerLine, "no_rows");
  const special = (/** @type {string} */ name) => columns.findIndex((c, i) => i > 0 && c.toLowerCase() === name);
  const expectedAt = special("expected");
  const ruleAt = special("rule");

  /** @type {Set<string>} */
  const names = new Set();
  const rows = body.map(({ cells, line: at }) => {
    if (cells.length !== columns.length) problem("table_invalid", at, "cell_count");
    const name = cells[0] ?? "";
    if (name === "" || names.has(name)) problem("row_name_invalid", at, name);
    names.add(name);
    const rules = ruleAt < 0 ? [] : [...new Set((cells[ruleAt] ?? "").split(/[\s,]+/).map(plain).filter(Boolean))];
    for (const rule of rules) if (!verifies.includes(rule)) problem("rule_unverified", at, rule);
    return {
      name,
      line: at,
      values: Object.fromEntries(columns.map((column, i) => [column, cells[i] ?? ""])),
      outcome: expectedAt < 0 ? null : plain(cells[expectedAt] ?? ""),
      rules,
    };
  });

  const outcomes = outcomesIn(linesOf(ranges.filter((r) => r.kind === "expected")));
  /** @type {Set<string>} */
  const used = new Set();
  for (const row of rows) {
    if (row.outcome === null || used.has(row.outcome)) continue;
    used.add(row.outcome);
    const defined = outcomes.filter((o) => o.name === row.outcome);
    if (defined.length === 0) problem("outcome_undefined", row.line, row.outcome);
    else if (defined.length > 1) problem("outcome_duplicate", defined[1].line, row.outcome);
  }
  const [only] = used;
  if (used.size === 1 && only !== "") problem("outcome_uniform", headerLine, only);

  const known = new Set(columns);
  for (const { name, line: at } of placeholdersIn(linesOf(ranges.filter((r) => r.kind !== "repeat")))) {
    if (!known.has(name)) problem("column_unknown", at, name);
  }
  return { line, columns, rows, outcomes, problems };
}

/**
 * What the parser read from the "Repeat for" section of `node`, problems included, or `null`
 * without a section. `CaseNode.repeat` is typed `unknown` so the node stays shallow; read it here.
 * @param {Pick<CaseNode, "repeat">} node
 * @returns {RepeatSection | null}
 */
export function repeatSection(node) {
  return /** @type {RepeatSection | undefined} */ (node.repeat) ?? null;
}

/**
 * The table of `node` a project at `version` repeats the case for: `null` below schema_version 11,
 * without a table, or with a broken one, so the case then has one result.
 * @param {CaseNode} node
 * @param {number} version
 * @returns {RepeatSection | null}
 */
export function repeatTable(node, version) {
  const section = repeatSection(node);
  return version >= FIELD_MIN_VERSIONS.repeat_table && section && section.problems.length === 0 ? section : null;
}

/**
 * `text` with each `<Column>` replaced by the row's value in that column, without the backticks and
 * bold markers around it. Any other `<…>` stays.
 * @param {string} text
 * @param {Readonly<Record<string, string>>} values
 * @returns {string}
 */
export function fillRow(text, values) {
  return text.replace(PLACEHOLDER, (whole, name) => (Object.hasOwn(values, name) ? plain(values[name]) : whole));
}

/**
 * A raw `### tc_<8>` block without its "Repeat for" section, so a row is read on its own and the
 * other rows' values are not taken for the Roles it names.
 * @param {string} rawBlock
 * @returns {string}
 */
export function withoutRepeatSection(rawBlock) {
  const lines = rawBlock.replace(/\r\n?/g, "\n").split("\n");
  const repeated = caseSectionRanges(markFences(lines)).filter((range) => range.kind === "repeat");
  return lines.filter((_, i) => !repeated.some((range) => i >= range.start && i < range.end)).join("\n");
}

/**
 * The Rules a row checks: its `Rule` cell, or every Rule in `verifies` without one.
 * @param {Pick<RepeatRow, "rules">} row
 * @param {readonly string[]} verifies
 * @returns {string[]}
 */
export function rowRules(row, verifies) {
  return row.rules.length > 0 ? [...row.rules] : [...verifies];
}
