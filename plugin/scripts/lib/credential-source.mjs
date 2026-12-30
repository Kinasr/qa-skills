// @ts-check
// CLI-only credential reads. Values stay inside the caller; never put a resolved value in output.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { isRepoRelativePath } from "./access-note.mjs";
import { isMap } from "./dialect.mjs";
import { runGit } from "./git.mjs";
import { GITIGNORE, withIgnoreLines } from "./gitignore-line.mjs";
import { isContained, resolvesInside } from "./paths.mjs";

/** @import { KnownSecretInput } from "./credentials.mjs" */

/**
 * Safe to print: no credential values or file contents.
 * @typedef {{
 *   code: string,
 *   message: string,
 *   gitignore_line: string,
 *   file?: string,
 *   checkout?: string,
 *   key?: string,
 *   env?: string,
 *   access?: string,
 * }} CredentialSourceRefusal
 */

/**
 * @typedef {{ value: string | null, refusal?: never } | { value?: never, refusal: CredentialSourceRefusal }} CredentialResolution
 */

/**
 * Refusal returned by `readSecret`. Safe to print: no credential values or file contents.
 * @typedef {{
 *   code: string,
 *   message: string,
 *   access?: string,
 *   file?: string,
 *   checkout?: string,
 *   key?: string,
 *   env?: string,
 *   gitignore_line?: string,
 * }} SecretReadRefusal
 */

/**
 * @typedef {{ value: string, refusal?: never } | { value?: never, refusal: SecretReadRefusal }} SecretReadResult
 */

/**
 * Resolve symlinks and Windows 8.3 short names (`RUNNER~1`) so Node paths match `git rev-parse`.
 * @param {string} path
 * @returns {string}
 */
const canonicalPath = (path) => realpathSync.native(path);

/**
 * @param {string} dir
 * @returns {boolean}
 */
export function isGitRepoDir(dir) {
  return existsSync(dir) && runGit(dir, ["rev-parse", "--show-toplevel"]).status === 0;
}

/**
 * @typedef {{
 *   status: "ok",
 *   tracked: boolean,
 *   ignored: boolean,
 * } | {
 *   status: "outside_repo",
 * } | {
 *   status: "missing_git",
 * } | {
 *   status: "error",
 *   message: string,
 * }} RawStanding
 */

/** @type {Map<string, RawStanding>} */
const standingCache = new Map();

/**
 * Clear memoized Git standing results (e.g., after `.gitignore` updates or in tests).
 * @param {string} [dir]
 * @param {string} [rel]
 * @returns {void}
 */
export function resetFileStandingCache(dir, rel) {
  if (dir !== undefined && rel !== undefined) {
    const posixRel = rel.split("\\").join("/");
    standingCache.delete(`${dir}\0${posixRel}`);
    standingCache.delete(`${dir}\0${rel}`);
    return;
  }
  if (dir !== undefined) {
    const prefix = `${dir}\0`;
    for (const key of standingCache.keys()) {
      if (key.startsWith(prefix)) standingCache.delete(key);
    }
    return;
  }
  standingCache.clear();
}

/**
 * @param {string} dir
 * @param {string} posixRel
 * @returns {RawStanding}
 */
