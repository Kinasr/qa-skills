// @ts-check
// Exact-token search over the graph (Technical Plan §3, ADR-0080). Text is NFC-normalized,
// lower-cased and split on every character that is not a Unicode letter or digit. A node matches
// when every query token is one of its tokens. No ranking, stemming or fuzziness: results come in
// `kind,id` order (Rules first), and the output says so. Pure.
import { byCodeUnit } from "./graph.mjs";

/** @import { Graph } from "./graph.mjs" */
/** @import { GraphNode } from "./parse.mjs" */

/** @typedef {{ id: string, kind: "rule" | "case", feature: string, path: string, matched_fields: string[] }} SearchResult */

/** The order results are listed in; printed so prompts do not assume relevance ranking. */
export const ORDERING = "kind,id";

/**
 * @param {string} text
 * @returns {string[]}
 */
export function tokenize(text) {
  return text.normalize("NFC").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

/**
 * The fields a node is searched in, in the order `matched_fields` lists them.
 * @param {GraphNode} node
 * @returns {Array<[string, string]>}
 */
function fieldsOf(node) {
  const common = /** @type {Array<[string, string]>} */ ([["id", node.id], ["title", node.title]]);
  return node.kind === "rule" ? [...common, ["statement", node.statement], ["elaboration", node.elaboration]] : common;
}

/**
 * The nodes that hold every token of `query`. A query with no tokens matches nothing.
 * @param {Graph} g
 * @param {string} query
 * @returns {SearchResult[]}
 */
export function search(g, query) {
  const wanted = [...new Set(tokenize(query))];
  if (!wanted.length) return [];
  /** @type {SearchResult[]} */
  const results = [];
  for (const node of g.nodes) {
    const fields = fieldsOf(node).map(([name, text]) => /** @type {[string, Set<string>]} */ ([name, new Set(tokenize(text))]));
    if (!wanted.every((token) => fields.some(([, tokens]) => tokens.has(token)))) continue;
    const matched = fields.filter(([, tokens]) => wanted.some((token) => tokens.has(token))).map(([name]) => name);
    results.push({ id: node.id, kind: node.kind, feature: node.feature, path: node.path, matched_fields: matched });
  }
  return results.sort((a, b) => byCodeUnit(a.kind === "rule" ? "0" : "1", b.kind === "rule" ? "0" : "1") || byCodeUnit(a.id, b.id));
}
