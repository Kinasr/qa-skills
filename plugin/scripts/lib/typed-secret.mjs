// @ts-check
// `fill-password` (ADR-0066): the one secret the wrapper types for the Tester, a Role's password, and
// what keeps its value out of everything the Tester can read. Nothing here returns the password to a
// caller that prints it: `readPassword` feeds the one `fill`, `typedSecrets` feeds the scrubber, and
// `scrubSnapshots` scrubs `.playwright-cli/`.
import { existsSync, lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { cliLoginUser } from "./access-note.mjs";
import { accessNoteNamed } from "./access-read.mjs";
import { readSecret } from "./credential-source.mjs";
import { scrubText } from "./credentials.mjs";
import { PASSWORD_FIELD_PROBE, probePasswordField, withTrimmedSecrets } from "./execution-guard.mjs";

/** @import { ShownAccessNote } from "./access-read.mjs" */
/** @import { ExecutionGuard, ExecutionSession } from "./execution-guard.mjs" */
/** @import { KnownSecretInput } from "./credentials.mjs" */
/** @import { PlatformContext } from "./platform.mjs" */

const BINARY_SNAPSHOT_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".zip", ".pdf"]);

export { PASSWORD_FIELD_PROBE };

/**
 * Whether `ref` is an `input` of `type=password` now.
 * @param {string} cwd
 * @param {string} session
 * @param {string} ref
 * @param {NodeJS.ProcessEnv | undefined} env
 * @param {PlatformContext} [context]
 * @param {readonly KnownSecretInput[]} [knownSecrets]
 * @param {readonly string[]} [headerNames]
 * @returns {boolean}
 */
export function isPasswordField(cwd, session, ref, env, context = {}, knownSecrets = [], headerNames = []) {
  const probed = probePasswordField(cwd, session, ref, env, context, knownSecrets, headerNames);
  return probed.ok && probed.isPassword;
}

/**
 * Structural access-note shape carrying password source fields.
 * @typedef {{ key?: string, via?: unknown, withheld?: boolean, [k: string]: unknown }} PasswordSourceNote
 */

/**
 * Whether a note has a password source: a user and a password the CLI logs in with (ADR-0019).
 * @param {PasswordSourceNote | null | undefined} note
 * @returns {boolean}
 */
export const hasPasswordSource = (note) => Boolean(note && !note.withheld && cliLoginUser(/** @type {never} */ (note)));

/**
 * The password a note's CLI login uses: `{password}`, `{none: true}` when the note has no password
 * source, or `{error, facts}` when the source cannot be read.
 * @param {string} root
 * @param {PasswordSourceNote | null | undefined} note
 * @returns {{ password: string, none?: never, error?: never, facts?: never } | { none: true, password?: never, error?: never, facts?: never } | { error: string, facts: Record<string, unknown>, password?: never, none?: never }}
 */
export function readPassword(root, note) {
  if (!hasPasswordSource(note)) return { none: true };
  const secret = readSecret(root, /** @type {{ key?: string, via?: unknown }} */ (note), { verifyIgnored: false });
  if (secret.refusal) {
    const { code: _code, message, ...facts } = secret.refusal;
    return { error: message || "the password could not be read", facts };
  }
  return { password: secret.value };
}

/**
 * Verify that `note` still covers `origin` via a `url:` match prefix so mid-run deletion
 * of `.qa/access.local.md` cannot fall back to a shared note for a different origin.
 * @param {ShownAccessNote} note
 * @param {string} origin
 * @returns {boolean}
 */
export function noteCoversOrigin(note, origin) {
  if (!Array.isArray(note.match)) return false;
  return note.match.some((m) => {
    if (typeof m !== "string" || !m.startsWith("url:")) return false;
    try {
      return new URL(m.slice(4)).origin === origin;
    } catch {
      return false;
    }
  });
}

/**
 * Records in the guard that a session's password is about to be typed: its Role, never the value.
 * @param {ExecutionGuard} guard
 * @param {ExecutionSession} session
 * @returns {void}
 */
export function markTyped(guard, session) {
  guard.typed_secret = [...new Set([...(guard.typed_secret ?? []), session.role])];
}

/**
 * The passwords typed in an Execution (`guard.typed_secret`), read again from their Access notes for
 * the scrubber. `missing` names the first note whose password can't be read any more: text that may
 * hold it can't be masked then, so the caller must not show or save any. A password that was changed
 * since can't be told from the one that was typed.
 * @param {Pick<ExecutionGuard, "root" | "origin" | "sessions" | "typed_secret">} guard
 * @returns {{ entries: KnownSecretInput[], missing: string | null }}
 */
export function typedSecrets(guard) {
  /** @type {KnownSecretInput[]} */
  const entries = [];
  /** @type {string | null} */
  let missing = null;
  for (const role of guard.typed_secret ?? []) {
    const session = guard.sessions.find((s) => s.role === role);
    const note = guard.root && session?.acc ? accessNoteNamed(guard.root, session.acc) : null;
    const found = guard.root && note && noteCoversOrigin(note, guard.origin) ? readPassword(guard.root, note) : null;
    if (found?.password === undefined) missing ??= session?.acc ?? role;
    else entries.push(typedEntry(found.password, session));
  }
  return { entries: withTrimmedSecrets(entries), missing };
}

/**
 * A typed password as the scrubber takes it.
 * @param {string} password
 * @param {ExecutionSession | undefined} session
 * @returns {KnownSecretInput}
 */
export const typedEntry = (password, session) => ({ value: password, ...(session?.user && { user: session.user }), typed: true });

/**
 * Why nothing can be shown or saved while a typed password can't be read.
 * @param {string} access The Access note's key.
 * @returns {string}
 */
export const unreadableTypedPassword = (access) =>
  `The password of Access note \`${access}\` was typed in this Execution and can't be read now, so it can't be hidden. Nothing was shown or saved. An engineer has to make it readable again, then repeat the command.`;

/**
 * Unconditionally scrubs every non-binary text file under `<execDir>/.playwright-cli/` using
 * `knownSecrets`, `headerNames`, and the shared 7-pattern floor, replacing matches with
 * `<redacted>`. Files without changes are left as they are.
 * @param {string} execDir
 * @param {readonly KnownSecretInput[]} [knownSecrets]
 * @param {readonly string[]} [headerNames]
 * @returns {void}
 */
export function scrubSnapshots(execDir, knownSecrets = [], headerNames = []) {
  const dir = join(execDir, ".playwright-cli");
  if (!existsSync(dir)) return;
  /** @param {string} at */
  const walk = (at) => {
    for (const name of readdirSync(at)) {
      const file = join(at, name);
      const st = lstatSync(file);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) { walk(file); continue; }
      if (!st.isFile() || BINARY_SNAPSHOT_EXTENSIONS.has(extname(file).toLowerCase())) continue;
      const bytes = readFileSync(file);
      if (bytes.includes(0)) continue;
      const text = bytes.toString("utf8");
      const scrubbed = scrubText(text, knownSecrets, headerNames);
      if (scrubbed !== text) writeFileSync(file, scrubbed);
    }
  };
  walk(dir);
}
