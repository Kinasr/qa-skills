// @ts-check
// Git, read-only, for `scan`. Every call goes through `git -C <dir>` and never writes.

import { spawnSync } from "node:child_process";

const ROUTING_GIT_ENV_KEYS = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
  "GIT_SUPER_PREFIX",
]);

/**
 * Copy `base` without repository-routing `GIT_*` variables (case-insensitively), then apply
 * explicit `overrides` (`undefined` deletes matching keys).
 * @param {Record<string, string | undefined>} [overrides]
 * @param {Record<string, string | undefined>} [base]
 * @returns {Record<string, string | undefined>}
 */
export function scrubbedGitEnv(overrides = {}, base = process.env) {
  const overridden = new Set(Object.keys(overrides).map((key) => key.toUpperCase()));
  /** @type {Record<string, string | undefined>} */
  const env = {};
  for (const [key, value] of Object.entries(base)) {
    const upper = key.toUpperCase();
    if (value !== undefined && !ROUTING_GIT_ENV_KEYS.has(upper) && !overridden.has(upper)) {
      env[key] = value;
    }
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/**
 * Run `git -C dir ...args` with utf8 output and repository-routing `GIT_*` env vars scrubbed.
 * @param {string} dir
 * @param {readonly string[]} args
 * @param {{ input?: string | Buffer, env?: Record<string, string | undefined>, maxBuffer?: number }} [options]
 * @returns {import("node:child_process").SpawnSyncReturns<string>}
 */
export function runGit(dir, args, { input, env, maxBuffer } = {}) {
  return spawnSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    input,
    env: scrubbedGitEnv(env),
    ...(maxBuffer !== undefined && { maxBuffer }),
  });
}

/**
 * Run `git -C dir ...args` returning raw `Buffer` streams, with routing `GIT_*` env scrubbed.
 * @param {string} dir
 * @param {readonly string[]} args
 * @param {{ input?: string | Buffer, env?: Record<string, string | undefined>, maxBuffer?: number }} [options]
 * @returns {import("node:child_process").SpawnSyncReturns<Buffer>}
 */
export function runGitBuffer(dir, args, { input, env, maxBuffer = 1 << 30 } = {}) {
  return spawnSync("git", ["-C", dir, ...args], {
    input,
    env: scrubbedGitEnv(env),
    maxBuffer,
  });
}

/**
 * Format a failed `git` subprocess result (`string` or `Buffer` streams) into a non-empty message.
 * @param {{ status: number | null, stdout?: string | Buffer | null, stderr?: string | Buffer | null, error?: Error }} result
 * @param {string} [cmd]
 * @returns {string}
 */
export function gitReason(result, cmd = "git") {
  /** @param {string | Buffer | null | undefined} value */
  const textOf = (value) => (Buffer.isBuffer(value) ? value.toString("utf8") : (value ?? "")).trim();
  return textOf(result.stderr) || result.error?.message || textOf(result.stdout) || `git ${cmd} exited with status ${result.status}`;
}

/**
 * Outcome of resolving commits: `ok` is boolean or null (if no ids asked),
 * and `resolved` maps each asked commit id to its full 40-char hex sha or null.
 * @typedef {{
 *   ok: boolean | null,
 *   resolved: Map<string, string | null>,
 * }} ResolvedCommitsResult
 */

/**
 * Line blame result: commit sha and author timestamp in seconds.
 * @typedef {{
 *   commit: string,
 *   time: number,
 * }} BlameLineResult
 */

/**
 * Result of checking uncommitted paths in a list.
 * @typedef {{
 *   paths: string[],
 *   error?: never,
 * } | {
 *   error: { path: string, reason?: string },
 *   paths?: never,
 * }} UncommittedPathsResult
 */

/**
 * Result of checking all uncommitted paths under a directory.
 * @typedef {{
 *   paths: string[],
 *   error?: never,
 * } | {
 *   error: string | undefined,
 *   paths?: never,
 * }} UncommittedUnderResult
 */

