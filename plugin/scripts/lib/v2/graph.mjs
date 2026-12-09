// @ts-check
// The v2 graph (Technical Plan §2, ADR-0078): built from parser fragments, with lookup, typed
// neighbours, the per-seed forward closure over `dependency` edges, the base/target union and
// dependency cycles. Pure. It carries the semantics of v1 affected-rules.mjs (ADR-0043): a
// transitive closure over the union of base and target edges.
import { EDGE_ACTION, SCHEMA_VERSION } from "./schema.mjs";
import { diagnostic } from "./parse.mjs";

/** @import { Diagnostic, Fragment, GraphEdge, GraphNode } from "./parse.mjs" */
/** @import { ImpactAction } from "./schema.mjs" */

/**
 * @typedef {"base" | "target" | "both"} EdgeOrigin
 * @typedef {GraphEdge & { edge_origin?: EdgeOrigin }} Edge
 * @typedef {{ schema_version: number, nodes: GraphNode[], edges: Edge[], diagnostics: Diagnostic[], rule_features: string[], case_features: string[] }} Graph
 * @typedef {{ hop: number, path: string[] }} Reach
 * @typedef {"verifies" | "requires" | "observed_via"} CaseEdgeType
 * @typedef {{
 *   action: ImpactAction,
 *   trigger_rule: string,
 *   via_rule: string,
 *   edge: CaseEdgeType,
 *   hop: number,
 *   path: string[],
 *   edge_origin?: EdgeOrigin,
 *   path_origins?: EdgeOrigin[],
 * }} ImpactedCaseReason
 * @typedef {{
 *   reasonsByCase: Map<string, ImpactedCaseReason[]>,
 *   uncoveredAffectedRules: string[],
 * }} ImpactedCasesResult
 */

/**
 * Code-unit order, never `localeCompare`.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Element-by-element code-unit order; a shorter array that is a prefix sorts first.
 * @param {readonly string[]} a
 * @param {readonly string[]} b
 * @returns {number}
 */
export function compareArrays(a, b) {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const c = byCodeUnit(a[i], b[i]);
    if (c) return c;
  }
  return a.length - b.length;
}

/** @param {Edge} e */
const edgeKey = (e) => `${e.type}\u0000${e.from}\u0000${e.to}`;

/**
 * @param {Edge} a
 * @param {Edge} b
 * @returns {number}
 */
const byEdge = (a, b) => byCodeUnit(a.type, b.type) || byCodeUnit(a.from, b.from) || byCodeUnit(a.to, b.to);

/**
 * @param {Diagnostic} a
 * @param {Diagnostic} b
 * @returns {number}
 */
export const byDiagnostic = (a, b) => byCodeUnit(a.path, b.path) || a.line - b.line || byCodeUnit(a.code, b.code) || compareArrays(a.ids, b.ids);

/**
 * Merges parser fragments into one graph. When two files define the same ID, the node from the
 * first path (then line) in code-unit order is kept, and `id_duplicate` points at it with the other
 * copies in `related`. Every array is sorted, so the same input serializes to the same bytes.
 * @param {readonly Fragment[]} fragments
 * @returns {Graph}
 */
export function buildGraph(fragments) {
  /** @type {Map<string, GraphNode[]>} */
  const byId = new Map();
  for (const node of fragments.flatMap((f) => f.nodes)) push(byId, node.id, node);
  /** @type {Diagnostic[]} */
  const diagnostics = fragments.flatMap((f) => f.diagnostics);
  /** @type {GraphNode[]} */
  const nodes = [];
  for (const [id, copies] of byId) {
    copies.sort((a, b) => byCodeUnit(a.path, b.path) || a.line - b.line);
    nodes.push(copies[0]);
    if (copies.length > 1) {
      diagnostics.push(diagnostic("id_duplicate", copies[0].path, copies[0].line, [id], copies.slice(1).map((c) => `${c.path}:${c.line}`)));
    }
  }
  /** @type {Set<string>} */
  const ruleFeatures = new Set();
  /** @type {Set<string>} */
  const caseFeatures = new Set();
  for (const f of fragments) {
    if (f.source) (f.source.kind === "rule" ? ruleFeatures : caseFeatures).add(f.source.feature);
    for (const n of f.nodes) (n.kind === "rule" ? ruleFeatures : caseFeatures).add(n.feature);
  }
  return {
    schema_version: SCHEMA_VERSION,
    nodes: nodes.sort((a, b) => byCodeUnit(a.id, b.id)),
    edges: dedupeEdges(fragments.flatMap((f) => f.edges)),
    diagnostics: diagnostics.sort(byDiagnostic),
    rule_features: [...ruleFeatures].sort(byCodeUnit),
    case_features: [...caseFeatures].sort(byCodeUnit),
  };
}

/**
 * @param {readonly Edge[]} edges
 * @returns {Edge[]}
 */
function dedupeEdges(edges) {
  return [...new Map(edges.map((e) => [edgeKey(e), e])).values()].sort(byEdge);
}

