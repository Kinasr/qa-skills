// @ts-check
// The working-tree graph index (Technical Plan §3, ADR-0080): walk the allowlist under `features/`,
// read and parse every file, and build the graph, on every call. Nothing is persisted and the
// writer knows nothing about it. A file that cannot be read is listed in `unreadable`, never
// skipped silently.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { buildGraph, byCodeUnit } from "./graph.mjs";
import { parseFile } from "./parse.mjs";
import { inGraph } from "./schema.mjs";
import { readProject } from "./schema-guard.mjs";

/** @import { Graph } from "./graph.mjs" */
/** @import { Project, SchemaRefusal } from "./schema-guard.mjs" */

/**
 * The file-system calls the index makes, so a test can simulate an unreadable file on any OS.
 * @typedef {{
 *   readFile: (path: string, encoding: "utf8") => string,
 *   readdir: (path: string, options: { withFileTypes: true }) => Array<{ name: string, isFile(): boolean, isDirectory(): boolean }>,
 * }} IndexDeps
 * @typedef {{ format_version: 1, source_digest: string, rebuilt: true }} Provenance
 * @typedef {{ graph: Graph, provenance: Provenance, unreadable: string[], project: Project }} WorkingGraph
 */

/** @type {IndexDeps} */
const FS = { readFile: readFileSync, readdir: readdirSync };

/** @param {string} text */
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

/**
 * Builds the graph of the `.qa/` folder at `qaRoot`. `project.md` is read first; a v1, malformed
 * or missing tree gives its refusal and nothing else is read.
 * @param {string} qaRoot
 * @param {IndexDeps} [deps]
 * @returns {WorkingGraph | { refusal: SchemaRefusal }}
 */
export function loadWorkingGraph(qaRoot, deps = FS) {
  const read = readProject(readOrNull(join(qaRoot, "project.md"), deps));
  if ("refusal" in read) return read;
  /** @type {string[]} */
  const unreadable = [];
  /** @type {Array<[string, string]>} */
  const files = [];
  for (const relPath of graphFiles(qaRoot, deps, unreadable)) {
    try {
      files.push([relPath, deps.readFile(join(qaRoot, ...relPath.split("/")), "utf8")]);
    } catch {
      unreadable.push(relPath);
    }
  }
  const graph = buildGraph(files.map(([path, text]) => parseFile(path, text)));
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
 * sorted. Symbolic links and anything deeper than `features/<feature>/` are not walked. A folder
 * that cannot be listed goes into `unreadable`; a missing `features/` is an empty tree.
 * @param {string} qaRoot
 * @param {IndexDeps} deps
 * @param {string[]} unreadable
 * @returns {string[]}
 */
function graphFiles(qaRoot, deps, unreadable) {
  /** @type {string[]} */
  const paths = [];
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
    if (entry.isFile() && inGraph(relPath)) paths.push(relPath);
    else if (entry.isDirectory()) {
      for (const inner of list(relPath)) {
        const innerPath = `${relPath}/${inner.name}`;
        if (inner.isFile() && inGraph(innerPath)) paths.push(innerPath);
      }
    }
  }
  return paths.sort(byCodeUnit);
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
