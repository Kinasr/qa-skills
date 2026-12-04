// @ts-check
// Index-free Access note reader (Wave 3a): reads `.qa/access.md` (falling back to `train/access.md`)
// directly without importing `qa-index.mjs` or `knowledge-file.mjs`, keeping `header-credential.mjs`
// and v2 hot paths free of the working-tree index.
/** @import { KnownSecretInput } from "./credentials.mjs" */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isHeaderOnly } from "./access-note.mjs";
import { credentialIn, secretsIn, shownKey } from "./credentials.mjs";
import { parseYaml } from "./dialect.mjs";
import { PATTERN } from "./keys.mjs";
import { keyedHeading, splitFile } from "./markdown.mjs";

/**
 * A parsed Access note entry from `access.md` or `train/access.md`.
 * @typedef {{
 *   key: string,
 *   statement?: string,
 *   line: number,
 *   end: number,
 *   data: Record<string, unknown>,
 *   keyLines: Record<string, number>,
 *   blockLine: number | null,
 *   blockEnd: number | null,
 *   prose: Array<{ line: number, text: string }>,
 * }} AccessEntry
 */

/**
 * An index-free parsed Access file.
 * @typedef {{
 *   rel: string,
 *   text: string,
 *   type: string | null,
 *   data: Record<string, unknown>,
 *   keyLines: Record<string, number>,
 *   access_notes: AccessEntry[],
 * }} AccessFile
 */

/**
 * An Access note entry flattened for matching and credential resolution.
 * @typedef {{
 *   key: string,
 *   line: number,
 *   role?: string,
 *   match?: string[] | unknown,
 *   via?: string | unknown,
 *   [key: string]: unknown,
 * }} ParsedAccessNote
 */

/**
 * A shown Access note, as commands read it.
 * @typedef {{
 *   key: string,
 *   statement?: string,
 *   match?: string[],
 *   via?: string,
 *   header_via?: string,
 *   expired_via?: string,
 *   host?: string,
 *   identifiers?: Record<string, string>,
 *   credential_from?: string,
 *   role?: string,
 *   quirks?: string,
 *   withheld?: boolean,
 * }} ShownAccessNote
 */

/** @type {readonly string[]} */
export const ACCESS_NOTE_FIELDS = ["match", "via", "host", "identifiers", "credential_from", "role"];