/**
 * Appends `value` to the list under `key`, creating the list on first use.
 * @template T
 * @param {Map<string, T[]>} map
 * @param {string} key
 * @param {T} value
 */
function push(map, key, value) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/** @type {WeakMap<Graph, { nodes: Map<string, GraphNode>, out: Map<string, Edge[]>, in: Map<string, Edge[]> }>} */
const INDEX = new WeakMap();

/**
 * @param {Graph} g
 * @returns {{ nodes: Map<string, GraphNode>, out: Map<string, Edge[]>, in: Map<string, Edge[]> }}
 */
function indexOf(g) {
  let index = INDEX.get(g);
  if (!index) {
    index = { nodes: new Map(g.nodes.map((n) => [n.id, n])), out: new Map(), in: new Map() };
    for (const e of g.edges) {
      push(index.out, e.from, e);
      push(index.in, e.to, e);
    }
    INDEX.set(g, index);
  }
  return index;
}

/**
 * @param {Graph} g
 * @param {string} id
 * @returns {GraphNode | null}
 */
export function lookup(g, id) {
  return indexOf(g).nodes.get(id) ?? null;
}

/**
 * Edges pointing at `id`, optionally of one type.
 * @param {Graph} g
 * @param {string} id
 * @param {Edge["type"]} [type]
 * @returns {Edge[]}
 */
export function inbound(g, id, type) {
  return (indexOf(g).in.get(id) ?? []).filter((e) => !type || e.type === type);
}

/**
 * Edges leaving `id`, optionally of one type.
 * @param {Graph} g
 * @param {string} id
 * @param {Edge["type"]} [type]
 * @returns {Edge[]}
 */
export function outbound(g, id, type) {
  return (indexOf(g).out.get(id) ?? []).filter((e) => !type || e.type === type);
}

/**
 * The Rules each seed reaches over `dependency` edges: one breadth-first search per seed, with a
 * visited set. Each (seed, reached Rule) pair keeps its shortest hop and one shortest path; among
 * equal hops the path that sorts first element by element wins. A seed reaches itself at hop 0.
 * @param {Graph} g
 * @param {readonly string[]} seeds
 * @returns {Map<string, Map<string, Reach>>}
 */
export function forwardClosure(g, seeds) {
  /** @type {Map<string, Map<string, Reach>>} */
  const reached = new Map();
  for (const seed of [...new Set(seeds)].sort(byCodeUnit)) {
    /** @type {Map<string, Reach>} */
    const visited = new Map([[seed, { hop: 0, path: [seed] }]]);
    /** @type {string[][]} */
    let frontier = [[seed]];
    while (frontier.length) {
      /** @type {string[][]} */
      const next = [];
      for (const path of frontier.sort(compareArrays)) {
        const successors = outbound(g, path[path.length - 1], "dependency").map((e) => e.to).sort(byCodeUnit);
        for (const to of successors) {
          if (visited.has(to)) continue;
          const reach = { hop: path.length, path: [...path, to] };
          visited.set(to, reach);
          next.push(reach.path);
        }
      }
      frontier = next;
    }
    for (const [rule, reach] of visited) {
      if (!reached.has(rule)) reached.set(rule, new Map());
      /** @type {Map<string, Reach>} */ (reached.get(rule)).set(seed, reach);
    }
  }
  return new Map([...reached].sort(([a], [b]) => byCodeUnit(a, b)));
}

/**
 * The union of a base and a target graph. Nodes come from both sides, the target's copy winning;
 * each edge records whether it is in the base, the target or both, so a deleted edge still links
 * its old endpoints.
 * @param {Graph} base
 * @param {Graph} target
 * @returns {Graph}
 */
export function union(base, target) {
  const nodes = new Map(base.nodes.map((n) => [n.id, n]));
  for (const n of target.nodes) nodes.set(n.id, n);
  /** @type {Map<string, Edge>} */
  const edges = new Map();
  for (const e of base.edges) edges.set(edgeKey(e), { type: e.type, from: e.from, to: e.to, edge_origin: "base" });
  for (const e of target.edges) {
    const key = edgeKey(e);
    edges.set(key, { type: e.type, from: e.from, to: e.to, edge_origin: edges.has(key) ? "both" : "target" });
  }
  return {
    schema_version: SCHEMA_VERSION,
    nodes: [...nodes.values()].sort((a, b) => byCodeUnit(a.id, b.id)),
    edges: [...edges.values()].sort(byEdge),
    diagnostics: [],
    rule_features: mergeSorted(base.rule_features, target.rule_features),
    case_features: mergeSorted(base.case_features, target.case_features),
  };
}

/**
 * Sorted union of two optional string lists (hand-built graphs may omit them).
 * @param {readonly string[] | undefined} a
 * @param {readonly string[] | undefined} b
 * @returns {string[]}
 */
function mergeSorted(a, b) {
  return [...new Set([...(a ?? []), ...(b ?? [])])].sort(byCodeUnit);
}