/**
 * The repository `.qa/` sits in: its top level, and `.qa/`'s path prefix inside it (`.qa/`, or `""`
 * if it is the top level itself).
 * @typedef {{
 *   top: string,
 *   prefix: string,
 * }} Repository
 */

/**
 * Information about repository default and current branches.
 * @typedef {{
 *   default: string | null,
 *   current: string | null,
 *   onDefault: boolean,
 * }} DefaultBranchResult
 */

/**
 * Result of inspecting whether a directory sits inside a git repository.
 * @typedef {{ ok: true, repo: Repository } | { ok: false, reason: string }} InspectRepositoryResult
 */

// Inspect `.qa/`'s git repository: returns `{ ok: true, repo }` on success, or `{ ok: false, reason }`
// preserving git's stderr / error message when unavailable.
/**
 * @param {string | undefined} root
 * @returns {InspectRepositoryResult}
 */
export function inspectRepository(root) {
  if (!root) return { ok: false, reason: "no directory provided" };
  const r = runGitBuffer(root, ["rev-parse", "--show-toplevel", "--show-prefix"]);
  if (r.status !== 0 || r.error) {
    return { ok: false, reason: gitReason(r, "rev-parse") };
  }
  const [top, prefix = ""] = r.stdout.toString("utf8").split("\n");
  return { ok: true, repo: { top, prefix } };
}

/**
 * Redacts absolute POSIX and Windows filesystem paths (including quoted or after-colon paths
 * containing spaces) inside raw git stderr so diagnostics never expose local machine paths.
 * @param {string} text
 * @returns {string}
 */
