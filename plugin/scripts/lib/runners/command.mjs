// @ts-check
// The adapter for a project's own test command (ADR-0089): run the command for one Automation key
// and read that key's result from a file a reporter in the test project writes. The file decides,
// not the exit code, because a runner can exit 0 when a key matches no test. It is one registry
// entry (`runners/index.mjs`), using the same options and result shape as the other adapters.
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { isMap } from "../dialect.mjs";
import { spawnBatchWrapper } from "../platform.mjs";
import { KEY_PLACEHOLDER, commandProblem, runnerTimeout } from "./descriptors.mjs";
import { runnerEnvironment } from "./junit.mjs";
import { RUNNER_MAX_BUFFER, blockStopped, runnerOutput, runnerStopped } from "./output.mjs";
import { runProcess } from "./process.mjs";
/** @import { AutomationAttempt, AutomationSelection, RunnerResult } from "../test-runner.mjs" */
/** @import { RunnerOptions } from "./index.mjs" */

/**
 * The environment variable that names the results file to write.
 * @type {string}
 */
export const RESULTS_FILE_ENV = "QA_RESULTS_FILE";

/**
 * A key's result in one results file, with the messages its entries carry. When entries name a
 * "Repeat for" row, `rows` holds one result per name and `unnamed` the result of the other entries.
 * @typedef {{ status: keyof typeof ATTEMPTS_BY_STATUS, messages: string[] }} EntryResult
 */

/**
 * @typedef {EntryResult & { rows?: Array<EntryResult & { name: string }>, unnamed?: EntryResult | null }} KeyResult
 */

/**
 * A key the command may hold: it can't be read as an option, and a command that passes it on to a
 * shell gets nothing to run.
 */
const SAFE_KEY = /^[\p{L}\p{N}_][\p{L}\p{M}\p{N}_.:-]*$/u;

/**
 * What each status in a results file means as attempts, worst first. The statuses are the ones a
 * `--proof` file's `automations` take.
 */
const ATTEMPTS_BY_STATUS = {
  failed: /** @type {AutomationAttempt[]} */ ([{ result: "failed" }]),
  blocked: /** @type {AutomationAttempt[]} */ ([{ result: "blocked", reason: "runner-error" }]),
  flaky: /** @type {AutomationAttempt[]} */ ([{ result: "failed" }, { result: "passed" }]),
  skipped: /** @type {AutomationAttempt[]} */ ([{ result: "blocked", reason: "skipped" }]),
  passed: /** @type {AutomationAttempt[]} */ ([{ result: "passed" }]),
};
const WORST_FIRST = /** @type {KeyResult["status"][]} */ (Object.keys(ATTEMPTS_BY_STATUS));

/**
 * @param {unknown} value
 * @returns {value is EntryResult["status"]}
 */
const isStatus = (value) => typeof value === "string" && Object.hasOwn(ATTEMPTS_BY_STATUS, value);

/**
 * What the results file at `path` says about `key`, or why it says nothing usable. With several
 * entries for the key, such as a parameterized test's, the worst one counts, for the key and for
 * each row they name.
 * @param {string} path
 * @param {string} key
 * @returns {KeyResult | { reason: "runner-error" | "no-result", problem: string }}
 */
export function readKeyResult(path, key) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    const missing = /** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT";
    return {
      reason: "runner-error",
      problem: missing
        ? `The command wrote no results file for ${key}: it stopped before any test ran, as on a build error, or the test project has no active reporter that writes to ${RESULTS_FILE_ENV}, which \`/qa-init\` can add.`
        : `The results file for ${key} can't be read.`,
    };
  }
  /** @type {unknown} */
  let data;
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    return { reason: "runner-error", problem: `The results file for ${key} is not valid JSON.` };
  }
  if (!isMap(data) || !Array.isArray(data.automations)) {
    return { reason: "runner-error", problem: `The results file for ${key} has no \`automations\` list.` };
  }
  const entries = data.automations.filter((entry) => isMap(entry) && entry.key === key);
  if (!entries.length) {
    return { reason: "no-result", problem: `The results file has no entry for ${key}: the command may have run no test with that key.` };
  }
  const statuses = entries.map((entry) => entry.status);
  if (!statuses.every(isStatus)) {
    return { reason: "runner-error", problem: `The results file gives ${key} a status that is not one of ${WORST_FIRST.join(", ")}.` };
  }
  if (entries.some((entry) => entry.row !== undefined && (typeof entry.row !== "string" || entry.row.trim() === ""))) {
    return { reason: "runner-error", problem: `The results file gives ${key} a \`row\` that is not a row's name.` };
  }
  const names = [...new Set(entries.flatMap((entry) => (typeof entry.row === "string" ? [entry.row] : [])))];
  if (names.length === 0) return worstOf(entries);
  const unnamed = entries.filter((entry) => entry.row === undefined);
  return {
    ...worstOf(entries),
    rows: names.map((name) => ({ name, ...worstOf(entries.filter((entry) => entry.row === name)) })),
    unnamed: unnamed.length ? worstOf(unnamed) : null,
  };
}

/**
 * The worst status among `entries`, all of them valid, with their messages.
 * @param {readonly Record<string, unknown>[]} entries
 * @returns {EntryResult}
 */