function rawFileStanding(dir, posixRel) {
  const cacheKey = `${dir}\0${posixRel}`;
  const cached = standingCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const ls = runGit(dir, ["ls-files", "--error-unmatch", "--", posixRel]);
  if (ls.error) {
    /** @type {RawStanding} */
    const res = /** @type {NodeJS.ErrnoException} */ (ls.error).code === "ENOENT"
      ? { status: "missing_git" }
      : { status: "error", message: ls.error.message || "git ls-files failed" };
    standingCache.set(cacheKey, res);
    return res;
  }
  if (ls.status === 0) {
    /** @type {RawStanding} */
    const res = { status: "ok", tracked: true, ignored: false };
    standingCache.set(cacheKey, res);
    return res;
  }
  if (ls.status === 128 && /not a git repository/i.test(ls.stderr ?? "")) {
    /** @type {RawStanding} */
    const res = { status: "outside_repo" };
    standingCache.set(cacheKey, res);
    return res;
  }
  if (ls.status !== 1) {
    /** @type {RawStanding} */
    const res = { status: "error", message: (ls.stderr || `git ls-files exited ${ls.status}`).trim() };
    standingCache.set(cacheKey, res);
    return res;
  }

  const ig = runGit(dir, ["check-ignore", "--quiet", "--", posixRel]);
  if (ig.error) {
    /** @type {RawStanding} */
    const res = /** @type {NodeJS.ErrnoException} */ (ig.error).code === "ENOENT"
      ? { status: "missing_git" }
      : { status: "error", message: ig.error.message || "git check-ignore failed" };
    standingCache.set(cacheKey, res);
    return res;
  }
  if (ig.status === 0) {
    /** @type {RawStanding} */
    const res = { status: "ok", tracked: false, ignored: true };
    standingCache.set(cacheKey, res);
    return res;
  }
  if (ig.status === 1) {
    /** @type {RawStanding} */
    const res = { status: "ok", tracked: false, ignored: false };
    standingCache.set(cacheKey, res);
    return res;
  }
  if (ig.status === 128 && /not a git repository/i.test(ig.stderr ?? "")) {
    /** @type {RawStanding} */
    const res = { status: "outside_repo" };
    standingCache.set(cacheKey, res);
    return res;
  }
  /** @type {RawStanding} */
  const res = { status: "error", message: (ig.stderr || `git check-ignore exited ${ig.status}`).trim() };
  standingCache.set(cacheKey, res);
  return res;
}

/**
 * Check Git standing of `rel` inside `dir` without reading the file. Unconditionally queries Git
 * (memoized per process by `${dir}\0${rel}`). Tracked files are refused even if an ignore pattern
 * also matches them; genuine Git errors inside a repository fail closed.
 * @param {string} dir
 * @param {string} rel
 * @param {{ tracked: string, notIgnored: string }} codes
 * @param {{ skipOutsideRepo?: boolean, checkout?: string, label?: string }} [options]
 * @returns {CredentialSourceRefusal | null}
 */
export function fileStanding(dir, rel, codes, { skipOutsideRepo = false, checkout, label } = {}) {
  const posixRel = rel.split("\\").join("/");
  const line = `/${posixRel}`;
  const targetLabel = label ?? `\`${posixRel}\``;
  const raw = rawFileStanding(dir, posixRel);

  if (raw.status === "outside_repo" || raw.status === "missing_git") {
    if (skipOutsideRepo) return null;
    const whereGitignore = checkout ? "its checkout's `.gitignore`" : "the repo root's `.gitignore`";
    return {
      code: codes.notIgnored,
      file: posixRel,
      ...(checkout && { checkout }),
      message: `Git would track ${targetLabel}: add this line to ${whereGitignore}: \`${line}\` before using it`,
      gitignore_line: line,
    };
  }

  if (raw.status === "error") {
    return {
      code: codes.notIgnored,
      file: posixRel,
      ...(checkout && { checkout }),
      message: `Git could not verify standing for ${targetLabel} (${raw.message}); add \`${line}\` to \`.gitignore\` before using it`,
      gitignore_line: line,
    };
  }

  if (!raw.tracked && raw.ignored) return null;

  const whereGitignore = checkout ? "its checkout's `.gitignore`" : "`.gitignore` (or `.git/info/exclude`)";
  return {
    code: raw.tracked ? codes.tracked : codes.notIgnored,
    file: posixRel,
    ...(checkout && { checkout }),
    message: raw.tracked
      ? `Git tracks ${targetLabel}: run \`git rm --cached -- ${posixRel}\` and add \`${line}\` to ${whereGitignore}`
      : `Git would track ${targetLabel}: add \`${line}\` to ${whereGitignore}`,
    gitignore_line: line,
  };
}

/**
 * Whether git would ignore the untracked `rel` once `lines` are appended to the root `.gitignore` of
 * `top`, without changing it. Git itself decides, on a temporary copy of the `.gitignore` files that
 * apply to `rel`, so a deeper one that brings the file back still counts, and so does the
 * repository's `.git/info/exclude`. `false` when git can't tell; throws when the copy can't be made.
 * @param {string} top The repository's top directory.
 * @param {string} rel
 * @param {readonly string[]} lines
 * @returns {boolean}
 */
