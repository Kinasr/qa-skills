// @ts-check
// The Changeset: the files a command writes in the repository, as data, and the two things every
// writer does with one. A Changeset is
//
//   {writes: [{path, text, absent?}], deletes: [path]}
//
// `path` is relative to the directory `writeAll` is given (the repository, for every writer but one
// that is given `.qa/`). `absent` names a write whose target must not exist when the write is made: it
// refuses the whole write rather than replace what has appeared since the Card was built. A rename is
// a write at the new path and a delete of the old one.
//
//   writeAll(repo, changeset, qaRoot?)  every write and delete made, or none
//   recoverWrite(qaRoot)           repairs a write that was cut off, from its journal (ADR-0094)
//   findLeftovers(qaRoot, dirs)    files an interrupted write left with no journal to explain them
//   commitLine(paths, message)     the suggested path-scoped commit for the files written
//   changedPaths(changeset)        every path a Changeset touches, sorted: what a commit line names
//
// Nothing here stages or commits: `commitLine` only words the command, which `lib/commit.mjs` makes
// as the project's Commit mode says (ADR-0062). Process-number liveness checks (existence, `Z`/`X`
// ended states, uptime and elapsed-time reuse) delegate to `lib/process-live.mjs`, while this module
// keeps its own hashed host ID, own-PID, unnamed-owner, and foreign-owner rules.
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync, closeSync, fchmodSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync,
  rmdirSync, rmSync, writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { isProcessLive } from "./process-live.mjs";

/**
 * A file write in a Changeset.
 * @typedef {{
 *   path: string,
 *   text: string,
 *   absent?: boolean,
 * }} ChangesetWrite
 */

/**
 * The Changeset shape: file writes, optional deletions, and optional expected SHA-256 hashes.
 * @typedef {{
 *   writes: readonly ChangesetWrite[],
 *   deletes?: readonly string[],
 *   expectHashes?: ReadonlyMap<string, string | null>,
 * }} Changeset
 */

/**
 * Result of writeAll: empty object on success, or { error, reason, code?, path?, expected?, actual? } on failure.
 * @typedef {{
 *   error?: string,
 *   reason?: string,
 *   code?: "EEXIST" | "ECONCURRENT" | "ESYMLINK" | "ENOTFILE",
 *   path?: string,
 *   expected?: string | null,
 *   actual?: string | null,
 * }} WriteAllResult
 */

// What `writeAll` stages a write as, and renames a target to while the write is under way, both beside it.
const STAGED_SUFFIX = ".tmp";
const SET_ASIDE_SUFFIX = ".qa-init-aside";

/** The journal of the write under way, in the `.qa/` folder. It exists only while a write runs or after one was cut off. */
export const JOURNAL_FILE = ".qa-write-journal";

/** How long a command waits for another command's write before it refuses. */
export const WRITE_WAIT_MS = 5000;
// A journal or claim that does not name its process yet: written in one go, so an old one was cut off.
const UNNAMED_OWNER_MS = 2000;
// An owner on another host or in another process namespace cannot be looked up, so its age decides.
const FOREIGN_OWNER_MS = 30_000;
const POLL_MS = 50;

/**
 * The process that holds a journal or a claim.
 * @typedef {{ host: string, pid: number }} WriteOwner
 */

/**
 * One file of a journaled write. `old` and `new` are content digests; a `null` `old` is a new file
 * and a `null` `new` is a deleted one.
 * @typedef {{ path: string, old: string | null, new: string | null }} JournalFile
 */

/**
 * What a write is about to do. `base` leads from the real `.qa/` folder to the folder the paths are
 * relative to: `""`, or `..` steps up to the repository top. `dirs` are the folders it creates.
 * @typedef {{ base: string, files: JournalFile[], dirs: string[] }} JournalPlan
 */

/**
 * A journal as read. `owner` is `null` when it was cut off before naming its process, and `plan` is
 * `null` when it was cut off before any file was touched.
 * @typedef {{ key: string, owner: WriteOwner | null, plan: JournalPlan | null, done: boolean, ageMs: number }} Journal
 */

