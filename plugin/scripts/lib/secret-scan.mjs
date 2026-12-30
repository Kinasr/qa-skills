// @ts-check
// The credential scans over added text (ADR-0057, Enforced): nothing the CLI commits, pushes or lets
// out may add a credential. Code gen and code fix scan the lines of test code they add
// (`addedCredential`). Rules, Test Cases and tracker text get the fuller `credentialLines` check, which
// knows auth headers and URL queries and passes placeholders such as `Authorization: Bearer <token>`.
import { URL_QUERY_CREDENTIAL } from "./access-validate.mjs";
import {
  credentialIn,
  expandSecretVariants,
  headerValuesInJson,
  isSensitiveHeader,
  namesSecretHeader,
  replacePlaceholders,
  tokenIn,
  withoutUrlPlaceholders,
} from "./credentials.mjs";

/** @import { KnownSecretInput } from "./credentials.mjs" */

/**
 * One edited path as the scan sees it: its content before the item (`null` when new) and after it
 * (`null` when deleted).
 * @typedef {{
 *   path: string,
 *   before: string | null,
 *   after: string | null,
 * }} ScannedEdit
 */

// The cell budget of the line diff over an edit's changed span; past it, the whole span counts as
// added, which can only refuse more.
const DIFF_BUDGET = 4_000_000;

/**
 * The line numbers (1-based) an edit added: a new file adds every line; an edited file adds the
 * lines of its changed span that a longest-common-subsequence diff does not keep from before, so
 * an unchanged line between two edits is not added.
 * @param {string | null} before
 * @param {string} after
 * @returns {Set<number>}
 */