export function scrubGitStderr(text) {
  if (!text) return text;
  return text
    .replace(/(['"])(?:[A-Za-z]:[\\/]|\/(?:[^/\r\n]+\/)+)[^'"\r\n]*\1/g, "$1<external-path>$1")
    .replace(/(:[ \t]+)(?:[A-Za-z]:[\\/]|\/(?:[^/\r\n]+\/)+)[^\r\n]+?(?=(?::[ \t]+[^\r\n]+)?(?:\r?\n|$))/g, "$1<external-path>")
    .replace(/(?<![A-Za-z0-9_<>.\\:/-])(?:[A-Za-z]:[\\/][^\s'":;,)\]]+(?:[ \t]+[^\s'":;,)\]]*[\\/][^\s'":;,)\]]*)*|\/(?:[^/\s'":;,)\]]+\/)+[^/\s'":;,)\]]+(?:[ \t]+[^\s'":;,)\]]*\/[^\s'":;,)\]]*)*)/g, "<external-path>");
}

/**
 * Inspects `dir` via `inspectFn` unless a test overrode `repoOfFn` with a custom stub without
 * overriding `inspectFn`, in which case `repoOfFn` is called directly.
 * @param {string} dir
 * @param {((root: string | undefined) => InspectRepositoryResult) | undefined} inspectFn
 * @param {(root: string) => Repository | null} repoOfFn
 * @returns {{ ok: true, repo: Repository } | { ok: false, reason: string | null }}
 */
export function inspectRepoWithFallback(dir, inspectFn, repoOfFn) {
  if (inspectFn && (repoOfFn === repositoryOf || inspectFn !== inspectRepository)) {
    return inspectFn(dir);
  }
  const repo = repoOfFn(dir);
  return repo ? { ok: true, repo } : { ok: false, reason: null };
}

/**
 * The folder git keeps for the worktree `dir` is in, absolute: `.git`, or its own folder below the main
 * checkout's `.git` for a linked worktree. Null outside a repository.
 * @param {string} dir
 * @returns {string | null}
 */
export function worktreeGitDir(dir) {
  const r = runGit(dir, ["rev-parse", "--absolute-git-dir"]);
  return r.status === 0 ? r.stdout.replace(/\r?\n$/, "") : null;
}

// Where `.qa/` sits in its repository: the top level and `.qa/`'s path prefix inside it (`.qa/`,
// or `""` if it is the top level itself). Null when `root` is not inside a git repository.
/**
 * @param {string | undefined} root
 * @returns {Repository | null}
 */
export function repositoryOf(root) {
  const inspected = inspectRepository(root);
  return inspected.ok ? inspected.repo : null;
}

// A pin names a commit by its hex id, full or abbreviated. Branch names and revision expressions
// move, so they never count as naming a commit.
const COMMIT_ID = /^[0-9a-f]{7,40}$/;

// Resolves a single git ref to its full commit SHA, or null when unavailable or unsafe.
/**
 * @param {string} repoDir
 * @param {string} ref
 * @returns {string | null}
 */
export function resolveCommit(repoDir, ref) {
  if (!ref || typeof ref !== "string" || ref.startsWith("-") || /[\u0000-\u001f\u007f]/.test(ref)) return null;
  const r = runGit(repoDir, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]);
  if (r.status !== 0) return null;
  const sha = r.stdout.trim();
  return sha || null;
}

// Resolves each id to the full id of an existing commit, or null. One `git` process for the whole
// batch. `ok` is false when `dir` is not inside a git repository, and then nothing resolves; with
// nothing asked, git is not run and `ok` is null.
/**
 * @param {string} dir
 * @param {readonly (string | unknown)[]} ids
 * @returns {ResolvedCommitsResult}
 */
export function resolveCommits(dir, ids) {
  /** @type {Map<string, string | null>} */
  const resolved = new Map();
  const asked = [...new Set(ids.filter((id) => typeof id === "string"))];
  if (asked.length === 0) return { ok: null, resolved };
  for (const id of asked) resolved.set(id, null);
  const hex = asked.filter((id) => COMMIT_ID.test(id));
  if (hex.length === 0) return { ok: isRepo(dir), resolved };
  const r = runGit(dir, ["cat-file", "--batch-check"], {
    input: hex.map((id) => `${id}^{commit}\n`).join(""),
  });
  if (r.status !== 0) return { ok: false, resolved };
  const lines = r.stdout.split("\n");
  hex.forEach((id, i) => {
    const m = (lines[i] ?? "").match(/^([0-9a-f]{40}) commit /);
    resolved.set(id, m ? m[1] : null);
  });
  return { ok: true, resolved };
}

/**
 * @param {string} dir
 * @returns {boolean}
 */
function isRepo(dir) {
  return runGit(dir, ["rev-parse", "--git-dir"]).status === 0;
}

// Whether git tracks `path` (relative to `dir`), so a fresh clone holds it. Outside a repository
// nothing is tracked.
/**
 * @param {string} dir
 * @param {string} path
 * @returns {boolean}
 */
export function isTracked(dir, path) {
  return runGit(dir, ["ls-files", "--error-unmatch", "--", path]).status === 0;
}

// Who last wrote one line: `{commit, time}` (author time, seconds) for a committed line, or null
// for an uncommitted one, a file git does not track, or a `dir` outside a repository.
/**
 * @param {string} dir
 * @param {string} file
 * @param {number} line
 * @returns {BlameLineResult | null}
 */
export function blameLine(dir, file, line) {
  const r = runGit(dir, ["blame", "--porcelain", "-L", `${line},${line}`, "--", file]);
  if (r.status !== 0) return null;
  const commit = r.stdout.match(/^([0-9a-f]{40}) /)?.[1];
  const time = Number(r.stdout.match(/^author-time (\d+)$/m)?.[1]);
  if (!commit || /^0+$/.test(commit) || !Number.isFinite(time)) return null;
  return { commit, time };
}

// Paths, relative to `dir`, of the files under it that match `pathspec`, tracked or
// untracked but not ignored, or null outside a repository.
/**
 * @param {string} dir
 * @param {string} pathspec
 * @returns {string[] | null}
 */
export function listFiles(dir, pathspec) {
  const r = runGit(dir, ["ls-files", "--cached", "--others", "--exclude-standard", "--", pathspec]);
  if (r.status !== 0) return null;
  return [...new Set(r.stdout.split("\n").filter(Boolean))].sort();
}

// Whether `path` (relative to `dir`) holds work git has not committed: untracked, staged or
// modified. An ignored or missing file, and any path outside a repository, holds none.
/**
 * @param {string} dir
 * @param {string} path
 * @returns {boolean}
 */
export function isUncommitted(dir, path) {
  const r = pathStatus(dir, path);
  return r.status === 0 && r.stdout.trim() !== "";
}

/**
 * @param {string} dir
 * @param {string} path
 * @param {boolean} [literal]
 * @returns {import("node:child_process").SpawnSyncReturns<string>}
 */
function pathStatus(dir, path, literal = false) {
  return runGit(dir, [...(literal ? ["--literal-pathspecs"] : []), "status", "--porcelain", "--untracked-files=all", "--", path]);
}

// The uncommitted paths in a literal list, preserving its order. A failed check names its path
// rather than treating it as clean; an empty list runs no git command.
/**
 * @param {string} dir
 * @param {readonly string[]} paths
 * @returns {UncommittedPathsResult}
 */
export function uncommittedPaths(dir, paths) {
  /** @type {string[]} */
  const dirty = [];
  for (const path of paths) {
    const r = pathStatus(dir, path, true);
    if (r.status !== 0) return { error: { path, reason: r.stderr?.trim() || r.error?.message } };
    if (r.stdout.trim() !== "") dirty.push(path);
  }
  return { paths: dirty };
}

// Every uncommitted path (untracked, staged or modified) under `dir`, or under `roots` when given,
// relative to `dir`, in a stable order; `{error}` when git cannot say. A rename names its new path
// only.
/**
 * @param {string} dir
 * @param {readonly string[]} [roots]
 * @returns {UncommittedUnderResult}
 */
export function uncommittedUnder(dir, roots = []) {
  const r = runGit(dir, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ...(roots.length ? roots : ["."])]);
  if (r.status !== 0 || r.error) return { error: gitReason(r, "status") };
  const p = runGit(dir, ["rev-parse", "--show-prefix"]);
  if (p.status !== 0 || p.error) return { error: gitReason(p, "rev-parse") };
  const prefix = p.stdout.trim();
  const fields = r.stdout.split("\0").filter(Boolean);
  /** @type {string[]} */
  const paths = [];
  for (let i = 0; i < fields.length; i++) {
    paths.push(fields[i].slice(3));
    if (/^[RC]/.test(fields[i])) i += 1;
  }
  return { paths: [...new Set(paths.map((file) => file.slice(prefix.length)))].sort() };
}

