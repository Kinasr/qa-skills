// @ts-check
// The Run journal: the one owner of a Run's state, and the only module that knows how it is kept.
// Everything a Run plans, starts and finishes is in one file written whole, so a command that dies
// leaves either the state before its change or the state after it.
//
//   createRun(runDir, plan)                        the Run `execute plan` planned
//   openRun(runDir)                                the state as it is now, or why it can't be used
//   workAlone(runDir, fn)                          runs `fn` while no other command runs or ends the Run
//   isWorkedOn(runDir)                             whether a command does so now
//   startAutomation(runDir, key, at)               an Automation's test process is about to start
//   finishAutomation(runDir, key, result, facts)   its result, and what it says about the Run
//   markDirty(runDir, warning)                     files changed under the Run; never undone
//   takeExecution(runDir, {notesOf, prepare, at})  puts the next free Execution in flight
//   settleExecution(runDir, id, result)            the result of an Execution in flight
//   requeueExecution(runDir, id, at)               puts its Test Case back in the queue under a new id
//   heldNotes(run, notesOf)                        the Access notes in use, worked out from the
//                                                  Executions in flight and never stored
//
// Every change reads the state again and saves it under the Run directory's lock, so two commands
// never lose each other's change. A change throws a `RunJournalError` when the state can't be used
// or the lock stays busy; `openRun` waits for nobody.
//
// `execute run`, `execute ingest` and `execute release --requeue` also hold a second lock for as long as
// they work. A test they started holds it with them, so after a crash it is free only when that test has
// ended.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { isLockBusyError, withFileLock } from "../file-lock.mjs";
import { readRunFile, writeJsonAtomic } from "../run-dir.mjs";
import { holdWhileTesting, isHeldWhileTesting } from "../runners/process.mjs";

/** @import { ConventionsSection } from "../conventions-parse.mjs" */
/** @import { OriginAlias } from "../credentials.mjs" */
/** @import { TestRunner } from "../runners/descriptors.mjs" */
/** @import { AutomationSelection } from "../test-runner.mjs" */
/** @import { ExecutionInstance } from "./execution-instance.mjs" */
/** @import { ExecutionAutomationEntry, ExecutionMock, ExecutionMode } from "./execution-schema.mjs" */
/** @import { PlanTestHint, UncoveredImpactItem } from "./plan-engine.mjs" */
/** @import { InclusionSource, RiskTier } from "./plan-schema.mjs" */
/** @import { CasePriority } from "./schema.mjs" */
/** @import { ImpactContextEntry } from "./task-plan.mjs" */

/** @typedef {"passed" | "failed" | "blocked" | "incomplete"} RunResultStatus */

/**
 * One login a manual execution opens, in its own session.
 * @typedef {{
 *   role: string | null,
 *   kind: "role" | "default_note" | "unauthenticated",
 *   note_key: string | null,
 *   note_in_shared?: boolean,
 * }} RunLogin
 */

/**
 * One row of a "Repeat for" Case: the values the Tester repeats the Steps with, the logins its
 * actors need, and why it can't run.
 * @typedef {{
 *   name: string,
 *   values: Record<string, string>,
 *   outcome: string | null,
 *   logins: RunLogin[],
 *   blocked?: string,
 * }} RunRow
 */

/**
 * A row's result, worked out from the Tester's evidence (`execution-result.mjs`).
 * @typedef {{ name: string, status: RunResultStatus, expected: string | null, seen: string | null, actual: string | null }} RecordedRow
 */

/**
 * A Case's result, worked out the same way. `actions` counts the Tester's commands that worked, mocks
 * aside, and `actual` says why a result is blocked. `routes` holds the mocks, and is absent when the
 * guard can't be read. A Case with rows has its texts in them.
 * @typedef {{ id: string, status: RunResultStatus, actions: number, routes?: ExecutionMock[], expected: string | null, seen: string | null, actual: string | null, evidence: string | null, rows?: RecordedRow[] }} RecordedCase
 */

