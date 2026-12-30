// @ts-check
// The result of one manual Execution, worked out from its evidence (ADR-0096): the report its Tester
// submitted and what its guard logged. Nobody else says how it went.
//
//   readTesterReport(text, rowNames)         the report's texts, or what is wrong with its form
//   evidenceProblems(report, guard)          what its results claim that the guard doesn't show
//   lengthProblems(report)                   its texts that are too long
//   deriveResult({report, guard, item, conventions})
//                                            the Case's result, for `execute record` and `ingest`
//
// `tester report` makes the same three checks, so a Tester learns of a problem while its page is open.
// The functions here read and change nothing.
import { isMap, parseYaml } from "../dialect.mjs";
import { GUARD_ONLY_STOPS, STOP_TEXTS, guardOutcome } from "../execution-guard.mjs";
import { EXECUTION_TEXT_MAX } from "./execution-schema.mjs";
import { mockedRoutes } from "./mocked-routes.mjs";
import { normalizeText } from "./parse.mjs";
import { worstStatus } from "./row-results.mjs";

/** @import { ConventionsSection } from "../conventions-parse.mjs" */
/** @import { ExecutionGuard, ExecutionGuardStop, ExecutionLogEntry } from "../execution-guard.mjs" */
/** @import { ManualQueueItem, RecordedCase, RecordedRow } from "./run-journal.mjs" */

/** @typedef {"passed" | "failed" | "blocked"} ReportResult */
/** @typedef {{ line?: number, message: string }} ReportProblem */

/**
 * What a report says of one Case, or of one row: its result, and the texts that result has.
 * @typedef {{ result: ReportResult, expected?: string, seen?: string, reason?: string, why?: string }} Judged
 */

/**
 * A Tester's report. With `rows`, each row holds its own texts and the Case has none.
 * @typedef {Judged & { reached: number, evidence?: string, rows?: Array<Judged & { name: string }> }} TesterReport
 */

/**
 * What a guard says, as far as a result needs it. A guard is read from disk, so any part may be missing.
 * @typedef {Partial<Pick<ExecutionGuard, "used" | "stopped" | "sessions" | "log">>} GuardEvidence
 */

const MAX_REPORT_BYTES = 262144;

/** The texts each result has, all of them needed. A text of another result is refused. */
const TEXTS = Object.freeze({
  passed: /** @type {const} */ (["seen"]),
  failed: /** @type {const} */ (["expected", "seen"]),
  blocked: /** @type {const} */ (["reason", "why"]),
});
const TEXT_FIELDS = /** @type {const} */ (["expected", "seen", "reason", "why"]);
const LABELS = /** @type {const} */ ({ Expected: "expected", Seen: "seen", Why: "why", Evidence: "evidence" });
const LABEL_RULE = "Labels must be `Expected`, `Seen`, `Why`, or `Evidence`, at most once each.";

/** How a problem names a text of the whole Case: `reason` is in the header, the others are labels. */
const CASE_NAMES = { expected: "`**Expected.**`", seen: "`**Seen.**`", reason: "`reason`", why: "`**Why.**`" };

/** Commands that only set up or clear a mock: they never reach the application. */
const MOCK_COMMANDS = new Set(["route", "unroute"]);

/** @type {(value: unknown) => value is ReportResult} */
const isResult = (value) => typeof value === "string" && Object.hasOwn(TEXTS, value);
/**
 * Whether `value` says something: a text without a letter or a digit doesn't.
 * @param {unknown} value
 */
const hasText = (value) => typeof value === "string" && /[\p{L}\p{N}]/u.test(value);

/**
 * The rows of a "Repeat for" Case that its Tester runs. A row blocked at planning is not one.
 * @param {Pick<ManualQueueItem, "rows">} item
 * @returns {string[]}
 */
export const runnableRows = (item) => (item.rows ?? []).flatMap((row) => (row.blocked ? [] : [row.name]));

