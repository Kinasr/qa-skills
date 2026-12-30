// @ts-check
// One Gradle or Maven test run at a time in a checkout. Two builds there share compiled classes and test
// results, so one can break the other or give it a false result: the second one recompiles, and the first
// one's running test finds its classes gone. Tried with Gradle 9.9.3 and Maven 3.10.2; Playwright Test and a
// project's own command are not held back.
//
// The lock is in the folder git keeps for the worktree. Every command in that worktree finds it there,
// another worktree has its own, and git never lists or commits it. A sandbox can make that folder
// read-only. Then the lock is in the OS temp folder, which holds between commands with the same temp folder.
import { createHash } from "node:crypto";
import { mkdtempSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isLockBusyError } from "../file-lock.mjs";
import { worktreeGitDir } from "../git.mjs";
import { holdWhileTesting, isHeldWhileTesting } from "./process.mjs";

const LOCK_FILE = "qa-skills-build.lock";
const BUILD_TOOLS = new Set(["gradle", "maven"]);
const REASON = "Another Gradle or Maven test run is working in this checkout. Two builds in one checkout share compiled classes and test results, so one can break the other or give it a false result. Try again when it has finished, or use another worktree.";

/**
 * Error thrown when another Gradle or Maven test run works in the checkout. Its message says what to do.
 * @typedef {Error & { code: "build_in_progress" }} BuildInProgressError
 */

/**
 * @param {string} [detail]
 * @returns {BuildInProgressError}
 */
const buildInProgress = (detail) => Object.assign(new Error(detail ? `${REASON} (${detail})` : REASON), { code: /** @type {const} */ ("build_in_progress") });

/**
 * Whether `err` is a `BuildInProgressError`.
 * @param {unknown} err
 * @returns {err is BuildInProgressError}
 */
export const isBuildInProgressError = (err) => err instanceof Error && "code" in err && err.code === "build_in_progress";

/** Whether a file can be made in `dir`. Only trying it tells in every sandbox. @param {string} dir @returns {boolean} */
function writable(dir) {
  try {
    rmdirSync(mkdtempSync(join(dir, "qa-skills-")));
    return true;
  } catch {
    return false;
  }
}

/**
 * Runs `fn`, which runs tests with `tool` in the checkout at `repoTop`. With Gradle or Maven no other
 * qa-skills command runs Gradle or Maven tests there meanwhile; it throws a `BuildInProgressError` when
 * one already does.
 * @template T
 * @param {{ tool: string, repoTop: string }} build
 * @param {() => T} fn
 * @returns {T}
 */
export function aloneInCheckout({ tool, repoTop }, fn) {
  if (!BUILD_TOOLS.has(tool)) return fn();
  const gitDir = worktreeGitDir(repoTop);
  let path = gitDir === null ? null : join(gitDir, LOCK_FILE);
  if (gitDir === null || path === null || !writable(gitDir)) {
    if (path !== null && isHeldWhileTesting(path)) throw buildInProgress();
    const id = createHash("sha256").update(`${process.getuid?.() ?? ""}:${gitDir ?? repoTop}`).digest("hex").slice(0, 16);
    path = join(tmpdir(), `qa-skills-build-${id}.lock`);
  }
  try {
    return holdWhileTesting(path, fn);
  } catch (err) {
    if (isLockBusyError(err) && err.file.startsWith(path)) throw buildInProgress(err.message);
    throw err;
  }
}