/**
 * One manual Execution. `role`, `note_key` and `kind` are the first login's; a `blocked` Case opens
 * no login and is never put in flight. `started_at` is set while it is in flight and stays after.
 * `case_text` is the Case's whole block as it was when the Run was planned, with secrets masked: the
 * only text its Tester gets. `case_digest` is the digest of the same block before masking. The queue
 * holds one Execution for each Case: one that was put back under a new id, its `requeued_as`, is
 * `requeued` and kept in the Run's `requeued` list.
 * @typedef {{
 *   id: string,
 *   case_id: string,
 *   feature: string,
 *   title: string,
 *   case_text: string,
 *   case_digest: string,
 *   priority: CasePriority | null,
 *   risk_tier: RiskTier | null,
 *   inclusion_sources: InclusionSource[] | null,
 *   target: string,
 *   origin: string,
 *   mode: "browser" | "api",
 *   role: string | null,
 *   note_key: string | null,
 *   note_in_shared?: boolean,
 *   resolution_tier: string,
 *   kind: "role" | "default_note" | "unauthenticated",
 *   logins: RunLogin[],
 *   rows?: RunRow[],
 *   blocked?: string,
 *   cap: number,
 *   rule_features: string[],
 *   impact_context?: ImpactContextEntry[],
 *   status: "queued" | "in_flight" | "recorded" | "blocked" | "requeued",
 *   started_at?: string,
 *   result_status?: RunResultStatus,
 *   recorded_cases?: RecordedCase[],
 *   finished_at?: string,
 *   requeued_as?: string,
 * }} ManualQueueItem
 */

/**
 * How `execute plan` fixed an Automation's test: which one, with which `test_runner` settings, and the
 * names of the rows it covers. The settings name environment variables and never hold their values.
 * `problem` says why there is nothing to run.
 * @typedef {{ selection: AutomationSelection, runner: TestRunner, retries: number, row_names: string[] } | { problem: string }} PinnedTest
 */

/**
 * An Automation that has no result yet. One that is `running` with no command working on it was cut off.
 * `starts` counts how often its test was started, each start saved before the test begins.
 * @typedef {{ key: string, case_ids: string[], status: "pending" | "running", test: PinnedTest, started_at?: string, starts?: number }} UnfinishedAutomation
 */

/**
 * An Automation's result. `unknown_rows` holds the names the test reported that no row has.
 * @typedef {Omit<ExecutionAutomationEntry, "status"> & {
 *   status: Exclude<ExecutionAutomationEntry["status"], "incomplete">,
 *   case_ids: string[],
 *   failure_kind?: "target_unreachable" | "test_failure",
 *   unknown_rows?: string[],
 *   started_at?: string,
 * }} FinishedAutomation
 */

/** @typedef {UnfinishedAutomation | FinishedAutomation} RunAutomation */

/**
 * What `execute plan` fixes for a Run, and the state it starts in.
 * `commit_sha` pins the QA/automation repository HEAD (`.qa/` graph + test automation suite, ADR-0085).
 * `conventions` are the team's sections its Testers get, with secrets masked.
 * `codefix_supported` says whether `/qa-codefix` can repair this project's tests.
 * @typedef {{
 *   run_id: string,
 *   root: string,
 *   commit_sha: string,
 *   dirty: boolean,
 *   warnings: string[],
 *   target: { slug: string, origin: string },
 *   target_source?: "shared" | "local",
 *   instance?: ExecutionInstance,
 *   local_override?: boolean,
 *   local_origin_aliases?: readonly OriginAlias[],
 *   allowed_origins: string[],
 *   mode: ExecutionMode,
 *   plan_id: string | null,
 *   task_id: string | null,
 *   task_plan_path?: string | null,
 *   uncovered_impacts?: UncoveredImpactItem[],
 *   created_at: string,
 *   playwright_cli: string | null,
 *   concurrency_cap: number,
 *   codefix_supported: boolean,
 *   automated: RunAutomation[],
 *   manual_queue: ManualQueueItem[],
 *   requeued?: ManualQueueItem[],
 *   test_hints: PlanTestHint[],
 *   conventions: ConventionsSection[],
 * }} RunPlan
 */

/** @typedef {RunPlan & { version: 3 }} Run */

/**
 * The Access notes an Execution needs for itself.
 * @typedef {(item: ManualQueueItem) => string[]} NotesOf
 */

/**
 * Why no Execution can start while some are still open; `open` holds the ids of those in flight:
 * - `cap_reached`: as many are in flight as the Run allows, `cap`, and more are queued;
 * - `accounts_held`: each queued one, in `cases`, needs an Access note that one in flight holds;
 * - `all_started`: none is queued any more.
 * @typedef {{ open: string[] } & (
 *   { reason: "cap_reached", cap: number } |
 *   { reason: "accounts_held", cases: { id: string, case_id: string, held: { access: string, held_by: string }[] }[] } |
 *   { reason: "all_started" }
 * )} Wait
 */