/**
 * Result of `recoverWrite`.
 * @typedef {(
 *   { status: "none" } |
 *   { status: "recovered", outcome: "put_back" | "cleaned_up", files: string[] } |
 *   { status: "busy", pid: number | null } |
 *   { status: "edited", files: string[] } |
 *   { status: "invalid", reason: string } |
 *   { status: "failed", reason: string }
 * )} RecoverWriteResult
 */

// The suggested path-scoped commit for the files written; nothing is ever staged or committed here.
/**
 * @param {readonly string[]} paths
 * @param {string | null | undefined} [message]
 * @returns {string}
 */
export const commitLine = (paths, message) => {
  const list = paths.map(shellArg).join(" ");
  return `git add -- ${list} && git commit -m ${/^[^"$`\\!]*$/.test(`${message}`) ? `"${message}"` : shellArg(`${message}`)} -- ${list}`;
};

// One POSIX shell word: as it is when nothing in it is special to a shell, else single-quoted.
/** @type {(s: string) => string} */
const shellArg = (s) => (/^[A-Za-z0-9_./:@%+=,-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`);

// Every path a Changeset writes or deletes, sorted.
/**
 * @param {Changeset} changeset
 * @returns {string[]}
 */
export const changedPaths = ({ writes, deletes = [] }) => [...writes.map((w) => w.path), ...deletes].sort();

/**
 * Returns `lstatSync(abs)` without following symlinks, or `null` when absent or under a non-directory.
 * @param {string} abs
 * @returns {import("node:fs").Stats | null}
 */
function statNoFollow(abs) {
  try {
    return lstatSync(abs);
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException} */ (err).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw err;
  }
}

const posix = (/** @type {string} */ path) => path.split(sep).join("/");
const digest = (/** @type {string | Buffer} */ content) => createHash("sha256").update(content).digest("hex");
const errorCode = (/** @type {unknown} */ err) => /** @type {NodeJS.ErrnoException} */ (err).code;
const reasonOf = (/** @type {unknown} */ err) => errorCode(err) ?? (err instanceof Error ? err.message : String(err));

/** @param {number} ms */
function waitSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * What is at `abs`, without following a link: a file's content digest, a value no digest equals for
 * a link or a folder, or `null` when nothing is there.
 * @param {string} abs
 * @returns {string | null}
 */
function contentAt(abs) {
  const st = statNoFollow(abs);
  if (st === null) return null;
  if (st.isSymbolicLink()) return `link:${digest(readlinkSync(abs))}`;
  return st.isFile() ? digest(readFileSync(abs)) : "other";
}

// This host and, on Linux, this process namespace: inside a container or a sandbox the same process
// number is another process. Hashed, so a journal never carries the host's name.
function hostId() {
  let namespace = "";
  if (process.platform === "linux") {
    try {
      namespace = readlinkSync("/proc/self/ns/pid");
    } catch {
      // No /proc: the host name alone identifies it.
    }
  }
  return digest(`${hostname()}\n${namespace}`).slice(0, 16);
}

/**
 * Whether the process that made a journal or claim `ageMs` ago may still be running.
 * @param {WriteOwner | null} owner
 * @param {number} ageMs
 * @returns {boolean}
 */