export function ignoredAfterAppend(top, rel, lines) {
  const posixRel = rel.split("\\").join("/");
  const gitDir = runGit(top, ["rev-parse", "--absolute-git-dir"]);
  if (gitDir.status !== 0) return false;
  const copy = mkdtempSync(join(tmpdir(), "qa-ignore-"));
  try {
    const folders = posixRel.split("/").slice(0, -1);
    for (let depth = 0; depth <= folders.length; depth += 1) {
      const folder = folders.slice(0, depth);
      mkdirSync(join(copy, ...folder), { recursive: true });
      const source = join(top, ...folder, GITIGNORE);
      const stat = lstatSync(source, { throwIfNoEntry: false });
      // Git reads no `.gitignore` that is a link.
      if (stat !== undefined && !stat.isFile()) continue;
      const current = stat === undefined ? "" : readFileSync(source, "utf8");
      const text = depth === 0 ? withIgnoreLines(current, lines) : current;
      // A sparse checkout leaves out files git still reads from its index; an empty copy would hide them.
      if (stat === undefined && text === "") continue;
      writeFileSync(join(copy, ...folder, GITIGNORE), text);
    }
    const args = [`--git-dir=${gitDir.stdout.trim()}`, `--work-tree=${copy}`, "check-ignore", "--quiet", "--", posixRel];
    return runGit(copy, args).status === 0;
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

/**
 * Check the existing repo-root .env without reading it. Git errors fail closed.
 * Tracked files are refused even when an ignore pattern also matches them.
 * @param {string} root The .qa directory.
 * @returns {CredentialSourceRefusal | null}
 */
export function credentialEnvRefusal(root) {
  const repo = dirname(resolve(root));
  if (!existsSync(join(repo, ".env"))) return null;
  return fileStanding(
    repo,
    ".env",
    { tracked: "credential_env_tracked", notIgnored: "credential_env_not_ignored" },
    { skipOutsideRepo: false },
  );
}

/**
 * Resolve an env variable through the CLI's environment, then the repo-root .env.
 * `root` is the repository's .qa directory, pinned by the Run for execution callers.
 * Empty environment variables remain missing, as for the existing password login.
 * @param {string} root
 * @param {string} name
 * @param {{ env?: Record<string, string | undefined>, verifyIgnored?: boolean }} [options]
 * @returns {CredentialResolution}
 */
export function resolveCredential(root, name, { env, verifyIgnored = true } = {}) {
  const activeEnv = env ?? process.env;
  if (activeEnv[name] !== undefined) return { value: activeEnv[name] || null };
  const file = join(dirname(resolve(root)), ".env");
  if (!existsSync(file)) return { value: null };
  if (verifyIgnored) {
    const refusal = credentialEnvRefusal(root);
    if (refusal) return { refusal };
  }
  let entries;
  try {
    entries = readFileSync(file, "utf8").split(/\r?\n/);
  } catch {
    return { refusal: { code: "credential_env_unreadable", file: ".env", message: "The repo root's `.env` could not be read; restore read access before using credentials.", gitignore_line: "/.env" } };
  }
  for (const line of entries) {
    const assignment = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line);
    if (assignment && assignment[1] === name) return { value: assignment[2] || null };
  }
  return { value: null };
}

// The Auth file (ADR-0060): `.qa/auth`, `KEY=value` lines read as `.env` is, found in the current
// worktree and then in the main checkout, per key. Values stay inside the callers here.
/** The Auth file's name inside `.qa/`, and the template's. */
export const AUTH_FILE = "auth";
/** @type {string} */
export const AUTH_TEMPLATE = "auth.example";

/** @typedef {{ checkout: "worktree" | "main", dir: string, rel: string, file: string }} AuthLocation */
/** @typedef {{ checkout: "worktree" | "main", root: string, top: string, fromTop: string }} CheckoutRoot */

/**
 * @param {string} dir
 * @param {string[]} args
 * @returns {string | null} Trimmed stdout, or null when git fails.
 */
function gitOut(dir, args) {
  const r = runGit(dir, args);
  return r.status === 0 ? r.stdout.trim() : null;
}

/**
 * The `.qa` directories one project has across its checkouts, the current one first: `root` itself,
 * then the main checkout's at the same path from the repository top. The main checkout is the parent
 * of git's common dir (ADR-0060); a bare repository has none, and the main checkout is one entry.
 * @param {string} root The .qa directory.
 * @returns {CheckoutRoot[]}
 */
export function checkoutRoots(root) {
  const qa = resolve(root);
  const repo = dirname(qa);
  /** @type {CheckoutRoot} */
  const here = { checkout: "worktree", root: qa, top: repo, fromTop: basename(qa) };
  if (!existsSync(repo)) return [here];
  const top = gitOut(repo, ["rev-parse", "--show-toplevel"]);
  if (top === null) return [here];
  const common = gitOut(repo, ["rev-parse", "--git-common-dir"]);
  if (common === null) return [here];
  const realTop = canonicalPath(top);
  const commonDir = canonicalPath(resolve(repo, common));
  const fromTop = relative(realTop, join(canonicalPath(repo), basename(qa)));
  const mine = { ...here, top: realTop, fromTop };
  if (basename(commonDir) !== ".git" || gitOut(commonDir, ["rev-parse", "--is-bare-repository"]) === "true") return [mine];
  const main = dirname(commonDir);
  if (main === realTop) return [mine];
  return [mine, { checkout: "main", root: join(main, fromTop), top: main, fromTop }];
}

/**
 * The Auth files to read for the `.qa` directory `root`, the worktree's first.
 * @param {string} root The .qa directory.
 * @param {readonly CheckoutRoot[]} [roots]
 * @returns {AuthLocation[]}
 */
export function authFiles(root, roots = checkoutRoots(root)) {
  return roots.map((c) => {
    const file = join(c.root, AUTH_FILE);
    return { checkout: c.checkout, dir: c.top, rel: join(c.fromTop, AUTH_FILE).split("\\").join("/"), file };
  });
}

/**
 * Where a missing key belongs, as a phrase: the main checkout's Auth file, or the only one there is.
 * @param {string} root The .qa directory.
 * @param {readonly CheckoutRoot[]} [roots]
 * @returns {string}
 */
export function authHome(root, roots = checkoutRoots(root)) {
  const files = authFiles(root, roots);
  const last = files[files.length - 1];
  return `${files.length > 1 ? "the main checkout's " : ""}\`${last.rel}\``;
}

/** @param {AuthLocation} loc */
const where = (loc) => `${loc.checkout === "main" ? "the main checkout's" : "this worktree's"} \`${loc.rel}\``;

/**
 * Check one Auth file without reading it, as `credentialEnvRefusal` does `.env`: git must neither
 * track it nor leave it unignored in its own checkout. Git errors fail closed.
 * @param {AuthLocation} loc
 * @returns {CredentialSourceRefusal | null}
 */
function authStanding(loc) {
  return fileStanding(
    loc.dir,
    loc.rel,
    { tracked: "credential_auth_tracked", notIgnored: "credential_auth_not_ignored" },
    { skipOutsideRepo: false, checkout: loc.checkout, label: where(loc) },
  );
}

/**
 * The file's `KEY=value` lines, in order, or a refusal. An empty value is kept: callers treat it as missing.
 * @param {AuthLocation} loc
 * @param {{ verifyIgnored?: boolean }} [options]
 * @returns {{ entries: Array<[string, string]>, refusal?: never } | { entries?: never, refusal: CredentialSourceRefusal }}
 */
function authEntries(loc, { verifyIgnored = true } = {}) {
  if (verifyIgnored) {
    const standing = authStanding(loc);
    if (standing) return { refusal: standing };
  }
  let lines;
  try {
    lines = readFileSync(loc.file, "utf8").split(/\r?\n/);
  } catch {
    return { refusal: { code: "credential_auth_unreadable", file: loc.rel, checkout: loc.checkout, message: `${where(loc)} could not be read; restore read access before using credentials.`, gitignore_line: `/${loc.rel}` } };
  }
  /** @type {Array<[string, string]>} */
  const entries = [];
  for (const line of lines) {
    const assignment = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line);
    if (assignment) entries.push([assignment[1], assignment[2]]);
  }
  return { entries };
}

