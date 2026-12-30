// @ts-check
// Index-free Access note reader (Wave 3a): reads `.qa/access.md` (falling back to `train/access.md`)
// directly without importing `qa-index.mjs` or `knowledge-file.mjs`, keeping `header-credential.mjs`
// and v2 hot paths free of the working-tree index.
/** @import { AccessCoherenceNote } from "./access-validate.mjs" */
/** @import { KnownSecretInput } from "./credentials.mjs" */
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { expandMatch, isHeaderOnly } from "./access-note.mjs";
import { checkAccessCoherence, sharedRangeRefusal, validateAccessDocument } from "./access-validate.mjs";
import { collectKnownSecrets, fileStanding } from "./credential-source.mjs";
import { credentialIn, secretsIn, shownKey } from "./credentials.mjs";
import { parseYaml } from "./dialect.mjs";
import { repositoryOf } from "./git.mjs";
import { PATTERN } from "./keys.mjs";
import { keyedHeading, normalizeText, splitFile } from "./markdown.mjs";
import { isContained } from "./paths.mjs";

/**
 * A parsed Access note entry from `access.md`, `train/access.md`, or `access.local.md`. A port range
 * in a local note's `match` is read into one prefix for each port, and `ranged` marks that note.
 * @typedef {{
 *   key: string,
 *   rel: "access.md" | "train/access.md" | "access.local.md",
 *   source: "shared" | "local",
 *   statement?: string,
 *   line: number,
 *   end: number,
 *   data: Record<string, unknown>,
 *   keyLines: Record<string, number>,
 *   blockLine: number | null,
 *   blockEnd: number | null,
 *   prose: Array<{ line: number, text: string }>,
 *   ranged?: boolean,
 * }} AccessEntry
 */

/**
 * An index-free parsed Access file.
 * @typedef {{
 *   rel: "access.md" | "train/access.md" | "access.local.md",
 *   source: "shared" | "local",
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
 *   rel: "access.md" | "train/access.md" | "access.local.md",
 *   source: "shared" | "local",
 *   line: number,
 *   role?: string,
 *   match?: string[] | unknown,
 *   via?: string | unknown,
 *   [key: string]: unknown,
 * }} ParsedAccessNote
 */

/**
 * Refusal returned by `readAccessSet`, carrying both `hint` (for v2 CLI JSON) and `message`
 * (for runner diagnostics).
 * @typedef {{
 *   code: string,
 *   hint: string,
 *   message: string,
 *   [fact: string]: unknown,
 * }} AccessSetRefusal
 */

/**
 * Combined result returned by `readAccessSet`.
 * @typedef {{
 *   shared: AccessFile | null,
 *   local: AccessFile | null,
 *   notes: ParsedAccessNote[],
 *   all: ParsedAccessNote[],
 *   refusal: AccessSetRefusal | null,
 * }} AccessSetResult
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
 * Parses one Access file (`access.md`, `train/access.md`, or `access.local.md`) without the working-tree index.
 * @param {"access.md" | "train/access.md" | "access.local.md"} rel
 * @param {string} text
 * @returns {AccessFile}
 */
function parseAccessFile(rel, text) {
  const source = rel === "access.local.md" ? "local" : "shared";
  const normalized = normalizeText(text);
  const doc = splitFile(normalized);
  if (!doc.frontmatter) {
    return { rel, source, text, type: null, data: {}, keyLines: {}, access_notes: [] };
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
      // Validation refuses a malformed range, and a shared note's: here either stays as written.
      const ranges = source === "local" ? expandMatch(data.match) : null;
      const ranged = ranges?.ok === true && ranges.ranged;
      if (ranged) data = { ...data, match: ranges.match };
      access_notes.push({
        key: h.key,
        rel,
        source,
        statement: h.text,
        line: el.line,
        end,
        data,
        keyLines,
        blockLine,
        blockEnd,
        prose,
        ...(ranged && { ranged }),
      });
    }
  }
  return { rel, source, text, type, data: fm.data, keyLines: fm.keyLines, access_notes };
}

/**
 * Reads the active shared Access notes file under `.qa/` (`root`), preferring `access.md` and
 * falling back on `ENOENT` only to `train/access.md`. Non-`ENOENT` read errors propagate.
 * @param {string | null | undefined} root
 * @returns {AccessFile | null}
 */