function ownerMayLive(owner, ageMs) {
  if (owner === null) return Math.abs(ageMs) < UNNAMED_OWNER_MS;
  if (owner.host !== hostId()) return Math.abs(ageMs) < FOREIGN_OWNER_MS;
  // This process removes its own journal before it goes on, so this is an older process's number.
  if (owner.pid === process.pid) return false;
  return isProcessLive(owner.pid, { ageMs });
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * @param {string | undefined} line
 * @returns {unknown} the parsed line, or `null` when it is not JSON
 */
function parseLine(line) {
  try {
    return JSON.parse(line ?? "");
  } catch {
    return null;
  }
}

/**
 * @param {unknown} value
 * @returns {WriteOwner | null}
 */
function ownerOf(value) {
  if (!isObject(value) || typeof value.host !== "string" || typeof value.pid !== "number") return null;
  return Number.isInteger(value.pid) && value.pid > 0 ? { host: value.host, pid: value.pid } : null;
}

const ID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const isPlainPath = (/** @type {unknown} */ path) =>
  typeof path === "string" && !/[\0\\]/.test(path) && !/^[A-Za-z]:/.test(path) && path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
const isDigestOrNull = (/** @type {unknown} */ value) => value === null || (typeof value === "string" && value !== "");

/**
 * @param {unknown} value
 * @returns {JournalPlan | null}
 */
function planOf(value) {
  if (!isObject(value) || typeof value.base !== "string" || !/^(?:\.\.(?:\/\.\.)*)?$/.test(value.base)) return null;
  if (!Array.isArray(value.dirs) || !value.dirs.every(isPlainPath) || !Array.isArray(value.files)) return null;
  const sound = value.files.every((f) => isObject(f) && isPlainPath(f.path) && isDigestOrNull(f.old) && isDigestOrNull(f.new));
  return sound ? /** @type {JournalPlan} */ (/** @type {unknown} */ (value)) : null;
}

/**
 * Reads the journal in `qaRoot`: `null` when there is none, which costs one `lstat`. The journal is
 * append-only, one JSON object a line: its process, its plan, then `{"done":true}` once every file is
 * in place. A line cut off by a crash counts as not written.
 * @param {string} qaRoot
 * @returns {Journal | { invalid: string } | null}
 */
function readJournal(qaRoot) {
  const path = join(qaRoot, JOURNAL_FILE);
  const st = statNoFollow(path);
  if (st === null) return null;
  if (!st.isFile()) return { invalid: "it is not a regular file" };
  /** @type {string} */
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if (errorCode(err) === "ENOENT") return null;
    throw err;
  }
  const lines = text.split("\n").slice(0, -1);
  const ageMs = Date.now() - st.mtimeMs;
  if (lines.length === 0) return { key: "unnamed", owner: null, plan: null, done: false, ageMs };
  const head = parseLine(lines[0]);
  const owner = ownerOf(head);
  if (!isObject(head) || owner === null || typeof head.id !== "string" || !ID_RE.test(head.id)) return { invalid: "it is not a journal this command wrote" };
  if (head.v !== 1) return { invalid: "another version of qa-skills wrote it" };
  if (lines.length === 1) return { key: head.id, owner, plan: null, done: false, ageMs };
  const plan = planOf(parseLine(lines[1]));
  if (plan === null) return { invalid: "it does not name its files correctly" };
  const last = parseLine(lines[2]);
  return { key: head.id, owner, plan, done: isObject(last) && last.done === true, ageMs };
}

/**
 * The folder a plan's paths are relative to, or `null` when it is neither `.qa/` nor the top of the
 * repository that holds it: a journal is a file in the repository, so it can't point elsewhere.
 * @param {string} realRoot
 * @param {string} base
 * @returns {string | null}
 */
function baseFolder(realRoot, base) {
  if (base === "") return realRoot;
  const target = resolve(realRoot, base);
  for (let dir = dirname(realRoot); ; dir = dirname(dir)) {
    if (statNoFollow(join(dir, ".git")) !== null) return dir === target ? target : null;
    if (dirname(dir) === dir) return null;
  }
}

/**
 * Takes the journal of `qaRoot` for this process, waiting for another command's write to finish.
 * @param {string} qaRoot
 * @returns {void}
 */
function takeJournal(qaRoot) {
  const path = join(qaRoot, JOURNAL_FILE);
  const deadline = Date.now() + WRITE_WAIT_MS;
  for (;;) {
    try {
      const fd = openSync(path, "wx");
      try {
        writeFileSync(fd, `${JSON.stringify({ v: 1, id: randomUUID(), host: hostId(), pid: process.pid })}\n`);
      } catch (err) {
        rmSync(path, { force: true });
        throw err;
      } finally {
        closeSync(fd);
      }
      return;
    } catch (err) {
      if (errorCode(err) !== "EEXIST") throw new Error(`${reasonOf(err)}: ${JOURNAL_FILE} cannot be written`);
    }
    const found = readJournal(qaRoot);
    if (found === null) continue;
    // Repairing here could change files this command has already read, so it has to start over.
    if ("invalid" in found || !ownerMayLive(found.owner, found.ageMs)) throw new Error("an earlier write was interrupted; run the command again to repair it");
    if (Date.now() >= deadline) throw new Error("another command is writing this `.qa/` folder; try again when it has finished");
    waitSync(POLL_MS);
  }
}

const claimPath = (/** @type {string} */ qaRoot, /** @type {string} */ key, /** @type {number} */ turn) => join(qaRoot, `${JOURNAL_FILE}.${key}.${turn}`);