/**
 * Error thrown when a Run's state can't be changed.
 * @typedef {Error & { code: "run_dir_invalid" | "run_busy" | "run_in_progress" }} RunJournalError
 */

const RUN_FILE = "run.json";
const LOCK_FILE = "run.lock";
const WORK_LOCK_FILE = "work.lock";
/** How often a test that keeps being cut off is started. */
const MAX_STARTS = 2;
/** @type {3} */
const RUN_VERSION = 3;
// A change takes milliseconds: a longer wait means the command that holds the lock is stuck.
const LOCK_WAIT_MS = 10_000;

/**
 * @param {RunJournalError["code"]} code
 * @param {string} message
 * @returns {RunJournalError}
 */
const runJournalError = (code, message) => Object.assign(new Error(message), { code });

/**
 * Whether `err` is a `RunJournalError`.
 * @param {unknown} err
 * @returns {err is RunJournalError}
 */
export const isRunJournalError = (err) =>
  err instanceof Error && "code" in err && (err.code === "run_dir_invalid" || err.code === "run_busy" || err.code === "run_in_progress");

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
const isPlainObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The state of the Run in `runDir`, or `hint`, which says why it can't be used and what to do.
 * @param {string} runDir
 * @returns {{ ok: true, run: Run } | { ok: false, hint: string }}
 */
export function openRun(runDir) {
  /** @param {string} hint */
  const no = (hint) => ({ ok: /** @type {const} */ (false), hint });
  if (!existsSync(runDir)) return no(`Run directory \`${runDir}\` does not exist; run \`qa.mjs execute plan\` first.`);
  const read = readRunFile(runDir, RUN_FILE, {
    by: "execute plan",
    restart: "execute plan",
    missing: `\`${runDir}\` holds no Run; run \`qa.mjs execute plan\` first.`,
  });
  if (read.error) return no(read.error);
  const run = read.value;
  if (isPlainObject(run) && typeof run.version === "number" && run.version !== RUN_VERSION) {
    return no(`${run.version < RUN_VERSION ? "An older" : "A newer"} version of qa-skills made the run directory \`${runDir}\`. Plan again with \`qa.mjs execute plan\`.`);
  }
  if (
    !isPlainObject(run) ||
    run.version !== RUN_VERSION ||
    typeof run.run_id !== "string" ||
    run.run_id.trim() === "" ||
    !Array.isArray(run.automated) ||
    !Array.isArray(run.manual_queue)
  ) {
    return no(`The Run in \`${runDir}\` can't be read. Plan again with \`qa.mjs execute plan\`.`);
  }
  if (run.plan_id != null && run.task_id != null) {
    return no(`The Run in \`${runDir}\` names both a Release Plan and a task. Plan again with \`qa.mjs execute plan\`.`);
  }
  return { ok: true, run: /** @type {Run} */ (/** @type {unknown} */ (run)) };
}

/**
 * @param {string} runDir
 * @param {Run} run
 * @returns {void}
 */
const save = (runDir, run) => writeJsonAtomic(join(runDir, RUN_FILE), run);

/**
 * Runs `fn` under the Run directory's lock.
 * @template T
 * @param {string} runDir
 * @param {() => T} fn
 * @returns {T}
 */
function locked(runDir, fn) {
  try {
    return withFileLock(join(runDir, LOCK_FILE), fn, { timeoutMs: LOCK_WAIT_MS });
  } catch (err) {
    if (isLockBusyError(err)) throw runJournalError("run_busy", err.message);
    throw err;
  }
}

const inProgress = (/** @type {string} */ detail) => runJournalError("run_in_progress",
  `Another command is working on this Run: \`execute run\`, \`execute ingest\` or \`execute release --requeue\`. Wait until it has finished; \`execute status\` shows how far it is.${detail}`);

/**
 * Runs `fn` as the only command that runs the Automations of the Run in `runDir` or ends the Run. Asked
 * once: throws `run_in_progress` when another one is at work. After one that was killed, it waits until
 * the test that one started has ended.
 * @template T
 * @param {string} runDir
 * @param {() => T} fn
 * @returns {T}
 */
export function workAlone(runDir, fn) {
  try {
    return holdWhileTesting(join(runDir, WORK_LOCK_FILE), () => {
      // A command that asked `isWorkedOn` before this one held it may still be saving its change.
      locked(runDir, () => undefined);
      return fn();
    });
  } catch (err) {
    if (isLockBusyError(err)) throw inProgress(` (${err.message})`);
    throw err;
  }
}