/**
 * Resolve an Auth-file key: the worktree's own `.qa/auth` first, then the main checkout's, one key at
 * a time. Empty values are missing. A duplicated requested key is refused, naming the key alone.
 * @param {string} root The .qa directory.
 * @param {string} key
 * @param {{ verifyIgnored?: boolean, roots?: readonly CheckoutRoot[] }} [options]
 * @returns {CredentialResolution}
 */
export function resolveAuthKey(root, key, { verifyIgnored = true, roots } = {}) {
  for (const loc of authFiles(root, roots)) {
    if (!existsSync(loc.file)) continue;
    const read = authEntries(loc, { verifyIgnored });
    if (read.refusal) return { refusal: read.refusal };
    const hits = read.entries.filter(([k]) => k === key);
    if (hits.length > 1) return { refusal: { code: "credential_auth_duplicate", file: loc.rel, checkout: loc.checkout, key, message: `${where(loc)} sets \`${key}\` more than once: keep one line`, gitignore_line: `/${loc.rel}` } };
    if (hits[0]?.[1]) return { value: hits[0][1] };
  }
  return { value: null };
}

/**
 * Why an Auth file that exists can't be read, or null. Its git standing is not checked.
 * @param {string} root The `.qa` directory.
 * @returns {CredentialSourceRefusal | null}
 */
