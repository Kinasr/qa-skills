// @ts-check
// Private CLI credential resolution and `loadKnownSecrets` loader. Only metadata, safe refusals,
// and scrubber inputs stay inside CLI callers; never emit resolved values.
import { ACCESS_TRAIN_KEY, credentialSource, headerCredential, isHeaderCredentialSource } from "./access-note.mjs";
import { readAccessNotes } from "./access-read.mjs";
import { authKeyOf } from "./auth-template.mjs";
import { scrubJsonValue, scrubText } from "./credentials.mjs";
import { authFiles, checkoutRoots, isGitRepoDir, readAuthEntries, readSecret, resolveAuthKey, resolveCredential } from "./credential-source.mjs";
import { isMap } from "./dialect.mjs";
import { dirname, resolve } from "node:path";

/** @import { AccessNote } from "./access-note.mjs" */
/** @import { AccessEntry, AccessFile, ParsedAccessNote } from "./access-read.mjs" */
/** @import { KnownSecretInput } from "./credentials.mjs" */
/** @import { CredentialSourceRefusal } from "./credential-source.mjs" */

/** @typedef {{ header: string, scheme?: string, value: string }} ResolvedHeaderCredential */

/**
 * @typedef {{
 *   code: string,
 *   field?: string,
 *   key?: string,
 *   file?: string,
 *   checkout?: string,
 *   env?: string,
 *   gitignore_line?: string,
 *   header_via?: unknown,
 *   expired_via?: unknown,
 *   reason?: string,
 *   errno?: string,
 *   next?: string,
 *   access?: string,
 * }} HeaderRefusal
 */

/** @typedef {{ credential: ResolvedHeaderCredential | null, refusal?: never } | { credential?: never, refusal: HeaderRefusal }} HeaderResolution */

/**
 * Known secrets and configured `header_via` HTTP header names loaded from `.qa/auth` and Access notes.
 * @typedef {{
 *   entries: KnownSecretInput[],
 *   headerNames: string[],
 * }} KnownSecretsBundle
 */

/**
 * Strip prose from a header or credential-source refusal, leaving structured fact fields only.
 * @param {HeaderRefusal | CredentialSourceRefusal} refusal
 * @param {Record<string, unknown>} [extra]
 * @returns {Record<string, unknown>}
 */
export function headerRefusalFacts(refusal, extra = {}) {
  const { code: _code, message: _message, ...facts } = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (refusal));
  return { ...facts, ...extra };
}

/**
 * @param {CredentialSourceRefusal} refusal
 * @returns {HeaderRefusal}
 */
const fromCredentialRefusal = (refusal) => ({
  code: refusal.code,
  ...(refusal.file && { file: refusal.file }),
  ...(refusal.checkout && { checkout: refusal.checkout }),
  ...(refusal.key && { key: refusal.key }),
  ...(refusal.gitignore_line && { gitignore_line: refusal.gitignore_line }),
});

// `env:NAME` through the environment and `.env`, `auth:KEY` through the Auth file (ADR-0060).
/**
 * @param {string} root
 * @param {{ name: string, source: "env" | "auth" }} from
 * @param {{ verifyIgnored?: boolean }} [options]
 * @returns {import("./credential-source.mjs").CredentialResolution}
 */
const resolveSource = (root, { name, source }, { verifyIgnored = true } = {}) =>
  source === "auth" ? resolveAuthKey(root, name, { verifyIgnored }) : resolveCredential(root, name, { verifyIgnored });

/**
 * Resolve the session's own note against the Run's pinned .qa root, never the Tester's --root.
 * @param {string} root
 * @param {AccessNote | null | undefined} note
 * @param {{ verifyIgnored?: boolean }} [options]
 * @returns {HeaderResolution}
 */
export function readHeaderCredential(root, note, options = {}) {
  if (note?.header_via === undefined) return { credential: null };
  const metadata = headerCredential(note);
  if (!metadata) return { refusal: { code: "header_credential_invalid", field: "header_via", header_via: note.header_via } };
  const resolved = resolveSource(root, metadata, options);
  if (resolved.refusal) return { refusal: fromCredentialRefusal(resolved.refusal) };
  if (resolved.value === null) {
    if (metadata.source === "auth") {
      const files = authFiles(root);
      const home = files[files.length - 1];
      return { refusal: { code: "header_credential_missing", key: metadata.name, file: home.rel, checkout: home.checkout } };
    }
    return { refusal: { code: "header_credential_missing", env: metadata.name } };
  }
  return { credential: { header: metadata.header, ...(metadata.scheme && { scheme: metadata.scheme }), value: resolved.value } };
}

/**
 * Resolve an optional expired source through the same private resolver as the real credential.
 * Missing values remain optional until a request asks for the expired variant.
 * @param {string} root
 * @param {AccessNote | null | undefined} note
 * @param {{ verifyIgnored?: boolean }} [options]
 * @returns {HeaderResolution}
 */
export function readExpiredHeaderCredential(root, note, options = {}) {
  if (note?.expired_via === undefined) return { credential: null };
  const metadata = headerCredential(note);
  if (!metadata || !isHeaderCredentialSource(note.expired_via)) {
    return { refusal: { code: "expired_credential_invalid", field: metadata ? "expired_via" : "header_via", ...(metadata ? { expired_via: note.expired_via } : { header_via: note.header_via }) } };
  }
  const resolved = resolveSource(root, credentialSource(note.expired_via), options);
  if (resolved.refusal) return { refusal: fromCredentialRefusal(resolved.refusal) };
  return { credential: resolved.value === null ? null : { header: metadata.header, ...(metadata.scheme && { scheme: metadata.scheme }), value: resolved.value } };
}