export function readAccessFile(root) {
  if (!root || typeof root !== "string") return null;
  /** @type {readonly ("access.md" | "train/access.md")[]} */
  const candidates = ["access.md", "train/access.md"];
  for (const rel of candidates) {
    try {
      const text = readFileSync(join(root, rel), "utf8");
      return parseAccessFile(rel, text);
    } catch (err) {
      const code = /** @type {NodeJS.ErrnoException} */ (err)?.code;
      if (code === "ENOENT") continue;
      throw err;
    }
  }
  return null;
}

const canonicalPath = realpathSync.native ?? realpathSync;

/**
 * @param {AccessFile | null} file
 * @returns {ParsedAccessNote[]}
 */
function toParsedNotes(file) {
  return (file?.access_notes ?? []).map((e) => ({
    ...e.data,
    key: e.key,
    rel: e.rel,
    source: e.source,
    line: e.line,
  }));
}

/**
 * @param {{ code: string, hint?: string, message?: string, [fact: string]: unknown }} raw
 * @returns {AccessSetRefusal}
 */
function normalizeRefusal(raw) {
  const hint = typeof raw.hint === "string" && raw.hint ? raw.hint : typeof raw.message === "string" ? raw.message : raw.code;
  const message = typeof raw.message === "string" && raw.message ? raw.message : hint;
  return { ...raw, code: raw.code, hint, message };
}

/**
 * @param {readonly AccessEntry[]} sharedEntries
 * @param {readonly AccessEntry[]} localEntries
 * @returns {AccessEntry[]}
 */
function mergeEntries(sharedEntries, localEntries) {
  const localByKey = new Map(localEntries.map((e) => [e.key, e]));
  /** @type {Set<string>} */
  const replaced = new Set();
  /** @type {AccessEntry[]} */
  const merged = [];
  for (const s of sharedEntries) {
    const rep = localByKey.get(s.key);
    if (rep) {
      merged.push(rep);
      replaced.add(s.key);
    } else {
      merged.push(s);
    }
  }
  for (const l of localEntries) {
    if (!replaced.has(l.key)) merged.push(l);
  }
  return merged;
}

/**
 * Reads shared `.qa/access.md` (or `train/access.md`) and optional `.qa/access.local.md`, enforcing
 * symlink containment, optional Git standing, and optional dual validation + coherence checks.
 * @param {string | null | undefined} root
 * @param {{ checkStanding?: boolean, validate?: boolean }} [options]
 * @returns {AccessSetResult}
 */
