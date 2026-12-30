// @ts-check
// The Automation run's rules: a stack adapter reports one ordered-attempt list per
// instance, and this module turns that map into one Automation result. It knows no tool, so the
// Gradle and Maven adapters reuse it unchanged.
//
// The rules, computed from the per-instance map:
//   - an attempt fails when any instance failed at it;
//   - Failed when every attempt failed (one variant that always fails is not Flaky);
//   - Flaky only when one instance both failed and passed at some point;
//   - a Blocked attempt with no pass/fail mix makes the result Blocked;
//   - a runner-level reason (`runner-error`, `no-result`) Blocks the whole Automation.
import { scrubPageText, stripAnsi } from "./credentials.mjs";
import { AUTOMATION_DIAGNOSTIC_CAP, AUTOMATION_DIAGNOSTICS_MAX } from "./runners/descriptors.mjs";

/** @import { KnownSecretInput } from "./credentials.mjs" */

/**
 * @typedef {"no-command" | "runner-error" | "no-result" | "skipped" | "not-run"} AutomationBlockedReason
 */

/**
 * One attempt at an instance: passed, failed, or Blocked with the reason.
 * @typedef {{
 *   result: "passed" | "failed" | "blocked",
 *   reason?: AutomationBlockedReason,
 * }} AutomationAttempt
 */

/**
 * What a tool's parser reports for one requested Automation, before the attempt rules:
 * `instances` maps each instance id to its ordered attempts.
 * `names`, given when the caller asks for them (`namesRows`), holds what the runner calls each
 * instance, most literal first: the name as reported, then without the runner's own decoration.
 * `rowsDeclared` marks names that are row names by the report's own format.
 * `attempts` holds the Automation's own attempts, for a report whose instances can't be lined up
 * attempt by attempt: one entry can stand for several, or be missing from a later run.
 * @typedef {{
 *   instances: Record<string, AutomationAttempt[]>,
 *   attempts?: AutomationAttempt[],
 *   reason?: AutomationBlockedReason,
 *   diagnostics: string[],
 *   names?: Record<string, string[]>,
 *   rowsDeclared?: boolean,
 * }} RunnerResult
 */

/**
 * One "Repeat for" row's result from a linked test's run.
 * @typedef {{ name: string, status: AutomationResult["result"], diagnostics: string[] }} AutomationRowResult
 */

/**
 * The test the CLI asks the runner to run, from the code index.
 * @typedef {{
 *   id: string,
 *   stack: string,
 *   file: string,
 *   line: number,
 *   titles: string[],
 *   literal: boolean,
 *   tagged: boolean,
 *   package?: string,
 * }} AutomationSelection
 */

/**
 * The selection of a test found by its key's place in the text, on a stack no adapter reads (ADR-0089).
 * @param {string} key
 * @param {string} stack
 * @param {{ file: string, line: number }} place
 * @returns {AutomationSelection}
 */
export const selectionAt = (key, stack, { file, line }) => ({ id: key, stack, file, line, titles: [], literal: false, tagged: false });

/**
 * One Automation result, as the record's `automation:` entry holds it.
 * @typedef {{
 *   id: string,
 *   stack: string,
 *   selector: string,
 *   result: "passed" | "failed" | "flaky" | "blocked",
 *   reason?: AutomationBlockedReason,
 *   attempts: AutomationAttempt[],
 *   diagnostics: string[],
 *   target?: "own",
 * }} AutomationResult
 */

// Redacted before it is cut: a credential spanning the cut would otherwise reach the record, where
// `check-file` refuses it. One line, with each backslash shown as `/`.
/**
 * @param {unknown} text
 * @param {readonly KnownSecretInput[]} [knownSecrets]
 * @returns {string}
 */
function diagnostic(text, knownSecrets = []) {
  const clean = stripAnsi(text);
  const swept = scrubPageText(clean, knownSecrets).split("\n").join(" ");
  const safe = swept.replaceAll("\\", "/").replace(/[\r\n]+/g, " ").trim();
  return safe.length > AUTOMATION_DIAGNOSTIC_CAP ? `${safe.slice(0, AUTOMATION_DIAGNOSTIC_CAP - 1).trimEnd()}…` : safe;
}

/**
 * The ordered attempts of the Automation, one per attempt number, plus what the result rules need
 * to know. An instance that reported no attempt at that number (an unstarted project of an
 * interrupted run) contributes nothing to it.
 * @param {Record<string, AutomationAttempt[]>} instances
 * @returns {{ attempts: AutomationAttempt[], mixed: boolean, blocked: AutomationAttempt | undefined, everyFailed: boolean }}
 */
