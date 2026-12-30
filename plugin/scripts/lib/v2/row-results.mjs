// @ts-check
// What the results of a "Repeat for" table's rows mean (schema_version 11): the status a set of rows
// gives its entry, the Rules a result holds back, what a proof still owes, and the line that reports
// it. A row is matched to its table by exact name, and only on a project that repeats cases. Pure.
import { byCodeUnit, lookup, outbound } from "./graph.mjs";
import { repeatTable, rowRules } from "./repeat-table.mjs";
import { FIELD_MIN_VERSIONS } from "./schema.mjs";

/** @import { Graph } from "./graph.mjs" */
/** @import { CaseNode, GraphNode } from "./parse.mjs" */
/** @import { RepeatSection } from "./repeat-table.mjs" */

/**
 * The table a Test Case repeats for, or `null` when it has one result, and the Rules it verifies.
 * @typedef {{ table: RepeatSection | null, verifies: string[] }} CaseRows
 */

/**
 * One result as records and proofs hold it: an entry's status, and its rows when it has them.
 * @typedef {{ status: string, rows?: readonly { name: string, status: string }[], rows_not_reported?: boolean }} RowedResult
 */

// Worst first: the status of an entry is the worst one among its rows.
/** @type {readonly ResultStatus[]} */
const WORST_FIRST = ["failed", "blocked", "flaky", "incomplete", "skipped", "passed"];

/**
 * A status a row or an entry can have.
 * @typedef {"failed" | "blocked" | "flaky" | "incomplete" | "skipped" | "passed"} ResultStatus
 */

/**
 * The worst of `statuses`, `passed` for none: an entry has passed only when every row passed.
 * @param {readonly string[]} statuses
 * @returns {ResultStatus}
 */
export function worstStatus(statuses) {
  return WORST_FIRST.find((status) => statuses.includes(status)) ?? "passed";
}

/**
 * The table and `verifies` Rules of one Test Case in `graph`, on a project at `version`.
 * @param {Graph} graph
 * @param {string} caseId
 * @param {number} version
 * @returns {CaseRows}
 */
export function caseRows(graph, caseId, version) {
  const node = lookup(graph, caseId);
  if (node?.kind !== "case") return { table: null, verifies: [] };
  return {
    table: repeatTable(/** @type {CaseNode} */ (node), version),
    verifies: outbound(graph, caseId, "verifies").map((edge) => edge.to).sort(byCodeUnit),
  };
}

/**
 * The row names each Automation key's test covers: those of every table of the Cases that link it.
 * @param {readonly GraphNode[]} nodes
 * @param {number} version
 * @returns {Map<string, string[]>}
 */
export function rowNamesByKey(nodes, version) {
  /** @type {Map<string, string[]>} */
  const byKey = new Map();
  for (const node of nodes) {
    if (node.kind !== "case") continue;
    const names = repeatTable(node, version)?.rows.map((row) => row.name) ?? [];
    for (const key of names.length > 0 ? node.automates : []) byKey.set(key, [...new Set([...(byKey.get(key) ?? []), ...names])]);
  }
  return byKey;
}

/**
 * The Rules of a case that one row checks. A row the table no longer holds counts for all of them.
 * @param {CaseRows} of
 * @param {string} name
 * @returns {string[]}
 */
function rulesOf({ table, verifies }, name) {
  const row = table?.rows.find((r) => r.name === name);
  return row ? rowRules(row, verifies) : [...verifies];
}

/**
 * The Rules a result holds a release for: those of its failed and blocked rows. A failed or blocked
 * result worse than its rows went wrong outside them, and holds every Rule the case verifies.
 * @param {RowedResult | undefined} result
 * @param {CaseRows} of
 * @param {{ owesRows?: boolean }} [options] `owesRows` for a test's result: once it names a row, a
 *   table row it leaves out is blocked.
 * @returns {Set<string>}
 */
export function heldRules(result, of, { owesRows = false } = {}) {
  if (!result) return new Set();
  const failing = (/** @type {string} */ status) => status === "failed" || status === "blocked";
  const rows = result.rows ?? [];
  const own = worstStatus(rows.map((row) => row.status));
  if (failing(result.status) && worstStatus([own, result.status]) !== own) return new Set(of.verifies);
  const held = rowShortfalls(result, owesRows ? of.table : null).filter(({ status }) => status === null || failing(status));
  return new Set(held.flatMap(({ name }) => rulesOf(of, name)));
}

