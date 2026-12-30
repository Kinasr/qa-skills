// @ts-check
// The working-tree graph index (Technical Plan §3, ADR-0080): walk the allowlist under `features/`,
// read and parse every file, and build the graph, on every call. Nothing is persisted and the
// writer knows nothing about it. A file that cannot be read is listed in `unreadable`, never
// skipped silently.
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { buildGraph, byCodeUnit } from "./graph.mjs";
import { parseFile } from "./parse.mjs";
import { classifyFeaturePath, featurePathRefusal } from "./schema.mjs";
import { readProject } from "./schema-guard.mjs";

/** @import { Graph } from "./graph.mjs" */
/** @import { ParseCache } from "./parse-cache.mjs" */
/** @import { Project, SchemaRefusal } from "./schema-guard.mjs" */

/**
 * The file-system calls the index makes, so a test can simulate an unreadable file on any OS.
 * `lstatSync` and `Dirent.isSymbolicLink` are optional so older mocks stay valid; a missing
 * `lstatSync` falls back to `node:fs`, so the `features/` link check never depends on the caller's deps.
 * @typedef {{
 *   readFile: (path: string, encoding: "utf8") => string,
 *   readdir: (path: string, options: { withFileTypes: true }) => Array<{ name: string, isFile(): boolean, isDirectory(): boolean, isSymbolicLink?(): boolean }>,
 *   lstatSync?: (path: string) => { isSymbolicLink(): boolean },
 *   parseCache?: ParseCache | null,
 * }} IndexDeps
 * @typedef {{ relPath: string, isSymlink: boolean, entryType: "file" | "dir" | "other" }} FeatureEntry
 * @typedef {{ side?: string, ref?: string, commit?: string }} FeatureScanMeta
 * @typedef {{ format_version: 1, source_digest: string, rebuilt: true }} Provenance
 * @typedef {{ graph: Graph, provenance: Provenance, unreadable: string[], project: Project }} WorkingGraph
 */

/** @type {IndexDeps} */
const FS = { readFile: readFileSync, readdir: readdirSync, lstatSync };

/** @param {string} text */
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

/**
 * Builds the graph of the `.qa/` folder at `qaRoot`. `project.md` is read first; a v1, malformed
 * or missing tree gives its refusal and nothing else is read.
 * @param {string} qaRoot
 * @param {IndexDeps} [deps]
 * @param {{ parseCache?: ParseCache | null }} [options]
 * @returns {WorkingGraph | { refusal: SchemaRefusal }}
 */
export function loadWorkingGraph(qaRoot, deps = FS, options = {}) {
  const read = readProject(readOrNull(join(qaRoot, "project.md"), deps));
  if ("refusal" in read) return read;
  const scan = scanWorkingFeatureFiles(qaRoot, deps);
  if (!scan.ok) return { refusal: scan.refusal };
  const unreadable = scan.unreadable;
  /** @type {Array<[string, string]>} */
  const files = [];
  for (const relPath of scan.files) {
    try {
      files.push([relPath, deps.readFile(join(qaRoot, ...relPath.split("/")), "utf8")]);
    } catch {
      unreadable.push(relPath);
    }
  }
  const cache = options.parseCache !== undefined ? options.parseCache : (deps.parseCache ?? null);
  const graph = buildGraph(files.map(([path, text]) => (cache ? cache.parse(path, text) : parseFile(path, text))));
  const digest = sha256(files.map(([path, text]) => `${path}\u0000${sha256(text)}\n`).join(""));
  return {
    graph,
    provenance: { format_version: 1, source_digest: digest, rebuilt: true },
    unreadable: unreadable.sort(byCodeUnit),
    project: read.project,
  };
}

/**
 * The relative paths, with `/`, of the regular files under `features/` that the allowlist takes,
 * sorted, or the layout refusal when the tree holds a legacy `features/<f>.md`, a mis-cased
 * `Rules.md` or a symbolic link (`features/` itself, a feature folder or a scenario file). Entries
 * are listed one level at a time and a link is never followed. A folder that cannot be listed goes
 * into `unreadable`; a missing `features/` is an empty tree.
 * @param {string} qaRoot
 * @param {IndexDeps} deps
 * @returns {{ ok: true, files: string[], unreadable: string[] } | { ok: false, refusal: SchemaRefusal }}
 */
export function scanWorkingFeatureFiles(qaRoot, deps = FS) {
  /** @type {string[]} */
  const unreadable = [];
  /** @type {FeatureEntry[]} */
  const entries = [];
  if (featuresIsSymlink(qaRoot, deps.lstatSync ?? lstatSync)) {
    entries.push({ relPath: "features", isSymlink: true, entryType: "other" });
  } else {
    /** @param {string} relDir */
    const list = (relDir) => {
      try {
        return deps.readdir(join(qaRoot, ...relDir.split("/")), { withFileTypes: true });
      } catch (error) {
        if (!(relDir === "features" && isMissing(error))) unreadable.push(relDir);
        return [];
      }
    };
    for (const entry of list("features")) {
      const relPath = `features/${entry.name}`;
      const found = describe(relPath, entry);
      entries.push(found);
      if (found.entryType === "dir" && !found.isSymlink) {
        for (const inner of list(relPath)) entries.push(describe(`${relPath}/${inner.name}`, inner));
      }
    }
  }
  const refusal = validateFeatureEntries(entries);
  if (!refusal.ok) return refusal;
  return { ok: true, files: graphPaths(entries), unreadable };
}

