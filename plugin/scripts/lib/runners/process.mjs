// @ts-check
// Runs one test-runner process under a time limit. Every spawn of a runner goes through here.
//
// `spawnSync`'s own `timeout` stops only the direct child, and a test that hangs has usually started
// others: a browser, a server, a JVM. Stopping them all needs the test in a process group of its own,
// and someone awake to stop that group while this process waits. That someone is a small supervisor
// (`supervisor.mjs`). An asynchronous spawn would do it without one, but every caller up to the
// commands of `execute`, `codegen`, `codefix` and `adopt` is synchronous and would have to change, and
// a test would then outlive a CLI that is killed. The supervisor outlives the CLI and stops the test.
//
// So a killed CLI's lock is free while its test may still run for some seconds. `holdWhileTesting` closes
// that gap: the supervisor holds a second lock, `<path>.test`, from before the test starts until its
// process group is gone, and the next holder of `<path>` waits for that one before it does anything.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isLocked, whenDone, withFileLock } from "../file-lock.mjs";
/** @import { PlatformRunnerOptions, PlatformRunnerResult } from "../platform.mjs" */
/** @import { SupervisorJob, SupervisorReport } from "./supervisor.mjs" */

const SUPERVISOR = fileURLToPath(new URL("./supervisor.mjs", import.meta.url));

/** How long a stopped test has to close its browsers and servers before it is killed. */
const STOP_GRACE_MS = 5_000;

/** How long to wait for the test of a killed CLI to end: its grace, and the time to notice and to kill. */
const LEFT_TEST_MS = 2 * STOP_GRACE_MS;

/** The locks the supervisor of each test takes. @type {string[]} */
const TEST_LOCKS = [];
const testLock = (/** @type {string} */ path) => `${path}.test`;

/**
 * Runs `fn` while this process holds the lock at `path`, asked once, and every test `runProcess` starts
 * in it holds the lock too. First it waits for a test that a killed holder left running. Throws a
 * `LockBusyError` when another process holds the lock, or when such a test doesn't end.
 * @template T
 * @param {string} path
 * @param {() => T} fn
 * @returns {T}
 */
export function holdWhileTesting(path, fn) {
  return withFileLock(path, () => {
    withFileLock(testLock(path), () => {}, { timeoutMs: LEFT_TEST_MS });
    TEST_LOCKS.push(testLock(path));
    return whenDone(fn, () => {
      TEST_LOCKS.pop();
    });
  }, { timeoutMs: 0 });
}

/**
 * Whether a process holds the lock at `path`, or left a test running that does. Changes nothing.
 * @param {string} path
 * @returns {boolean}
 */
export const isHeldWhileTesting = (path) => isLocked(path) || isLocked(testLock(path));

/**
 * How a runner process ended. `timedOutAfter` is the time limit in milliseconds, when that stopped it.
 * @typedef {PlatformRunnerResult & { signal?: NodeJS.Signals | null, timedOutAfter?: number }} RunnerProcessResult
 */

/**
 * Runs `file` to its end, like `spawnSync`: its output, exit code, signal, start error and
 * `maxBuffer` mean the same. After `options.timeout` milliseconds it and every process in its group
 * are stopped. On Windows only the process itself is.
 * @param {string} file
 * @param {readonly string[]} args
 * @param {PlatformRunnerOptions & { timeout: number }} options
 * @returns {RunnerProcessResult}
 */
export function runProcess(file, args, { cwd, env, maxBuffer, windowsVerbatimArguments, timeout }) {
  const group = process.platform !== "win32";
  /** @type {SupervisorJob} */
  const job = { file, args, cwd, env: env ?? process.env, windowsVerbatimArguments, limitMs: timeout, graceMs: STOP_GRACE_MS, group, parent: process.pid, locks: [...TEST_LOCKS] };
  // Options meant for the test's own Node must not reach the supervisor's.
  const { NODE_OPTIONS: _options, ...own } = process.env;
  // `detached` keeps a signal to the CLI's process group from ending the supervisor before the test.
  // `spawnSync` takes it, though its type doesn't list it.
  const options = /** @type {import("node:child_process").SpawnSyncOptionsWithStringEncoding} */ ({
    input: JSON.stringify(job), env: own, stdio: ["pipe", "pipe", "pipe", "pipe"], encoding: "utf8", maxBuffer, detached: group,
  });
  const child = spawnSync(process.execPath, [SUPERVISOR, "supervise"], options);
  const output = { stdout: child.stdout ?? "", stderr: child.stderr ?? "" };
  if (child.error) return { ...output, status: child.status, signal: child.signal, error: child.error };
  const text = /** @type {(string | null)[]} */ (/** @type {unknown} */ (child.output))[3];
  if (!text) return { ...output, status: null, signal: child.signal, error: new Error(`the process that watches it ended early (${child.signal ?? `exit ${child.status}`})`) };
  const report = /** @type {SupervisorReport} */ (JSON.parse(text));
  return {
    ...output,
    status: report.status,
    signal: report.signal,
    ...(report.timedOut && { timedOutAfter: timeout }),
    ...(report.error && { error: Object.assign(new Error(report.error.message), { code: report.error.code }) }),
  };
}
