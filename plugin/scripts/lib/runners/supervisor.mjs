// @ts-check
// The process between the CLI and one test-runner process: it starts the runner in a process group of
// its own, passes its output on, and stops the whole group when the time limit is reached, when the CLI
// is interrupted, or when the CLI is gone. `process.mjs` starts it, gives it the job as JSON on stdin,
// and reads its report from file descriptor 3. Without the `supervise` argument it does nothing.
//
// It holds the job's locks from before it looks whether the CLI is there until the test's group has ended.
// So a later CLI either finds them held, or this process starts no test.
import { spawn } from "node:child_process";
import { readFileSync, writeSync } from "node:fs";
import { takeFileLock } from "../file-lock.mjs";

/**
 * `group` is whether the runner gets a process group, which Windows doesn't have. `parent` is the
 * CLI's process id. `locks` are the lock files to hold while the test runs.
 * @typedef {{
 *   file: string,
 *   args: readonly string[],
 *   cwd?: string,
 *   env: NodeJS.ProcessEnv,
 *   windowsVerbatimArguments?: boolean,
 *   limitMs: number,
 *   graceMs: number,
 *   group: boolean,
 *   parent: number,
 *   locks: readonly string[],
 * }} SupervisorJob
 */

/**
 * @typedef {{
 *   status: number | null,
 *   signal: NodeJS.Signals | null,
 *   timedOut?: boolean,
 *   error?: { message: string, code?: string },
 * }} SupervisorReport
 */

const REPORT_FD = 3;
/** How often to look whether the CLI is still there, and whether a stopped group has ended. */
const PARENT_CHECK_MS = 250;
const GROUP_CHECK_MS = 25;
/** How long to wait for the system to remove a killed group. */
const KILLED_MS = 1_000;
/** How long the CLI has to take the last output. */
const FLUSH_MS = 5_000;
/** How long to wait for a lock: another supervisor may be about to find that its CLI is gone. */
const LOCK_WAIT_MS = 5_000;

if (process.argv[2] === "supervise") supervise(/** @type {SupervisorJob} */ (JSON.parse(readFileSync(0, "utf8"))));

/** @param {SupervisorJob} job @returns {void} */
function supervise(job) {
  /** Whether the CLI ended: its child then gets another parent. Windows ends the child with it instead. */
  const orphaned = () => job.group && process.ppid !== job.parent;
  /** @type {(() => void)[]} */
  const locks = [];

  let stopping = false;
  let timedOut = false;
  let finished = false;
  /** @type {NodeJS.Timeout | undefined} */
  let limit;
  /** @type {NodeJS.Timeout | undefined} */
  let watch;
  /** @type {{ status: number | null, signal: NodeJS.Signals | null }} */
  let ended = { status: null, signal: null };

  for (const signal of /** @type {const} */ (["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"])) process.on(signal, () => stop(signal));

  /** @type {import("node:child_process").ChildProcessByStdio<null, import("node:stream").Readable, import("node:stream").Readable>} */
  let child;
  try {
    for (const path of job.locks) locks.push(takeFileLock(path, LOCK_WAIT_MS));
    if (orphaned()) return finish(ended);
    child = spawn(job.file, [...job.args], {
      cwd: job.cwd, env: job.env, windowsVerbatimArguments: job.windowsVerbatimArguments, detached: job.group, shell: false, stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    return finish({ ...ended, error: described(error) });
  }
  limit = setTimeout(() => {
    timedOut = true;
    // As Ctrl-C does: a runner then closes what it started outside its group, such as a web server.
    stop("SIGINT");
  }, job.limitMs);
  watch = setInterval(() => orphaned() && stop("SIGINT"), PARENT_CHECK_MS);

  for (const [from, to] of /** @type {const} */ ([[child.stdout, process.stdout], [child.stderr, process.stderr]])) {
    // The CLI stopped reading: it has too much output, or it is gone.
    to.on("error", () => {
      from.unpipe(to);
      from.resume();
      stop("SIGTERM");
    });
    from.pipe(to, { end: false });
  }
  child.on("error", (error) => {
    if (child.pid === undefined) finish({ ...ended, error: described(error) });
  });
  child.on("exit", (status, signal) => {
    ended = { status, signal };
  });
  // Not `exit`: like `spawnSync`, wait for the last process that can still print.
  child.on("close", () => {
    if (!stopping) finish(ended);
  });

  /** @param {NodeJS.Signals | 0} signal @returns {boolean} Whether anything was there to get it. */
  function send(signal) {
    if (!job.group) return child.kill(signal === 0 ? 0 : "SIGKILL");
    try {
      return process.kill(-(/** @type {number} */ (child.pid)), signal);
    } catch (error) {
      return /** @type {NodeJS.ErrnoException} */ (error).code !== "ESRCH";
    }
  }

  /** @param {NodeJS.Signals} signal The first one sent, before the kill. */
  function stop(signal) {
    if (stopping || finished || child.pid === undefined) return;
    stopping = true;
    send(signal);
    const asked = performance.now();
    let killed = 0;
    const check = setInterval(() => {
      const now = performance.now();
      if (!send(0) || (killed && now - killed > KILLED_MS)) {
        clearInterval(check);
        finish({ ...ended, timedOut });
      } else if (!killed && now - asked >= job.graceMs) {
        killed = now;
        send("SIGKILL");
      }
    }, GROUP_CHECK_MS);
  }

  /** @param {SupervisorReport} report */
  function finish(report) {
    if (finished) return;
    finished = true;
    clearTimeout(limit);
    clearInterval(watch);
    for (const release of locks) release();
    try {
      writeSync(REPORT_FD, JSON.stringify(report));
    } catch {
      // The CLI is gone, so nobody reads the report.
    }
    // A process that left the group may still hold the output open, so end instead of waiting for it.
    process.stdout.write("", () => process.stderr.write("", quit));
    setTimeout(quit, FLUSH_MS);
  }
}

/**
 * Ends this process at once. `process.exit` can wait forever for a V8 compiler thread (seen with Node
 * 24 on macOS), and the CLI would wait with it. The report is out by now, so how this process ends says nothing.
 */
function quit() {
  process.kill(process.pid, "SIGKILL");
}

/** @param {unknown} error @returns {{ message: string, code?: string }} */
function described(error) {
  const { message, code } = /** @type {NodeJS.ErrnoException} */ (error);
  return { message, ...(code && { code }) };
}
