// @ts-check
// Shared check for whether process `pid` on this host may still be the process that made a file,
// from whichever evidence the caller has: a recorded start (for file locks) or the file's age (for
// write journals and repair claims). Also reads this process's own start for a new lock.
//
// Everything that looks up a process by number (`process.kill(pid, 0)`), reads `/proc/<pid>/stat`,
// or calls `ps` for liveness lives here so both callers agree on missing (`ESRCH`), ended (`Z`/`X`),
// and reused process numbers, and answer `true` when liveness cannot be ruled out.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { uptime } from "node:os";

/**
 * Evidence a caller holds for when a file was made: either a recorded start from `processStart()`,
 * or the file's age in milliseconds.
 * @typedef {{ started: string | number | null } | { ageMs: number }} ProcessEvidence
 */

// `ps` reports start and elapsed times to whole seconds.
const TOLERANCE_MS = 2000;

const errorCode = (/** @type {unknown} */ err) => /** @type {NodeJS.ErrnoException} */ (err)?.code;

/**
 * @param {string} path
 * @returns {string | null}
 */
function readOrNull(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/**
 * Which boot of a Linux host process `pid` started in, and when, plus whether it has ended (`Z` or `X`).
 * Neither moves with the wall clock.
 * @param {number | "self"} pid
 * @returns {{ start: string | null, ended: boolean } | null}
 */
function linuxProcess(pid) {
  const boot = readOrNull("/proc/sys/kernel/random/boot_id");
  const stat = readOrNull(`/proc/${pid}/stat`);
  if (stat === null) return null;
  const end = stat.lastIndexOf(")");
  if (end === -1) return null;
  // The second field is the program's name in brackets, which may hold spaces and brackets.
  const fields = stat.slice(end + 2).split(" ");
  const ended = fields[0] === "Z" || fields[0] === "X";
  const start = boot !== null && fields[19] ? `${boot.trim()}:${fields[19]}` : null;
  return start !== null || ended ? { start, ended } : null;
}

/**
 * This process's recorded start for a lock file: a `"<boot>:<tick>"` string on Linux, rounded
 * `performance.timeOrigin` in milliseconds elsewhere, or `null` when Linux `/proc` is unavailable.
 * @returns {string | number | null}
 */
export function processStart() {
  return process.platform === "linux" ? (linuxProcess("self")?.start ?? null) : Math.round(performance.timeOrigin);
}

/**
 * Whether process `pid` is currently listed on this host (`ESRCH` means missing; `EPERM` means it exists).
 * @param {number} pid
 * @returns {boolean}
 */
function processExists(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return errorCode(err) !== "ESRCH";
  }
}

/**
 * How long process `pid` has been running, or `null` when that can't be told (Windows, minimal `ps`).
 * One that has ended and is only still listed (`Z` or `X`) returns `-Infinity`.
 * @param {number} pid
 * @returns {number | null}
 */
function processAgeMs(pid) {
  if (process.platform === "win32") return null;
  if (process.platform === "linux" && linuxProcess(pid)?.ended) return -Infinity;
  const ps = spawnSync("/bin/ps", ["-o", "stat=,etime=", "-p", String(pid)], {
    encoding: "utf8",
    env: { LC_ALL: "C" },
  });
  if (/^\s*[ZX]/.test(ps.stdout ?? "")) return -Infinity;
  const m = /^\s*\S+\s+(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)\s*$/.exec(ps.stdout ?? "");
  if (ps.status !== 0 || m === null) return null;
  const [days, hours, minutes, seconds] = m.slice(1).map((part) => Number(part ?? 0));
  return (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000;
}

/**
 * Checks whether an existing process `pid` still matches `evidence` (recorded start or file age).
 * @param {number} pid
 * @param {ProcessEvidence} evidence
 * @returns {boolean}
 */
function matchesEvidence(pid, evidence) {
  if ("started" in evidence) {
    const { started } = evidence;
    if (typeof started === "string") {
      const now = linuxProcess(pid);
      if (now === null) return true;
      return !now.ended && (now.start === null || now.start === started);
    }
    if (started === null || typeof started !== "number" || !Number.isFinite(started)) {
      if (process.platform === "linux" && linuxProcess(pid)?.ended) return false;
      return true;
    }
    if (process.platform === "win32") return true;
    if (process.platform === "linux" && linuxProcess(pid)?.ended) return false;
    const ps = spawnSync("/bin/ps", ["-o", "stat=,lstart=", "-p", String(pid)], {
      encoding: "utf8",
      env: { LC_ALL: "C", TZ: "UTC" },
    });
    const [, state, start] = /^\s*(\S+)\s+(.*\S)/.exec(ps.status === 0 ? ps.stdout : "") ?? [];
    if (/^[ZX]/.test(state ?? "")) return false;
    const startedAt = Date.parse(`${start} UTC`);
    return !(startedAt - started > TOLERANCE_MS);
  }
  const { ageMs } = evidence;
  if (Number.isNaN(ageMs)) return true;
  // A running process that started after the file was made only reuses the number.
  if (ageMs > uptime() * 1000) return false;
  const runningMs = processAgeMs(pid);
  return runningMs === null || runningMs + TOLERANCE_MS >= ageMs;
}

/**
 * Whether process `pid` on this host may still be the one that made a file, given either its
 * recorded start or the file's age in milliseconds. Returns `false` when missing, ended (`Z` or `X`),
 * or started after the file was made; returns `true` when it cannot be ruled out.
 * @param {number} pid
 * @param {ProcessEvidence} evidence
 * @returns {boolean}
 */
export function isProcessLive(pid, evidence) {
  return processExists(pid) && matchesEvidence(pid, evidence);
}

/**
 * Creates a cached liveness check for polling loops. Process existence (`ESRCH`) is checked on every
 * call; checking start or state for a live holder is repeated at most once every `recheckMs`
 * milliseconds per `key`, and a holder already found not live stays so.
 * @param {number} recheckMs
 * @returns {(key: string, pid: number, evidence: ProcessEvidence) => boolean}
 */
export function createProcessLiveCheck(recheckMs) {
  /** @type {Map<string, { live: boolean, at: number }>} */
  const looked = new Map();
  return (key, pid, evidence) => {
    if (!processExists(pid)) return false;
    const last = looked.get(key);
    if (last && (!last.live || performance.now() - last.at < recheckMs)) return last.live;
    const live = matchesEvidence(pid, evidence);
    looked.set(key, { live, at: performance.now() });
    return live;
  };
}
