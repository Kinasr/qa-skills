// @ts-check
// The `drift` result and its Markdown (ADR-0087): how findings become an exit code, and the page a
// pull request shows. Pure. The Markdown is rendered from the finished, already scrubbed result.

/** @import { ChosenBy, QaBranchChoice } from "./drift-branch.mjs" */
/** @import { PossiblyAffected } from "./drift-code.mjs" */
/** @import { ChangedLink, DriftChangedLinks, LinkOwner } from "./drift-links.mjs" */

/**
 * One thing `drift` found. `message` is a whole sentence without its location. `path` is relative
 * to the repository that holds it; `slug` names a source repository. `downgraded` marks a failure
 * that `--warn-only` turned into a warning.
 * @typedef {{
 *   code: string,
 *   message: string,
 *   path?: string,
 *   line?: number,
 *   ids?: string[],
 *   slug?: string,
 *   ref?: string,
 *   downgraded?: true,
 * }} DriftFinding
 */

/** @typedef {"failures" | "cannot_run" | "warnings" | "skipped"} FindingGroup */
/** @typedef {Record<FindingGroup, DriftFinding[]>} DriftFindings */

/**
 * What one repository was compared with. `repository` is `.qa/` or a source repository's slug.
 * @typedef {{
 *   repository: string,
 *   ref: string,
 *   commit: string,
 *   merge_base: string,
 *   head: string,
 *   chosen_by: ChosenBy,
 *   reason: string,
 * }} DriftComparison
 */

/**
 * The cases reached by Rules changed since the merge base, or `null` when they could not be worked
 * out. `dismissed` and `confirmed` count cases whose stored verdict still applies.
 * @typedef {{ changed_rules: string[], without_verdict: string[], dismissed: number, confirmed: number }} DriftAffected
 */

/**
 * @typedef {{
 *   result: "passed" | "failed" | "cannot_run",
 *   warn_only: boolean,
 *   compared: DriftComparison[],
 *   qa_branch: (QaBranchChoice & { checked_out: boolean }) | null,
 *   affected: DriftAffected | null,
 *   changed_links: DriftChangedLinks | null,
 *   possibly_affected: PossiblyAffected | null,
 * } & DriftFindings} DriftReport
 */

/** The most entries the Markdown lists for one kind of finding; the JSON has them all. */
const MAX_LISTED = 20;

/** @type {Readonly<Record<string, string>>} */
const TITLES = Object.freeze({
  automation_key_missing: "Bound to an automation key that isn't in the code",
  automation_key_duplicate: "Automation keys used by more than one test",
  automation_key_repeated: "Automation keys in more than one place",
  automation_key_invalid: "Malformed automation keys in the code",
  automation_unclaimed: "Automation keys no case claims",
  test_unkeyed: "Tests without an automation key",
  case_affected: "Affected cases with no verdict",
  code_unaudited: "Changed code no active audit covers",
  rule_uncovered: "Rules without a case",
  stack_agent_assisted: "Agent-assisted test stack",
  qa_branch_differs: "A different `.qa/` branch is checked out",
});

/** @type {ReadonlyArray<[FindingGroup, string]>} */
const GROUPS = [["failures", "Failures"], ["cannot_run", "Could not be checked"], ["warnings", "Warnings"], ["skipped", "Skipped"]];

/**
 * Applies `--warn-only` and works out the result: a failure or anything that could not be checked
 * exits 1. `--warn-only` never touches what could not be checked.
 * @param {DriftFindings} found
 * @param {boolean} warnOnly
 * @returns {{ exit: 0 | 1, result: DriftReport["result"], findings: DriftFindings }}
 */
export function settleFindings(found, warnOnly) {
  const findings = warnOnly
    ? { ...found, failures: [], warnings: [...found.failures.map((f) => ({ ...f, downgraded: /** @type {const} */ (true) })), ...found.warnings] }
    : found;
  const result = findings.failures.length ? "failed" : findings.cannot_run.length ? "cannot_run" : "passed";
  return { exit: result === "passed" ? 0 : 1, result, findings };
}

/** @param {string} text */
const oneLine = (text) => text.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ");

/** @param {string} text */
const escapeMarkup = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/[\\`*_[\]|#!]/g, "\\$&");

/**
 * Text safe to place in Markdown: one line, with markup outside code spans escaped.
 * @param {string} text
 * @returns {string}
 */
export function markdownText(text) {
  return oneLine(text).split(/(`[^`]*`)/).map((part, i) => (i % 2 ? part : escapeMarkup(part))).join("");
}

/**
 * A Rule or case title safe to place in Markdown. Its backticks are escaped too: `markdownText`
 * would keep what is between them unescaped, which Markdown does not always read as code.
 * @param {string} title
 */
const titleText = (title) => escapeMarkup(oneLine(title));

/** @param {string} value */
const code = (value) => `\`${value.replace(/[`\u0000-\u001f\u007f\u2028\u2029]+/g, " ")}\``;

/** @param {number} n @param {string} noun */
const count = (n, noun) => `${n} ${noun}${n === 1 ? "" : "s"}`;

/**
 * `items` as Markdown list lines, cut after `max` with the number left out.
 * @param {readonly string[]} items
 * @param {number} [max]
 * @returns {string[]}
 */
export function cappedList(items, max = MAX_LISTED) {
  const lines = items.slice(0, max).map((item) => `- ${item}`);
  return items.length > max ? [...lines, `- … and ${items.length - max} more in the JSON output`] : lines;
}

