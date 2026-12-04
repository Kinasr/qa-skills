// @ts-check
// `fill-password` (ADR-0066): the one secret the wrapper types for the Tester, a Role's password, and
// what keeps its value out of everything the Tester can read. Nothing here returns the password to a
// caller that prints it: `readPassword` feeds the one `fill`, and `scrubSnapshots` scrubs `.playwright-cli/`.
import { existsSync, lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { cliLoginUser } from "./access-note.mjs";
import { readSecret } from "./credential-source.mjs";
import { scrubText } from "./credentials.mjs";
import { PASSWORD_FIELD_PROBE, probePasswordField } from "./execution-guard.mjs";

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
 * @returns {boolean}
 */
export function isPasswordField(cwd, session, ref, env, context = {}) {
  const probed = probePasswordField(cwd, session, ref, env, context);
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