/**
 * Takes the right to repair journal `key`, so two commands never repair it at once. Each claim file
 * is created exclusively. One whose process died is left where it is and the next number is tried,
 * because removing it could remove a claim another command has just taken. Returns the number, or
 * `null` when another command holds it.
 * @param {string} qaRoot
 * @param {string} key
 * @returns {number | null}
 */
function claimRepair(qaRoot, key) {
  for (let turn = 1; ; turn += 1) {
    const path = claimPath(qaRoot, key, turn);
    try {
      writeFileSync(path, `${JSON.stringify({ host: hostId(), pid: process.pid })}\n`, { flag: "wx" });
      return turn;
    } catch (err) {
      if (errorCode(err) !== "EEXIST") throw err;
    }
    if (claimMayLive(path)) return null;
  }
}

/**
 * @param {string} path
 * @returns {boolean} true as well when the claim is gone: the journal has to be read again
 */
function claimMayLive(path) {
  const st = statNoFollow(path);
  if (st === null) return true;
  /** @type {string} */
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if (errorCode(err) === "ENOENT") return true;
    throw err;
  }
  return ownerMayLive(ownerOf(parseLine(text)), Date.now() - st.mtimeMs);
}

/**
 * Repairs a write that was cut off in `qaRoot`, from the journal it left. A write whose files were
 * not all in place is put back as it was; one that had finished is cleaned up. Nothing is changed
 * when a file was edited since, or when the writing process is still running after a wait of
 * `WRITE_WAIT_MS`. A repair that is itself cut off can be run again: each step leaves a state the
 * next repair reads the same way, and the journal goes last.
 * @param {string} qaRoot
 * @returns {RecoverWriteResult}
 */
export function recoverWrite(qaRoot) {
  const deadline = Date.now() + WRITE_WAIT_MS;
  for (;;) {
    const found = readJournal(qaRoot);
    if (found === null) return { status: "none" };
    if ("invalid" in found) return { status: "invalid", reason: found.invalid };
    /** @type {number | null} */
    let pid = found.owner?.pid ?? null;
    if (!ownerMayLive(found.owner, found.ageMs)) {
      pid = null;
      try {
        const turn = claimRepair(qaRoot, found.key);
        if (turn !== null) {
          const result = repairClaimed(qaRoot, found.key, turn);
          if (result !== null) return result;
          continue;
        }
      } catch (err) {
        return { status: "failed", reason: reasonOf(err) };
      }
    }
    if (Date.now() >= deadline) return { status: "busy", pid };
    waitSync(POLL_MS);
  }
}

/**
 * Repairs journal `key` while holding claim `turn`, then gives the claim up. Returns `null` when
 * another command finished the repair first.
 * @param {string} qaRoot
 * @param {string} key
 * @param {number} turn
 * @returns {RecoverWriteResult | null}
 */
function repairClaimed(qaRoot, key, turn) {
  let first = turn;
  try {
    // Another command may have repaired it between the read and the claim.
    const held = readJournal(qaRoot);
    if (held === null || "invalid" in held || held.key !== key || (held.owner === null && ownerMayLive(null, held.ageMs))) return null;
    const result = held.plan === null
      ? /** @type {RecoverWriteResult} */ ({ status: "recovered", outcome: "put_back", files: [] })
      : repairFiles(qaRoot, held.plan, held.done);
    if (result.status === "recovered") {
      rmSync(join(qaRoot, JOURNAL_FILE), { force: true });
      first = 1;
    }
    return result;
  } finally {
    for (let n = first; n <= turn; n += 1) rmSync(claimPath(qaRoot, key, n), { force: true });
  }
}

/**
 * @param {string} qaRoot
 * @param {JournalPlan} plan
 * @param {boolean} done
 * @returns {RecoverWriteResult}
 */
