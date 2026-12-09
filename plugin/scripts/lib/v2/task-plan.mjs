// @ts-check
// Pure single-task execution plan projection (no I/O): evaluates `full` scope once via
// `plan-engine.mjs:resolveImpactTargets` and `graph.mjs`, filters to `--depth` and `--feature`,
// intersects sibling active audits, sorts deterministically by impact tier, and renders Markdown.
import { table } from "../markdown.mjs";
import { IMPACT_TIERS } from "./audit-schema.mjs";
import { byCodeUnit, collectImpactedCases, forwardClosure, lookup } from "./graph.mjs";
import { RULE_ID } from "./keys.mjs";
import {
  INCLUSION_SOURCE_RANK,
  classifyPlanCase,
  collectCaseNeighborhood,
  comparePlanTestHints,
  findBlockingAuditRegressions,
  formatHintText,
  hasModeledFeature,
  recordPlanCandidateHit,
  resolveImpactTargets,
  sortPlanWarnings,
} from "./plan-engine.mjs";
import { countPlanCases } from "./plan-schema.mjs";

/** @import { Graph, Reach } from "./graph.mjs" */
/** @import { CaseNode } from "./parse.mjs" */
/** @import { CasePriority, ImpactAction } from "./schema.mjs" */
/** @import { AuditDoc } from "./audit-parse.mjs" */
/** @import { ImpactTier } from "./audit-schema.mjs" */
/** @import { InclusionSource, PlanCaseRow, PlanCounts, RiskTier } from "./plan-schema.mjs" */
/** @import {
 *   CaseNeighborhood,
 *   PlanCandidateAccumulator,
 *   PlanSynthesisWarning,
 *   PlanTestHint,
 *   UncoveredImpactItem,
 * } from "./plan-engine.mjs" */

/** @typedef {"direct" | "regression" | "full"} TaskPlanDepth */

/** @type {readonly TaskPlanDepth[]} */
export const TASK_PLAN_DEPTHS = Object.freeze(["direct", "regression", "full"]);

/** @type {Readonly<Record<ImpactTier, number>>} */
export const IMPACT_TIER_RANK = Object.freeze({
  direct_change: 0,
  cross_feature_regression: 1,
  sanity_check: 2,
});

/** @type {Readonly<Record<TaskPlanDepth, number>>} */
const DEPTH_RANK = Object.freeze({
  direct: 0,
  regression: 1,
  full: 2,
});

/** @type {Readonly<Record<CasePriority, number>>} */
const STATIC_PRIORITY_RANK = Object.freeze({
  P0: 0,
  P1: 1,
  P2: 2,
  P3: 3,
});

/**
 * Per-impact provenance attached to a `TaskPlanCaseRow` for Tester briefs.
 * @typedef {{
 *   impact_id: string,
 *   tier: ImpactTier,
 *   affects: string[],
 *   summary: string,
 *   via_rules: string[],
 *   actions: string[],
 *   min_hop: number | null,
 * }} ImpactContextEntry
 */

/**
 * Single-task plan case row extending `PlanCaseRow` with `impact_tier` and `impact_context`.
 * @typedef {PlanCaseRow & {
 *   impact_tier: ImpactTier,
 *   impact_ids: string[],
 *   affects: string[],
 *   impact_context: ImpactContextEntry[],
 * }} TaskPlanCaseRow
 */

/**
 * Input to `synthesizeTaskPlan`.
 * @typedef {{
 *   targetGraph: Graph,
 *   audit: AuditDoc,
 *   siblingAudits?: readonly AuditDoc[],
 *   depth?: TaskPlanDepth,
 *   featureFilters?: readonly string[],
 * }} SynthesizeTaskPlanInput
 */

/**
 * Synthesized single-task execution plan projection.
 * @typedef {{
 *   task_id: string,
 *   depth: TaskPlanDepth,
 *   feature_filters: string[],
 *   cases: TaskPlanCaseRow[],
 *   counts: PlanCounts,
 *   uncovered_impacts: UncoveredImpactItem[],
 *   excluded_by_depth: { cases: number, uncovered_impacts: number },
 *   excluded_by_feature_count: number,
 *   test_hints: PlanTestHint[],
 *   warnings: PlanSynthesisWarning[],
 * }} SynthesizedTaskPlan
 */