/**
 * Whether a command holds the Run in `runDir` with `workAlone`, or a test that one left is still ending.
 * @param {string} runDir
 * @returns {boolean}
 */
export const isWorkedOn = (runDir) => isHeldWhileTesting(join(runDir, WORK_LOCK_FILE));

/**
 * Changes the Run in `runDir` under its lock. `fn` gets the state as it is now and returns what the
 * caller gets; the state is saved after it, unless it threw or returned `save: false`.
 * @template {{ save?: boolean }} T
 * @param {string} runDir
 * @param {(run: Run) => T} fn
 * @returns {T}
 */
function change(runDir, fn) {
  // Checked before the lock too: a folder that holds no Run gets no lock file.
  const before = openRun(runDir);
  if (!before.ok) throw runJournalError("run_dir_invalid", before.hint);
  return locked(runDir, () => {
    const opened = openRun(runDir);
    if (!opened.ok) throw runJournalError("run_dir_invalid", opened.hint);
    const result = fn(opened.run);
    if (result.save !== false) save(runDir, opened.run);
    return result;
  });
}

/**
 * Starts the journal of a planned Run in `runDir`, a new folder.
 * @param {string} runDir
 * @param {RunPlan} plan
 * @returns {void}
 */
export function createRun(runDir, plan) {
  locked(runDir, () => save(runDir, { version: RUN_VERSION, ...plan }));
}

/**
 * @param {Run} run
 * @param {string} key
 * @returns {{ at: number, waiting: UnfinishedAutomation }}
 */
function unfinished(run, key) {
  const at = run.automated.findIndex((a) => a.key === key);
  const waiting = run.automated[at];
  if (!waiting || isFinished(waiting)) throw new Error(`Automation \`${key}\` is not waiting for a result in this Run.`);
  return { at, waiting };
}

/**
 * Whether an Automation has its result.
 * @param {RunAutomation} automation
 * @returns {automation is FinishedAutomation}
 */
export const isFinished = (automation) => automation.status !== "pending" && automation.status !== "running";

/**
 * Whether an Automation was cut off as often as it may be started, so it isn't started again.
 * @param {UnfinishedAutomation} automation
 * @returns {boolean}
 */
export const cutOffTooOften = ({ status, starts = 0 }) => status === "running" && starts >= MAX_STARTS;

/**
 * Marks an Automation as running, before its test process starts. `start` says which start this is,
 * counted from 1.
 * @param {string} runDir
 * @param {string} key
 * @param {string} at
 * @returns {{ start: number }}
 */
export function startAutomation(runDir, key, at) {
  return change(runDir, /** @returns {{ start: number, save?: boolean }} */ (run) => {
    const { at: i, waiting } = unfinished(run, key);
    const start = (waiting.starts ?? 0) + 1;
    run.automated[i] = { ...waiting, status: "running", started_at: at, starts: start };
    return { start };
  });
}

/**
 * Saves an Automation's result, whether or not a test process ran for it, with what the result says
 * about the whole Run.
 * @param {string} runDir
 * @param {string} key
 * @param {Omit<FinishedAutomation, "key" | "case_ids" | "started_at">} result
 * @param {{ warnings?: readonly string[], local_override?: boolean }} [facts]
 * @returns {void}
 */
export function finishAutomation(runDir, key, result, { warnings = [], local_override = false } = {}) {
  change(runDir, (run) => {
    const { at: i, waiting: { case_ids, started_at } } = unfinished(run, key);
    run.automated[i] = { key, ...result, ...(started_at !== undefined && { started_at }), case_ids };
    run.warnings = [...new Set([...run.warnings, ...warnings])];
    if (local_override) run.local_override = true;
    return {};
  });
}

/**
 * Marks the Run as made on changed files, with `warning`. It stays so when the changes are undone:
 * some of its results may come from them.
 * @param {string} runDir
 * @param {string} warning
 * @returns {void}
 */
export function markDirty(runDir, warning) {
  change(runDir, (run) => {
    if (run.dirty && run.warnings.includes(warning)) return { save: false };
    run.dirty = true;
    run.warnings = [...new Set([...run.warnings, warning])];
    return {};
  });
}

const inFlight = (/** @type {Run} */ run) => run.manual_queue.filter((item) => item.status === "in_flight");

/**
 * Whether `item` still needs a Tester or its result.
 * @param {ManualQueueItem} item
 * @returns {boolean}
 */
const isOpen = (item) => item.status === "queued" || item.status === "in_flight";