function repairFiles(qaRoot, plan, done) {
  const base = baseFolder(realpathSync(qaRoot), plan.base);
  if (base === null) return { status: "invalid", reason: "it names a folder outside this repository" };
  for (const path of [...plan.files.map((f) => f.path), ...plan.dirs]) {
    for (let dir = dirname(path); dir !== "."; dir = dirname(dir)) {
      if (statNoFollow(join(base, dir))?.isSymbolicLink()) return { status: "invalid", reason: `${path} goes through a symbolic link` };
    }
  }

  const files = plan.files.map((f) => {
    const target = join(base, f.path);
    // A new file had nothing to set aside, so a file by that name is not this write's.
    const aside = f.old === null ? null : contentAt(`${target}${SET_ASIDE_SUFFIX}`);
    return { ...f, target, aside, now: contentAt(target) };
  });
  const edited = files.filter((f) => f.now !== null && ![f.old, f.new, f.aside].includes(f.now));
  if (edited.length > 0) return { status: "edited", files: edited.map((f) => f.path) };

  for (const f of files) {
    if (f.aside !== null && done) rmSync(`${f.target}${SET_ASIDE_SUFFIX}`, { force: true });
    else if (f.aside !== null) renameSync(`${f.target}${SET_ASIDE_SUFFIX}`, f.target);
    else if (!done && f.old === null && f.now !== null) rmSync(f.target, { force: true });
    if (f.new !== null) rmSync(`${f.target}${STAGED_SUFFIX}`, { force: true });
  }
  if (!done) for (const dir of [...plan.dirs].reverse()) removeEmptyDir(join(base, dir));
  return { status: "recovered", outcome: done ? "cleaned_up" : "put_back", files: files.map((f) => f.path) };
}

/** @param {string} abs */
function removeEmptyDir(abs) {
  try {
    rmdirSync(abs);
  } catch (err) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST", "ENOTDIR"].includes(errorCode(err) ?? "")) throw err;
  }
}

/**
 * Files in `qaRoot` and the folders `dirs` under it that look like an interrupted write's, for a
 * caller that found no journal: an older version left none. `missing` says that the file one was set
 * aside from is not there, so it may be the only copy. Only lists folders, and changes nothing but a
 * finished repair's own claim files.
 * @param {string} qaRoot
 * @param {readonly string[]} dirs
 * @returns {{ path: string, missing: boolean }[]}
 */
export function findLeftovers(qaRoot, dirs) {
  /** @type {{ path: string, missing: boolean }[]} */
  const found = [];
  const list = (/** @type {string} */ rel) => {
    try {
      return readdirSync(join(qaRoot, rel), { withFileTypes: true });
    } catch {
      return [];
    }
  };
  /** @type {(rel: string, deep: boolean) => void} */
  const visit = (rel, deep) => {
    const entries = list(rel);
    for (const entry of entries) {
      const path = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (deep) visit(path, true);
      } else if (rel === "" && entry.name.startsWith(`${JOURNAL_FILE}.`)) {
        try {
          if (!claimMayLive(join(qaRoot, path))) rmSync(join(qaRoot, path), { force: true });
        } catch {
          // It explains nothing and blocks nothing: the next command tries again.
        }
      } else if (entry.name.endsWith(SET_ASIDE_SUFFIX)) {
        const original = entry.name.slice(0, -SET_ASIDE_SUFFIX.length);
        found.push({ path, missing: !entries.some((other) => other.name === original) });
      } else if (/\.(?:md|json|example)\.tmp$/.test(entry.name)) {
        found.push({ path, missing: false });
      }
    }
  };
  visit("", false);
  for (const dir of dirs) visit(dir, true);
  // A write that began meanwhile has files like these too; its journal, or their absence now, tells.
  if (found.length === 0 || statNoFollow(join(qaRoot, JOURNAL_FILE)) !== null) return [];
  return found.filter((f) => statNoFollow(join(qaRoot, f.path)) !== null).sort((a, b) => (a.path < b.path ? -1 : 1));
}

/**
 * The suffix of a file beside `abs` that has a name `writeAll` needs, or `null`.
 * @param {string} abs
 * @returns {string | null}
 */
function takenSuffix(abs) {
  return [STAGED_SUFFIX, SET_ASIDE_SUFFIX].find((suffix) => statNoFollow(`${abs}${suffix}`) !== null) ?? null;
}

/**
 * The first of `paths` that `writeAll` would refuse because a leftover file is beside it, with that
 * file, or `null`. Also `null` while another command writes: the files are then its own.
 * @param {string} qaRoot
 * @param {readonly string[]} paths
 * @returns {{ path: string, leftover: string } | null}
 */