export function authReadRefusal(root) {
  for (const loc of authFiles(root)) {
    const read = existsSync(loc.file) ? authEntries(loc, { verifyIgnored: false }) : null;
    if (read?.refusal) return read.refusal;
  }
  return null;
}

/**
 * Read all non-empty `KEY=value` entries across `.qa/auth` files (worktree first, then main
 * checkout), skipping git-standing checks outside git repos or when `verifyIgnored` is false, and
 * skipping tracked/unignored files when `verifyIgnored` is true.
 * @param {string} root The `.qa` directory.
 * @param {{ verifyIgnored?: boolean, roots?: readonly CheckoutRoot[] }} [options]
 * @returns {Array<[string, string]>}
 */
export function readAuthEntries(root, { verifyIgnored = false, roots = checkoutRoots(root) } = {}) {
  /** @type {Array<[string, string]>} */
  const out = [];
  for (const loc of authFiles(root, roots)) {
    if (!existsSync(loc.file)) continue;
    const checkStanding = verifyIgnored && isGitRepoDir(loc.dir);
    const read = authEntries(loc, { verifyIgnored: checkStanding });
    if (!read.entries) continue;
    for (const [k, v] of read.entries) {
      if (v) out.push([k, v]);
    }
  }
  return out;
}

/**
 * The keys an Auth file holds with a value, across both files, by name only. A file git would not
 * let the CLI read contributes none; `authDuplicateKeys` and `resolveAuthKey` say why.
 * @param {string} root The .qa directory.
 * @returns {Set<string>}
 */
export function authKeysHeld(root) {
  /** @type {Set<string>} */
  const held = new Set();
  for (const loc of authFiles(root)) {
    if (!existsSync(loc.file)) continue;
    for (const [k, v] of authEntries(loc).entries ?? []) if (v) held.add(k);
  }
  return held;
}

/**
 * Keys an Auth file sets more than once, by name only, with the checkout whose file does.
 * @param {string} root The .qa directory.
 * @returns {Array<{ key: string, checkout: "worktree" | "main" }>}
 */
export function authDuplicateKeys(root) {
  /** @type {Array<{ key: string, checkout: "worktree" | "main" }>} */
  const out = [];
  for (const loc of authFiles(root)) {
    if (!existsSync(loc.file)) continue;
    const seen = new Set();
    for (const [k] of authEntries(loc).entries ?? []) {
      if (seen.has(k) && !out.some((d) => d.key === k && d.checkout === loc.checkout)) out.push({ key: k, checkout: loc.checkout });
      seen.add(k);
    }
  }
  return out;
}

/**
 * @param {string} abs
 * @returns {{ tracked: boolean, rel: string, top: string } | { error: string } | null}
 */
function gitTracking(abs) {
  let real;
  try {
    real = canonicalPath(abs);
  } catch (e) {
    return { error: /** @type {Error} */ (e).message };
  }
  const found = runGit(dirname(real), ["rev-parse", "--show-toplevel"]);
  if (found.error) return { error: found.error.message };
  if (found.status !== 0) {
    if (found.status === 128 && /not a git repository/i.test(found.stderr ?? "")) return null;
    return { error: (found.stderr || `git exited ${found.status}`).trim() };
  }
  const top = found.stdout.trim();
  let topReal;
  try {
    topReal = canonicalPath(top);
  } catch (e) {
    return { error: /** @type {Error} */ (e).message };
  }
  if (!isContained(topReal, real)) return null;
  const rel = relative(topReal, real).split(sep).join("/");
  /** @param {...string} a */
  const git = (...a) => runGit(top, [...a, "--", rel]);
  const ls = git("ls-files", "--error-unmatch");
  if (ls.error) return { error: ls.error.message };
  if (ls.status === 0) return { tracked: true, rel, top };
  if (ls.status !== 1) return { error: (ls.stderr || `git ls-files exited ${ls.status}`).trim() };
  const ig = git("check-ignore", "-q");
  if (ig.error) return { error: ig.error.message };
  if (ig.status === 0) return null;
  if (ig.status !== 1) return { error: (ig.stderr || `git check-ignore exited ${ig.status}`).trim() };
  return { tracked: false, rel, top };
}