/**
 * @param {string} qaRoot
 * @param {(path: string) => { isSymbolicLink(): boolean }} lstat
 * @returns {boolean}
 */
function featuresIsSymlink(qaRoot, lstat) {
  try {
    return lstat(join(qaRoot, "features")).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * @param {string} relPath
 * @param {{ isFile(): boolean, isDirectory(): boolean, isSymbolicLink?(): boolean }} dirent
 * @returns {FeatureEntry}
 */
function describe(relPath, dirent) {
  const isSymlink = dirent.isSymbolicLink?.() === true;
  const entryType = dirent.isFile() ? "file" : dirent.isDirectory() ? "dir" : "other";
  return { relPath, isSymlink, entryType };
}

/**
 * The sorted graph paths among regular (non-link) file entries.
 * @param {readonly FeatureEntry[]} entries
 * @returns {string[]}
 */
function graphPaths(entries) {
  return entries
    .filter((e) => e.entryType === "file" && !e.isSymlink && classifyFeaturePath(e.relPath).status === "graph")
    .map((e) => e.relPath)
    .sort(byCodeUnit);
}

/**
 * The graph files `.qa/` holds at a git commit (`files` from `readQaAtResult`, `symlinks` its
 * `features` links), or the layout refusal, with the same precedence as the working tree scan.
 * @param {Map<string, string> | readonly string[]} files
 * @param {ReadonlySet<string>} symlinks
 * @param {FeatureScanMeta} [meta]
 * @returns {{ ok: true, files: string[] } | { ok: false, refusal: SchemaRefusal }}
 */
export function scanRefFeatureFiles(files, symlinks, meta = {}) {
  /** @type {FeatureEntry[]} */
  const entries = [];
  for (const path of files instanceof Map ? files.keys() : files) {
    if (path.startsWith("features/")) entries.push({ relPath: path, isSymlink: false, entryType: "file" });
  }
  for (const path of symlinks) entries.push({ relPath: path, isSymlink: true, entryType: "other" });
  const refusal = validateFeatureEntries(entries, meta);
  if (!refusal.ok) return refusal;
  return { ok: true, files: graphPaths(entries) };
}

const TRAVERSAL_HINT = "A symbolic link under `.qa/features/` is not followed; replace it with a real folder or file.";

/**
 * Checks shallow `features/` entries (`features`, `features/<f>`, `features/<f>/<name>`, one
 * level each) in one pass and reports every offender of the first violated class, sorted, in
 * precedence `legacy_feature_layout`, `invalid_rules_filename`, `path_traversal`. A folder with no
 * `.md` file raises nothing. Deeper paths are not graph paths and are ignored.
 * @param {readonly FeatureEntry[]} entries
 * @param {FeatureScanMeta} [meta]
 * @returns {{ ok: true } | { ok: false, refusal: SchemaRefusal }}
 */
export function validateFeatureEntries(entries, meta = {}) {
  /** @type {Set<string>} */
  const legacy = new Set();
  /** @type {Set<string>} */
  const invalidRules = new Set();
  /** @type {Set<string>} */
  const traversal = new Set();
  for (const { relPath, isSymlink, entryType } of entries) {
    const parts = relPath.split("/");
    if (parts[0] !== "features" || parts.length > 3 || parts.some((p) => p === "")) continue;
    const isMarkdown = /\.md$/i.test(relPath);
    if (parts.length === 1) {
      if (isSymlink) traversal.add(relPath);
    } else if (parts.length === 2) {
      if (isMarkdown && (isSymlink || entryType !== "dir")) legacy.add(relPath);
      else if (isSymlink) traversal.add(relPath);
    } else if (entryType !== "dir" || isSymlink) {
      if (featurePathRefusal(relPath)?.code === "invalid_rules_filename") invalidRules.add(relPath);
      else if (isSymlink && isMarkdown) traversal.add(relPath);
    }
  }
  /** @type {Array<[string, Set<string>]>} */
  const classes = [["legacy_feature_layout", legacy], ["invalid_rules_filename", invalidRules], ["path_traversal", traversal]];
  for (const [code, set] of classes) {
    if (set.size === 0) continue;
    const paths = [...set].sort(byCodeUnit);
    const hint = code === "path_traversal" ? TRAVERSAL_HINT : (featurePathRefusal(paths[0])?.hint ?? "");
    return { ok: false, refusal: { code, path: paths[0], paths, hint, ...meta } };
  }
  return { ok: true };
}

/**
 * Whether a Feature exists: `exists` when its `rules.md` is in the graph, `rules_missing` when
 * only scenario files are, `absent` otherwise (a missing or empty folder).
 * @param {{ rule_features?: readonly string[], case_features?: readonly string[] }} graph
 * @param {string} slug
 * @returns {"exists" | "rules_missing" | "absent"}
 */
export function classifyFeatureStatus(graph, slug) {
  if ((graph.rule_features ?? []).includes(slug)) return "exists";
  return (graph.case_features ?? []).includes(slug) ? "rules_missing" : "absent";
}

/** @param {unknown} error */
const isMissing = (error) => error instanceof Error && "code" in error && error.code === "ENOENT";

/**
 * @param {string} path
 * @param {IndexDeps} deps
 * @returns {string | null}
 */
function readOrNull(path, deps) {
  try {
    return deps.readFile(path, "utf8");
  } catch {
    return null;
  }
}