/**
 * What keeps the rows of a result from being proof: a row that did not pass, and a table row with
 * no result, which is never a pass.
 * @param {RowedResult} result
 * @param {RepeatSection | null} table
 * @returns {Array<{ name: string, status: string | null }>} `status` is `null` for a missing row.
 */
export function rowShortfalls(result, table) {
  const rows = result.rows ?? [];
  const given = new Set(rows.map((row) => row.name));
  return [
    ...rows.filter((row) => row.status !== "passed").map(({ name, status }) => ({ name, status })),
    ...(table && rows.length > 0 ? table.rows.filter((row) => !given.has(row.name)).map(({ name }) => ({ name, status: null })) : []),
  ];
}

/**
 * One result in words: "2 of 3 rows passed" with the other rows and their Rules, "rows not
 * reported", or the Rules a failed case without rows verifies. `null` when its status says it all.
 * @param {RowedResult} result
 * @param {CaseRows} of
 * @returns {string | null}
 */
export function describeResult(result, of) {
  const rows = result.rows ?? [];
  if (rows.length > 0) {
    const passed = rows.filter((row) => row.status === "passed").length;
    const named = WORST_FIRST.filter((status) => status !== "passed").flatMap((status) => {
      const at = rows.filter((row) => row.status === status).map((row) => `${row.name} (${rulesOf(of, row.name).join(", ")})`);
      return at.length > 0 ? [`${status}: ${at.join(", ")}`] : [];
    });
    return [`${passed} of ${rows.length} rows passed`, ...named].join("; ");
  }
  if (result.rows_not_reported) return `${result.status}, rows not reported`;
  return result.status === "failed" && of.verifies.length > 1 ? `failed (${of.verifies.join(", ")})` : null;
}

/**
 * Every Test Case that links the Automation `key`, in ID order.
 * @param {Graph} graph
 * @param {string} key
 * @returns {string[]}
 */
function casesLinking(graph, key) {
  return graph.nodes.flatMap((node) => (node.kind === "case" && node.automates.includes(key) ? [node.id] : [])).sort(byCodeUnit);
}

/**
 * The report lines of one run's results, one for each case that has something beyond its status to
 * say. A linked test's result is told for each case it covers, by that case's rows. Empty below
 * schema_version 11.
 * @param {Graph} graph
 * @param {number} version
 * @param {{ cases?: readonly (RowedResult & { id: string })[], automations?: readonly (RowedResult & { key: string })[] }} results
 * @returns {string[]}
 */
export function resultLines(graph, version, { cases = [], automations = [] }) {
  if (version < FIELD_MIN_VERSIONS.row_results) return [];
  const lines = cases.flatMap((entry) => {
    const text = describeResult(entry, caseRows(graph, entry.id, version));
    return text ? [`${entry.id}: ${text}`] : [];
  });
  for (const entry of automations) {
    for (const id of casesLinking(graph, entry.key)) {
      const of = caseRows(graph, id, version);
      const own = (entry.rows ?? []).filter((row) => of.table?.rows.some((r) => r.name === row.name));
      const result = of.table
        ? { ...entry, ...(own.length > 0 && { rows: own }) }
        : { status: entry.status };
      const text = describeResult(result, of);
      if (text) lines.push(`${id} (@${entry.key}): ${text}`);
    }
  }
  return lines;
}

/**
 * The rows a proof names that no table holds: a renamed or removed row, which counts for nothing.
 * @param {Graph} graph
 * @param {number} version
 * @param {{ cases: readonly (RowedResult & { id: string })[], automations: readonly (RowedResult & { key: string })[] }} proof
 * @returns {Array<{ subject: string, names: string[] }>}
 */
export function unknownProofRows(graph, version, proof) {
  /** @param {RowedResult} result @param {readonly string[]} caseIds @param {string} subject */
  const unknown = (result, caseIds, subject) => {
    const tables = caseIds.flatMap((id) => caseRows(graph, id, version).table ?? []);
    const names = (result.rows ?? []).map((row) => row.name).filter((name) => !tables.some((t) => t.rows.some((r) => r.name === name)));
    return tables.length > 0 && names.length > 0 ? [{ subject, names }] : [];
  };
  return [
    ...proof.cases.flatMap((entry) => unknown(entry, [entry.id], entry.id)),
    ...proof.automations.flatMap((entry) => unknown(entry, casesLinking(graph, entry.key), `@${entry.key}`)),
  ];
}
