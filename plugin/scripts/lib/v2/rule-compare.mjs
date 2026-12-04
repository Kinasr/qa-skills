// @ts-check
// "Rule changed", defined once (Technical Plan §4, ADR-0081): Rules are matched by ID between a
// base and a target graph and compared on their canonical statement, elaboration and `depends_on`
// set. The title is excluded (R8). Pure.
import { byCodeUnit, inbound } from "./graph.mjs";
import { canonicalText } from "./parse.mjs";

/** @import { Graph } from "./graph.mjs" */
/** @import { RuleNode } from "./parse.mjs" */

/**
 * @typedef {{ statement: string, elaboration: string, depends_on: string[] }} RuleText
 * @typedef {"added" | "removed" | "modified" | "moved"} ChangeClass
 * @typedef {{
 *   id: string,
 *   class: ChangeClass,
 *   changed_fields: Array<"statement" | "elaboration" | "depends_on">,
 *   feature: { base: string | null, target: string | null },
 *   before: RuleText | null,
 *   after: RuleText | null,
 * }} ChangedRule
 */

/**
 * The Rules that differ between `base` and `target`, sorted by ID. `moved` means the Feature
 * differs and no compared field does; it is reported but never seeds impact.
 * @param {Graph} base
 * @param {Graph} target
 * @returns {ChangedRule[]}
 */
export function compareRules(base, target) {
  const before = rulesOf(base);
  const after = rulesOf(target);
  const ids = [...new Set([...before.keys(), ...after.keys()])].sort(byCodeUnit);
  /** @type {ChangedRule[]} */
  const changed = [];
  for (const id of ids) {
    const b = before.get(id);
    const a = after.get(id);
    const was = b ? textOf(base, b) : null;
    const now = a ? textOf(target, a) : null;
    const feature = { base: b?.feature ?? null, target: a?.feature ?? null };
    if (!was) changed.push({ id, class: "added", changed_fields: [], feature, before: null, after: now });
    else if (!now) changed.push({ id, class: "removed", changed_fields: [], feature, before: was, after: null });
    else {
      /** @type {ChangedRule["changed_fields"]} */
      const fields = [];
      if (was.statement !== now.statement) fields.push("statement");
      if (was.elaboration !== now.elaboration) fields.push("elaboration");
      if (was.depends_on.join("\u0000") !== now.depends_on.join("\u0000")) fields.push("depends_on");
      if (fields.length) changed.push({ id, class: "modified", changed_fields: fields, feature, before: was, after: now });
      else if (feature.base !== feature.target) changed.push({ id, class: "moved", changed_fields: [], feature, before: was, after: now });
    }
  }
  return changed;
}

/**
 * @param {Graph} g
 * @returns {Map<string, RuleNode>}
 */
function rulesOf(g) {
  return new Map(g.nodes.flatMap((n) => (n.kind === "rule" ? [[n.id, n]] : [])));
}

/**
 * A Rule's compared text; `depends_on` is read from its inbound `dependency` edges.
 * @param {Graph} g
 * @param {RuleNode} rule
 * @returns {RuleText}
 */
function textOf(g, rule) {
  return {
    statement: canonicalText(rule.statement),
    elaboration: canonicalText(rule.elaboration),
    depends_on: [...new Set(inbound(g, rule.id, "dependency").map((e) => e.from))].sort(byCodeUnit),
  };
}