export function leftoverInTheWay(qaRoot, paths) {
  for (const path of paths) {
    const suffix = takenSuffix(join(qaRoot, path));
    if (suffix === null) continue;
    if (statNoFollow(join(qaRoot, JOURNAL_FILE)) !== null) return null;
    // Look again: a write that ended since the first look took its file and its journal with it.
    if (takenSuffix(join(qaRoot, path)) === suffix) return { path, leftover: `${path}${suffix}` };
  }
  return null;
}

// The Changeset written under `repo`, all or none. First the journal: `.qa/` holds one while a write
// runs, so it also keeps two writes apart. It records every file and folder the write touches before
// any is touched. Then three phases:
//   1. stage: each write's text beside its target (`<path>.tmp`), created exclusively, so it never
//      replaces a file or follows a link that is there;
//   2. set aside: each target that exists, and each file to delete, renamed to `<path>.qa-init-aside`;
//   3. put in place: each `absent` write linked to its target, which fails when something is there,
//      then each other staged file renamed onto its target.
// A path already taken by a staged or set-aside name is in the way, and stops the write. Then the
// journal is marked done, the set-aside files are removed, and the journal goes last. A failure in any
// phase undoes them all: what was put in place is removed, what was set aside is renamed back, and
// what was staged and the empty directories it created are removed. Each undo step that fails is named
// in the reason, beside the failure that stopped the write, so neither hides the other; the journal
// then stays, for the next command to repair. `qaRoot` is the `.qa/` folder that holds the journal,
// `repo` itself unless given. Returns `{}`, or `{error, reason, code?, path?}`.
/**
 * @param {string} repo
 * @param {Changeset} changeset
 * @param {string} [qaRoot]
 * @returns {WriteAllResult}
 */
