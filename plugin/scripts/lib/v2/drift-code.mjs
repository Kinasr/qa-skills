// @ts-check
// Which Rules and cases past audits connect to changed application code (ADR-0087). Pure. An audit
// lists the files and the Rules a task touched, not which file belongs to which Rule, so a match
// says "possibly affected" and nothing stronger.
import { byCodeUnit, inbound, lookup } from "./graph.mjs";
import { partitionAuditCodeTouched } from "./plan-engine.mjs";

/** @import { AuditDoc } from "./audit-parse.mjs" */
/** @import { Graph } from "./graph.mjs" */

/**
 * One Rule audits connect to the changed files. `files` are `<slug>:<path>`; `tasks` are the audits
 * behind them; `cases` leaves out any case a changed Rule already reaches.
 * @typedef {{ rule: string, title: string, cases: string[], files: string[], tasks: string[] }} PossiblyAffectedRule
 */

/**
 * The best-supported Rules first, cut to `MAX_POSSIBLE_RULES`; `total` counts them all.
 * `matched_files` of the `changed_files` are listed in an audit.
 * @typedef {{ total: number, changed_files: number, matched_files: number, rules: PossiblyAffectedRule[] }} PossiblyAffected
 */

/** The most Rules a report lists. */
export const MAX_POSSIBLE_RULES = 20;

/**
 * @param {ReadonlySet<string>} set
 * @returns {string[]}
 */
const sorted = (set) => [...set].sort(byCodeUnit);

/**
 * Ranks the Rules that `audits` touched together with `changed` files: most changed files first,
 * then by ID. It takes only Rules still in `graph` and the cases linked to them directly; it never
 * follows a dependency, because the match is already loose.
 * @param {{
 *   audits: readonly AuditDoc[],
 *   changed: ReadonlyMap<string, readonly string[]>,
 *   knownSlugs: ReadonlySet<string>,
 *   sameRepo: string | null,
 *   graph: Graph,
 *   reached: ReadonlySet<string>,
 * }} input `changed` holds each compared source repository's files by slug; `reached` the cases a changed Rule already reaches.
 * @returns {PossiblyAffected}
 */
export function matchAuditedCode({ audits, changed, knownSlugs, sameRepo, graph, reached }) {
  const changedFiles = new Set([...changed].flatMap(([slug, paths]) => paths.map((path) => `${slug}:${path}`)));
  /** @type {Set<string>} */
  const matched = new Set();
  /** @type {Map<string, { files: Set<string>, tasks: Set<string> }>} */
  const byRule = new Map();
  for (const audit of audits) {
    const { bySlug } = partitionAuditCodeTouched(audit.code_touched, knownSlugs, sameRepo);
    const files = [...bySlug].flatMap(([slug, entries]) => entries.map((e) => `${slug}:${e.barePath}`)).filter((file) => changedFiles.has(file));
    if (files.length === 0) continue;
    for (const file of files) matched.add(file);
    for (const rule of audit.rules_touched) {
      if (lookup(graph, rule)?.kind !== "rule") continue;
      const support = byRule.get(rule) ?? { files: new Set(), tasks: new Set() };
      for (const file of files) support.files.add(file);
      support.tasks.add(audit.task_id);
      byRule.set(rule, support);
    }
  }
  const ranked = [...byRule].sort(([a, x], [b, y]) => y.files.size - x.files.size || byCodeUnit(a, b));
  return {
    total: ranked.length,
    changed_files: changedFiles.size,
    matched_files: matched.size,
    rules: ranked.slice(0, MAX_POSSIBLE_RULES).map(([rule, { files, tasks }]) => ({
      rule,
      title: lookup(graph, rule)?.title ?? "",
      cases: sorted(new Set(inbound(graph, rule).map((e) => e.from).filter((id) => lookup(graph, id)?.kind === "case" && !reached.has(id)))),
      files: sorted(files),
      tasks: sorted(tasks),
    })),
  };
}
