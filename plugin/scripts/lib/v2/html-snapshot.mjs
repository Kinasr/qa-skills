// @ts-check
// Self-contained ADR-0032 HTML snapshot writer under `$TMPDIR/qa-skills/`.
// Never imports `../platform.mjs`, never writes inside the repo or `.qa/`, and imports `constants`
// directly from `node:fs` rather than reading flags off an injected `fs` mock.
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve, win32 } from "node:path";
import { isValidFeatureSlug, isValidHardenedId } from "./id-rules.mjs";

/** @typedef {"audit" | "plan" | "show" | "next"} SnapshotPageKind */

/**
 * Minimal stat object returned by `lstatSync` / `fstatSync`.
 * @typedef {{
 *   isSymbolicLink(): boolean,
 *   isDirectory(): boolean,
 *   isFile(): boolean,
 *   uid?: number,
 * }} SnapshotStat
 */

/**
 * Minimal file-descriptor stat object returned by `fstatSync`.
 * @typedef {{
 *   isFile(): boolean,
 *   uid?: number,
 * }} SnapshotFdStat
 */

/**
 * Shallow filesystem surface used by `writeHtmlSnapshot` for OS-hardening tests.
 * @typedef {{
 *   lstatSync?: (path: string, options?: { throwIfNoEntry?: boolean }) => SnapshotStat | undefined,
 *   mkdirSync?: (path: string, options?: { recursive?: boolean, mode?: number }) => string | undefined | void,
 *   chmodSync?: (path: string, mode: number) => void,
 *   openSync?: (path: string, flags: number, mode?: number) => number,
 *   fstatSync?: (fd: number) => SnapshotFdStat,
 *   fchmodSync?: (fd: number, mode: number) => void,
 *   ftruncateSync?: (fd: number, len?: number) => void,
 *   writeFileSync?: (file: string | number, data: string, options?: { encoding?: BufferEncoding, mode?: number, flag?: string }) => void,
 *   closeSync?: (fd: number) => void,
 *   renameSync?: (oldPath: string, newPath: string) => void,
 *   rmSync?: (path: string, options?: { recursive?: boolean, force?: boolean }) => void,
 * }} HtmlSnapshotFs
 */

/**
 * Refusal returned when snapshot containment or OS safety checks reject a write.
 * @typedef {{ code: "snapshot_refused", hint: string, [fact: string]: unknown }} HtmlSnapshotRefusal
 */

/**
 * Input parameters for `writeHtmlSnapshot`.
 * @typedef {{
 *   qaRoot: string,
 *   page: SnapshotPageKind,
 *   key: string | null,
 *   scopeKey?: string,
 *   html: string,
 *   env?: NodeJS.ProcessEnv,
 *   fs?: HtmlSnapshotFs,
 *   platform?: NodeJS.Platform,
 * }} WriteHtmlSnapshotInput
 */

/**
 * Input parameters for `writeTaskPlanTempFile`.
 * @typedef {{
 *   qaRoot: string,
 *   taskId: string,
 *   depth?: string,
 *   scopeKey?: string,
 *   content: string,
 *   env?: NodeJS.ProcessEnv,
 *   fs?: HtmlSnapshotFs,
 *   platform?: NodeJS.Platform,
 * }} WriteTaskPlanTempInput
 */

/**
 * Result returned by `writeHtmlSnapshot` and `writeTaskPlanTempFile`.
 * @typedef {{ ok: true, path: string } | { ok: false, refusal: HtmlSnapshotRefusal }} WriteHtmlSnapshotResult
 */

const DEFAULT_SNAPSHOT_FS = {
  lstatSync,
  mkdirSync,
  chmodSync,
  openSync,
  fstatSync,
  fchmodSync,
  ftruncateSync,
  writeFileSync,
  closeSync,
  renameSync,
  rmSync,
};

