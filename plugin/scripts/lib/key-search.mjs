// @ts-check
// Automation keys found by text search (ADR-0089), for a test stack no adapter reads. Nothing is
// parsed: a key counts wherever it is written as a whole token, a comment included, and the search
// can't tell what a test is. A stack with an adapter is read through lib/code-index.mjs instead.
import { readFileSync, realpathSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { filesUnder } from "./code-source.mjs";
import { runGit } from "./git.mjs";

/** @import { PatternMatcher } from "./code-index.mjs" */

/**
 * One line that holds a key. A key written twice on one line is found once.
 * @typedef {{ key: string, file: string, line: number }} FoundKey
 */

/**
 * Reads the keys written in one text, in line order.
 * @typedef {(text: string) => Array<{ key: string, line: number }>} KeyReader
 */

/**
 * What a search read: `files` counts the text files, and `found` is in file and line order.
 * @typedef {{ files: number, found: FoundKey[] }} KeySearch
 */

/** A run of the characters a key may continue with, so `LOAN-1` is not found in `LOAN-12`. */
const TOKEN = /[\p{L}\p{M}\p{N}_-]+/gu;
const TOKEN_CHAR = /[\p{L}\p{M}\p{N}_-]/u;

/**
 * The files and folders git ignores in `repo`, folders ending in `/`: build output and caches can
 * keep a key its test no longer carries. Empty outside a repository.
 * @param {string} repo
 * @returns {string[]}
 */
function ignoredPaths(repo) {
  const r = runGit(repo, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"], { maxBuffer: 1 << 28 });
  return r.status === 0 ? r.stdout.split("\0").filter(Boolean) : [];
}

/**
 * `dir` relative to `repo` with a trailing `/`, or `null` when it can't be resolved.
 * @param {string} repo
 * @param {string} dir
 * @returns {string | null}
 */
function folderIn(repo, dir) {
  try {
    return `${relative(realpathSync(repo), realpathSync(dir)).split(sep).join("/")}/`;
  } catch {
    return null;
  }
}

/**
 * Whether `text` has no token character on either side of `key` at `at`.
 * @param {string} text
 * @param {string} key
 * @param {number} at
 * @returns {boolean}
 */
const standsAlone = (text, key, at) => !TOKEN_CHAR.test(text[at - 1] ?? "") && !TOKEN_CHAR.test(text[at + key.length] ?? "");

/**
 * Whether `text` holds `key` as a whole token.
 * @param {string} text
 * @param {string} key
 * @returns {boolean}
 */
function holdsWhole(text, key) {
  for (let at = text.indexOf(key); at !== -1; at = text.indexOf(key, at + 1)) {
    if (standsAlone(text, key, at)) return true;
  }
  return false;
}

/** The parts of a pattern where a `^` or `$` can stand: an escape, a character class, or an anchor. */
const ESCAPE_CLASS_OR_ANCHOR = /\\[\s\S]|\[(?:\\[\s\S]|[^\]\\])*\]|[\^$]/g;
/** What an anchor of a whole-key pattern means inside a line: a key starts or ends here. */
const INLINE_ANCHORS = new Map([["^", "(?<![0-9A-Za-z_-])"], ["$", "(?![0-9A-Za-z_-])"]]);

/**
 * The whole-key `pattern` as a search inside a line, for keys with a character that ends a token,
 * such as `LOAN:1`; `null` when it is not a regular expression. Anchors the project wrote sit inside
 * the two that make its pattern match a whole key, so every anchor is replaced, not only those two.
 * @param {RegExp | PatternMatcher} pattern
 * @returns {RegExp | null}
 */
const inlinePattern = (pattern) => (pattern instanceof RegExp
  ? new RegExp(pattern.source.replace(ESCAPE_CLASS_OR_ANCHOR, (part) => INLINE_ANCHORS.get(part) ?? part), "g")
  : null);

/**
 * A reader of the Automation keys in a text, a line at a time.
 * @param {{ pattern: RegExp | PatternMatcher, known: readonly string[] }} options as for `searchKeys`.
 * @returns {KeyReader}
 */
export function keyReader({ pattern, known }) {
  const split = [...new Set(known)].filter((key) => pattern.test(key) && key.match(TOKEN)?.[0] !== key);
  const inline = inlinePattern(pattern);
  return (source) => source.split(/\r\n|\r|\n/).flatMap((text, i) => {
    const keys = new Set((text.match(TOKEN) ?? []).filter((token) => pattern.test(token)));
    for (const { 0: key, index } of inline ? text.matchAll(inline) : []) if (key !== "" && pattern.test(key) && standsAlone(text, key, index)) keys.add(key);
    for (const key of split) if (holdsWhole(text, key)) keys.add(key);
    return [...keys].map((key) => ({ key, line: i + 1 }));
  });
}

/**
 * Gives `each` every text file under `modulePaths`, in path order, with its bytes. The `.qa/` folder,
 * git's own folder, ignored files and binary files are left out, since none of them is test code. A
 * file that cannot be read is skipped.
 * @param {string} repo
 * @param {readonly string[]} modulePaths
 * @param {string} qaRoot
 * @param {(file: string, bytes: Buffer) => void} each
 * @returns {void}
 */
export function eachTextFile(repo, modulePaths, qaRoot, each) {
  const qaFolder = folderIn(repo, qaRoot);
  const ignored = ignoredPaths(repo);
  const ignoredFiles = new Set(ignored.filter((p) => !p.endsWith("/")));
  const skippedFolders = [...ignored.filter((p) => p.endsWith("/")), ...(qaFolder === null ? [] : [qaFolder])];
  /** @param {string} folder */
  const enter = (folder) => !skippedFolders.some((p) => folder.startsWith(p)) && !folder.split("/").includes(".git");
  for (const file of filesUnder(repo, modulePaths, (name) => name !== ".git", enter)) {
    if (ignoredFiles.has(file)) continue;
    let bytes;
    try {
      bytes = readFileSync(join(repo, file));
    } catch {
      continue;
    }
    if (!bytes.includes(0)) each(file, bytes);
  }
}

/**
 * Every Automation key written in a text file under `modulePaths`, as `eachTextFile` reads them.
 * @param {string} repo
 * @param {readonly string[]} modulePaths
 * @param {{ pattern: RegExp | PatternMatcher, known: readonly string[], qaRoot: string }} options
 *   `known` are keys also looked for as written, so a pattern that matches past a key never hides one.
 * @returns {KeySearch}
 */
export function searchKeys(repo, modulePaths, { pattern, known, qaRoot }) {
  const read = keyReader({ pattern, known });
  /** @type {KeySearch} */
  const search = { files: 0, found: [] };
  eachTextFile(repo, modulePaths, qaRoot, (file, bytes) => {
    search.files++;
    for (const { key, line } of read(bytes.toString("utf8"))) search.found.push({ key, file, line });
  });
  return search;
}