function addedLines(before, after) {
  const a = after.split("\n");
  if (before === null) return new Set(a.map((_, i) => i + 1));
  const b = before.split("\n");
  let prefix = 0;
  while (prefix < b.length && prefix < a.length && b[prefix] === a[prefix]) prefix++;
  let suffix = 0;
  while (suffix < b.length - prefix && suffix < a.length - prefix && b[b.length - 1 - suffix] === a[a.length - 1 - suffix]) suffix++;
  const old = b.slice(prefix, b.length - suffix);
  const now = a.slice(prefix, a.length - suffix);
  /** @type {Set<number>} */
  const out = new Set();
  if ((old.length + 1) * (now.length + 1) > DIFF_BUDGET) {
    for (let i = 0; i < now.length; i++) out.add(prefix + i + 1);
    return out;
  }
  // lcs[i][j]: the longest common subsequence of old[i..] and now[j..].
  const lcs = Array.from({ length: old.length + 1 }, () => new Uint32Array(now.length + 1));
  for (let i = old.length - 1; i >= 0; i--) {
    for (let j = now.length - 1; j >= 0; j--) {
      lcs[i][j] = old[i] === now[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  let i = 0;
  let j = 0;
  while (j < now.length) {
    if (i < old.length && old[i] === now[j]) {
      i++;
      j++;
    } else if (i < old.length && lcs[i + 1][j] >= lcs[i][j + 1]) {
      i++;
    } else {
      out.add(prefix + j + 1);
      j++;
    }
  }
  return out;
}

/**
 * The first line an edit added that looks like a credential or matches `knownSecrets`, or null.
 * @param {readonly ScannedEdit[]} edits
 * @param {readonly KnownSecretInput[]} [knownSecrets]
 * @returns {{ path: string, at_line: number } | null}
 */
export function addedCredential(edits, knownSecrets = []) {
  for (const edit of edits) {
    if (edit.after === null) continue;
    const lines = edit.after.split("\n");
    for (const line of addedLines(edit.before, edit.after)) {
      const text = lines[line - 1] ?? "";
      if (credentialIn(text, knownSecrets)) return { path: edit.path, at_line: line };
    }
  }
  return null;
}

/** The placeholder every refusal suggests. */
export const PLACEHOLDER_HINT = "Write a placeholder such as `<token>` instead, and revoke the credential if it is real.";

const SCHEME = /^(?:basic|bearer|digest|token|jwt|negotiate|ntlm|oauth|hawk|api-?key|key|hmac|aws4-hmac-sha256)$/i;
// What stands after `Authorization:` in a sentence rather than in a request.
const ORDINARY_WORD = /^(?:auth\w*|tokens?|credentials?|required|optional|missing|expired|invalid|present|undefined|placeholder|redacted|removed|omitted|rejected|accepted|oauth2?(?:\.\d)?|sha\d+|base64|utf-?8|rfc-?\d+|http\d*|tls\S*)$/i;
// A knowledge ID, a tracker key or a date.
const REFERENCE = /^(?:[a-z]{2,5}_[a-z0-9]{8}|[A-Z][A-Z0-9]+-\d+|\d{4}-\d{2}-\d{2}\S*)$/;
const HARMLESS_COOKIE = /^(?:true|false|null|none|yes|no|\d|deleted|empty)?$/i;
const HEADER_NAME = /(?<![\w-])([A-Za-z][\w-]{2,60})[`*"'\\]{0,4}[ \t]*[:|=]/g;
const MAX_HEADER_TEXT = 4096;

/**
 * Whether one word looks made by a machine: long enough, with a digit, and no reference, number or path.
 * @param {string} raw
 * @returns {boolean}
 */
function looksGenerated(raw) {
  const word = raw.replace(/[.:!?*_]+$/, "");
  if (word.length < 6 || ORDINARY_WORD.test(word) || REFERENCE.test(word) || word.includes("://") || /^\.{0,2}\/[a-z]/.test(word)) return false;
  if (/^[\d.,:%-]+$/.test(word)) return word.replace(/\D/g, "").length >= 16;
  return /\d/.test(word) || /^[A-Za-z]{24,}$/.test(word);
}

/**
 * Whether a word that stands alone as a header's value is a secret: generated, or long and no ordinary word.
 * @param {string} word
 * @returns {boolean}
 */
const looksLikeSecret = (word) => looksGenerated(word) || (word.length >= 7 && !ORDINARY_WORD.test(word));

/**
 * Whether the text after a sensitive header's name is a credential, not a placeholder or a sentence
 * such as `Authorization: only admins can delete`.
 * @param {string} name
 * @param {string} value
 * @returns {boolean}
 */
function isHeaderCredential(name, value) {
  const text = replacePlaceholders(value.slice(0, MAX_HEADER_TEXT), "\0").replace(/^[\s`*"'\\]+/, "");
  if (/^(?:set-)?cookie$/i.test(name)) {
    // After its first pair, `Set-Cookie` holds attributes such as `Path=/`.
    const pairs = /^set-/i.test(name) ? [text] : text.split(";");
    return pairs.some((pair) => {
      const cookie = /^\s*([\w!#$%&'*+.^`|~-]+)=([^\s;"'`\\]*)/.exec(pair);
      const set = cookie?.[2].replace(/\0|[.,)\]}|*]+$/g, "") ?? "";
      return cookie !== null && !HARMLESS_COOKIE.test(set) && (isSensitiveHeader(cookie[1]) || looksLikeSecret(set));
    });
  }
  if (text.match(/[A-Za-z0-9+_=]{24,}/g)?.some((run) => /\d/.test(run))) return true;
  const [, first = "", rest = ""] = /^([A-Za-z][\w-]*)[ \t]+(.*)/.exec(text) ?? [];
  const [, word = "", after = ""] = /^([^\s"'`,;|)\]}\\]*)(.*)/.exec(first === "" ? text : rest) ?? [];
  const bare = word.replaceAll("\0", "").replace(/[.:!?*_]+$/, "");
  const isLast = /^\s*(?:$|[."'`|)\]}\\])/.test(after);
  if (SCHEME.test(first)) {
    // `Digest username="…"`: its values are checked above.
    if (/^[A-Za-z-]+=$/.test(bare) && !/^(?:basic|bearer|token)$/i.test(first)) return false;
    return isLast ? looksLikeSecret(bare) : looksGenerated(bare);
  }
  return looksGenerated(first) || ((first === "" || isLast) && looksGenerated(bare));
}

/**
 * One line that holds a credential, counted from 1.
 * @typedef {{ line: number, detector: "credential" | "header" | "url_query" }} CredentialLine
 */

/**
 * The lines of `text` that hold a credential: a known secret, one of the shared token formats, an auth
 * or cookie header with a real value (in JSON too), or a URL whose query carries one. Placeholders and
 * sentences about tokens and passwords pass.
 * @param {string} text
 * @param {readonly KnownSecretInput[]} [knownSecrets]
 * @param {readonly string[]} [headerNames]
 * @returns {CredentialLine[]} In line order, one entry a line.
 */
export function credentialLines(text, knownSecrets = [], headerNames = []) {
  const variants = expandSecretVariants(knownSecrets);
  /** @type {Map<number, CredentialLine["detector"]>} */
  const found = new Map();
  const lines = text.split("\n");
  for (const [i, line] of lines.entries()) {
    const shown = withoutUrlPlaceholders(line);
    if (variants.some((variant) => line.includes(variant)) || tokenIn(shown) !== null) found.set(i + 1, "credential");
    else if (URL_QUERY_CREDENTIAL.test(shown)) found.set(i + 1, "url_query");
    else {
      for (const match of line.matchAll(HEADER_NAME)) {
        const from = match.index + match[0].length;
        if (!namesSecretHeader(match[1], headerNames, false) || !isHeaderCredential(match[1], line.slice(from, from + MAX_HEADER_TEXT))) continue;
        found.set(i + 1, "header");
        break;
      }
    }
  }
  if (text.includes('"')) {
    let line = 1;
    let at = 0;
    for (const { name, start, end } of headerValuesInJson(text, headerNames)) {
      for (let next = text.indexOf("\n", at); next !== -1 && next < start; next = text.indexOf("\n", at)) {
        line++;
        at = next + 1;
      }
      if (!found.has(line) && isHeaderCredential(name, text.slice(start, end))) found.set(line, "header");
    }
  }
  return [...found].map(([line, detector]) => ({ line, detector })).sort((a, b) => a.line - b.line);
}

/**
 * A line as `addedCredentialLine` compares it: without its indent, line ending, list marker or last
 * comma, so a file saved with other line endings, or a step that got a new number, has no new line.
 * @param {string} line
 * @returns {string}
 */
const lineKey = (line) => line.trim().replace(/^(?:\d+[.)]|[-*+])\s+/, "").replace(/,$/, "");

/**
 * The first line a changeset adds that holds a credential, or null. A line any of its files already
 * held is not added, wherever it moves: within a file, or to another one the changeset writes. So a
 * file that held a credential before stays editable, and only one more copy of the line is new.
 * @param {readonly ScannedEdit[]} edits Every file the changeset writes or deletes.
 * @param {readonly KnownSecretInput[]} [knownSecrets]
 * @param {readonly string[]} [headerNames]
 * @returns {{ path: string, line: number, detector: CredentialLine["detector"] } | null}
 */
export function addedCredentialLine(edits, knownSecrets = [], headerNames = []) {
  /** @type {Array<{ path: string, line: number, detector: CredentialLine["detector"], key: string, isNew: boolean }>} */
  const hits = [];
  for (const { path, before, after } of edits) {
    if (after === null) continue;
    const found = credentialLines(after, knownSecrets, headerNames);
    if (found.length === 0) continue;
    const keys = after.split("\n").map(lineKey);
    const added = addedLines(before === null ? null : before.split("\n").map(lineKey).join("\n"), keys.join("\n"));
    for (const hit of found) hits.push({ ...hit, path, key: keys[hit.line - 1], isNew: added.has(hit.line) });
  }
  if (hits.length === 0) return null;

  /** @type {Map<string, number>} how many copies of each such line the files held before */
  const held = new Map(hits.map(({ key }) => [key, 0]));
  for (const { before } of edits) {
    for (const key of before?.split("\n").map(lineKey) ?? []) {
      const copies = held.get(key);
      if (copies !== undefined) held.set(key, copies + 1);
    }
  }
  // Lines that stayed where they were take their copies first, so the one named is the new one.
  for (const hit of [...hits.filter((h) => !h.isNew), ...hits.filter((h) => h.isNew)]) {
    const copies = held.get(hit.key) ?? 0;
    if (copies === 0) return { path: hit.path, line: hit.line, detector: hit.detector };
    held.set(hit.key, copies - 1);
  }
  return null;
}