/**
 * @param {{ rel: string, top: string }} tracking
 * @returns {string}
 */
function gitignoreLine({ rel, top }) {
  const dir = dirname(rel);
  if (dir === ".") return `/${rel}`;
  const tracked = runGit(top, ["ls-files", "-z", "--", dir]);
  const others = tracked.status === 0 ? tracked.stdout.split("\0").filter((p) => p && p !== rel) : [];
  return others.length ? `/${rel}` : `/${dir}/`;
}

/**
 * Resolve a password or credential secret from an Access note's `via` (`auth:KEY`, `env:NAME`,
 * or `file:<path>`), returning `{ value }` or `{ refusal }` without `scout-*` formatting.
 * Resolves `checkoutRoots(root)` at most once per invocation; skips git checks when
 * `verifyIgnored` is false or outside a git repository, and refuses tracked/unignored files when
 * `verifyIgnored` is true inside a git repository.
 * @param {string} root The `.qa` directory.
 * @param {{ key?: string, via?: unknown }} note
 * @param {{ env?: Record<string, string | undefined>, verifyIgnored?: boolean }} [options]
 * @returns {SecretReadResult}
 */
export function readSecret(root, note, { env, verifyIgnored = false } = {}) {
  const access = typeof note?.key === "string" && note.key ? note.key : undefined;
  const via = typeof note?.via === "string" ? note.via : "";
  const repo = dirname(resolve(root));

  if (via.startsWith("auth:")) {
    const key = via.slice("auth:".length);
    const roots = checkoutRoots(root);
    const checkStanding = verifyIgnored && isGitRepoDir(repo);
    const { value, refusal } = resolveAuthKey(root, key, { verifyIgnored: checkStanding, roots });
    if (refusal) return { refusal: { ...refusal, ...(access && { access }) } };
    if (value) return { value };
    const files = authFiles(root, roots);
    const home = files[files.length - 1];
    return {
      refusal: {
        code: "login_secret_missing",
        ...(access && { access }),
        key,
        file: home.rel,
        checkout: home.checkout,
        message: `the key \`${key}\` of ${authHome(root, roots)} is not set`,
      },
    };
  }

  if (via.startsWith("env:")) {
    const name = via.slice("env:".length);
    const checkStanding = verifyIgnored && isGitRepoDir(repo);
    const { value, refusal } = resolveCredential(root, name, { env, verifyIgnored: checkStanding });
    if (refusal) return { refusal: { ...refusal, ...(access && { access }) } };
    if (value) return { value };
    return {
      refusal: {
        code: "login_secret_missing",
        ...(access && { access }),
        env: name,
        message: `the environment variable \`${name}\` or the repo root's \`.env\` is not set`,
      },
    };
  }

  if (via.startsWith("file:")) {
    const named = via.slice("file:".length);
    if (!isRepoRelativePath(named) || !resolvesInside(resolve(repo), named)) {
      return {
        refusal: {
          code: "login_secret_outside_repo",
          ...(access && { access }),
          file: named,
          message: `Access note names a password file outside the repository: \`${named}\``,
        },
      };
    }
    const file = resolve(repo, named);
    if (!existsSync(file)) {
      return {
        refusal: {
          code: "login_secret_missing",
          ...(access && { access }),
          file: named,
          message: `the password file \`${named}\` does not exist`,
        },
      };
    }
    if (verifyIgnored) {
      const tracking = gitTracking(file);
      if (tracking && "error" in tracking) {
        return {
          refusal: {
            code: "login_secret_git_check_failed",
            ...(access && { access }),
            file: named,
            message: `git could not check whether the password file is ignored (${tracking.error})`,
          },
        };
      }
      if (tracking) {
        const line = gitignoreLine(tracking);
        return {
          refusal: {
            code: tracking.tracked ? "login_secret_tracked" : "login_secret_not_ignored",
            ...(access && { access }),
            file: tracking.rel,
            gitignore_line: line,
            message: tracking.tracked
              ? `git tracks the password file \`${tracking.rel}\`: run \`git rm --cached -- ${tracking.rel}\` and add \`${line}\` to \`.gitignore\``
              : `git would track the password file \`${tracking.rel}\`: add \`${line}\` to \`.gitignore\``,
          },
        };
      }
    }
    let raw;
    try {
      raw = readFileSync(file, "utf8");
    } catch {
      return {
        refusal: {
          code: "login_secret_unreadable",
          ...(access && { access }),
          file: named,
          message: `the password file \`${named}\` could not be read`,
        },
      };
    }
    const password = raw.replace(/\r?\n$/, "");
    if (!password) {
      return {
        refusal: {
          code: "login_secret_missing",
          ...(access && { access }),
          file: named,
          message: `the password file \`${named}\` is empty`,
        },
      };
    }
    return { value: password };
  }

  return {
    refusal: {
      code: "login_secret_missing",
      ...(access && { access }),
      message: "Access note has no password `via` source",
    },
  };
}