export function readAccessSet(root, { checkStanding = true, validate = false } = {}) {
  if (!root || typeof root !== "string") {
    return { shared: null, local: null, notes: [], all: [], refusal: null };
  }

  /** @type {AccessFile | null} */
  let shared = null;
  try {
    shared = readAccessFile(root);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      shared: null,
      local: null,
      notes: [],
      all: [],
      refusal: normalizeRefusal({
        code: "access_invalid",
        path: "access.md",
        hint: `Cannot read \`.qa/access.md\`: ${msg}`,
      }),
    };
  }

  const sharedNotes = toParsedNotes(shared);
  const localPath = join(root, "access.local.md");

  /** @type {import("node:fs").Stats} */
  let localStat;
  try {
    localStat = lstatSync(localPath);
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException} */ (err)?.code;
    if (code === "ENOENT") {
      // Matching reads a shared range as plain text that covers nothing, so say it is wrong instead.
      const ranged = validate ? shared?.access_notes.find((e) => { const m = expandMatch(e.data.match); return !m.ok || m.ranged; }) : undefined;
      const refusal = ranged ? normalizeRefusal({ ...sharedRangeRefusal(ranged.key, ranged.line), path: ranged.rel }) : null;
      return { shared, local: null, notes: refusal ? [] : sharedNotes, all: sharedNotes, refusal };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return {
      shared,
      local: null,
      notes: [],
      all: sharedNotes,
      refusal: normalizeRefusal({
        code: "access_local_invalid",
        path: "access.local.md",
        hint: `Cannot stat \`.qa/access.local.md\`: ${msg}`,
      }),
    };
  }

  const isSymlink = localStat.isSymbolicLink();
  const repo = isSymlink || checkStanding ? repositoryOf(resolve(root)) : null;

  if (isSymlink) {
    const baseDir = repo ? repo.top : resolve(root);
    try {
      const baseReal = canonicalPath(baseDir);
      const targetReal = canonicalPath(localPath);
      if (!isContained(baseReal, targetReal)) {
        return {
          shared,
          local: null,
          notes: [],
          all: sharedNotes,
          refusal: normalizeRefusal({
            code: "local_overlay_symlink_outside",
            path: "access.local.md",
            hint: "`.qa/access.local.md` cannot be a symlink resolving outside the repository.",
          }),
        };
      }
    } catch {
      return {
        shared,
        local: null,
        notes: [],
        all: sharedNotes,
        refusal: normalizeRefusal({
          code: "local_overlay_symlink_outside",
          path: "access.local.md",
          hint: "`.qa/access.local.md` is a dangling or unresolvable symlink.",
        }),
      };
    }
  }

  if (checkStanding && repo !== null) {
    let repoTopReal;
    let qaReal;
    try {
      repoTopReal = canonicalPath(repo.top);
      qaReal = canonicalPath(resolve(root));
    } catch {
      return {
        shared,
        local: null,
        notes: [],
        all: sharedNotes,
        refusal: normalizeRefusal({
          code: "local_overlay_symlink_outside",
          path: "access.local.md",
          hint: "Cannot resolve `.qa/` inside repository.",
        }),
      };
    }
    if (!isContained(repoTopReal, qaReal)) {
      return {
        shared,
        local: null,
        notes: [],
        all: sharedNotes,
        refusal: normalizeRefusal({
          code: "local_overlay_symlink_outside",
          path: "access.local.md",
          hint: "`.qa/` resolves outside the repository.",
        }),
      };
    }
    const relQa = relative(repoTopReal, qaReal).split(sep).join("/");
    const relPath = relQa ? `${relQa}/access.local.md` : "access.local.md";
    const standing = fileStanding(
      repoTopReal,
      relPath,
      { tracked: "local_overlay_tracked", notIgnored: "local_overlay_not_ignored" },
      { skipOutsideRepo: true },
    );
    if (standing !== null) {
      return {
        shared,
        local: null,
        notes: [],
        all: sharedNotes,
        refusal: normalizeRefusal({ ...standing, path: "access.local.md" }),
      };
    }
  }

  if (shared?.rel === "train/access.md") {
    return {
      shared,
      local: null,
      notes: [],
      all: sharedNotes,
      refusal: normalizeRefusal({
        code: "access_local_requires_access_md",
        path: "access.local.md",
        hint: "Cannot combine `.qa/access.local.md` with legacy `.qa/train/access.md`; migrate `.qa/train/access.md` to `.qa/access.md` first.",
      }),
    };
  }

  /** @type {string} */
  let localText;
  try {
    if (isSymlink && !statSync(localPath).isFile()) {
      return {
        shared,
        local: null,
        notes: [],
        all: sharedNotes,
        refusal: normalizeRefusal({
          code: "access_local_invalid",
          path: "access.local.md",
          hint: "`.qa/access.local.md` must be a regular file.",
        }),
      };
    }
    localText = readFileSync(localPath, "utf8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      shared,
      local: null,
      notes: [],
      all: sharedNotes,
      refusal: normalizeRefusal({
        code: "access_local_invalid",
        path: "access.local.md",
        hint: `Cannot read \`.qa/access.local.md\`: ${msg}`,
      }),
    };
  }

  const local = parseAccessFile("access.local.md", localText);
  const localNotes = toParsedNotes(local);
  const all = [...sharedNotes, ...localNotes];

  if (validate) {
    const knownSecrets = collectKnownSecrets(root, all, { verifyIgnored: false }).entries;
    /** @type {readonly AccessCoherenceNote[]} */
    let sharedCoherence = [];
    if (shared !== null) {
      const sharedVal = validateAccessDocument(shared.rel, shared.text, knownSecrets);
      if (!sharedVal.ok) {
        return { shared, local, notes: [], all, refusal: normalizeRefusal(sharedVal.refusal) };
      }
      const sharedRel = shared.rel;
      sharedCoherence = sharedVal.notes.map((n) => ({ key: n.key, rel: sharedRel, line: n.line, data: n.data }));
    }

    const localVal = validateAccessDocument("access.local.md", local.text, knownSecrets);
    if (!localVal.ok) {
      return { shared, local, notes: [], all, refusal: normalizeRefusal(localVal.refusal) };
    }

    const localKeySet = new Set(localVal.notes.map((n) => n.key));
    /** @type {AccessCoherenceNote[]} */
    const combinedCoherence = [
      ...sharedCoherence.filter((n) => !localKeySet.has(n.key)),
      ...localVal.notes.map((n) => ({ key: n.key, rel: "access.local.md", line: n.line, data: n.data })),
    ];
    const coherence = checkAccessCoherence(combinedCoherence);
    if (coherence !== null) {
      const remapped = coherence.code === "access_invalid" ? { ...coherence, code: "access_local_invalid" } : coherence;
      return { shared, local, notes: [], all, refusal: normalizeRefusal(remapped) };
    }
  }

  const mergedEntries = mergeEntries(shared?.access_notes ?? [], local.access_notes);
  const notes = mergedEntries.map((e) => ({
    ...e.data,
    key: e.key,
    rel: e.rel,
    source: e.source,
    line: e.line,
  }));

  return { shared, local, notes, all, refusal: null };
}