function worstOf(entries) {
  return {
    status: /** @type {EntryResult["status"]} */ (WORST_FIRST.find((status) => entries.some((entry) => entry.status === status))),
    messages: /** @type {string[]} */ (entries.map((entry) => entry.message).filter((message) => typeof message === "string" && message.trim() !== "")),
  };
}

/**
 * The selection as a person finds it: the key, and where it is in the code.
 * @param {AutomationSelection} selection
 * @returns {string}
 */
const keyAndPlace = ({ id, file, line }) => `${id} (${file}:${line})`;

/**
 * Run one Automation through the project's own command and read its results file. A failed run is
 * tried again up to `retries` times, each with a results file of its own.
 * @param {RunnerOptions} options
 * @returns {{ parsed: RunnerResult, selector: string }}
 */
export function runCommand({ selection, runner, repo, dir, origin, env, retries, context }) {
  const key = selection.id;
  const selector = keyAndPlace(selection);
  /** @type {RunnerResult} */
  const parsed = { instances: {}, diagnostics: [] };
  /** @param {NonNullable<RunnerResult["reason"]>} reason @param {string} problem */
  const blocked = (reason, problem) => {
    parsed.reason = reason;
    parsed.diagnostics.unshift(problem);
    return { parsed, selector };
  };

  const problem = commandProblem(runner);
  if (problem !== null) return blocked("runner-error", problem);
  if (!SAFE_KEY.test(key)) {
    return blocked("runner-error", `The key ${key} can't be passed to a command: it must start with a letter, a digit or "_", and hold only those and ".", ":" and "-".`);
  }

  const [file, ...template] = /** @type {string[]} */ (runner.command);
  const args = template.map((arg) => arg.replaceAll(KEY_PLACEHOLDER, () => key));
  const cwd = join(repo, runner.dir ?? ".");
  // Windows matches names in any case, so no other spelling of the results variable may stay.
  const inherited = Object.fromEntries(
    Object.entries(runnerEnvironment(env, origin, runner.target_env)).filter(([name]) => name.toUpperCase() !== RESULTS_FILE_ENV),
  );
  // A Map, because a key may be any word, "constructor" and "__proto__" among them.
  /** @type {Map<string, RunnerResult["instances"][string]>} */
  const instances = new Map();

  for (let attempt = 0; attempt <= retries; attempt++) {
    // A folder of its own, emptied first, so a file from an earlier run or attempt is never read.
    const attemptDir = resolve(dir, `attempt-${attempt + 1}`);
    rmSync(attemptDir, { recursive: true, force: true });
    mkdirSync(attemptDir, { recursive: true });
    const results = join(attemptDir, "results.json");

    const spawn = spawnBatchWrapper({
      file,
      args,
      options: { cwd, env: { ...inherited, [RESULTS_FILE_ENV]: results }, encoding: /** @type {const} */ ("utf8"), maxBuffer: RUNNER_MAX_BUFFER, timeout: runnerTimeout(runner), shell: false },
      cwd,
      source: "test_runner.command",
      tokens: args.map((value) => ({ value, source: "test_runner.command" })),
      automation: key,
    }, context);
    if (spawn.refusal) return blocked("runner-error", spawn.refusal.message);
    const child = runProcess(spawn.file, spawn.args, spawn.options);
    const output = runnerOutput(child.stdout, child.stderr);
    const stopped = runnerStopped(child);
    if (stopped) {
      parsed.diagnostics.push(...output);
      blockStopped(parsed, stopped);
      return { parsed, selector };
    }

    const result = readKeyResult(results, key);
    if ("problem" in result) {
      parsed.diagnostics.push(...output);
      return blocked(result.reason, `${result.problem} The command exited ${child.status}.`);
    }
    // One instance per row the file names, and one under the key for the entries that name none.
    const reported = result.rows
      ? [...result.rows.map((row) => ({ ...row, id: `${key} [${row.name}]`, names: [row.name] })), ...(result.unnamed ? [{ ...result.unnamed, id: key, names: [] }] : [])]
      : [{ ...result, id: key, names: [] }];
    parsed.diagnostics.push(...reported.flatMap(({ id, messages }) => messages.map((message) => `${id}: ${message}`)), ...output);
    if ((result.status === "passed" || result.status === "flaky") && child.status !== 0) {
      return blocked("runner-error", `The results file says ${key} ${result.status === "passed" ? "passed" : "was flaky"}, but the command exited ${child.status}, so they disagree.`);
    }
    if (result.status === "skipped") parsed.diagnostics.unshift(`The test for ${key} was skipped.`);
    if (result.status === "blocked") parsed.diagnostics.unshift(`The results file says the test for ${key} was blocked.`);
    for (const { id, status, names } of reported) {
      instances.set(id, [...(instances.get(id) ?? []), ...ATTEMPTS_BY_STATUS[status]]);
      if (names.length) (parsed.names ??= {})[id] = names;
    }
    if (result.rows) parsed.rowsDeclared = true;
    parsed.instances = Object.fromEntries(instances);
    parsed.attempts = [...(parsed.attempts ?? []), ...ATTEMPTS_BY_STATUS[result.status]];
    if (result.status !== "failed") break;
  }
  return { parsed, selector };
}