/**
 * What is wrong with the texts beside one result.
 * @param {ReportResult} result
 * @param {Record<string, unknown>} texts
 * @param {(field: typeof TEXT_FIELDS[number]) => string} nameOf
 * @param {string} subject
 * @returns {string[]}
 */
function textProblems(result, texts, nameOf, subject) {
  const wanted = /** @type {readonly string[]} */ (TEXTS[result]);
  return TEXT_FIELDS.flatMap((field) => {
    if (wanted.includes(field)) return hasText(texts[field]) ? [] : [`${subject} requires non-empty ${nameOf(field)}.`];
    return texts[field] === undefined ? [] : [`${subject} must not include ${nameOf(field)}.`];
  });
}

/**
 * The `rows` of a report's header: one result with its texts for each row, and `result` the worst.
 * @param {unknown} raw
 * @param {unknown} result
 * @param {readonly string[]} rowNames
 * @returns {{ rows?: Array<Judged & { name: string }>, problems: string[] }}
 */
function readRows(raw, result, rowNames) {
  if (rowNames.length === 0) return { problems: raw === undefined ? [] : ["`rows` is only for a brief with a `## Rows` section."] };
  const each = { problems: [`\`rows\` must give \`name\` and \`result\` (\`passed\`, \`failed\` or \`blocked\`) once for each of: ${rowNames.join(", ")}.`] };
  if (!Array.isArray(raw) || raw.length !== rowNames.length) return each;
  if (!raw.every((row) => isMap(row) && rowNames.some((name) => name === row.name) && isResult(row.result))) return each;
  const rows = /** @type {Array<Judged & { name: string }>} */ (raw);
  if (new Set(rows.map((row) => row.name)).size !== rowNames.length) return each;
  const known = ["name", "result", ...TEXT_FIELDS];
  const problems = rows.flatMap((row) => [
    ...textProblems(row.result, row, (field) => `\`${field}\` text`, `Row \`${row.name}\` is \`${row.result}\`, so it`),
    ...Object.keys(row).filter((key) => !known.includes(key)).map((key) => `Row \`${row.name}\` has \`${key}\`, which no row takes.`),
  ]);
  const worst = worstStatus(rows.map((row) => row.result));
  if (result !== worst) problems.push(`\`result\` must be \`${worst}\`, the worst row result.`);
  return { rows, problems };
}

/**
 * Reads a Tester's report and checks its form. Whether the guard bears it out is `evidenceProblems`.
 * @param {string} text
 * @param {readonly string[]} [rowNames] The rows the Tester runs, for a "Repeat for" Case.
 * @returns {{ ok: true, report: TesterReport } | { ok: false, problems: ReportProblem[] }}
 */
