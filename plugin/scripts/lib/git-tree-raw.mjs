// @ts-check
// Raw read-only git tree and history primitives (depending solely on `./git.mjs`, with no
// dependency on `knowledge-file.mjs` or `qa-index.mjs`). Re-exported by `git-tree.mjs` for v1.
/** @import { InspectRepositoryResult, Repository } from "./git.mjs" */
import { gitReason, inspectRepository, inspectRepoWithFallback, repositoryOf, runGitBuffer, scrubGitStderr } from "./git.mjs";

/** @typedef {Repository} Repository */
/** @typedef {InspectRepositoryResult} InspectRepositoryResult */
export { inspectRepository, inspectRepoWithFallback, repositoryOf, scrubGitStderr } from "./git.mjs";

/**
 * `.qa/`'s files at a commit, by relative path.
 * @typedef {Map<string, string>} QaFiles
 */

/**
 * `.qa/`'s files and `features/` symlinks at a commit.
 * @typedef {{ files: QaFiles, symlinks: Set<string> }} QaTree
 */

/**
 * The full id of the commit `ref` names, or null.
 * @param {string | undefined} dir
 * @param {unknown} ref
 * @returns {string | null}
 */
export function resolveRef(dir, ref) {
  if (!dir || typeof ref !== "string" || ref === "" || ref.startsWith("-")) return null;
  const r = runGitBuffer(dir, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]);
  return r.status === 0 ? r.stdout.toString("utf8").trim() : null;
}

/**
 * Whether commit `a` is an ancestor of `b` and not `b` itself. Both are full ids.
 * @param {string} dir
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
export function isStrictAncestor(dir, a, b) {
  return a !== b && runGitBuffer(dir, ["merge-base", "--is-ancestor", a, b]).status === 0;
}

/**
 * The commits on `tip`'s first-parent history that touch any of `paths` (repository-relative,
 * literal), oldest first, or an explicit error when git cannot answer.
 * @param {string} dir
 * @param {string} tip
 * @param {readonly string[]} paths
 * @returns {{ ok: true, commits: string[] } | { ok: false, error: string }}
 */
export function firstParentTouchingResult(dir, tip, paths) {
  if (paths.length === 0) return { ok: true, commits: [] };
  const r = runGitBuffer(dir, ["--literal-pathspecs", "rev-list", "--first-parent", "--reverse", tip, "--", ...paths]);
  if (r.status === 0 && !r.error) return { ok: true, commits: r.stdout.toString("utf8").split("\n").filter(Boolean) };
  return { ok: false, error: gitReason(r, "rev-list") };
}

// A commit's files never change, so each commit's `.qa/` is read from git once per process, by
// `.qa/`'s prefix and the commit's full id; a read that fails is asked again next time.
/** @type {Map<string, QaTree>} */
const qaByCommit = new Map();

/**
 * Every `.md` file under `.qa/` at `commit` (extension matched case-insensitively), as rel path ->
 * text, in a stable order, plus the rel paths of every symlink at or under `features`, or an
 * explicit error when git cannot list or read them. Each call returns its own map and set.
 * @param {Repository | null} repo
 * @param {string | null | undefined} commit
 * @returns {{ ok: true, files: QaFiles, symlinks: Set<string> } | { ok: false, error: string }}
 */
export function readQaAtResult(repo, commit) {
  if (!repo || !commit) return { ok: false, error: !repo ? "not inside a git repository" : "missing commit" };
  const key = `${repo.prefix}\0${commit}`;
  /** @type {QaTree | undefined} */
  let entry = qaByCommit.get(key);
  if (!entry) {
    const res = readFromGitResult(repo, commit);
    if (!res.ok) return res;
    entry = { files: res.files, symlinks: res.symlinks };
    if (/^[0-9a-f]{40,64}$/.test(commit)) qaByCommit.set(key, entry);
  }
  return { ok: true, files: new Map(entry.files), symlinks: new Set(entry.symlinks) };
}

/**
 * `readQaAtResult`'s files, or an explicit error when git cannot list or read them.
 * @param {Repository} repo
 * @param {string} commit
 * @returns {{ ok: true, files: QaFiles, symlinks: Set<string> } | { ok: false, error: string }}
 */
function readFromGitResult(repo, commit) {
  /** @type {QaFiles} */
  const files = new Map();
  /** @type {Set<string>} */
  const symlinks = new Set();
  const ls = runGitBuffer(repo.top, ["ls-tree", "-r", "-z", "--full-tree", commit, "--", repo.prefix || "."]);
  if (ls.status !== 0 || ls.error) return { ok: false, error: gitReason(ls, "ls-tree") };
  /** @type {Array<{ sha: string, rel: string }>} */
  const blobs = [];
  for (const entry of ls.stdout.toString("utf8").split("\0")) {
    const m = entry.match(/^(\d+) blob ([0-9a-f]+)\t(.*)$/s);
    if (!m || !m[3].startsWith(repo.prefix)) continue;
    const rel = m[3].slice(repo.prefix.length);
    if (m[1] === "120000") {
      if (rel === "features" || rel.startsWith("features/")) symlinks.add(rel);
    } else if (/\.md$/i.test(rel)) blobs.push({ sha: m[2], rel });
  }
  blobs.sort((x, y) => (x.rel < y.rel ? -1 : x.rel > y.rel ? 1 : 0));
  if (blobs.length === 0) return { ok: true, files, symlinks };
  const cat = runGitBuffer(repo.top, ["cat-file", "--batch"], { input: blobs.map((b) => `${b.sha}\n`).join("") });
  if (cat.status !== 0 || cat.error) return { ok: false, error: gitReason(cat, "cat-file") };
  const out = cat.stdout;
  let at = 0;
  for (const b of blobs) {
    const eol = out.indexOf(10, at);
    if (eol < 0) return { ok: false, error: `git cat-file truncated output at ${b.sha}` };
    const size = Number(out.toString("utf8", at, eol).split(" ")[2]);
    if (!Number.isFinite(size)) return { ok: false, error: `git cat-file missing blob ${b.sha}` };
    files.set(b.rel, out.toString("utf8", eol + 1, eol + 1 + size));
    at = eol + 1 + size + 1;
  }
  return { ok: true, files, symlinks };
}