/**
 * Resolve Access notes from a `.qa/` root string (index-free) or a pre-built `KeyIndex`.
 * @param {string | Record<string, unknown> | null | undefined} source
 * @returns {ParsedAccessNote[]}
 */
function notesFrom(source) {
  if (!source) return [];
  if (typeof source === "string") return readAccessNotes(source);
  const index = /** @type {{ access?: AccessFile | null, train?: Map<string, readonly { file: AccessFile }[]> }} */ (source);
  /** @type {AccessFile | null | undefined} */
  let file = index.access;
  if (!file && index.train instanceof Map) {
    const declared = index.train.get(ACCESS_TRAIN_KEY) ?? [];
    file = (declared.find(({ file: candidate }) => candidate.data?.key === ACCESS_TRAIN_KEY) ?? declared[0])?.file;
  }
  return (/** @type {readonly AccessEntry[]} */ (file?.access_notes ?? [])).map((e) => ({ ...e.data, key: e.key, line: e.line }));
}

/**
 * Load all `.qa/auth` secrets and Access-note-referenced secrets (`via` including `file:` and
 * `env:NAME` paired with `identifiers.user`, `header_via` with `header`/`scheme`, and
 * `expired_via`), returning `{ entries, headerNames }`. Unrelated `.env` variables are never read.
 * Pass `{ verifyIgnored: false }` on hot runtime steps to avoid spawning `git ls-files`/`check-ignore`.
 * @param {string} root The `.qa` directory.
 * @param {readonly (ParsedAccessNote | AccessNote | string)[]} [notesOrKeys]
 * @param {{ verifyIgnored?: boolean }} [options]
 * @returns {KnownSecretsBundle}
 */
export function loadKnownSecrets(root, notesOrKeys = undefined, { verifyIgnored = false } = {}) {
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

  /** @type {readonly (ParsedAccessNote | AccessNote)[]} */
  let notes;
  if (notesOrKeys === undefined) {
    notes = notesFrom(root);
  } else {
    const needLookup = notesOrKeys.some((item) => typeof item === "string");
    const allNotes = needLookup ? notesFrom(root) : [];
    const byKey = new Map(allNotes.map((n) => [n.key, n]));
    /** @type {Array<ParsedAccessNote | AccessNote>} */
    const selected = [];
    for (const item of notesOrKeys) {
      if (typeof item === "string") {
        const found = byKey.get(item);
        if (found) selected.push(found);
      } else if (item && typeof item === "object") {
        selected.push(item);
      }
    }
    notes = selected;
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

    for (const field of ["header_via", "expired_via"]) {
      const src = note[field];
      if (typeof src !== "string") continue;
      if (src.startsWith("env:") || src.startsWith("auth:")) {
        const value = resolveRef(src);
        if (value) entries.push(scheme ? { value, scheme } : value);
      }
    }
  }

  return { entries, headerNames: [...headerNamesSet] };
}

/**
 * Cover both source literals and HTTP's trimmed spelling without changing password resolution.
 * @param {ResolvedHeaderCredential | null} credential
 * @returns {string[]}
 */
export const headerCredentialValues = (credential) => credential
  ? [...new Set([credential.value, credential.value.trim(), ...(credential.scheme ? [`${credential.scheme} ${credential.value}`, `${credential.scheme} ${credential.value}`.trim()] : [])])].filter(Boolean)
  : [];

/**
 * Called only after the target origin and the session's match have been admitted.
 * @param {Record<string, string>} headers
 * @param {ResolvedHeaderCredential | null} credential
 * @returns {Record<string, string>}
 */
export function injectHeader(headers, credential) {
  return { ...headers, ...(credential && { [credential.header.toLowerCase()]: credential.scheme ? `${credential.scheme} ${credential.value}` : credential.value }) };
}

/**
 * The environment an Automation runs in: `env`, plus each Header credential the target's Access notes
 * name as `auth:KEY` (`header_via`, `expired_via`), resolved from the Auth file without overwriting
 * existing CI secrets, alongside any `.qa/auth` refusal encountered so callers fail closed.
 * @param {string} root The `.qa` directory.
 * @param {string} origin The Run's target origin.
 * @param {Record<string, string | undefined>} env
 * @returns {{ env: Record<string, string | undefined>, refusal: CredentialSourceRefusal | null }}
 */
export function resolveAuthHeaderEnv(root, origin, env) {
  const sameOrigin = (/** @type {unknown} */ m) => {
    if (typeof m !== "string" || !m.startsWith("url:")) return false;
    try { return new URL(m.slice(4)).origin === origin; } catch { return false; }
  };
  const keys = notesFrom(root).filter((note) => Array.isArray(note.match) && note.match.some(sameOrigin))
    .flatMap((note) => [authKeyOf(note.header_via), authKeyOf(note.expired_via)]);
  /** @type {Record<string, string | undefined>} */
  const out = { ...env };
  for (const key of new Set(keys)) {
    if (key === null) continue;
    const { value, refusal } = resolveAuthKey(root, key);
    if (refusal) return { env: { ...env }, refusal };
    if (out[key] === undefined && value) out[key] = value;
  }
  return { env: out, refusal: null };
}

/**
 * Env with any same-origin `auth:` Header credential entries added (preserving existing keys).
 * @param {string} root
 * @param {string} origin
 * @param {Record<string, string | undefined>} env
 * @returns {Record<string, string | undefined>}
 */
export function withAuthHeaderEnv(root, origin, env) {
  return resolveAuthHeaderEnv(root, origin, env).env;
}