/**
 * Input to `renderTaskPlanMarkdown`.
 * @typedef {{
 *   plan: SynthesizedTaskPlan,
 *   head_sha?: string | null,
 *   qa_dirty?: boolean | null,
 *   generated_at?: string | null,
 * }} RenderTaskPlanMarkdownInput
 */

/**
 * @typedef {{
 *   minDepth: TaskPlanDepth,
 *   caseId: string,
 *   impactTier: ImpactTier,
 *   riskTier: RiskTier,
 *   hop: number | null,
 *   action: ImpactAction | null,
 *   viaRule: string | null,
 *   inclusionSource: InclusionSource,
 *   impactMeta: {
 *     impactId: string,
 *     number: number,
 *     tier: ImpactTier,
 *     target: string,
 *     summary: string,
 *   } | null,
 * }} RawTaskHit
 */

/**
 * Synthesizes a deterministic single-task execution plan from `audit` (`rules_touched`,
 * `features_touched`, and active `## Impact` items), evaluating `full` scope once and filtering
 * down to `depth` and `featureFilters`. Pure: zero I/O.
 * @param {SynthesizeTaskPlanInput} input
 * @returns {SynthesizedTaskPlan}
 */
export function synthesizeTaskPlan({
  targetGraph,
  audit,
  siblingAudits = [],
  depth = "full",
  featureFilters = [],
}) {
  if (!/** @type {readonly string[]} */ (TASK_PLAN_DEPTHS).includes(depth)) {
    throw new RangeError(`Invalid task plan depth \`${String(depth)}\`; expected one of ${TASK_PLAN_DEPTHS.join(", ")}.`);
  }

  const normalizedFeatureFilters = [...new Set(featureFilters)].sort(byCodeUnit);
  /** @type {Map<string, Map<string, Map<string, Reach>>>} */
  const forwardClosureCache = new Map();
  /** @type {RawTaskHit[]} */
  const rawHits = [];
  /** @type {UncoveredImpactItem[]} */
  const fullUncovered = [];
  /** @type {PlanSynthesisWarning[]} */
  const warnings = [];

  // 1. Legacy `audit.rules_touched` (hop-0 verifies -> direct; requires/observed_via & hop >= 1 -> regression).
  /** @type {Set<string>} */
  const ruleFeaturesTouched = new Set();
  for (const ruleId of [...new Set(audit.rules_touched)].sort(byCodeUnit)) {
    const ruleNode = lookup(targetGraph, ruleId);
    if (ruleNode?.kind !== "rule") {
      fullUncovered.push({
        impact_id: null,
        tier: "direct_change",
        reason: "rule_not_found",
        target: ruleId,
        feature: null,
        summary: `Touched Rule ${ruleId} was not found in the graph.`,
        next_step: `Verify \`${ruleId}\` in \`.qa/features/\` or update \`${audit.task_id}\` via \`/qa-audit\`.`,
      });
      warnings.push({
        code: "unresolved_rule_touched",
        task_id: audit.task_id,
        rule_id: ruleId,
        hint: `Rule \`${ruleId}\` in \`${audit.task_id}\` \`rules_touched\` was not found in the graph.`,
      });
      continue;
    }

    ruleFeaturesTouched.add(ruleNode.feature);
    let closure = forwardClosureCache.get(ruleId);
    if (!closure) {
      closure = forwardClosure(targetGraph, [ruleId]);
      forwardClosureCache.set(ruleId, closure);
    }
    const { reasonsByCase } = collectImpactedCases(targetGraph, targetGraph, closure);
    if (reasonsByCase.size === 0) {
      fullUncovered.push({
        impact_id: null,
        tier: "direct_change",
        reason: "rule_uncovered",
        target: ruleId,
        feature: ruleNode.feature,
        summary: `Touched Rule ${ruleId} has no covering Test Cases.`,
        next_step: `Design covering Test Cases for \`${ruleId}\` via \`/qa-design ${ruleNode.feature}\`.`,
      });
      continue;
    }

    for (const [caseId, reasons] of [...reasonsByCase.entries()].sort(([a], [b]) => byCodeUnit(a, b))) {
      for (const reason of reasons) {
        const isDirect = reason.edge === "verifies" && reason.hop === 0;
        rawHits.push({
          minDepth: isDirect ? "direct" : "regression",
          caseId,
          impactTier: isDirect ? "direct_change" : "cross_feature_regression",
          riskTier: isDirect ? "high" : "medium",
          hop: reason.hop,
          action: reason.action,
          viaRule: reason.via_rule,
          inclusionSource: "impact",
          impactMeta: null,
        });
      }
    }
  }

  // 2. Legacy `audit.features_touched` (unscoped: direct `node.feature` cases at direct/regression/full).
  for (const feature of [...new Set(audit.features_touched)].sort(byCodeUnit)) {
    if (ruleFeaturesTouched.has(feature)) continue;
    if (!hasModeledFeature(targetGraph, feature)) {
      fullUncovered.push({
        impact_id: null,
        tier: "direct_change",
        reason: "feature_not_modeled",
        target: `feature:${feature}`,
        feature,
        summary: `Touched Feature ${feature} is not modeled in .qa/features/.`,
        next_step: `Model \`${feature}\` via \`/qa-deep-dive\` and re-audit.`,
      });
      warnings.push({
        code: "unresolved_feature_touched",
        task_id: audit.task_id,
        feature,
        hint: `Feature \`${feature}\` in \`${audit.task_id}\` \`features_touched\` has no Rules or Cases in target graph.`,
      });
      continue;
    }

    const directCases = targetGraph.nodes
      .filter(/** @returns {n is CaseNode} */ (n) => n.kind === "case" && n.feature === feature)
      .sort((a, b) => byCodeUnit(a.id, b.id));
    if (directCases.length === 0) {
      fullUncovered.push({
        impact_id: null,
        tier: "direct_change",
        reason: "feature_has_no_cases",
        target: `feature:${feature}`,
        feature,
        summary: `Touched Feature ${feature} has no Test Cases.`,
        next_step: `Design Test Cases for \`${feature}\` via \`/qa-design ${feature}\`.`,
      });
      continue;
    }

    for (const tc of directCases) {
      rawHits.push({
        minDepth: "direct",
        caseId: tc.id,
        impactTier: "direct_change",
        riskTier: "medium",
        hop: null,
        action: null,
        viaRule: null,
        inclusionSource: "impact",
        impactMeta: null,
      });
    }
  }

  // 3. Active `## Impact` (`I-xx`) across all 3 tiers via shared kernel `resolveImpactTargets`.
  const impactById = new Map((audit.impacts ?? []).map((item) => [item.id, item]));
  const resolvedImpact = resolveImpactTargets(targetGraph, audit, {
    targetGraph,
    tiers: IMPACT_TIERS,
    directOnly: false,
    forwardClosureCache,
  });
  for (const hit of resolvedImpact.hits) {
    /** @type {TaskPlanDepth} */
    let minDepth;
    if (hit.tier === "sanity_check") {
      minDepth = "full";
    } else if (hit.tier === "cross_feature_regression") {
      minDepth = "regression";
    } else if (hit.triggerRule !== null) {
      minDepth = hit.minHop === 0 && hit.action === "logic_regression" ? "direct" : "regression";
    } else {
      minDepth = "direct";
    }
    const impactItem = impactById.get(hit.impactId);
    rawHits.push({
      minDepth,
      caseId: hit.tcId,
      impactTier: hit.tier,
      riskTier: hit.riskTier,
      hop: hit.minHop,
      action: hit.action,
      viaRule: hit.viaRule,
      inclusionSource: "audit_impact",
      impactMeta: {
        impactId: hit.impactId,
        number: impactItem?.number ?? Number(hit.impactId.slice(2)),
        tier: hit.tier,
        target: hit.target,
        summary: impactItem?.summary ?? "",
      },
    });
  }
  for (const item of resolvedImpact.uncovered) {
    fullUncovered.push(item);
  }

  // 4. Filter `full` evaluation down to requested `--depth` so `excluded_by_depth` is exact.
  /** @type {Set<string>} */
  const fullCaseIds = new Set();
  /** @type {Map<string, PlanCandidateAccumulator>} */
  const depthCandidates = new Map();
  /** @type {Map<string, {
   *   impactTier: ImpactTier,
   *   affects: Set<string>,
   *   contextByImpactId: Map<string, {
   *     impact_id: string,
   *     number: number,
   *     tier: ImpactTier,
   *     affects: Set<string>,
   *     summary: string,
   *     via_rules: Set<string>,
   *     actions: Set<string>,
   *     min_hop: number | null,
   *   }>,
   * }>} */
  const taskMetaByCase = new Map();
  const maxDepthRank = DEPTH_RANK[depth];

  for (const hit of rawHits) {
    if (lookup(targetGraph, hit.caseId)?.kind !== "case") continue;
    fullCaseIds.add(hit.caseId);
    if (DEPTH_RANK[hit.minDepth] > maxDepthRank) continue;

    recordPlanCandidateHit(depthCandidates, {
      caseId: hit.caseId,
      riskTier: hit.riskTier,
      hop: hit.hop,
      action: hit.action,
      taskId: audit.task_id,
      viaRule: hit.viaRule,
      inclusionSource: hit.inclusionSource,
      trackEdgeCollision: false,
    });

    let meta = taskMetaByCase.get(hit.caseId);
    if (!meta) {
      meta = {
        impactTier: hit.impactTier,
        affects: new Set(),
        contextByImpactId: new Map(),
      };
      taskMetaByCase.set(hit.caseId, meta);
    } else if (IMPACT_TIER_RANK[hit.impactTier] < IMPACT_TIER_RANK[meta.impactTier]) {
      meta.impactTier = hit.impactTier;
    }

    if (hit.impactMeta) {
      meta.affects.add(hit.impactMeta.target);
      let ctx = meta.contextByImpactId.get(hit.impactMeta.impactId);
      if (!ctx) {
        ctx = {
          impact_id: hit.impactMeta.impactId,
          number: hit.impactMeta.number,
          tier: hit.impactMeta.tier,
          affects: new Set(),
          summary: hit.impactMeta.summary,
          via_rules: new Set(),
          actions: new Set(),
          min_hop: null,
        };
        meta.contextByImpactId.set(hit.impactMeta.impactId, ctx);
      }
      ctx.affects.add(hit.impactMeta.target);
      if (hit.viaRule !== null) ctx.via_rules.add(hit.viaRule);
      if (hit.action !== null) ctx.actions.add(hit.action);
      if (hit.hop !== null && (ctx.min_hop === null || hit.hop < ctx.min_hop)) {
        ctx.min_hop = hit.hop;
      }
    }
  }

  /** @type {ReadonlySet<ImpactTier>} */
  const activeDepthTiers = new Set(
    depth === "direct"
      ? ["direct_change"]
      : depth === "regression"
        ? ["direct_change", "cross_feature_regression"]
        : IMPACT_TIERS,
  );
  const depthUncovered = fullUncovered.filter((u) => activeDepthTiers.has(u.tier));
  const excludedByDepth = {
    cases: fullCaseIds.size - depthCandidates.size,
    uncovered_impacts: fullUncovered.length - depthUncovered.length,
  };

  for (const item of depthUncovered) {
    if (item.impact_id === null || item.target === null) continue;
    warnings.push({
      code: "unresolved_audit_impact",
      task_id: audit.task_id,
      impact_id: item.impact_id,
      target: item.target,
      ...(item.feature !== null && { feature: item.feature }),
      cause: item.reason,
      hint: `Audit \`${audit.task_id}\` impact \`${item.impact_id}\` (\`${item.target}\`) could not be resolved (${item.reason}). ${item.next_step}`,
    });
  }

  // 5. Build `taskFeatures` / `taskRules` and intersect sibling active audits.
  /** @type {Set<string>} */
  const taskFeatures = new Set(audit.features_touched);
  /** @type {Set<string>} */
  const taskRules = new Set(audit.rules_touched);

  for (const impact of audit.impacts ?? []) {
    if (impact.dismissed) continue;
    for (const target of impact.affects) {
      if (target.startsWith("feature:")) {
        const slug = target.slice("feature:".length);
        if (hasModeledFeature(targetGraph, slug)) taskFeatures.add(slug);
      } else if (RULE_ID.test(target)) {
        if (lookup(targetGraph, target)?.kind === "rule") taskRules.add(target);
      }
    }
  }

  /** @type {Map<string, CaseNeighborhood>} */
  const neighborhoodByCase = new Map();
  for (const caseId of depthCandidates.keys()) {
    const caseNode = lookup(targetGraph, caseId);
    if (caseNode?.kind !== "case") continue;
    taskFeatures.add(caseNode.feature);
    const neighborhood = collectCaseNeighborhood(targetGraph, caseId);
    neighborhoodByCase.set(caseId, neighborhood);
    for (const r of neighborhood.ruleIds) taskRules.add(r);
    for (const f of neighborhood.ruleFeatures) taskFeatures.add(f);
  }

  /** @type {AuditDoc[]} */
  const relevantAudits = [audit];
  for (const sib of siblingAudits) {
    if (sib.task_id === audit.task_id) continue;
    if (siblingIntersectsTask(sib, taskFeatures, taskRules)) {
      relevantAudits.push(sib);
    }
  }
  relevantAudits.sort((a, b) => byCodeUnit(a.task_id, b.task_id));

  // 6. Classify depth-eligible rows and apply `--feature` intersection.
  /** @type {TaskPlanCaseRow[]} */
  const depthRows = [];
  for (const [caseId, entry] of depthCandidates) {
    const caseNode = lookup(targetGraph, caseId);
    if (caseNode?.kind !== "case") continue;
    const neighborhood = neighborhoodByCase.get(caseId) ?? collectCaseNeighborhood(targetGraph, caseId);
    const meta = taskMetaByCase.get(caseId);
    const classified = classifyPlanCase({
      tc: caseNode,
      risk_tier: entry.riskTier,
      collision: false,
      neighborhood,
      audits: relevantAudits,
      proofVerdict: null,
    });

    const impactContext = [...(meta?.contextByImpactId.values() ?? [])]
      .sort(
        (a, b) =>
          IMPACT_TIER_RANK[a.tier] - IMPACT_TIER_RANK[b.tier]
          || a.number - b.number
          || byCodeUnit(a.impact_id, b.impact_id),
      )
      .map((ctx) => ({
        impact_id: ctx.impact_id,
        tier: ctx.tier,
        affects: [...ctx.affects].sort(byCodeUnit),
        summary: ctx.summary,
        via_rules: [...ctx.via_rules].sort(byCodeUnit),
        actions: [...ctx.actions].sort(byCodeUnit),
        min_hop: ctx.min_hop,
      }));

    depthRows.push({
      id: caseNode.id,
      feature: caseNode.feature,
      path: caseNode.path,
      priority: caseNode.priority,
      risk_tier: classified.risk_tier,
      disposition: classified.disposition,
      inclusion_sources: [...entry.inclusionSources].sort(
        (a, b) => INCLUSION_SOURCE_RANK[a] - INCLUSION_SOURCE_RANK[b],
      ),
      actions: [...entry.actions].sort(byCodeUnit),
      min_hop: entry.minHop,
      collision: false,
      collision_reasons: [],
      automates: [...caseNode.automates],
      source_tasks: [...entry.sourceTasks].sort(byCodeUnit),
      proof_rejection_reasons: classified.proof_rejection_reasons,
      impact_tier: meta?.impactTier ?? "direct_change",
      impact_ids: impactContext.map((c) => c.impact_id),
      affects: [...(meta?.affects ?? [])].sort(byCodeUnit),
      impact_context: impactContext,
    });
  }

  /** @type {TaskPlanCaseRow[]} */
  let filteredRows = depthRows;
  /** @type {UncoveredImpactItem[]} */
  let filteredUncovered = depthUncovered;
  let excludedByFeatureCount = 0;

  if (normalizedFeatureFilters.length > 0) {
    const featureSet = new Set(normalizedFeatureFilters);
    filteredRows = depthRows.filter((c) => featureSet.has(c.feature));
    filteredUncovered = depthUncovered.filter((u) => u.feature !== null && featureSet.has(u.feature));
    excludedByFeatureCount = depthUncovered.length - filteredUncovered.length;
  }

  // 7. Collect blocking escalation warnings for returned cases and test hints across relevant audits.
  /** @type {Map<string, { findingIds: Set<string>, unscoped: boolean }>} */
  const auditEscalations = new Map();
  for (const row of filteredRows) {
    const neighborhood = neighborhoodByCase.get(row.id) ?? collectCaseNeighborhood(targetGraph, row.id);
    for (const reg of findBlockingAuditRegressions({ feature: row.feature }, neighborhood, relevantAudits)) {
      let esc = auditEscalations.get(reg.task_id);
      if (!esc) {
        esc = { findingIds: new Set(), unscoped: reg.unscoped };
        auditEscalations.set(reg.task_id, esc);
      }
      esc.findingIds.add(reg.findingId);
    }
  }
  for (const [taskId, esc] of auditEscalations) {
    const findingIds = [...esc.findingIds].sort(byCodeUnit);
    warnings.push({
      code: "audit_regression_escalation",
      task_id: taskId,
      finding_ids: findingIds,
      unscoped: esc.unscoped,
      hint: esc.unscoped
        ? `Unscoped audit \`${taskId}\` escalated task plan case(s) to manual_required (${findingIds.join(", ")}). Scope \`features_touched\`/\`rules_touched\` or resolve the finding(s).`
        : `Audit \`${taskId}\` escalated task plan case(s) to manual_required (${findingIds.join(", ")}).`,
    });
  }

  /** @type {PlanTestHint[]} */
  const testHints = [];
  for (const a of relevantAudits) {
    /** @type {Set<string>} */
    const hintRuleFeatures = new Set();
    for (const r of a.rules_touched) {
      const node = lookup(targetGraph, r);
      if (node?.kind === "rule") hintRuleFeatures.add(node.feature);
    }
    const hintFeatures = [...new Set([...a.features_touched, ...hintRuleFeatures])].sort(byCodeUnit);
    for (const finding of a.findings) {
      if (finding.prefix === "W" && finding.status === "resolved:test-hint") {
        testHints.push({
          task_id: a.task_id,
          finding_id: finding.id,
          features: hintFeatures,
          text: formatHintText(finding.summary, finding.body),
          finding_priority: finding.priority ?? null,
        });
      }
    }
  }
  testHints.sort(comparePlanTestHints);

  // 8. Sort cases deterministically (`impact_tier -> STATIC_PRIORITY -> min_hop ?? Infinity -> byCodeUnit(id)`).
  const cases = [...filteredRows].sort((a, b) => {
    const tierDiff = IMPACT_TIER_RANK[a.impact_tier] - IMPACT_TIER_RANK[b.impact_tier];
    if (tierDiff !== 0) return tierDiff;
    const prioA = a.priority !== null ? (STATIC_PRIORITY_RANK[a.priority] ?? 99) : 99;
    const prioB = b.priority !== null ? (STATIC_PRIORITY_RANK[b.priority] ?? 99) : 99;
    if (prioA !== prioB) return prioA - prioB;
    const hopA = a.min_hop ?? Number.POSITIVE_INFINITY;
    const hopB = b.min_hop ?? Number.POSITIVE_INFINITY;
    if (hopA !== hopB) return hopA - hopB;
    return byCodeUnit(a.id, b.id);
  });

  const sortedUncovered = [...filteredUncovered].sort(
    (a, b) =>
      IMPACT_TIER_RANK[a.tier] - IMPACT_TIER_RANK[b.tier]
      || byCodeUnit(a.impact_id ?? "", b.impact_id ?? "")
      || byCodeUnit(a.reason, b.reason)
      || byCodeUnit(a.target ?? "", b.target ?? ""),
  );

  return {
    task_id: audit.task_id,
    depth,
    feature_filters: normalizedFeatureFilters,
    cases,
    counts: countPlanCases(cases),
    uncovered_impacts: sortedUncovered,
    excluded_by_depth: excludedByDepth,
    excluded_by_feature_count: excludedByFeatureCount,
    test_hints: testHints,
    warnings: sortPlanWarnings(warnings),
  };
}