export function readTesterReport(text, rowNames = []) {
  /** @param {string} message @param {number} [line] */
  const no = (message, line) => ({ ok: /** @type {const} */ (false), problems: [{ ...(line !== undefined && { line }), message }] });
  if (Buffer.byteLength(text, "utf8") > MAX_REPORT_BYTES) return no(`Report exceeds ${MAX_REPORT_BYTES} bytes.`);
  const lines = normalizeText(text).split("\n");
  const open = lines.findIndex((l) => l.trim() !== "");
  if (open < 0 || lines[open].trim() !== "```yaml") return no("Report must open with a `yaml` fenced block.", Math.max(open, 0) + 1);
  const close = lines.findIndex((l, i) => i > open && l.trim() === "```");
  if (close < 0) return no("Report `yaml` fenced block is never closed.", open + 1);

  const yaml = parseYaml(lines.slice(open + 1, close).join("\n"), open + 2);
  /** @type {ReportProblem[]} */
  const problems = yaml.errors.map((err) => ({ line: err.line, message: `Invalid YAML in report header: ${err.message}` }));
  const at = (/** @type {string} */ key) => yaml.keyLines[key] ?? open + 2;
  const { result, reached, reason, rows: rawRows } = yaml.data;
  if (!isResult(result)) {
    problems.push({ line: at("result"), message: "`result` must be `passed`, `failed`, or `blocked`." });
  }
  if (!Number.isSafeInteger(reached) || /** @type {number} */ (reached) < 0) {
    problems.push({ line: at("reached"), message: "`reached` must be a non-negative integer." });
  } else if ((result === "passed" || result === "failed") && /** @type {number} */ (reached) < 1) {
    problems.push({ line: at("reached"), message: "A `passed` or `failed` report must have `reached >= 1`." });
  }
  const { rows, problems: rowProblems } = readRows(rawRows, result, rowNames);
  problems.push(...rowProblems.map((message) => ({ line: at("rows"), message })));

  /** @type {{ expected?: string, seen?: string, why?: string, evidence?: string }} */
  const sections = {};
  /** @type {keyof typeof sections | null} */
  let current = null;
  for (let i = close + 1; i < lines.length; i++) {
    const lineText = lines[i];
    if (/^\s*(?:```|~~~)/.test(lineText) || /^#{1,6}(?:\s|$)/.test(lineText)) {
      problems.push({ line: i + 1, message: "Report prose after the `yaml` block must not contain headings or code fences." });
      continue;
    }
    const label = /^\*\*([^*]+)\.\*\*\s*(.*)$/.exec(lineText);
    if (label) {
      const field = Object.hasOwn(LABELS, label[1]) ? LABELS[/** @type {keyof typeof LABELS} */ (label[1])] : null;
      if (field === null || sections[field] !== undefined) problems.push({ line: i + 1, message: LABEL_RULE });
      else {
        sections[field] = label[2];
        current = field;
      }
    } else if (current) {
      sections[current] = `${sections[current]}\n${lineText}`;
    } else if (lineText.trim() !== "") {
      problems.push({ line: i + 1, message: "Report prose must open with a label (`**Expected.**`, `**Seen.**`, `**Why.**`, or `**Evidence.**`)." });
    }
  }

  const { evidence, ...labelled } = sections;
  const texts = { ...labelled, ...(reason !== undefined && { reason }) };
  if (rowNames.length > 0) {
    for (const field of TEXT_FIELDS) {
      if (field in texts) problems.push({ line: field === "reason" ? at("reason") : close + 1, message: `With \`rows\`, each row holds its own \`${field}\`: leave out ${CASE_NAMES[field]}.` });
    }
  } else if (isResult(result)) {
    problems.push(...textProblems(result, texts, (field) => CASE_NAMES[field], `A \`${result}\` report`).map((message) => ({ line: close + 1, message })));
  }
  if (problems.length > 0) return { ok: false, problems };

  /** @param {Judged} judged @returns {Judged} */
  const trimmed = (judged) => ({
    result: judged.result,
    ...Object.fromEntries(TEXTS[judged.result].flatMap((field) => {
      const value = /** @type {Judged} */ (judged)[field];
      return value === undefined ? [] : [[field, value.trim()]];
    })),
  });
  return {
    ok: true,
    report: {
      ...trimmed(/** @type {Judged} */ ({ result, ...texts })),
      reached: /** @type {number} */ (reached),
      ...(evidence?.trim() && { evidence: evidence.trim() }),
      ...(rows && { rows: rows.map((row) => ({ name: row.name, ...trimmed(row) })) }),
    },
  };
}

/** @param {GuardEvidence} guard @returns {ExecutionLogEntry[]} */
const logOf = (guard) => (Array.isArray(guard.log) ? guard.log.filter(isMap) : []);
/** @param {GuardEvidence} guard */
const stopOf = (guard) => guardOutcome(/** @type {ExecutionGuard} */ (guard)).stopped;

/**
 * How many commands of the Tester worked, `route` and `unroute` aside. A refused or failed command,
 * and one that lost the page, did not. A request the application answered did, whatever its status,
 * and so did a look for a text that wasn't there: both show the application.
 * @param {GuardEvidence} guard
 * @returns {number}
 */
