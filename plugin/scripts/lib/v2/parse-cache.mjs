// @ts-check
// Optional content-addressed per-file parse cache (ADR-0080 amendment). Keyed by POSIX
// `.qa/`-relative path plus git blob SHA-1, never storing the derived graph itself. Pure (zero I/O).
import { createHash } from "node:crypto";
import { parseFile } from "./parse.mjs";
import { toPosix } from "./schema.mjs";

/** @import { Fragment } from "./parse.mjs" */

/**
 * Cache hit/miss and occupancy statistics.
 * @typedef {{ hits: number, misses: number, size: number, maxEntries: number }} ParseCacheStats
 */

/**
 * Optional per-file parse cache returning cloned `Fragment` containers whose inner node/edge/diagnostic objects are shared and treated as immutable.
 * @typedef {{
 *   parse: (relPath: string, text: string, sha?: string) => Fragment,
 *   get: (relPath: string, sha: string) => Fragment | null,
 *   clear: () => void,
 *   stats: () => ParseCacheStats,
 * }} ParseCache
 */

/**
 * Computes the git blob SHA-1 hex digest for UTF-8 file text (`sha1("blob <bytes>\0<text>")`).
 * @param {string} text
 * @returns {string}
 */
export function gitBlobSha1(text) {
  return createHash("sha1")
    .update("blob ")
    .update(String(Buffer.byteLength(text, "utf8")))
    .update("\0")
    .update(text)
    .digest("hex");
}

/**
 * Returns a shallow clone of `frag` (top-level `nodes`, `edges`, `diagnostics`, and `source` containers; inner node/edge/diagnostic objects are shared and must be treated as immutable by callers).
 * @param {Fragment} frag
 * @returns {Fragment}
 */
function cloneFragment(frag) {
  return {
    ...frag,
    nodes: [...frag.nodes],
    edges: [...frag.edges],
    diagnostics: [...frag.diagnostics],
    ...(frag.source && { source: { ...frag.source } }),
  };
}

/**
 * Builds an LRU content-addressed per-file parse cache keyed by POSIX path and git blob SHA-1.
 * Passing a non-positive or non-integer `maxEntries` disables storage cleanly (always misses).
 * @param {{ maxEntries?: number }} [options]
 * @returns {ParseCache}
 */
export function createParseCache({ maxEntries = 25000 } = {}) {
  const enabled = Number.isInteger(maxEntries) && maxEntries > 0;
  const effectiveMax = enabled ? maxEntries : 0;
  /** @type {Map<string, Fragment>} */
  const map = new Map();
  let hits = 0;
  let misses = 0;

  /**
   * @param {string} relPath
   * @param {string} digest
   * @returns {string}
   */
  const cacheKey = (relPath, digest) => `${toPosix(relPath)}\0parseFile:${digest}`;

  return {
    parse(relPath, text, sha) {
      if (!enabled) {
        misses++;
        return parseFile(relPath, text);
      }
      const digest = typeof sha === "string" && sha.length > 0 ? sha : gitBlobSha1(text);
      const key = cacheKey(relPath, digest);
      const cached = map.get(key);
      if (cached !== undefined) {
        map.delete(key);
        map.set(key, cached);
        hits++;
        return cloneFragment(cached);
      }
      misses++;
      const parsed = parseFile(relPath, text);
      map.set(key, parsed);
      if (map.size > effectiveMax) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
      }
      return cloneFragment(parsed);
    },

    get(relPath, sha) {
      if (!enabled || typeof sha !== "string" || sha.length === 0) return null;
      const key = cacheKey(relPath, sha);
      const cached = map.get(key);
      if (cached === undefined) return null;
      map.delete(key);
      map.set(key, cached);
      hits++;
      return cloneFragment(cached);
    },

    clear() {
      map.clear();
      hits = 0;
      misses = 0;
    },

    stats() {
      return {
        hits,
        misses,
        size: map.size,
        maxEntries: effectiveMax,
      };
    },
  };
}