/** @param {DriftFinding} f */
function findingLine(f) {
  const at = f.path === undefined ? null : `${f.slug === undefined ? "" : `${f.slug}:`}${f.path}${f.line === undefined ? "" : `:${f.line}`}`;
  return [...(at === null ? [] : [`${code(at)} `]), markdownText(f.message), ...(f.downgraded ? [" *(a failure without `--warn-only`)*"] : [])].join("");
}

/** The most files, tasks or cases one possibly affected Rule lists in the Markdown. */
const MAX_NAMED = 5;

/** @param {readonly string[]} items */
const named = (items) => `${items.slice(0, MAX_NAMED).map(code).join(", ")}${items.length > MAX_NAMED ? ` and ${items.length - MAX_NAMED} more` : ""}`;

/**
 * A case or Rule by ID, with its title when it has one.
 * @param {string} id
 * @param {string} title
 */
const idAndTitle = (id, title) => `${code(id)}${title ? ` ${titleText(title)}` : ""}`;

/** @param {ChangedLink} l */
const linkLine = (l) => `${code(l.link)} ${l.change} ${idAndTitle(l.rule, l.title)}`;

/**
 * One case or Rule with its changed links nested under it.
 * @param {string} id
 * @param {"case" | "Rule"} noun
 * @param {LinkOwner} owner
 */
function ownerItem(id, noun, { title, status, links }) {
  const note = { added: ` (new ${noun})`, deleted: ` (deleted ${noun})`, changed: "" }[status];
  return [`${idAndTitle(id, title)}${note}`, ...cappedList(links.map(linkLine)).map((line) => `  ${line}`)].join("\n");
}

/**
 * The section for Rules renamed and Rule links changed since the merge base; none when nothing did.
 * @param {DriftChangedLinks} changed
 * @returns {string[]}
 */
function changedLinkLines({ renamed, cases, rules }) {
  /** @type {Array<[string, string[]]>} */
  const groups = [
    ["Renamed Rules", renamed.map((r) => `${code(r.rule)}: ${titleText(r.before)} → ${titleText(r.after)}`)],
    ["Cases", cases.map((c) => ownerItem(c.case, "case", c))],
    ["Rule dependencies", rules.map((r) => ownerItem(r.rule, "Rule", r))],
  ];
  const lines = groups.flatMap(([heading, items]) => (items.length ? ["", `**${heading}** (${items.length})`, "", ...cappedList(items)] : []));
  return lines.length ? ["", "### Changed Rule links", ...lines] : [];
}

/**
 * The section for Rules that audits connect to changed code.
 * @param {PossiblyAffected} possibly
 * @returns {string[]}
 */
function possiblyAffectedLines({ total, changed_files, matched_files, rules }) {
  const lines = ["", "### Possibly affected", ""];
  if (changed_files === 0) return [...lines, "No application code changed."];
  if (matched_files === 0) return [...lines, `No audit lists ${changed_files === 1 ? "the changed file" : `any of the ${changed_files} changed files`}, so no Rule could be connected to them.`];
  const matched = `Audits list ${matched_files} of the ${count(changed_files, "changed file")}`;
  if (total === 0) return [...lines, `${matched}, but none of the Rules they touched still exists.`];
  lines.push(`${matched}. An audit says which files and which Rules one task touched, not which file belongs to which Rule, so check whether each match is real.`);
  lines.push("", `**${count(total, "Rule")}**${total > rules.length ? `, the top ${rules.length} shown` : ""}`, "");
  for (const { rule, title, cases, files, tasks } of rules) {
    lines.push(`- ${idAndTitle(rule, title)}: ${cases.length ? named(cases) : "no other case"}. From ${named(files)} in ${named(tasks)}`);
  }
  return lines;
}

/**
 * @param {DriftReport} report
 * @returns {string}
 */
export function renderDriftMarkdown(report) {
  const outcome = { passed: "passed", failed: "failed", cannot_run: "could not check everything" }[report.result];
  const lines = [
    `## Drift check ${outcome}`,
    "",
    [count(report.failures.length, "failure"), `${report.cannot_run.length} not checked`, count(report.warnings.length, "warning"), `${report.skipped.length} skipped`].join(" · "),
  ];
  if (report.qa_branch) lines.push("", `${markdownText(report.qa_branch.message)}.`);
  if (report.compared.length > 0) {
    lines.push("", "### Compared with", "", ...report.compared.map((c) => (
      `- ${code(c.repository)}: ${code(c.ref)} at ${code(c.commit.slice(0, 12))}, from merge base ${code(c.merge_base.slice(0, 12))} (${markdownText(c.reason)})`)));
  }
  for (const [group, heading] of GROUPS) {
    if (report[group].length === 0) continue;
    lines.push("", `### ${heading}`);
    /** @type {Map<string, DriftFinding[]>} */
    const byCode = new Map();
    for (const f of report[group]) byCode.set(f.code, [...(byCode.get(f.code) ?? []), f]);
    for (const [key, found] of byCode) {
      lines.push("", `**${TITLES[key] ?? key.replace(/_/g, " ")}** (${found.length})`, "", ...cappedList(found.map(findingLine)));
    }
  }
  if (report.changed_links) lines.push(...changedLinkLines(report.changed_links));
  if (report.possibly_affected) lines.push(...possiblyAffectedLines(report.possibly_affected));
  const { affected } = report;
  if (affected && affected.dismissed + affected.confirmed > 0) {
    lines.push("", `${count(affected.dismissed, "affected case")} already dismissed and ${affected.confirmed} confirmed by a verdict that still applies.`);
  }
  return `${lines.join("\n")}\n`;
}
