// @ts-check
// Private CLI credential resolution and `loadKnownSecrets` loader. Only metadata, safe refusals,
// and scrubber inputs stay inside CLI callers; never emit resolved values.
import { credentialSource, headerCredential, isHeaderCredentialSource } from "./access-note.mjs";
import { readAccessSet, readAllAccessNotes } from "./access-read.mjs";
import { validateAccessDocument } from "./access-validate.mjs";
import { authKeyOf } from "./auth-template.mjs";
import { authFiles, authReadRefusal, collectKnownSecrets, readSecret, resolveAuthKey, resolveCredential } from "./credential-source.mjs";

/** @import { AccessNote } from "./access-note.mjs" */
/** @import { ParsedAccessNote } from "./access-read.mjs" */
/** @import { KnownSecretInput } from "./credentials.mjs" */
/** @import { CredentialSourceRefusal } from "./credential-source.mjs" */

/** @typedef {{ header: string, scheme?: string, value: string }} ResolvedHeaderCredential */

/**
 * Refusal returned by `resolveAuthHeaderEnv`, covering both credential-source refusals and
 * `readAccessSet` local-overlay refusals while carrying `message` for runner diagnostics.
 * @typedef {{
 *   code: string,
 *   message: string,
 *   hint?: string,
 *   gitignore_line?: string,
 *   file?: string,
 *   checkout?: string,
 *   key?: string,
 *   env?: string,
 *   access?: string,
 *   [fact: string]: unknown,
 * }} AuthHeaderEnvRefusal
 */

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
 * Load all `.qa/auth` secrets and Access-note-referenced secrets across both shared and local
 * Access files (`via` including `file:` and `env:NAME` paired with `identifiers.user`,
 * `header_via` with `header`/`scheme`, and `expired_via`), returning `{ entries, headerNames }`.
 * Unrelated `.env` variables are never read. Pass `{ verifyIgnored: false }` on hot runtime steps
 * to avoid spawning `git ls-files`/`check-ignore`.
 * @param {string} root The `.qa` directory.
 * @param {readonly (ParsedAccessNote | AccessNote | string)[]} [notesOrKeys]
 * @param {{ verifyIgnored?: boolean }} [options]
 * @returns {KnownSecretsBundle}
 */
export function loadKnownSecrets(root, notesOrKeys = undefined, { verifyIgnored = false } = {}) {
  if (!root) return { entries: [], headerNames: [] };

  /** @type {readonly (ParsedAccessNote | AccessNote)[]} */
  let notes;
  if (notesOrKeys === undefined) {
    notes = readAllAccessNotes(root);
  } else {
    const needLookup = notesOrKeys.some((item) => typeof item === "string");
    const allNotes = needLookup ? readAllAccessNotes(root) : [];
    /** @type {Array<ParsedAccessNote | AccessNote>} */
    const selected = [];
    for (const item of notesOrKeys) {
      if (typeof item === "string") {
        for (const candidate of allNotes) {
          if (candidate.key === item) selected.push(candidate);
        }
      } else if (item && typeof item === "object") {
        selected.push(item);
      }
    }
    notes = selected;
  }

  return collectKnownSecrets(root, notes, { verifyIgnored });
}

/**
 * Why the project's secrets can't all be loaded. Safe to print: no value, and no name of one.
 * @typedef {{ reason: string, file?: string, access?: string, hint: string }} SecretsProblem
 */

/**
 * `loadKnownSecrets` for a caller that must not go on without them: it says why when a file that holds
 * or names them can't be read, or when the secret of an Access note in use can't be. A project with no
 * credentials configured has none to load. An unset `expired_via` is fine, since that one is optional.
 * @param {string} root The `.qa` directory.
 * @returns {{ ok: true, secrets: KnownSecretsBundle } | { ok: false, problem: SecretsProblem }}
 */
export function loadAllKnownSecrets(root) {
  /**
   * @param {SecretsProblem} problem
   * @returns {{ ok: false, problem: SecretsProblem }}
   */
  const fail = (problem) => ({ ok: false, problem });
  const set = readAccessSet(root, { checkStanding: false, validate: false });
  if (set.refusal) {
    const file = typeof set.refusal.path === "string" ? set.refusal.path : "access.md";
    return fail({ reason: set.refusal.code, file: `.qa/${file}`, hint: `\`.qa/${file}\` can't be read.` });
  }
  const auth = authReadRefusal(root);
  if (auth) return fail({ reason: auth.code, ...(auth.file && { file: auth.file }), hint: `The Auth file \`${auth.file}\` can't be read.` });

  const secrets = loadKnownSecrets(root);
  // A note the reader can't parse is left out without a word, and its secret with it.
  for (const file of [set.shared, set.local]) {
    if (file === null || file.rel === "train/access.md") continue;
    const checked = validateAccessDocument(file.rel, file.text, secrets.entries);
    if (!checked.ok && checked.refusal.code !== "secret_detected") {
      return fail({ reason: checked.refusal.code, file: `.qa/${file.rel}`, hint: `\`.qa/${file.rel}\` is not valid, so the credentials it names can't be found.` });
    }
  }
  for (const note of set.notes) {
    const login = typeof note.via === "string" && /^(?:auth|env|file):/.test(note.via)
      ? readSecret(root, { key: note.key, via: note.via }).refusal
      : undefined;
    const refusal = login
      ?? readHeaderCredential(root, note, { verifyIgnored: false }).refusal
      ?? readExpiredHeaderCredential(root, note, { verifyIgnored: false }).refusal;
    if (refusal) return fail({ reason: refusal.code, access: note.key, hint: `The credential of Access note \`${note.key}\` can't be read on this machine.` });
  }
  return { ok: true, secrets };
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
 * existing CI secrets, alongside any `.qa/auth` or local Access overlay refusal encountered so callers fail closed.
 * @param {string} root The `.qa` directory.
 * @param {string} origin The Run's target origin.
 * @param {Record<string, string | undefined>} env
 * @returns {{ env: Record<string, string | undefined>, refusal: AuthHeaderEnvRefusal | null }}
 */
export function resolveAuthHeaderEnv(root, origin, env) {
  const set = readAccessSet(root, { checkStanding: true, validate: true });
  if (set.refusal) return { env: { ...env }, refusal: set.refusal };
  const sameOrigin = (/** @type {unknown} */ m) => {
    if (typeof m !== "string" || !m.startsWith("url:")) return false;
    try { return new URL(m.slice(4)).origin === origin; } catch { return false; }
  };
  const keys = set.notes.filter((note) => Array.isArray(note.match) && note.match.some(sameOrigin))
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
