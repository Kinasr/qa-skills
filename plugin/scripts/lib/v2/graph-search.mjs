// @ts-check
// Exact-token search over the graph ranked with two-pass BM25F (Technical Plan §3, ADR-0080). Text
// is NFC-normalized, lower-cased and split on every character that is not a Unicode letter or digit.
// A node matches when every query token is one of its tokens (no stemming or fuzziness). Results
// come in `bm25,kind,id` order: BM25F score descending, then Rules first, then code-unit ID. A match
// in a Test Case's text has the lowest weight: its BM25 score only orders cases whose score over the
// other fields is equal, so it never outranks the same match in one of them. Pure.
import { byCodeUnit } from "./graph.mjs";

/** @import { Graph } from "./graph.mjs" */
/** @import { GraphNode } from "./parse.mjs" */

/** @typedef {{ id: string, kind: "rule" | "case", feature: string, path: string, matched_fields: string[] }} SearchResult */
/** @typedef {"id" | "title" | "statement" | "elaboration" | "text"} SearchField */
/**
 * @typedef {{
 *   node: GraphNode,
 *   matched_fields: string[],
 *   fieldLengths: Partial<Record<SearchField, number>>,
 *   fieldTfs: Map<SearchField, Map<string, number>>,
 * }} SearchCandidate
 */

/**
 * The order results are listed in: BM25F score descending, then `kind` (`rule` first), then `id` in code-unit order.
 * @type {string}
 */
export const ORDERING = "bm25,kind,id";

const BM25_K1 = 1.2;
const BM25_B = 0.75;

/** @typedef {Partial<Record<SearchField, number>>} FieldWeights */

/** @type {FieldWeights} */
const FIELD_WEIGHTS = {
  id: 8.0,
  title: 4.0,
  statement: 2.0,
  elaboration: 1.0,
};

// Scored apart from the fields above. A small weight in the same sum would not be enough: length
// normalization can push a match in a long title or elaboration below any fixed weight.
/** @type {FieldWeights} */
const TEXT_WEIGHTS = { text: 1.0 };

/** @type {readonly SearchField[]} */
const SEARCH_FIELDS = ["id", "title", "statement", "elaboration", "text"];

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
 * @returns {Array<[SearchField, string]>}
 */
function fieldsOf(node) {
  /** @type {Array<[SearchField, string]>} */
  const common = [["id", node.id], ["title", node.title]];
  return node.kind === "rule" ? [...common, ["statement", node.statement], ["elaboration", node.elaboration]] : [...common, ["text", node.text]];
}

/**
 * Computes the BM25F score of a matched candidate over the fields in `weights`, rounded to 12
 * significant digits: equal matches tie, and a very small score never rounds down to 0.
 * @param {SearchCandidate} candidate
 * @param {readonly string[]} wanted
 * @param {Record<SearchField, number>} avgdl
 * @param {ReadonlyMap<string, number>} idf
 * @param {FieldWeights} weights
 * @returns {number}
 */
function scoreCandidate(candidate, wanted, avgdl, idf, weights) {
  let score = 0;
  for (const tok of wanted) {
    let tfNorm = 0;
    for (const [field, tfMap] of candidate.fieldTfs) {
      const weight = weights[field];
      const tf = tfMap.get(tok) ?? 0;
      if (weight === undefined || tf === 0) continue;
      const len = candidate.fieldLengths[field] ?? 0;
      const denom = (1 - BM25_B) + BM25_B * (len / avgdl[field]);
      tfNorm += (weight * tf) / denom;
    }
    if (tfNorm > 0) {
      score += (idf.get(tok) ?? 0) * ((BM25_K1 + 1) * tfNorm) / (BM25_K1 + tfNorm);
    }
  }
  return Number(score.toPrecision(12));
}

/**
 * The nodes that hold every token of `query`, ranked by two-pass BM25F (`bm25,kind,id` order).
 * A query with no tokens matches nothing.
 * @param {Graph} g
 * @param {string} query
 * @returns {SearchResult[]}
 */
export function search(g, query) {
  const wanted = [...new Set(tokenize(query))];
  if (!wanted.length) return [];
  const wantedSet = new Set(wanted);

  /** @type {Record<SearchField, number>} */
  const fieldLenSum = { id: 0, title: 0, statement: 0, elaboration: 0, text: 0 };
  /** @type {Record<SearchField, number>} */
  const fieldNodeCount = { id: 0, title: 0, statement: 0, elaboration: 0, text: 0 };
  /** @type {Map<string, number>} */
  const df = new Map();
  /** @type {SearchCandidate[]} */
  const candidates = [];

  for (const node of g.nodes) {
    /** @type {Set<string>} */
    const nodeMatchedTokens = new Set();
    /** @type {string[]} */
    const matchedFields = [];
    /** @type {Partial<Record<SearchField, number>>} */
    const fieldLengths = {};
    /** @type {Map<SearchField, Map<string, number>> | null} */
    let fieldTfs = null;

    for (const [name, text] of fieldsOf(node)) {
      const tokens = tokenize(text);
      fieldLenSum[name] += tokens.length;
      fieldNodeCount[name] += 1;
      fieldLengths[name] = tokens.length;

      /** @type {Map<string, number> | null} */
      let tfMap = null;
      for (const tok of tokens) {
        if (!wantedSet.has(tok)) continue;
        if (!tfMap) tfMap = new Map();
        tfMap.set(tok, (tfMap.get(tok) ?? 0) + 1);
        nodeMatchedTokens.add(tok);
      }
      if (tfMap) {
        matchedFields.push(name);
        if (!fieldTfs) fieldTfs = new Map();
        fieldTfs.set(name, tfMap);
      }
    }

    for (const tok of nodeMatchedTokens) {
      df.set(tok, (df.get(tok) ?? 0) + 1);
    }

    if (nodeMatchedTokens.size === wanted.length && fieldTfs) {
      candidates.push({ node, matched_fields: matchedFields, fieldLengths, fieldTfs });
    }
  }

  if (!candidates.length) return [];

  /** @type {Record<SearchField, number>} */
  const avgdl = { id: 1, title: 1, statement: 1, elaboration: 1, text: 1 };
  for (const field of SEARCH_FIELDS) {
    avgdl[field] = (fieldLenSum[field] / fieldNodeCount[field]) || 1;
  }

  const totalNodes = g.nodes.length;
  /** @type {Map<string, number>} */
  const idf = new Map();
  for (const tok of wanted) {
    const docFreq = df.get(tok) ?? 0;
    idf.set(tok, Math.log(1 + (totalNodes - docFreq + 0.5) / (docFreq + 0.5)));
  }

  const scored = candidates.map((candidate) => {
    const score = scoreCandidate(candidate, wanted, avgdl, idf, FIELD_WEIGHTS);
    const textScore = scoreCandidate(candidate, wanted, avgdl, idf, TEXT_WEIGHTS);
    /** @type {SearchResult} */
    const result = {
      id: candidate.node.id,
      kind: candidate.node.kind,
      feature: candidate.node.feature,
      path: candidate.node.path,
      matched_fields: candidate.matched_fields,
    };
    return { score, textScore, result };
  });

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      byCodeUnit(a.result.kind === "rule" ? "0" : "1", b.result.kind === "rule" ? "0" : "1") ||
      b.textScore - a.textScore ||
      byCodeUnit(a.result.id, b.result.id),
  );

  return scored.map((entry) => entry.result);
}