export function writeAll(repo, { writes, deletes = [], expectHashes }, qaRoot = repo) {
  const rel = (/** @type {string} */ abs) => posix(relative(repo, abs));
  const journalPath = join(qaRoot, JOURNAL_FILE);
  let journaled = false;
  /** @type {string[]} */
  const created = [];
  /** @type {Set<string>} */
  const createdSet = new Set();
  /** @type {string[]} */
  const staged = [];
  /** @type {string[]} */
  const aside = [];
  /** @type {Set<string>} */
  const asideSet = new Set();
  /** @type {string[]} */
  const placed = [];

  /** @param {string} absFile */
  const recordMissingDirs = (absFile) => {
    /** @type {string[]} */
    const missing = [];
    for (let d = dirname(absFile); statNoFollow(d) === null && dirname(d) !== d; d = dirname(d)) {
      missing.unshift(d);
    }
    for (const d of missing) {
      if (!createdSet.has(d)) {
        createdSet.add(d);
        created.push(d);
      }
    }
  };

  try {
    /** @type {Set<string>} */
    const seenWrites = new Set();
    /** @type {Set<string>} */
    const seenDeletes = new Set();
    for (const w of writes) {
      const abs = resolve(repo, w.path);
      if (seenWrites.has(abs)) throw new Error(`${w.path} appears more than once in writes`);
      seenWrites.add(abs);
    }
    for (const p of deletes) {
      const abs = resolve(repo, p);
      if (seenDeletes.has(abs)) throw new Error(`${p} appears more than once in deletes`);
      if (seenWrites.has(abs)) throw new Error(`${p} appears in both writes and deletes`);
      seenDeletes.add(abs);
    }

    const regularWrites = writes.filter((w) => !w.absent);
    const absentWrites = writes.filter((w) => w.absent);

    // `statNoFollow`: a broken symbolic link is something too.
    const refuseTaken = () => {
      for (const w of absentWrites) {
        if (statNoFollow(join(repo, w.path)) !== null) {
          throw Object.assign(new Error(`${w.path} exists already`), { qaCode: "EEXIST", qaPath: w.path });
        }
      }
    };

    // Phase 0: refuse a taken `absent` target before the journal is taken.
    refuseTaken();
    takeJournal(qaRoot);
    journaled = true;
    // Another command may have made one until now. The plan would call its file this write's own, and
    // a repair would delete it.
    refuseTaken();
    const targets = [...regularWrites.map((w) => join(repo, w.path)), ...deletes.map((p) => join(repo, p))];
    for (const abs of [...targets, ...absentWrites.map((w) => join(repo, w.path))]) {
      const suffix = takenSuffix(abs);
      if (suffix !== null) throw new Error(`${rel(abs)}${suffix} is in the way`);
    }
    for (const w of [...regularWrites, ...absentWrites]) recordMissingDirs(join(repo, w.path));
    /** @type {Map<string, string | null>} */
    const before = new Map(targets.map((abs) => [abs, contentAt(abs)]));
    /** @type {JournalPlan} */
    const plan = {
      base: posix(relative(realpathSync(qaRoot), realpathSync(repo))),
      files: [
        ...writes.map((w) => ({ path: rel(join(repo, w.path)), old: before.get(join(repo, w.path)) ?? null, new: digest(w.text) })),
        ...deletes.map((p) => ({ path: rel(join(repo, p)), old: before.get(join(repo, p)) ?? null, new: null })),
      ].filter((f) => f.old !== null || f.new !== null),
      dirs: created.map(rel),
    };
    appendFileSync(journalPath, `${JSON.stringify(plan)}\n`);

    // Phase 1: stage every write, with the folders it needs.
    for (const w of [...regularWrites, ...absentWrites]) {
      const abs = join(repo, w.path);
      mkdirSync(dirname(abs), { recursive: true });
      const fd = openSync(`${abs}${STAGED_SUFFIX}`, "wx");
      staged.push(abs);
      try {
        writeFileSync(fd, w.text);
        // A replaced regular file keeps its mode: the staged file is renamed onto it, so it would take the umask's.
        const st = w.absent ? null : statNoFollow(abs);
        if (st && st.isFile()) fchmodSync(fd, st.mode & 0o7777);
      } finally {
        closeSync(fd);
      }
    }

    // Phase 2: set aside existing targets for regular writes and deletes.
    for (const abs of targets) {
      const st = statNoFollow(abs);
      if (st === null) continue;
      if (st.isDirectory()) throw new Error(`${rel(abs)} is a directory`);
      if (before.get(abs) === null) throw new Error(`${rel(abs)} appeared while it was being written`);
      try {
        renameSync(abs, `${abs}${SET_ASIDE_SUFFIX}`);
      } catch (e) {
        throw new Error(`${reasonOf(e)}: ${rel(abs)} cannot be replaced`);
      }
      aside.push(abs);
      asideSet.add(abs);
    }

    // Phase 2b: verify expected hashes against isolated `.qa-init-aside` bytes before any placement.
    if (expectHashes && expectHashes.size > 0) {
      const absentWriteSet = new Set(absentWrites.map((w) => resolve(repo, w.path)));
      for (const [relPath, expected] of expectHashes.entries()) {
        const resolvedAbs = resolve(repo, relPath);
        if (!seenWrites.has(resolvedAbs) && !seenDeletes.has(resolvedAbs)) continue;
        if (absentWriteSet.has(resolvedAbs)) {
          if (expected !== null) {
            throw Object.assign(new Error(`${relPath} was modified concurrently`), {
              qaCode: "ECONCURRENT",
              qaPath: relPath,
              qaExpected: expected,
              qaActual: null,
            });
          }
          continue;
        }
        const joinedAbs = join(repo, relPath);
        const inAside = asideSet.has(joinedAbs);
        if (expected === null) {
          if (!inAside) continue;
          const asidePath = `${joinedAbs}${SET_ASIDE_SUFFIX}`;
          const st = statNoFollow(asidePath);
          if (st?.isSymbolicLink()) {
            throw Object.assign(new Error(`${relPath} traverses a symbolic link`), { qaCode: "ESYMLINK", qaPath: relPath });
          }
          if (st && !st.isFile()) {
            throw Object.assign(new Error(`${relPath} is not a regular file`), { qaCode: "ENOTFILE", qaPath: relPath });
          }
          const actual = st ? createHash("sha256").update(readFileSync(asidePath)).digest("hex") : null;
          throw Object.assign(new Error(`${relPath} was modified concurrently`), {
            qaCode: "ECONCURRENT",
            qaPath: relPath,
            qaExpected: null,
            qaActual: actual,
          });
        }
        if (!inAside) {
          throw Object.assign(new Error(`${relPath} was modified concurrently`), {
            qaCode: "ECONCURRENT",
            qaPath: relPath,
            qaExpected: expected,
            qaActual: null,
          });
        }
        const asidePath = `${joinedAbs}${SET_ASIDE_SUFFIX}`;
        const st = statNoFollow(asidePath);
        if (st === null) {
          throw Object.assign(new Error(`${relPath} was modified concurrently`), {
            qaCode: "ECONCURRENT",
            qaPath: relPath,
            qaExpected: expected,
            qaActual: null,
          });
        }
        if (st.isSymbolicLink()) {
          throw Object.assign(new Error(`${relPath} traverses a symbolic link`), { qaCode: "ESYMLINK", qaPath: relPath });
        }
        if (!st.isFile()) {
          throw Object.assign(new Error(`${relPath} is not a regular file`), { qaCode: "ENOTFILE", qaPath: relPath });
        }
        const actual = createHash("sha256").update(readFileSync(asidePath)).digest("hex");
        if (actual !== expected) {
          throw Object.assign(new Error(`${relPath} was modified concurrently`), {
            qaCode: "ECONCURRENT",
            qaPath: relPath,
            qaExpected: expected,
            qaActual: actual,
          });
        }
      }
    }

    // Phase 3: place `absentWrites`, never over anything, then rename the other staged files.
    for (const w of absentWrites) {
      const abs = join(repo, w.path);
      try {
        placeNew(abs, () => placed.push(abs));
      } catch (err) {
        if (errorCode(err) === "EEXIST") throw Object.assign(new Error(`${w.path} exists already`), { qaCode: "EEXIST", qaPath: w.path });
        throw err;
      }
    }
    for (const w of regularWrites) {
      const abs = join(repo, w.path);
      renameSync(`${abs}${STAGED_SUFFIX}`, abs);
      placed.push(abs);
    }
    appendFileSync(journalPath, `${JSON.stringify({ done: true })}\n`);
  } catch (e) {
    const err = /** @type {Error & { qaCode?: "EEXIST" | "ECONCURRENT" | "ESYMLINK" | "ENOTFILE", qaPath?: string, qaExpected?: string | null, qaActual?: string | null }} */ (e);
    /** @type {string[]} */
    const stuck = [];
    const undo = (/** @type {string} */ abs, /** @type {() => void} */ step) => {
      try {
        step();
      } catch {
        stuck.push(rel(abs));
      }
    };
    for (const abs of placed) undo(abs, () => rmSync(abs, { force: true }));
    for (const abs of aside) undo(abs, () => renameSync(`${abs}${SET_ASIDE_SUFFIX}`, abs));
    for (const abs of staged) undo(abs, () => rmSync(`${abs}${STAGED_SUFFIX}`, { force: true }));
    if (journaled) {
      for (const d of [...created].reverse()) undo(d, () => removeEmptyDir(d));
      if (stuck.length === 0) undo(journalPath, () => rmSync(journalPath, { force: true }));
    }
    const reason = stuck.length ? `${err.message}; and ${stuck.join(", ")} could not be put back as it was` : err.message;
    return {
      error: `nothing was written: ${reason}`,
      reason,
      ...(err.qaCode !== undefined && { code: err.qaCode }),
      ...(err.qaPath !== undefined && { path: err.qaPath }),
      ...(err.qaExpected !== undefined && { expected: err.qaExpected }),
      ...(err.qaActual !== undefined && { actual: err.qaActual }),
    };
  }
  try {
    for (const abs of aside) rmSync(`${abs}${SET_ASIDE_SUFFIX}`, { force: true });
    rmSync(journalPath, { force: true });
  } catch {
    // Every file is in place and the journal says so: the next command removes what is left.
  }
  return {};
}

/**
 * Moves a staged file to `abs`, where nothing may be. A hard link does it in one step, so no reader
 * and no crash ever sees half a file; a file system without them gets an exclusive create instead.
 * @param {string} abs
 * @param {() => void} onPlaced
 * @returns {void}
 */
function placeNew(abs, onPlaced) {
  const from = `${abs}${STAGED_SUFFIX}`;
  try {
    linkSync(from, abs);
    onPlaced();
  } catch (err) {
    if (errorCode(err) === "EEXIST") throw err;
    const fd = openSync(abs, "wx");
    onPlaced();
    try {
      writeFileSync(fd, readFileSync(from));
    } finally {
      closeSync(fd);
    }
  }
  rmSync(from, { force: true });
}