export function attemptRules(instances) {
  const lists = Object.values(instances);
  const count = Math.max(0, ...lists.map((attempts) => attempts.length));
  /** @type {AutomationAttempt[]} */
  const attempts = [];
  for (let i = 0; i < count; i++) {
    const at = lists.flatMap((list) => (i < list.length ? [list[i]] : []));
    if (!at.length) continue;
    if (at.some((attempt) => attempt.result === "failed")) attempts.push({ result: "failed" });
    else {
      const blocked = at.find((attempt) => attempt.result === "blocked");
      if (blocked) attempts.push({ result: "blocked", reason: blocked.reason ?? "runner-error" });
      else attempts.push({ result: "passed" });
    }
  }
  const mixed = lists.some((list) => list.some((a) => a.result === "passed") && list.some((a) => a.result === "failed"));
  return {
    attempts,
    mixed,
    blocked: attempts.find((attempt) => attempt.result === "blocked"),
    everyFailed: attempts.length > 0 && attempts.every((attempt) => attempt.result === "failed"),
  };
}

/**
 * The result the attempt rules give a set of instances, with no runner-level reason.
 * @param {ReturnType<typeof attemptRules>} rules
 * @returns {AutomationResult["result"]}
 */
function resultOfRules({ mixed, blocked, everyFailed }) {
  if (everyFailed) return "failed";
  if (mixed) return "flaky";
  return blocked ? "blocked" : "passed";
}

/**
 * The results of a parameterised test by row: each instance belongs to the row whose name is
 * exactly one of its names, and a row with no instance is Blocked, never passed. `rows` is `null`
 * when the test reports no row names, and nothing is guessed. `unknown` lists reported names that
 * are no row: every one once a row is reported, else only when several differing names matched none.
 * A blank name, such as a failure outside any test, is not one of them.
 * @param {RunnerResult} parsed
 * @param {readonly string[]} expected The row names of the table.
 * @param {readonly KnownSecretInput[]} [knownSecrets]
 * @returns {{ rows: AutomationRowResult[] | null, unknown: string[] }}
 */
export function rowResults(parsed, expected, knownSecrets = []) {
  /** @type {Map<string, string[]>} */
  const idsByRow = new Map();
  /** @type {Set<string>} */
  const unknown = new Set();
  for (const id of Object.keys(parsed.instances)) {
    const names = parsed.names && Object.hasOwn(parsed.names, id) ? parsed.names[id] : [];
    const row = names.find((name) => expected.includes(name));
    if (row !== undefined) idsByRow.set(row, [...(idsByRow.get(row) ?? []), id]);
    else if (names[0]?.trim()) unknown.add(diagnostic(names[0], knownSecrets));
  }
  if (idsByRow.size === 0 && !parsed.rowsDeclared) return { rows: null, unknown: unknown.size > 1 ? [...unknown] : [] };
  const rows = expected.map((name) => {
    const ids = idsByRow.get(name);
    if (!ids) return { name, status: /** @type {const} */ ("blocked"), diagnostics: ["The test reported no result for this row."] };
    const messages = parsed.diagnostics.filter((line) => ids.some((id) => line.startsWith(`${id}: `)));
    return {
      name,
      status: resultOfRules(attemptRules(Object.fromEntries(ids.map((id) => [id, parsed.instances[id]])))),
      diagnostics: [...new Set(messages.map((line) => diagnostic(line, knownSecrets)).filter(Boolean))].slice(0, AUTOMATION_DIAGNOSTICS_MAX),
    };
  });
  return { rows, unknown: [...unknown] };
}

/**
 * One Automation's result: its ordered attempts, the result, its Blocked reason, and redacted,
 * bounded diagnostics that name the failing instances.
 * @param {AutomationSelection} selection
 * @param {RunnerResult} parsed
 * @param {string} selector
 * @param {boolean} ownTarget
 * @param {readonly KnownSecretInput[]} [knownSecrets]
 * @returns {AutomationResult}
 */
export function automationResult(selection, parsed, selector, ownTarget, knownSecrets = []) {
  const instances = Object.entries(parsed.instances);
  const rules = attemptRules(parsed.attempts ? { [selection.id]: parsed.attempts } : parsed.instances);
  const { attempts, blocked } = rules;
  const runnerReason = parsed.reason ?? (instances.length ? undefined : "no-result");
  /** @type {AutomationResult["result"]} */
  let result;
  /** @type {AutomationBlockedReason | undefined} */
  let reason;
  if (runnerReason) {
    result = "blocked";
    reason = runnerReason;
    attempts.length = 0;
    attempts.push({ result: "blocked", reason: runnerReason });
  } else {
    result = resultOfRules(rules);
    if (result === "blocked") reason = blocked?.reason;
  }
  const details = [
    ...instances.filter(([, list]) => list.some((attempt) => attempt.result === "failed")).map(([id]) => `Failing instance: ${id}`),
    ...parsed.diagnostics,
  ];
  return {
    id: selection.id,
    stack: selection.stack,
    selector,
    result,
    ...(reason && { reason }),
    attempts,
    diagnostics: [...new Set(details.map((detail) => diagnostic(detail, knownSecrets)).filter(Boolean))].slice(0, AUTOMATION_DIAGNOSTICS_MAX),
    ...(ownTarget && { target: "own" }),
  };
}