const POSIX_REFUSAL_CODES = new Set(["ELOOP", "EISDIR", "EPERM", "EACCES", "ENXIO"]);
const WIN32_REFUSAL_CODES = new Set(["EPERM", "EACCES", "EISDIR", "ELOOP"]);

/**
 * Builds a typed `snapshot_refused` result.
 * @param {string} hint
 * @param {Record<string, unknown>} [facts]
 * @returns {{ ok: false, refusal: HtmlSnapshotRefusal }}
 */
function refuseSnapshot(hint, facts = {}) {
  return { ok: false, refusal: { code: "snapshot_refused", ...facts, hint } };
}

/**
 * Reads an environment variable case-insensitively for `win32` `TEMP`/`TMP` lookup.
 * @param {NodeJS.ProcessEnv} env
 * @param {string} name
 * @returns {string | undefined}
 */
function readEnvCaseInsensitive(env, name) {
  if (env[name] !== undefined) return env[name];
  const lower = name.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === lower) return env[key];
  }
  return undefined;
}

/**
 * Resolves the temporary root directory on `win32` from `TEMP`/`TMP` (trimmed, non-empty,
 * rooted via `path.win32.isAbsolute` or drive letter) with fallback to `os.tmpdir()`.
 * @param {NodeJS.ProcessEnv} env
 * @returns {string}
 */
function resolveWin32TempRoot(env) {
  for (const name of ["TEMP", "TMP"]) {
    const raw = readEnvCaseInsensitive(env, name);
    if (raw === undefined) continue;
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    if (win32.isAbsolute(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed)) {
      return trimmed;
    }
  }
  return tmpdir();
}

/**
 * Resolves the temporary root directory on POSIX from `TMPDIR` (trimmed, non-empty, absolute)
 * with fallback to `os.tmpdir()`.
 * @param {NodeJS.ProcessEnv} env
 * @returns {string}
 */
function resolvePosixTempRoot(env) {
  const raw = env.TMPDIR;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.length > 0 && isAbsolute(trimmed)) {
      return trimmed;
    }
  }
  return tmpdir();
}

/**
 * Resolves the deterministic, collision-resistant task plan filename:
 * `<rootHash8>-<safeSlug>-<keyHash8>.md`.
 * @param {string} qaRoot
 * @param {string} taskId
 * @param {string} [depth]
 * @param {string} [scopeKey]
 * @returns {string}
 */
export function buildTaskPlanFileName(qaRoot, taskId, depth = "full", scopeKey = "all") {
  const rootHash8 = createHash("sha256").update(resolve(qaRoot)).digest("hex").slice(0, 8);
  const safeSlug = taskId.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").slice(0, 24);
  const keyHash8 = createHash("sha256").update(`${depth}\u0000${scopeKey}\u0000${taskId}`).digest("hex").slice(0, 8);
  return `${rootHash8}-${safeSlug}-${keyHash8}.md`;
}

/**
 * Computes the deterministic, collision-resistant snapshot filename:
 * `<page>-<rootHash8>-<safeSlug>-<keyHash8>.html`.
 * @param {string} qaRoot
 * @param {SnapshotPageKind} page
 * @param {string | null} key
 * @param {string} [scopeKey]
 * @returns {string}
 */
export function buildSnapshotFileName(qaRoot, page, key, scopeKey = "all") {
  const effectiveKey = key === null ? "all" : key;
  const effectiveScope = key === null && scopeKey === undefined ? "all" : scopeKey;
  const rootHash8 = createHash("sha256").update(resolve(qaRoot)).digest("hex").slice(0, 8);
  const safeSlug = effectiveKey.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").slice(0, 24);
  const keyHash8 = createHash("sha256").update(`${effectiveScope}\u0000${effectiveKey}`).digest("hex").slice(0, 8);
  return `${page}-${rootHash8}-${safeSlug}-${keyHash8}.html`;
}

/**
 * Extracts `error.code` when present on a thrown OS error.
 * @param {unknown} error
 * @returns {string | undefined}
 */
