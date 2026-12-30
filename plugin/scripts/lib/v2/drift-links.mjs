// @ts-check
// Which Rule links differ between the merge base and the checked-out `.qa/`, and which Rules were
// retitled (ADR-0087). Pure. It is information for the reader: nothing here is a finding.
import { byCodeUnit, lookup } from "./graph.mjs";

/** @import { Graph } from "./graph.mjs" */
/** @import { GraphNode } from "./parse.mjs" */

/** @typedef {"verifies" | "requires" | "observed_via" | "depends_on"} LinkKind */

/**
 * One link gone or new. `rule` and `title` are the Rule at its far end: a removed link's title comes
 * from the merge base, an added one's from the checked-out graph.
 * @typedef {{ link: LinkKind, change: "removed" | "added", rule: string, title: string }} ChangedLink
 */

/**
 * The changed links of one case or Rule. `added` and `deleted` say the case or Rule itself is new or
 * gone.
 * @typedef {{ title: string, status: "added" | "deleted" | "changed", links: ChangedLink[] }} LinkOwner
 */

/**
 * `renamed` Rules kept their ID and changed their title; `rules` are those whose `depends_on`
 * links changed.
 * @typedef {{
 *   renamed: Array<{ rule: string, before: string, after: string }>,
 *   cases: Array<{ case: string } & LinkOwner>,
 *   rules: Array<{ rule: string } & LinkOwner>,
 * }} DriftChangedLinks
 */

/** @type {readonly LinkKind[]} */
const KINDS = ["verifies", "requires", "observed_via", "depends_on"];

/**
 * The Rule links each case and Rule declares, by its ID, as `kind rule` keys. A `dependency` edge
 * runs from the Rule named to the Rule that holds `depends_on`.
 * @param {Graph} g
 * @returns {Map<string, Set<string>>}
 */
function linksByOwner(g) {
  /** @type {Map<string, Set<string>>} */
  const owners = new Map();
  for (const { type, from, to } of g.edges) {
    const [owner, kind, rule] = type === "dependency" ? [to, "depends_on", from] : [from, type, to];
    const held = owners.get(owner) ?? new Set();
    held.add(`${kind} ${rule}`);
    owners.set(owner, held);
  }
  return owners;
}

/**
 * The links in `held` that `other` lacks, titled from `graph`, the graph `held` came from.
 * @param {ChangedLink["change"]} change
 * @param {ReadonlySet<string> | undefined} held
 * @param {ReadonlySet<string> | undefined} other
 * @param {Graph} graph
 * @returns {ChangedLink[]}
 */
function onlyIn(change, held, other, graph) {
  return [...held ?? []].filter((key) => !other?.has(key)).map((key) => {
    const [link, rule] = /** @type {[LinkKind, string]} */ (key.split(" "));
    return { link, change, rule, title: lookup(graph, rule)?.title ?? "" };
  });
}

/**
 * The cases or Rules whose links differ, sorted by ID. Links are compared as sets, so reordering a
 * list changes nothing.
 * @param {GraphNode["kind"]} kind
 * @param {Graph} base
 * @param {Graph} target
 * @returns {Array<{ id: string } & LinkOwner>}
 */
function changedOwners(kind, base, target) {
  const [before, after] = [linksByOwner(base), linksByOwner(target)];
  const ids = new Set([...base.nodes, ...target.nodes].filter((n) => n.kind === kind).map((n) => n.id));
  return [...ids].sort(byCodeUnit).flatMap((id) => {
    const [was, now] = [lookup(base, id), lookup(target, id)];
    const links = [...onlyIn("removed", before.get(id), after.get(id), base), ...onlyIn("added", after.get(id), before.get(id), target)]
      .sort((a, b) => KINDS.indexOf(a.link) - KINDS.indexOf(b.link) || Number(a.change === "added") - Number(b.change === "added") || byCodeUnit(a.rule, b.rule));
    if (links.length === 0) return [];
    /** @type {LinkOwner["status"]} */
    const status = !was ? "added" : !now ? "deleted" : "changed";
    return [{ id, title: (now ?? was)?.title ?? "", status, links }];
  });
}

/**
 * What changed in the Rule links between two complete graphs.
 * @param {Graph} base
 * @param {Graph} target
 * @returns {DriftChangedLinks}
 */
export function compareLinks(base, target) {
  return {
    renamed: target.nodes.flatMap((n) => {
      const was = n.kind === "rule" ? lookup(base, n.id) : null;
      return was && was.title !== n.title ? [{ rule: n.id, before: was.title, after: n.title }] : [];
    }),
    cases: changedOwners("case", base, target).map(({ id, ...owner }) => ({ case: id, ...owner })),
    rules: changedOwners("rule", base, target).map(({ id, ...owner }) => ({ rule: id, ...owner })),
  };
}