/** @type {Readonly<Record<ImpactTier, string>>} */
const TIER_HEADINGS = Object.freeze({
  direct_change: "Direct Change",
  cross_feature_regression: "Cross-Feature Regression",
  sanity_check: "Sanity Check",
});

const CASE_TABLE_HEADERS = Object.freeze([
  "Case",
  "Feature",
  "Priority",
  "Risk Tier",
  "Disposition",
  "Actions",
  "Min Hop",
  "Impact IDs",
  "Affects",
  "Automates",
]);

/**
 * Renders a pre-scrubbed `SynthesizedTaskPlan` as deterministic read-only Markdown with provenance
 * banner, summary counts, tier-grouped `markdown.mjs:table()` case tables, and `## Uncovered Impacts`.
 * @param {RenderTaskPlanMarkdownInput} input
 * @returns {string}
 */
export function renderTaskPlanMarkdown({
  plan,
  head_sha = null,
  qa_dirty = null,
  generated_at = null,
}) {
  const dirtyText = qa_dirty === null || qa_dirty === undefined ? "null" : qa_dirty ? "true" : "false";
  const parts = [
    `# Task Execution Plan: ${singleLine(plan.task_id)}`,
    "",
    `- Task ID: ${singleLine(plan.task_id)}`,
    `- Head SHA: ${head_sha !== null && head_sha !== undefined ? singleLine(head_sha) : "null"}`,
    `- Depth: ${plan.depth}`,
    `- Feature Filters: ${plan.feature_filters.length > 0 ? plan.feature_filters.map(singleLine).join(", ") : "all"}`,
    `- QA Working Tree Dirty: ${dirtyText}`,
    `- Generated At: ${generated_at !== null && generated_at !== undefined ? singleLine(generated_at) : "null"}`,
    "",
    "## Summary",
    "",
    `- Total Cases: ${plan.counts.total}`,
    `- Risk Tiers: high=${plan.counts.by_risk_tier.high}, medium=${plan.counts.by_risk_tier.medium}, baseline=${plan.counts.by_risk_tier.baseline}`,
    `- Dispositions: manual_required=${plan.counts.by_disposition.manual_required}, automated_conditional=${plan.counts.by_disposition.automated_conditional}, verified_skip=${plan.counts.by_disposition.verified_skip}`,
    `- Case Priorities: P0=${plan.counts.by_priority.P0}, P1=${plan.counts.by_priority.P1}, P2=${plan.counts.by_priority.P2}, P3=${plan.counts.by_priority.P3}, unclassified=${plan.counts.by_priority.unclassified}`,
    `- Excluded by Depth: cases=${plan.excluded_by_depth.cases}, uncovered_impacts=${plan.excluded_by_depth.uncovered_impacts}`,
    `- Excluded by Feature Filter: ${plan.excluded_by_feature_count}`,
  ];

  for (const tier of IMPACT_TIERS) {
    const tierCases = plan.cases.filter((c) => c.impact_tier === tier);
    const tableRows = tierCases.map((c) => [
      c.id,
      c.feature,
      c.priority ?? "unclassified",
      c.risk_tier,
      c.disposition,
      c.actions,
      c.min_hop,
      c.impact_ids,
      c.affects,
      c.automates,
    ]);
    const renderedTable = table(CASE_TABLE_HEADERS, tableRows, { empty: "none" }) ?? "- None.";
    parts.push("", `## ${TIER_HEADINGS[tier]} (${tierCases.length})`, "", renderedTable);
  }

  parts.push(
    "",
    "## Uncovered Impacts",
    "",
    plan.uncovered_impacts.length > 0
      ? plan.uncovered_impacts
          .map((u) => {
            const idLabel = u.impact_id ?? "legacy";
            const targetPart = u.target !== null ? `, ${singleLine(u.target)}` : "";
            return `- [ ] [${u.tier}] ${singleLine(idLabel)} (${u.reason}${targetPart}): ${singleLine(u.summary)} — Next: ${singleLine(u.next_step)}`;
          })
          .join("\n")
      : "- None.",
  );

  if (plan.test_hints.length > 0) {
    parts.push(
      "",
      "## White-Box Test Hints",
      "",
      plan.test_hints
        .map(
          (h) =>
            `- ${singleLine(h.task_id)} ${singleLine(h.finding_id)} [${[...h.features].sort(byCodeUnit).map(singleLine).join(", ")}]: ${singleLine(h.text)}`,
        )
        .join("\n"),
    );
  }

  if (plan.warnings.length > 0) {
    parts.push(
      "",
      "## Warnings",
      "",
      plan.warnings.map((w) => `- ${singleLine(w.code)}: ${singleLine(w.hint)}`).join("\n"),
    );
  }

  return `${parts.join("\n")}\n`;
}

/**
 * Whether a sibling active audit intersects `taskFeatures` or `taskRules` via `features_touched`,
 * `rules_touched`, or an `[open]` `C-xx` finding's `implicates` targets.
 * Blank/unrelated sibling audits return `false` so they never fail-closed across the task.
 * @param {AuditDoc} sib
 * @param {ReadonlySet<string>} taskFeatures
 * @param {ReadonlySet<string>} taskRules
 * @returns {boolean}
 */
function siblingIntersectsTask(sib, taskFeatures, taskRules) {
  for (const f of sib.features_touched) {
    if (taskFeatures.has(f)) return true;
  }
  for (const r of sib.rules_touched) {
    if (taskRules.has(r)) return true;
  }
  for (const finding of sib.findings) {
    if (finding.prefix !== "C" || finding.status !== "open") continue;
    for (const target of finding.implicates) {
      if (target.startsWith("feature:")) {
        if (taskFeatures.has(target.slice("feature:".length))) return true;
      } else if (taskRules.has(target)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function singleLine(value) {
  return String(value).replace(/[\r\n]+/g, " ").trim();
}