// Whether the repository has an \`origin\` remote at all.
/** @type {(dir: string) => boolean} */
export const hasOrigin = (dir) => runGit(dir, ["remote"]).stdout?.split("\n").includes("origin") ?? false;

// Branch identity, rather than commit equality: a detached HEAD is off the default branch.
// In detached checkouts when `refs/remotes/origin/HEAD` is absent, falls back to
// `refs/remotes/origin/main|master`, then local `refs/heads/main|master`.
/**
 * @param {string} dir
 * @returns {DefaultBranchResult}
 */
export function defaultBranch(dir) {
  /** @param {string} ref */
  const symbolic = (ref) => {
    const r = runGit(dir, ["symbolic-ref", "--quiet", ref]);
    return r.status === 0 ? r.stdout.trim() : null;
  };
  /** @param {string} ref */
  const isCommit = (ref) => runGit(dir, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).status === 0;
  const remote = symbolic("refs/remotes/origin/HEAD");
  const resolved = remote && isCommit("refs/remotes/origin/HEAD");
  let name = resolved && remote.startsWith("refs/remotes/origin/") ? remote.slice("refs/remotes/origin/".length) : null;
  const head = symbolic("HEAD");
  const current = head?.startsWith("refs/heads/") ? head.slice("refs/heads/".length) : null;
  if (name === null && current === null) {
    for (const refPrefix of ["refs/remotes/origin", "refs/heads"]) {
      for (const candidate of ["main", "master"]) {
        if (isCommit(`${refPrefix}/${candidate}`)) {
          name = candidate;
          break;
        }
      }
      if (name !== null) break;
    }
  }
  return { default: name, current, onDefault: name !== null && name === current };
}