export const successfulActions = (guard) => logOf(guard).filter((entry) => entry.status === "ok" && !MOCK_COMMANDS.has(entry.cmd)).length;

/**
 * Whether anything the Tester did may have reached the application. A failed command counts, and so
 * does one that was cut off before it was logged: neither says how far it got. A refused command
 * doesn't, unless it opened the page first, and neither does a browser that never got to the target.
 * @param {GuardEvidence} guard
 * @returns {boolean}
 */
export function reachedApplication(guard) {
  const log = logOf(guard);
  return log.some((entry) => entry.status !== "refused" && !MOCK_COMMANDS.has(entry.cmd) && entry.code !== "unreachable")
    || guardOutcome(/** @type {ExecutionGuard} */ (guard)).used > log.length
    || (Array.isArray(guard.sessions) && guard.sessions.some((session) => session?.kind !== "header-only" && session?.setup === true && session.blank !== true));
}

/** @param {TesterReport} report @returns {Judged[]} The results a report gives: its own, or its rows'. */
const judgedOf = (report) => report.rows ?? [report];

/**
 * What a report claims that its guard doesn't bear out: a result other than Blocked after a stop, a
 * stop that never was, and a pass or a failure without one action that worked.
 * @param {TesterReport} report
 * @param {GuardEvidence} guard
 * @returns {ReportProblem[]}
 */
export function evidenceProblems(report, guard) {
  const stop = stopOf(guard);
  const judged = judgedOf(report);
  if (stop) {
    if (judged.every((one) => one.result === "blocked" && one.reason === stop)) return [];
    return [{ message: `The guard stopped this Execution (\`${stop}\`), so ${report.rows ? "`result` and every row" : "`result`"} must be \`blocked\`, with \`reason: "${stop}"\`. Put what you saw before it in ${report.rows ? "`why`" : "`**Why.**`"}.` }];
  }
  /** @type {ReportProblem[]} */
  const problems = judged
    .filter((one) => GUARD_ONLY_STOPS.includes(/** @type {ExecutionGuardStop} */ (one.reason)))
    .map((one) => ({ message: `Reason \`${one.reason}\` can only be reported when the guard stopped with it.` }));
  if (judged.some((one) => one.result !== "blocked") && successfulActions(guard) < 1) {
    problems.push({ message: "`passed` or `failed` needs at least one command that worked, other than `route` and `unroute`." });
  }
  return problems;
}

/**
 * The texts of a report that are too long. They are counted as they are saved, with credentials masked.
 * @param {TesterReport} report A report whose credentials are masked.
 * @returns {ReportProblem[]}
 */
export function lengthProblems(report) {
  const tooLong = (/** @type {string | undefined} */ text, /** @type {string} */ name) =>
    (text !== undefined && text.length > EXECUTION_TEXT_MAX ? [{ message: `${name} has ${text.length} characters, and ${EXECUTION_TEXT_MAX} is the most: shorten it.` }] : []);
  return [
    ...TEXT_FIELDS.flatMap((field) => tooLong(report[field], CASE_NAMES[field])),
    ...tooLong(report.evidence, "`**Evidence.**`"),
    ...(report.rows ?? []).flatMap((row) => TEXT_FIELDS.flatMap((field) => tooLong(row[field], `\`${field}\` of row \`${row.name}\``))),
  ];
}

/** Why it is blocked, or null: a report with rows says that in each row only. @param {Judged | undefined} judged */
const blockOf = (judged) => (judged?.reason === undefined ? null : `${judged.reason}: ${judged.why}`);

/** @param {Judged} judged */
const inWords = (judged) => `\`${judged.result}\`${blockOf(judged) === null ? "" : ` (${blockOf(judged)})`}`;

/**
 * The texts of one Case or row, as a record keeps them: `actual` holds why it is blocked.
 * @param {Judged | undefined} judged
 * @param {string | null} [blocked] Why it is blocked, when that isn't the Tester's to say.
 * @returns {{ expected: string | null, seen: string | null, actual: string | null }}
 */