/**
 * The Access notes in use: each note with the Execution in flight that holds it.
 * @param {Run} run
 * @param {NotesOf} notesOf
 * @returns {Map<string, string>}
 */
export const heldNotes = (run, notesOf) => new Map(inFlight(run).flatMap((item) => notesOf(item).map((note) => [note, item.id])));

/**
 * Puts the next Execution in flight: the first queued one whose Access notes are all free, while
 * fewer than `concurrency_cap` are in flight. An Execution takes every note it needs at once or none,
 * so two never wait on each other. `prepare` writes what its Tester needs before the state is saved:
 * when it throws, nothing was taken. `item` is null when none can start: then `wait` says why, and is
 * null when none is open any more. Throws `run_in_progress` while the Run's Automations are running.
 * @param {string} runDir
 * @param {{ notesOf: NotesOf, prepare: (run: Run, item: ManualQueueItem) => void, at: string }} options
 * @returns {{ item: ManualQueueItem, wait: null } | { item: null, wait: Wait | null }}
 */
export function takeExecution(runDir, { notesOf, prepare, at }) {
  return change(runDir, /** @returns {({ item: ManualQueueItem, wait: null } | { item: null, wait: Wait | null }) & { save?: boolean }} */ (run) => {
    if (isWorkedOn(runDir)) throw inProgress("");
    const open = inFlight(run).map((item) => item.id);
    const queued = run.manual_queue.filter((item) => item.status === "queued");
    const none = (/** @type {Wait | null} */ wait) => ({ item: null, wait, save: false });
    if (queued.length === 0) return none(open.length === 0 ? null : { reason: "all_started", open });
    if (open.length >= run.concurrency_cap) return none({ reason: "cap_reached", open, cap: run.concurrency_cap });
    const held = heldNotes(run, notesOf);
    const waiting = queued.map((item) => ({
      item,
      held: notesOf(item).flatMap((access) => {
        const by = held.get(access);
        return by === undefined ? [] : [{ access, held_by: by }];
      }),
    }));
    const item = waiting.find((one) => one.held.length === 0)?.item;
    if (item === undefined) return none({ reason: "accounts_held", open, cases: waiting.map((one) => ({ id: one.item.id, case_id: one.item.case_id, held: one.held })) });
    prepare(run, item);
    item.status = "in_flight";
    item.started_at = at;
    return { item, wait: null };
  });
}

/**
 * Saves the result of an Execution in flight, which frees its Access notes. `remaining` counts the
 * Executions still open; null when `id` is not in flight, and then nothing changes.
 * @param {string} runDir
 * @param {string} id
 * @param {{ status: RunResultStatus, cases: RecordedCase[], at: string }} result
 * @returns {{ remaining: number | null }}
 */
export function settleExecution(runDir, id, { status, cases, at }) {
  return change(runDir, (run) => {
    const item = inFlight(run).find((m) => m.id === id);
    if (!item) return { remaining: null, save: false };
    Object.assign(item, { status: "recorded", result_status: status, recorded_cases: cases, finished_at: at });
    return { remaining: run.manual_queue.filter(isOpen).length };
  });
}

/**
 * Puts the Test Case of an Execution that was started back in the queue, in the same place, under an id no
 * Execution of this Run ever had. The old one keeps its folder, frees its Access notes and gives no
 * result: the caller has made sure that its Tester never acted. `requeued_as` is null when `id` was not
 * started or was put back before, and then nothing changes.
 * @param {string} runDir
 * @param {string} id
 * @param {string} at
 * @returns {{ requeued_as: string | null }}
 */
export function requeueExecution(runDir, id, at) {
  return change(runDir, /** @returns {{ requeued_as: string | null, save?: boolean }} */ (run) => {
    const place = run.manual_queue.findIndex((item) => item.id === id && (item.status === "in_flight" || item.status === "recorded"));
    if (place < 0) return { requeued_as: null, save: false };
    const old = run.manual_queue[place];
    const before = run.requeued ?? [];
    const numbers = [...run.manual_queue, ...before].map((item) => Number(/\d+$/.exec(item.id)?.[0] ?? 0));
    const requeued_as = `ex_${Math.max(...numbers) + 1}`;
    run.requeued = [...before, { ...old, status: "requeued", finished_at: old.finished_at ?? at, requeued_as }];
    /** @type {ManualQueueItem} */
    const again = { ...old, id: requeued_as, status: "queued" };
    delete again.started_at;
    delete again.finished_at;
    delete again.result_status;
    delete again.recorded_cases;
    run.manual_queue[place] = again;
    return { requeued_as };
  });
}