/**
 * Reads every parsed Access note from both shared `.qa/access.md` (or `train/access.md`) and
 * `.qa/access.local.md` without failing on standing or validation, for defense-in-depth scrubbing.
 * @param {string | null | undefined} root
 * @returns {ParsedAccessNote[]}
 */
export function readAllAccessNotes(root) {
  if (!root || typeof root !== "string") return [];
  const res = readAccessSet(root, { checkStanding: false, validate: false });
  if (res.local === null && res.refusal !== null && res.refusal.code !== "local_overlay_symlink_outside") {
    // Even if shared/standing/validation failed, attempt direct local read for scrubbing parity,
    // except when access.local.md is an outside-repo or dangling symlink.
    try {
      const text = readFileSync(join(root, "access.local.md"), "utf8");
      return [...res.all, ...toParsedNotes(parseAccessFile("access.local.md", text))];
    } catch {
      return res.all;
    }
  }
  return res.all;
}

/**
 * Reads flattened Access note entries in use from `.qa/access.md` (or `train/access.md`) with
 * `.qa/access.local.md` applied on top (no Git standing or full validation).
 * @param {string | null | undefined} root
 * @returns {ParsedAccessNote[]}
 */
export function readAccessNotes(root) {
  return readAccessSet(root, { checkStanding: false, validate: false }).notes;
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
 * Index-free Access note lookup by URI prefix from `.qa/access.md` (with `.qa/access.local.md`
 * applied on top, or fallback `train/access.md`).
 * @param {string | null | undefined} root
 * @param {readonly string[]} uris
 * @param {{ passwordFiles?: boolean, headerCredentials?: boolean, role?: string | null, knownSecrets?: readonly KnownSecretInput[] }} [options]
 * @returns {Record<string, ShownAccessNote | null>}
 */
export function accessFor(root, uris, { passwordFiles = false, headerCredentials = false, role = null, knownSecrets = [] } = {}) {
  const set = readAccessSet(root, { checkStanding: false, validate: false });
  if (set.refusal !== null || set.notes.length === 0) {
    return Object.fromEntries(uris.map((uri) => [uri, null]));
  }
  const sharedLines = set.shared ? normalizeText(set.shared.text).split("\n") : [];
  const localLines = set.local ? normalizeText(set.local.text).split("\n") : [];
  const activeEntries = mergeEntries(set.shared?.access_notes ?? [], set.local?.access_notes ?? []);
  const shown = new Map(
    activeEntries.map((e) => [
      e.key,
      readableAccessNote(e, e.source === "local" ? localLines : sharedLines, headerCredentials, knownSecrets),
    ]),
  );
  const matched = matchAccessNotes(uris, set.notes, { role });
  const hidden = (/** @type {ParsedAccessNote} */ note) => (!headerCredentials && isHeaderOnly(note)) || (!passwordFiles && typeof note.via === "string" && note.via.startsWith("file:"));
  return Object.fromEntries(Object.entries(matched).map(([uri, note]) => [uri, note && !hidden(note) ? /** @type {ShownAccessNote} */ (shown.get(note.key)) : null]));
}

/**
 * Index-free Access note lookup by key (`acc_<slug>`) from `.qa/access.md` (with
 * `.qa/access.local.md` applied on top, or fallback `train/access.md`).
 * @param {string | null | undefined} root
 * @param {string} key
 * @param {{ headerCredentials?: boolean, knownSecrets?: readonly KnownSecretInput[] }} [options]
 * @returns {ShownAccessNote | null}
 */
export function accessNoteNamed(root, key, { headerCredentials = false, knownSecrets = [] } = {}) {
  const set = readAccessSet(root, { checkStanding: false, validate: false });
  if (set.refusal !== null) return null;
  const activeEntries = mergeEntries(set.shared?.access_notes ?? [], set.local?.access_notes ?? []);
  const entry = activeEntries.find((e) => e.key === key);
  if (!entry) return null;
  if (!headerCredentials && isHeaderOnly(entry.data)) return null;
  const fileText = entry.source === "local" ? set.local?.text : set.shared?.text;
  const lines = fileText ? normalizeText(fileText).split("\n") : [];
  return readableAccessNote(entry, lines, headerCredentials, knownSecrets);
}