const recordedTexts = (judged, blocked = null) => ({
  expected: judged?.expected ?? null,
  seen: judged?.seen ?? null,
  actual: blocked ?? blockOf(judged),
});

/**
 * The result of an Execution, from its Tester's report and its guard.
 *
 * With a valid report, `problems` is null and the result is the report's. When the guard stopped the
 * Execution, that stop decides instead, whatever the report says. Without a valid report, `problems`
 * says why, and the result is what is left to say: Blocked when a command may have reached the
 * application, else `incomplete`. A row blocked at planning blocks its Case in every result.
 * @param {{ report: string | null, guard: GuardEvidence | null, item: Pick<ManualQueueItem, "case_id" | "case_text" | "rows">, conventions: readonly ConventionsSection[] }} evidence
 *   `report` is the saved report, null when there is none. `guard` is null when it can't be read:
 *   then nothing shows that the Tester never acted. `conventions` are the Run's: with the Case's text
 *   they say which mocks were named.
 * @returns {{ result: RecordedCase, problems: ReportProblem[] | null, acted: boolean }}
 */
export function deriveResult({ report: text, guard, item, conventions }) {
  const names = runnableRows(item);
  const stop = guard && stopOf(guard);
  const acted = guard === null || reachedApplication(guard);
  const actions = guard === null ? 0 : successfulActions(guard);
  const routes = guard === null ? undefined : mockedRoutes(logOf(guard), { case_text: item.case_text, conventions });

  /**
   * @param {RecordedCase["status"]} status
   * @param {Omit<RecordedCase, "id" | "status" | "actions" | "routes" | "rows">} texts
   * @param {RecordedRow[]} rows
   * @returns {RecordedCase}
   */
  const caseOf = (status, texts, rows) => ({
    id: item.case_id,
    // `status` is already the worst of the rows that ran.
    status: /** @type {RecordedCase["status"]} */ (worstStatus([status, ...(item.rows?.some((row) => row.blocked) ? ["blocked"] : [])])),
    actions,
    ...(routes && { routes }),
    ...texts,
    ...(item.rows && { rows }),
  });

  /** @type {ReportProblem[]} */
  let problems;
  if (text === null) problems = [{ message: "Its Tester has submitted no report." }];
  else if (guard === null) problems = [{ message: "What the guard logged can't be read, so nothing bears the report out." }];
  else {
    const read = readTesterReport(text, names);
    problems = read.ok ? lengthProblems(read.report) : read.problems;
    if (read.ok && problems.length === 0) {
      const { report } = read;
      const unproven = evidenceProblems(report, guard);
      // The guard's stop decides. A Tester can only get here by acting after its report was accepted.
      const stopped = stop && unproven.length > 0
        ? (/** @type {Judged} */ judged) => `${stop}: ${STOP_TEXTS[stop]}. The Tester had reported ${inWords(judged)}.`
        : null;
      if (stopped || unproven.length === 0) {
        const rows = names.map((name) => {
          const row = /** @type {Judged & { name: string }} */ (report.rows?.find((r) => r.name === name));
          return { name, status: stopped ? /** @type {const} */ ("blocked") : row.result, ...recordedTexts(row, stopped?.(row)) };
        });
        return {
          result: caseOf(stopped ? "blocked" : report.result, { ...recordedTexts(report, stopped?.(report)), evidence: report.evidence ?? null }, rows),
          problems: null,
          acted,
        };
      }
      problems = unproven;
    }
  }

  const status = acted ? /** @type {const} */ ("blocked") : /** @type {const} */ ("incomplete");
  const why = [stop && `${stop}: ${STOP_TEXTS[stop]}`, acted && "It acted without a valid report"].filter(Boolean).join(". ");
  const texts = { expected: null, seen: null, actual: why === "" ? null : `${why}.` };
  return { result: caseOf(status, { ...texts, evidence: null }, names.map((name) => ({ name, status, ...texts }))), problems, acted };
}
