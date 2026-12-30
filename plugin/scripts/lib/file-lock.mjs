// @ts-check
// A lock file one process holds at a time, for state several `qa.mjs` commands share in a run dir.
//
//   withFileLock(path, fn, {timeoutMs})  runs `fn` (sync or async) while this process holds the lock
//   takeFileLock(path, timeoutMs)        takes the lock, and returns what releases it
//   isLocked(path)                       whether a live process holds the lock; changes nothing
//   whenDone(fn, after)                  runs `fn`, then `after` once it returned, threw or settled
//
// A lock whose holder is alive is never taken, whatever its age. What makes that safe:
//   - The file is written under another name and linked into place, so it names its holder from the
//     moment it exists. Only on a disk without hard links can a crash leave one that names nobody.
//   - A lock whose holder died is left where it is and the next number is tried (`<path>.2`, ...),
//     because removing it could remove a lock another command has just taken. So the holder is the one
//     live process in the row, and every file before it names a dead one.
//   - A process number alone proves nothing after a restart or a reuse, so a holder is known by when
//     it started too. Reading this process's start and checking holder liveness (`ESRCH`, `Z`/`X`
//     ended states, and recorded-start reuse) delegate to `lib/process-live.mjs`, while this module
//     keeps its own host ID, own-PID (`HELD`), unnamed-holder, foreign-holder, and `RECHECK_MS` rules.
import { randomUUID } from "node:crypto";
import { closeSync, linkSync, openSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { createProcessLiveCheck, isProcessLive, processStart } from "./process-live.mjs";

/**
 * The process that holds a lock. `started` is a boot id and start tick on Linux, elsewhere the time
 * the process started in milliseconds.
 * @typedef {{ id: string, host: string, pid: number, started: string | number | null }} LockHolder
 */

/**
 * Error thrown when a lock is still held after the wait.
 * @typedef {Error & { code: "lock_busy", file: string, pid: number | null }} LockBusyError
 */

const POLL_MS = 10;
// How often a waiting command looks again at when a running holder started: it takes a `ps` call.
const RECHECK_MS = 1000;
// A lock file that names nobody is one whose writer is between two calls, or died there.
const UNNAMED_HOLDER_MS = 10_000;
const SLEEP = new Int32Array(new SharedArrayBuffer(4));

/** The ids of the locks this process holds. @type {Set<string>} */
const HELD = new Set();

const errorCode = (/** @type {unknown} */ err) => /** @type {NodeJS.ErrnoException} */ (err)?.code;
// Windows answers these while another process is removing the file.
const beingRemoved = (/** @type {unknown} */ err) => process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(errorCode(err) ?? "");

/**
 * Whether `err` is the `LockBusyError` `withFileLock` throws.
 * @param {unknown} err
 * @returns {err is LockBusyError}
 */
export const isLockBusyError = (err) => err instanceof Error && errorCode(err) === "lock_busy";

// This host and, on Linux, this process namespace: inside a container the same process number is
// another process.
function hostId() {
  let namespace = "";
  if (process.platform === "linux") {
    try {
      namespace = `/${readlinkSync("/proc/self/ns/pid")}`;
    } catch {
      // No /proc: the host name alone identifies it.
    }
  }
  return `${hostname()}${namespace}`;
}

/** @returns {LockHolder} */
function thisProcess() {
  return {
    id: randomUUID(),
    host: hostId(),
    pid: process.pid,
    started: processStart(),
  };
}

/**
 * @param {LockHolder} holder
 * @param {(holder: LockHolder) => boolean} check
 * @returns {boolean}
 */
function mayLive(holder, check) {
  // A process of another host or container can't be looked up, so its lock is never taken.
  if (holder.host !== hostId()) return true;
  // One of ours that isn't held is an older process's number, or a file that could not be removed.
  if (holder.pid === process.pid) return HELD.has(holder.id);
  return check(holder);
}

/**
 * Who holds the lock file: the holder, `null` when it names nobody, or `"gone"`.
 * @param {string} file
 * @returns {{ holder: LockHolder | null, ageMs: number } | "gone"}
 */
function readLock(file) {
  let text;
  let ageMs;
  try {
    ageMs = Date.now() - statSync(file).mtimeMs;
    text = readFileSync(file, "utf8");
  } catch (err) {
    if (errorCode(err) === "ENOENT" || beingRemoved(err)) return "gone";
    throw err;
  }
  /** @type {any} -- written by another process, possibly cut off: every field is checked below */
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    value = null;
  }
  const named = typeof value?.id === "string" && typeof value.host === "string" && Number.isInteger(value.pid) && value.pid > 0;
  return { holder: named ? { id: value.id, host: value.host, pid: value.pid, started: value.started ?? null } : null, ageMs };
}

/**
 * Makes the lock file `file` from the prepared `draft`, unless it exists.
 * @param {string} draft
 * @param {string} file
 * @returns {boolean}
 */