function errorCodeOf(error) {
  if (error !== null && typeof error === "object" && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

/**
 * Resolves `HtmlSnapshotFs` methods with `node:fs` defaults.
 * @param {HtmlSnapshotFs} fs
 */
function resolveSnapshotFs(fs) {
  return {
    lstat: fs.lstatSync ?? lstatSync,
    mkdir: fs.mkdirSync ?? mkdirSync,
    chmod: fs.chmodSync ?? chmodSync,
    open: fs.openSync ?? openSync,
    fstat: fs.fstatSync ?? fstatSync,
    fchmod: fs.fchmodSync ?? fchmodSync,
    ftruncate: fs.ftruncateSync ?? ftruncateSync,
    write: fs.writeFileSync ?? writeFileSync,
    close: fs.closeSync ?? closeSync,
    rename: fs.renameSync ?? renameSync,
    rm: fs.rmSync ?? rmSync,
  };
}

/**
 * Ensures one private `$TMPDIR/qa-skills/` directory (or child) exists without following symlinks
 * or accepting another user's directory.
 * @param {string} dir
 * @param {ReturnType<typeof resolveSnapshotFs>} fsOps
 * @param {NodeJS.Platform} platform
 * @returns {{ ok: true } | { ok: false, refusal: HtmlSnapshotRefusal }}
 */
function ensurePrivateTempDir(dir, fsOps, platform) {
  /** @type {SnapshotStat | undefined} */
  let existingDir;
  try {
    existingDir = fsOps.lstat(dir, { throwIfNoEntry: false });
  } catch (error) {
    const code = errorCodeOf(error);
    const set = platform === "win32" ? WIN32_REFUSAL_CODES : POSIX_REFUSAL_CODES;
    if (code && set.has(code)) {
      return refuseSnapshot(`Refusing to inspect snapshot directory \`${dir}\`: ${code}.`, { path: dir, os_error: code });
    }
    throw error;
  }

  if (existingDir) {
    if (existingDir.isSymbolicLink() || !existingDir.isDirectory()) {
      const target_kind = existingDir.isSymbolicLink() ? "symlink" : "not_directory";
      return refuseSnapshot(`Refusing snapshot directory \`${dir}\`: expected a real directory, found ${target_kind}.`, {
        path: dir,
        target_kind,
      });
    }
    if (
      platform !== "win32" &&
      typeof process.getuid === "function" &&
      existingDir.uid !== undefined &&
      existingDir.uid !== process.getuid()
    ) {
      return refuseSnapshot(`Refusing snapshot directory \`${dir}\`: directory is owned by another user.`, {
        path: dir,
        cause: "owner_mismatch",
      });
    }
  }

  if (platform === "win32") {
    try {
      fsOps.mkdir(dir, { recursive: true });
      return { ok: true };
    } catch (error) {
      const code = errorCodeOf(error);
      if (code && WIN32_REFUSAL_CODES.has(code)) {
        return refuseSnapshot(`Refusing snapshot directory \`${dir}\`: ${code}.`, { path: dir, os_error: code });
      }
      throw error;
    }
  }

  try {
    if (!existingDir) fsOps.mkdir(dir, { recursive: true, mode: 0o700 });
    fsOps.chmod(dir, 0o700);
    return { ok: true };
  } catch (error) {
    const code = errorCodeOf(error);
    if (code && POSIX_REFUSAL_CODES.has(code)) {
      return refuseSnapshot(`Refusing snapshot directory \`${dir}\`: ${code}.`, { path: dir, os_error: code });
    }
    throw error;
  }
}

/**
 * Shared OS-hardened writer for `$TMPDIR/qa-skills/` temp files (HTML snapshots and task-plan files).
 * @param {{
 *   dirs: readonly string[],
 *   fileName: string,
 *   content: string,
 *   fs: HtmlSnapshotFs,
 *   platform: NodeJS.Platform,
 * }} input
 * @returns {WriteHtmlSnapshotResult}
 */
function writePrivateTempFile({ dirs, fileName, content, fs, platform }) {
  const fsOps = resolveSnapshotFs(fs);
  for (const dir of dirs) {
    const dirRes = ensurePrivateTempDir(dir, fsOps, platform);
    if (!dirRes.ok) return dirRes;
  }

  const targetDir = dirs[dirs.length - 1];
  const filePath = platform === "win32" ? win32.join(targetDir, fileName) : join(targetDir, fileName);

  if (platform === "win32") {
    try {
      const existingTarget = fsOps.lstat(filePath, { throwIfNoEntry: false });
      if (existingTarget && (existingTarget.isSymbolicLink() || existingTarget.isDirectory())) {
        const target_kind = existingTarget.isSymbolicLink() ? "symlink" : "directory";
        return refuseSnapshot(`Refusing snapshot target \`${filePath}\`: target is a ${target_kind}.`, {
          path: filePath,
          target_kind,
        });
      }
    } catch (error) {
      const code = errorCodeOf(error);
      if (code && WIN32_REFUSAL_CODES.has(code)) {
        return refuseSnapshot(`Refusing to write snapshot \`${filePath}\`: ${code}.`, { path: filePath, os_error: code });
      }
      throw error;
    }

    const tmpPath = win32.join(targetDir, `.${fileName}.${randomUUID()}.tmp`);
    try {
      fsOps.write(tmpPath, content, { encoding: "utf8" });
      fsOps.rename(tmpPath, filePath);
      return { ok: true, path: filePath };
    } catch (error) {
      const code = errorCodeOf(error);
      if (code && WIN32_REFUSAL_CODES.has(code)) {
        const message = error instanceof Error ? error.message : String(error);
        return refuseSnapshot(`Refusing to write snapshot \`${filePath}\`: ${message}`, {
          path: filePath,
          os_error: code,
        });
      }
      throw error;
    } finally {
      try {
        fsOps.rm(tmpPath, { force: true });
      } catch {
        // Best-effort temp cleanup.
      }
    }
  }

  /** @type {number} */
  let fd;
  try {
    fd = fsOps.open(filePath, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  } catch (error) {
    const code = errorCodeOf(error);
    if (code && POSIX_REFUSAL_CODES.has(code)) {
      return refuseSnapshot(`Refusing snapshot target \`${filePath}\`: ${code}.`, {
        path: filePath,
        os_error: code,
        ...(code === "ELOOP" && { target_kind: "symlink" }),
      });
    }
    throw error;
  }

  try {
    const st = fsOps.fstat(fd);
    if (!st.isFile()) {
      return refuseSnapshot(`Refusing snapshot target \`${filePath}\`: target is not a regular file.`, {
        path: filePath,
        target_kind: "not_regular_file",
      });
    }
    if (typeof process.getuid === "function" && st.uid !== undefined && st.uid !== process.getuid()) {
      return refuseSnapshot(`Refusing snapshot target \`${filePath}\`: file is owned by another user.`, {
        path: filePath,
        cause: "owner_mismatch",
        target_kind: "file",
      });
    }
    fsOps.fchmod(fd, 0o600);
    fsOps.ftruncate(fd, 0);
    fsOps.write(fd, content, { encoding: "utf8" });
    return { ok: true, path: filePath };
  } catch (error) {
    const code = errorCodeOf(error);
    if (code && POSIX_REFUSAL_CODES.has(code)) {
      return refuseSnapshot(`Refusing to write snapshot \`${filePath}\`: ${code}.`, {
        path: filePath,
        os_error: code,
        ...(code === "EPERM" && { cause: "owner_mismatch", target_kind: "file" }),
      });
    }
    throw error;
  } finally {
    fsOps.close(fd);
  }
}

/**
 * Writes a read-only HTML snapshot solely under `$TMPDIR/qa-skills/` (no `--out`, never inside
 * the repository or `.qa/`).
 * @param {WriteHtmlSnapshotInput} input
 * @returns {WriteHtmlSnapshotResult}
 */
export function writeHtmlSnapshot({
  qaRoot,
  page,
  key,
  scopeKey,
  html,
  env = process.env,
  fs = DEFAULT_SNAPSHOT_FS,
  platform = process.platform,
}) {
  if (typeof qaRoot !== "string" || qaRoot.trim().length === 0) {
    return refuseSnapshot("Snapshot requires a non-empty `.qa/` root path.");
  }
  if (page !== "audit" && page !== "plan" && page !== "show" && page !== "next") {
    return refuseSnapshot(`Unsupported snapshot page kind \`${String(page)}\`.`, { page });
  }
  if (page === "show") {
    if (key !== null && !isValidFeatureSlug(key)) {
      return refuseSnapshot(`Invalid snapshot key \`${String(key)}\`.`, { key });
    }
  } else if (page === "next") {
    if (key !== null) {
      return refuseSnapshot(`Invalid snapshot key \`${String(key)}\`.`, { key });
    }
  } else if (!isValidHardenedId(key)) {
    return refuseSnapshot(`Invalid snapshot key \`${String(key)}\`.`, { key });
  }
  const effectiveScopeKey = key === null && scopeKey === undefined ? "all" : scopeKey;
  if (typeof effectiveScopeKey !== "string" || effectiveScopeKey.length === 0 || effectiveScopeKey.includes("\0")) {
    return refuseSnapshot("Snapshot `scopeKey` must be a non-empty string.", { scope_key: scopeKey });
  }
  if (typeof html !== "string") {
    return refuseSnapshot("Snapshot `html` payload must be a string.");
  }

  const fileName = buildSnapshotFileName(qaRoot, page, key, effectiveScopeKey);
  const dir = platform === "win32"
    ? win32.join(resolveWin32TempRoot(env), "qa-skills")
    : join(tmpdir(), "qa-skills");

  return writePrivateTempFile({ dirs: [dir], fileName, content: html, fs, platform });
}

/**
 * Writes a private Task Execution Plan Markdown file under `$TMPDIR/qa-skills/task-plans/`.
 * @param {WriteTaskPlanTempInput} input
 * @returns {WriteHtmlSnapshotResult}
 */
export function writeTaskPlanTempFile({
  qaRoot,
  taskId,
  depth = "full",
  scopeKey = "all",
  content,
  env = process.env,
  fs = DEFAULT_SNAPSHOT_FS,
  platform = process.platform,
}) {
  if (typeof qaRoot !== "string" || qaRoot.trim().length === 0) {
    return refuseSnapshot("Task plan temp write requires a non-empty `.qa/` root path.");
  }
  if (!isValidHardenedId(taskId)) {
    return refuseSnapshot(`Invalid task plan task ID \`${String(taskId)}\`.`, { task_id: taskId });
  }
  if (typeof depth !== "string" || depth.trim().length === 0 || depth.includes("\0")) {
    return refuseSnapshot("Task plan `depth` must be a non-empty string.", { depth });
  }
  if (typeof scopeKey !== "string" || scopeKey.length === 0 || scopeKey.includes("\0")) {
    return refuseSnapshot("Task plan `scopeKey` must be a non-empty string.", { scope_key: scopeKey });
  }
  if (typeof content !== "string") {
    return refuseSnapshot("Task plan `content` payload must be a string.");
  }

  const fileName = buildTaskPlanFileName(qaRoot, taskId, depth, scopeKey);
  const baseDir = platform === "win32"
    ? win32.join(resolveWin32TempRoot(env), "qa-skills")
    : join(resolvePosixTempRoot(env), "qa-skills");
  const subDir = platform === "win32"
    ? win32.join(baseDir, "task-plans")
    : join(baseDir, "task-plans");

  return writePrivateTempFile({ dirs: [baseDir, subDir], fileName, content, fs, platform });
}