const URL_HOST_ONLY = /^url:https?:\/\/[^/?#]+$/;

/**
 * Whether an Access note `match` prefix covers `uri`.
 * @param {string} prefix
 * @param {string} uri
 * @returns {boolean}
 */
export function covers(prefix, uri) {
  if (!uri.startsWith(prefix)) return false;
  return !URL_HOST_ONLY.test(prefix) || uri.length === prefix.length || /[/:?#]/.test(uri[prefix.length]);
}

/**
 * Parses one Access file (`access.md` or `train/access.md`) without the working-tree index.
 * @param {string} rel
 * @param {string} text
 * @returns {AccessFile}
 */
function parseAccessFile(rel, text) {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const doc = splitFile(normalized);
  if (!doc.frontmatter) {
    return { rel, text, type: null, data: {}, keyLines: {}, access_notes: [] };
  }
  const fm = parseYaml(doc.frontmatter.text, doc.frontmatter.firstLine);
  const type = typeof fm.data.type === "string" ? fm.data.type : null;
  /** @type {AccessEntry[]} */
  const access_notes = [];
  if (type === "train" || type === "access") {
    const lines = normalized.split("\n");
    const { elements } = doc;
    for (let i = 0; i < elements.length; i++) {
      const el = elements[i];
      if (el.kind !== "heading" || el.level !== 3) continue;
      const h = keyedHeading(el.text);
      if (!h || !PATTERN.acc.test(h.key)) continue;
      const next = elements.findIndex((x, j) => j > i && x.kind === "heading" && x.level <= 3);
      const end = next === -1 ? lines.length : elements[next].line - 1;
      const maybeBlock = elements[i + 1];
      const block = maybeBlock?.kind === "fence" && maybeBlock.lang === "yaml" ? maybeBlock : null;
      /** @type {Record<string, unknown>} */
      let data = {};
      /** @type {Record<string, number>} */
      let keyLines = {};
      /** @type {number | null} */
      let blockLine = null;
      /** @type {number | null} */
      let blockEnd = null;
      if (block) {
        const parsed = parseYaml(block.text, block.firstLine);
        data = parsed.data;
        keyLines = parsed.keyLines;
        blockLine = block.line;
        blockEnd = block.endLine;
      }
      /** @type {Set<number>} */
      const fenced = new Set();
      for (const f of elements) {
        if (f.kind === "fence" && f.line > el.line && f.line <= end) {
          for (let l = f.line; l <= f.endLine; l++) fenced.add(l);
        }
      }
      /** @type {Array<{ line: number, text: string }>} */
      const prose = [];
      for (let l = el.line + 1; l <= end; l++) {
        if (!fenced.has(l)) prose.push({ line: l, text: lines[l - 1] });
      }
      access_notes.push({
        key: h.key,
        statement: h.text,
        line: el.line,
        end,
        data,
        keyLines,
        blockLine,
        blockEnd,
        prose,
      });
    }
  }
  return { rel, text, type, data: fm.data, keyLines: fm.keyLines, access_notes };
}

/**
 * Reads the active Access notes file under `.qa/` (`root`), preferring `access.md` and falling
 * back directly to `train/access.md`. Returns `null` when neither exists or is readable.
 * @param {string | null | undefined} root
 * @returns {AccessFile | null}
 */
export function readAccessFile(root) {
  if (!root || typeof root !== "string") return null;
  for (const rel of ["access.md", "train/access.md"]) {
    try {
      const text = readFileSync(join(root, rel), "utf8");
      return parseAccessFile(rel, text);
    } catch {
      // Missing or unreadable candidate; try fallback path.
    }
  }
  return null;
}

/**
 * Reads flattened Access note entries from `.qa/access.md` (or fallback `train/access.md`).
 * @param {string | null | undefined} root
 * @returns {ParsedAccessNote[]}
 */
export function readAccessNotes(root) {
  const file = readAccessFile(root);
  return (file?.access_notes ?? []).map((e) => ({ ...e.data, key: e.key, line: e.line }));
}

/**
 * Matches each URI against the longest `match` prefix among `notes` filtered by `role`.
 * @param {readonly string[]} uris
 * @param {readonly ParsedAccessNote[]} notes
 * @param {{ role?: string | null }} [options]
 * @returns {Record<string, ParsedAccessNote | null>}
 */
export function matchAccessNotes(uris, notes, { role = null } = {}) {
  const prefixes = notes
    .filter((note) => (role === null ? note.role === undefined : note.role === role))
    .flatMap((note) =>
      (Array.isArray(note.match) ? note.match : [])
        .filter((m) => typeof m === "string" && m)
        .map((prefix) => ({ prefix: /** @type {string} */ (prefix), note })),
    );
  /** @type {Record<string, ParsedAccessNote | null>} */
  const out = {};
  for (const uri of uris) {
    /** @type {{ prefix: string, note: ParsedAccessNote } | null} */
    let best = null;
    for (const p of prefixes) if (covers(p.prefix, uri) && (!best || p.prefix.length > best.prefix.length)) best = p;
    out[uri] = best?.note ?? null;
  }
  return out;
}

/**
 * Formats one `AccessEntry` into a `ShownAccessNote`, withholding notes that hold credentials.
 * @param {AccessEntry} e
 * @param {readonly string[]} lines
 * @param {boolean} [headerCredentials]
 * @param {readonly KnownSecretInput[]} [knownSecrets]
 * @returns {ShownAccessNote}
 */
export function readableAccessNote(e, lines, headerCredentials = false, knownSecrets = []) {
  const entry = lines.slice(e.line - 1, e.end).join("\n");
  if (secretsIn(e.data, knownSecrets).length > 0 || credentialIn(entry, knownSecrets) !== null) {
    return { key: /** @type {string} */ (shownKey(e.key)), withheld: true };
  }
  const quirks = e.prose.map((p) => p.text).join("\n").trim();
  return {
    key: e.key,
    statement: e.statement,
    ...Object.fromEntries(
      [...ACCESS_NOTE_FIELDS, ...(headerCredentials ? ["header_via", "expired_via"] : [])]
        .filter((f) => e.data[f] !== undefined)
        .map((f) => [f, e.data[f]]),
    ),
    ...(quirks && { quirks }),
  };
}

/**
 * Index-free Access note lookup by URI prefix from `.qa/access.md` (or fallback `train/access.md`).
 * @param {string | null | undefined} root
 * @param {readonly string[]} uris
 * @param {{ passwordFiles?: boolean, headerCredentials?: boolean, role?: string | null, knownSecrets?: readonly KnownSecretInput[] }} [options]
 * @returns {Record<string, ShownAccessNote | null>}
 */
export function accessFor(root, uris, { passwordFiles = false, headerCredentials = false, role = null, knownSecrets = [] } = {}) {
  const file = readAccessFile(root);
  if (!file) return Object.fromEntries(uris.map((uri) => [uri, null]));
  const lines = file.text.replace(/\r\n/g, "\n").split("\n");
  const shown = new Map(file.access_notes.map((e) => [e.key, readableAccessNote(e, lines, headerCredentials, knownSecrets)]));
  const notes = file.access_notes.map((e) => ({ ...e.data, key: e.key, line: e.line }));
  const matched = matchAccessNotes(uris, notes, { role });
  const hidden = (/** @type {ParsedAccessNote} */ note) => (!headerCredentials && isHeaderOnly(note)) || (!passwordFiles && typeof note.via === "string" && note.via.startsWith("file:"));
  return Object.fromEntries(Object.entries(matched).map(([uri, note]) => [uri, note && !hidden(note) ? /** @type {ShownAccessNote} */ (shown.get(note.key)) : null]));
}

/**
 * Index-free Access note lookup by key (`acc_<slug>`) from `.qa/access.md` (or fallback `train/access.md`).
 * @param {string | null | undefined} root
 * @param {string} key
 * @param {{ headerCredentials?: boolean, knownSecrets?: readonly KnownSecretInput[] }} [options]
 * @returns {ShownAccessNote | null}
 */
export function accessNoteNamed(root, key, { headerCredentials = false, knownSecrets = [] } = {}) {
  const file = readAccessFile(root);
  const entry = file?.access_notes.find((e) => e.key === key);
  if (!file || !entry) return null;
  if (!headerCredentials && isHeaderOnly(entry.data)) return null;
  const lines = file.text.replace(/\r\n/g, "\n").split("\n");
  return readableAccessNote(entry, lines, headerCredentials, knownSecrets);
}