/**
 * Resolve `.qa/auth` entries and all secrets referenced by `notes` (`via`, `header_via`,
 * `expired_via`), returning `{ entries, headerNames }` for scrubbing and static validation.
 * @param {string} root The `.qa` directory.
 * @param {readonly { via?: unknown, header_via?: unknown, expired_via?: unknown, identifiers?: unknown }[]} notes
 * @param {{ verifyIgnored?: boolean }} [options]
 * @returns {{ entries: KnownSecretInput[], headerNames: string[] }}
 */
export function collectKnownSecrets(root, notes, { verifyIgnored = false } = {}) {
  if (!root) return { entries: [], headerNames: [] };
  const roots = checkoutRoots(root);
  const inGit = verifyIgnored && isGitRepoDir(dirname(resolve(root)));
  const authPairs = readAuthEntries(root, { verifyIgnored, roots });
  /** @type {Map<string, string>} */
  const authByKey = new Map();
  /** @type {KnownSecretInput[]} */
  const entries = [];
  for (const [k, v] of authPairs) {
    if (!authByKey.has(k)) authByKey.set(k, v);
    entries.push(v);
  }

  /** @type {Set<string>} */
  const headerNamesSet = new Set();

  /**
   * @param {string} source
   * @returns {string | null}
   */
  const resolveRef = (source) => {
    if (source.startsWith("auth:")) {
      return authByKey.get(source.slice("auth:".length)) ?? null;
    }
    if (source.startsWith("env:")) {
      const name = source.slice("env:".length);
      const { value } = resolveCredential(root, name, { verifyIgnored: inGit });
      return value ?? null;
    }
    return null;
  };

  for (const note of notes) {
    const ids = isMap(note.identifiers) ? note.identifiers : {};
    const user = typeof ids.user === "string" && ids.user ? ids.user : undefined;
    const headerName = typeof ids.header === "string" && ids.header.trim() ? ids.header.trim().toLowerCase() : undefined;
    const scheme = typeof ids.scheme === "string" && ids.scheme.trim() ? ids.scheme : undefined;

    if (headerName && (note.header_via !== undefined || note.expired_via !== undefined)) {
      headerNamesSet.add(headerName);
    }

    if (typeof note.via === "string") {
      if (note.via.startsWith("file:")) {
        const secret = readSecret(root, { via: note.via }, { verifyIgnored });
        if (secret.value) entries.push(user ? { value: secret.value, user } : secret.value);
      } else if (note.via.startsWith("env:") || note.via.startsWith("auth:")) {
        const value = resolveRef(note.via);
        if (value) entries.push(user ? { value, user } : value);
      }
    }

    for (const src of [note.header_via, note.expired_via]) {
      if (typeof src !== "string") continue;
      if (src.startsWith("env:") || src.startsWith("auth:")) {
        const value = resolveRef(src);
        if (value) entries.push(scheme ? { value, scheme } : value);
      }
    }
  }

  return { entries, headerNames: [...headerNamesSet] };
}