/**
 * Dependency cycles: Tarjan's strongly connected components over `dependency` edges that have
 * more than one member, or one member that depends on itself. Members and lists are sorted.
 * @param {Graph} g
 * @returns {string[][]}
 */
export function findCycles(g) {
  const ids = [...new Set(g.edges.filter((e) => e.type === "dependency").flatMap((e) => [e.from, e.to]))].sort(byCodeUnit);
  /** @type {Map<string, number>} */
  const order = new Map();
  /** @type {Map<string, number>} */
  const low = new Map();
  /** @type {string[]} */
  const stack = [];
  const onStack = new Set();
  /** @type {string[][]} */
  const cycles = [];
  let counter = 0;
  /** @param {string} v */
  const visit = (v) => {
    order.set(v, counter);
    low.set(v, counter++);
    stack.push(v);
    onStack.add(v);
    for (const { to } of outbound(g, v, "dependency")) {
      if (!order.has(to)) {
        visit(to);
        low.set(v, Math.min(/** @type {number} */ (low.get(v)), /** @type {number} */ (low.get(to))));
      } else if (onStack.has(to)) {
        low.set(v, Math.min(/** @type {number} */ (low.get(v)), /** @type {number} */ (order.get(to))));
      }
    }
    if (low.get(v) === order.get(v)) {
      /** @type {string[]} */
      const members = [];
      let w;
      do {
        w = /** @type {string} */ (stack.pop());
        onStack.delete(w);
        members.push(w);
      } while (w !== v);
      const selfLoop = members.length === 1 && outbound(g, v, "dependency").some((e) => e.to === v);
      if (members.length > 1 || selfLoop) cycles.push(members.sort(byCodeUnit));
    }
  };
  for (const id of ids) if (!order.has(id)) visit(id);
  return cycles.sort(compareArrays);
}

/**
 * The `edge_origin` of each `dependency` edge along `path` in `analysisGraph`.
 * @param {Graph} analysisGraph
 * @param {readonly string[]} path
 * @returns {EdgeOrigin[]}
 */
function pathOrigins(analysisGraph, path) {
  return path.slice(1).map((to, i) => {
    const edge = outbound(analysisGraph, path[i], "dependency").find((e) => e.to === to);
    return /** @type {EdgeOrigin} */ (edge?.edge_origin);
  });
}

/**
 * Collects raw case reach reasons from `closure` over `analysisGraph` for cases present in
 * `targetGraph`, plus sorted Rule IDs in `closure` that have no inbound `verifies` edge in
 * `targetGraph`.
 * @param {Graph} analysisGraph
 * @param {Graph} targetGraph
 * @param {Map<string, Map<string, Reach>>} closure
 * @returns {ImpactedCasesResult}
 */
export function collectImpactedCases(analysisGraph, targetGraph, closure) {
  /** @type {Map<string, ImpactedCaseReason[]>} */
  const reasonsByCase = new Map();
  for (const [rule, bySeed] of closure) {
    const caseEdges = inbound(analysisGraph, rule).filter((e) => e.type !== "dependency");
    for (const [seed, reach] of bySeed) {
      for (const e of caseEdges) {
        if (lookup(targetGraph, e.from)?.kind !== "case") continue;
        const edge = /** @type {CaseEdgeType} */ (e.type);
        /** @type {ImpactedCaseReason} */
        const reason = {
          action: EDGE_ACTION[edge],
          trigger_rule: seed,
          via_rule: rule,
          edge,
          hop: reach.hop,
          path: reach.path,
          ...(e.edge_origin !== undefined ? {
            edge_origin: e.edge_origin,
            path_origins: pathOrigins(analysisGraph, reach.path),
          } : {}),
        };
        push(reasonsByCase, e.from, reason);
      }
    }
  }

  const uncoveredAffectedRules = [...closure.keys()]
    .filter((id) => lookup(targetGraph, id)?.kind === "rule" && !inbound(targetGraph, id, "verifies").length)
    .sort(byCodeUnit);

  return { reasonsByCase, uncoveredAffectedRules };
}

/**
 * Collects `seedRuleIds` (hop 0) and all transitive upstream prerequisite Rule IDs reachable by
 * walking inbound `dependency` edges (`prerequisite -> dependent`).
 * @param {Graph} graph
 * @param {readonly string[] | ReadonlySet<string>} seedRuleIds
 * @returns {Set<string>}
 */
export function collectUpstreamRuleAncestors(graph, seedRuleIds) {
  /** @type {Set<string>} */
  const visited = new Set();
  /** @type {string[]} */
  const queue = [];
  for (const seed of seedRuleIds) {
    if (!visited.has(seed)) {
      visited.add(seed);
      queue.push(seed);
    }
  }
  for (let i = 0; i < queue.length; i++) {
    const cur = queue[i];
    for (const edge of inbound(graph, cur, "dependency")) {
      if (!visited.has(edge.from)) {
        visited.add(edge.from);
        queue.push(edge.from);
      }
    }
  }
  return visited;
}
