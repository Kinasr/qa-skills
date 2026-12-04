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
import { join, resolve, win32 } from "node:path";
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
 * Result returned by `writeHtmlSnapshot`.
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

  const lstat = fs.lstatSync ?? lstatSync;
  const mkdir = fs.mkdirSync ?? mkdirSync;
  const chmod = fs.chmodSync ?? chmodSync;
  const open = fs.openSync ?? openSync;
  const fstat = fs.fstatSync ?? fstatSync;
  const fchmod = fs.fchmodSync ?? fchmodSync;
  const ftruncate = fs.ftruncateSync ?? ftruncateSync;
  const write = fs.writeFileSync ?? writeFileSync;
  const close = fs.closeSync ?? closeSync;
  const rename = fs.renameSync ?? renameSync;
  const rm = fs.rmSync ?? rmSync;

  const fileName = buildSnapshotFileName(qaRoot, page, key, effectiveScopeKey);
  const dir = platform === "win32"
    ? win32.join(resolveWin32TempRoot(env), "qa-skills")
    : join(tmpdir(), "qa-skills");
  const filePath = platform === "win32" ? win32.join(dir, fileName) : join(dir, fileName);

  /** @type {SnapshotStat | undefined} */
  let existingDir;
  try {
    existingDir = lstat(dir, { throwIfNoEntry: false });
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
      mkdir(dir, { recursive: true });
      const existingTarget = lstat(filePath, { throwIfNoEntry: false });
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

    const tmpPath = win32.join(dir, `.${fileName}.${randomUUID()}.tmp`);
    try {
      write(tmpPath, html, { encoding: "utf8" });
      rename(tmpPath, filePath);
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
        rm(tmpPath, { force: true });
      } catch {
        // Best-effort temp cleanup.
      }
    }
  }

  try {
    if (!existingDir) mkdir(dir, { recursive: true, mode: 0o700 });
    chmod(dir, 0o700);
  } catch (error) {
    const code = errorCodeOf(error);
    if (code && POSIX_REFUSAL_CODES.has(code)) {
      return refuseSnapshot(`Refusing snapshot directory \`${dir}\`: ${code}.`, { path: dir, os_error: code });
    }
    throw error;
  }

  /** @type {number} */
  let fd;
  try {
    fd = open(filePath, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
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
    const st = fstat(fd);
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
    fchmod(fd, 0o600);
    ftruncate(fd, 0);
    write(fd, html, { encoding: "utf8" });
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
    close(fd);
  }
}