function place(draft, file) {
  try {
    linkSync(draft, file);
    return true;
  } catch (err) {
    if (errorCode(err) === "EEXIST") return false;
    if (errorCode(err) === "ENOENT") throw err;
  }
  // This disk has no hard links: the file names nobody until it is written.
  const opened = performance.now();
  let fd;
  try {
    fd = openSync(file, "wx");
  } catch (err) {
    if (errorCode(err) === "EEXIST" || beingRemoved(err)) return false;
    throw err;
  }
  try {
    writeFileSync(fd, readFileSync(draft));
  } finally {
    closeSync(fd);
  }
  // After a pause this long another command may have passed the unnamed file. It stays, because
  // removing it would let a third command in beside that one, and this process tries the next number.
  return performance.now() - opened < UNNAMED_HOLDER_MS / 2;
}

/**
 * @param {string} file
 * @param {LockHolder | null} holder
 * @returns {LockBusyError}
 */
function lockBusyError(file, holder) {
  const who = holder ? `process ${holder.pid}${holder.host === hostId() ? "" : " on another host or container"}` : "another command";
  return Object.assign(new Error(`${who} is still working here. Try again when it has finished. If it is not a qa-skills command, delete \`${file}\`.`), {
    code: /** @type {const} */ ("lock_busy"),
    file,
    pid: holder?.pid ?? null,
  });
}

/**
 * Whether what `readLock` found belongs to a process that may be alive. A file that names nobody
 * counts for as long as its writer may still be between two calls.
 * @param {{ holder: LockHolder | null, ageMs: number }} lock
 * @param {(holder: LockHolder) => boolean} check
 * @returns {boolean}
 */
const isLive = ({ holder, ageMs }, check) => (holder ? mayLive(holder, check) : Math.abs(ageMs) < UNNAMED_HOLDER_MS);

/** The `turn`th file of the lock at `path`. @param {string} path @param {number} turn @returns {string} */
const lockFile = (path, turn) => (turn === 1 ? path : `${path}.${turn}`);

const checkHolder = (/** @type {LockHolder} */ holder) => isProcessLive(holder.pid, { started: holder.started });

/**
 * Whether a live process holds the lock at `path`. It waits for nobody and changes nothing.
 * @param {string} path
 * @returns {boolean}
 */
export function isLocked(path) {
  for (let turn = 1; ; turn += 1) {
    const lock = readLock(lockFile(path, turn));
    if (lock === "gone") return false;
    if (isLive(lock, checkHolder)) return true;
  }
}

/**
 * Takes the lock at `path`, waiting up to `timeoutMs` for a live holder, and returns what releases it.
 * Throws a `LockBusyError` when the holder is still there.
 * @param {string} path
 * @param {number} timeoutMs
 * @returns {() => void}
 */
export function takeFileLock(path, timeoutMs) {
  const me = thisProcess();
  const draft = `${path}.${me.id}.tmp`;
  const deadline = performance.now() + timeoutMs;
  const checkLive = createProcessLiveCheck(RECHECK_MS);
  const check = (/** @type {LockHolder} */ holder) => checkLive(holder.id, holder.pid, { started: holder.started });
  writeFileSync(draft, `${JSON.stringify(me)}\n`, { flag: "wx" });
  try {
    let vanished = 0;
    for (let turn = 1; ; ) {
      const file = lockFile(path, turn);
      if (place(draft, file)) {
        HELD.add(me.id);
        return () => {
          HELD.delete(me.id);
          // One that can't be removed names a process that no longer holds it.
          try { rmSync(file, { force: true }); } catch {}
        };
      }
      const lock = readLock(file);
      if (lock !== "gone" && !isLive(lock, check)) {
        turn += 1;
        continue;
      }
      // A lock just released is tried again at least a few times, even by a caller that doesn't wait.
      if (performance.now() >= deadline && (lock !== "gone" || ++vanished > 20)) throw lockBusyError(file, lock === "gone" ? null : lock.holder);
      Atomics.wait(SLEEP, 0, 0, POLL_MS);
    }
  } finally {
    try { rmSync(draft, { force: true }); } catch {}
  }
}

/**
 * Runs `fn`, then `after`: once it returned or threw, or when it returned a promise, once that settled.
 * @template T
 * @param {() => T} fn
 * @param {() => void} after
 * @returns {T}
 */
export function whenDone(fn, after) {
  let result;
  try {
    result = fn();
  } catch (err) {
    after();
    throw err;
  }
  if (result && typeof result === "object" && "then" in result && typeof result.then === "function") {
    return /** @type {T} */ (/** @type {unknown} */ (Promise.resolve(result).finally(after)));
  }
  after();
  return result;
}

/**
 * Runs `fn` while this process holds the lock file at `path`, in a folder that exists. Waits up to
 * `timeoutMs` for another holder, then throws a `LockBusyError`.
 * @template T
 * @param {string} path
 * @param {() => T} fn
 * @param {{ timeoutMs: number }} options
 * @returns {T}
 */
export function withFileLock(path, fn, { timeoutMs }) {
  const release = takeFileLock(path, timeoutMs);
  return whenDone(fn, release);
}
