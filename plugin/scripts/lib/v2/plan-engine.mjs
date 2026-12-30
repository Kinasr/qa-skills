// @ts-check
// Pure Wave 3b release risk synthesis, 3-rule Graph/Behavioral Collision stratification,
// unconditional Open Regression Check (b), and case classification engine. No I/O.
import {
  byCodeUnit,
  collectImpactedCases,
  collectUpstreamRuleAncestors,
  forwardClosure,
  lookup,
  outbound,
  union,
} from "./graph.mjs";
import { checkP0Inflation } from "./graph-lint.mjs";
import { impactVerdictStatus } from "./impact-verdicts.mjs";
import { CASE_ID, RULE_ID } from "./keys.mjs";
import { compareRules } from "./rule-compare.mjs";
import { EDGE_ACTION, LINT_CODES } from "./schema.mjs";
import {
  IMPACT_TIERS,
  compareFindingsForDisplay,
  derivePendingSettlements,
  FINDING_PRIORITIES,
  implicatesMatchesCase,
  isSourceCommitSlug,
} from "./audit-schema.mjs";
import { normalizeTouchedCodePath } from "./audit-parse.mjs";
import { canonicalText } from "./parse.mjs";
import { sortAndCountPlanCases } from "./plan-schema.mjs";

/** @import { Graph, Reach } from "./graph.mjs" */
/** @import { CaseNode } from "./parse.mjs" */
/** @import { ImpactAction } from "./schema.mjs" */
/** @import { ImpactVerdictEntry } from "./impact-verdicts.mjs" */
/** @import { AuditDoc, AuditImpactItem } from "./audit-parse.mjs" */
/** @import { FindingPrefix, FindingPriority, ImpactTier } from "./audit-schema.mjs" */
/** @import { BaselineMode, Disposition, InclusionSource, PlanCaseRow, PlanCounts, RiskTier } from "./plan-schema.mjs" */
/** @import { Project } from "./schema-guard.mjs" */

/**
 * @param {FindingPriority | null | undefined} priority
 * @returns {number}
 */
function hintPriorityRank(priority) {
  const idx = priority == null ? -1 : FINDING_PRIORITIES.indexOf(priority);
  return idx === -1 ? FINDING_PRIORITIES.length : idx;
}

/**
 * Hint order: finding priority `P0 -> P3 -> null`, then `task_id`, then `finding_id`.
 * @param {PlanTestHint} a
 * @param {PlanTestHint} b
 * @returns {number}
 */
export function comparePlanTestHints(a, b) {
  return (
    hintPriorityRank(a.finding_priority) - hintPriorityRank(b.finding_priority) ||
    byCodeUnit(a.task_id, b.task_id) ||
    byCodeUnit(a.finding_id, b.finding_id)
  );
}

/**
 * Open findings and pending settlements across audits, for `plan view`.
 * @param {readonly (Pick<AuditDoc, "task_id" | "findings"> & { verified?: AuditDoc["verified"] })[]} audits
 * @returns {PlanAuditFinding[]}
 */
export function collectPlanAuditFindings(audits) {
  /** @type {PlanAuditFinding[]} */
  const rows = [];
  for (const audit of audits) {
    const verified = audit.verified ?? [];
    const pendingIds = new Set(derivePendingSettlements(audit.findings, verified).map((p) => p.id));
    for (const f of audit.findings) {
      const pending = pendingIds.has(f.id);
      if (f.status === "open" || pending) {
        rows.push({
          task_id: audit.task_id,
          id: f.id,
          prefix: f.prefix,
          priority: f.priority ?? null,
          status: f.status,
          summary: f.summary,
          pending_settlement: pending,
        });
      }
    }
    for (const v of verified) {
      if (pendingIds.has(v.id)) {
        rows.push({
          task_id: audit.task_id,
          id: v.id,
          prefix: "V",
          priority: null,
          status: v.status,
          summary: v.summary,
          pending_settlement: true,
        });
      }
    }
  }
  return rows.sort(compareFindingsForDisplay);
}

/**
 * Rule closure and Feature set surrounding a candidate Test Case.
 * @typedef {{
 *   ruleIds: ReadonlySet<string> | readonly string[],
 *   ruleFeatures: ReadonlySet<string> | readonly string[],
 * }} CaseNeighborhood
 */

/**
 * One blocking audit regression matched by unconditional Check (b).
 * @typedef {{
 *   reasonCode: string,
 *   findingId: string,
 *   task_id: string,
 *   unscoped: boolean,
 * }} BlockingAuditRegression
 */

/**
 * Per-case proof verification verdict consumed by `synthesizePlan` and `classifyPlanCase`.
 * @typedef {{
 *   qualified: boolean,
 *   proof_rejection_reasons?: readonly string[],
 * }} CaseProofVerdict
 */

/**
 * Input to `classifyPlanCase`.
 * @typedef {{
 *   tc: { id: string, feature: string, automates?: readonly string[] },
 *   risk_tier: RiskTier,
 *   collision: boolean,
 *   neighborhood: CaseNeighborhood,
 *   audits: readonly AuditDoc[],
 *   proofVerdict?: CaseProofVerdict | null,
 * }} ClassifyPlanCaseInput
 */

/**
 * Result of `classifyPlanCase`.
 * @typedef {{
 *   risk_tier: RiskTier,
 *   disposition: Disposition,
 *   open_regressions: boolean,
 *   proof_rejection_reasons: string[],
 * }} PlanCaseClassification
 */

/**
 * Status of optional `--base <ref>` graph loading passed into `synthesizePlan`.
 * @typedef {{ status: "none" | "ok" } | { status: "base_graph_absent", ref: string, cause?: string, declared?: number | null, hint?: string }} BaseGraphStatus
 */

/**
 * Per-repository staleness breakdown for multi-repo and decoupled audits.
 * @typedef {{
 *   slug: string,
 *   status: string,
 *   drifted_files: string[],
 * }} RepoStalenessEntry
 */

/**
 * Per-task staleness entry passed through by `synthesizePlan`.
 * @typedef {{
 *   task_id: string,
 *   status: string,
 *   drifted_files: string[],
 *   unavailable_repos?: string[],
 *   repo_staleness?: RepoStalenessEntry[],
 * }} TaskStalenessEntry
 */

/**
 * Partitioned `code_touched` entry for one source repository slug.
 * @typedef {{
 *   barePath: string,
 *   displayPath: string,
 * }} PartitionedCodePath
 */

/**
 * White-box test hint aggregated from `[resolved:test-hint]` findings.
 * @typedef {{
 *   task_id: string,
 *   finding_id: string,
 *   features: string[],
 *   text: string,
 *   finding_priority: FindingPriority | null,
 * }} PlanTestHint
 */

/**
 * Open finding or pending settlement row surfaced by `plan view` only (never part of `SynthesizedPlan`).
 * @typedef {{
 *   task_id: string,
 *   id: string,
 *   prefix: FindingPrefix | "V",
 *   priority: FindingPriority | null,
 *   status: string,
 *   summary: string,
 *   pending_settlement: boolean,
 * }} PlanAuditFinding
 */

/**
 * Per-feature unscoped risk entry emitted when an audit touches a feature without `rules_touched`.
 * @typedef {{
 *   task_id: string,
 *   feature: string,
 *   hint: string,
 * }} UnscopedFeatureRisk
 */

/**
 * Advisory exact-file `code_touched` overlap across two or more included tasks.
 * @typedef {{
 *   path: string,
 *   tasks: string[],
 * }} FileOverlap
 */

/**
 * Rule added, modified, or removed since `--base` absent from every included audit's `rules_touched`.
 * @typedef {{
 *   id: string,
 *   change_class: "added" | "modified" | "removed",
 *   feature: string,
 * }} UnauditedRule
 */

/** @typedef {"feature_not_modeled" | "feature_has_no_cases" | "rule_not_found" | "rule_uncovered" | "target_case_missing" | "no_affects_specified"} UncoveredImpactReason */

/** @type {readonly UncoveredImpactReason[]} */
export const UNCOVERED_IMPACT_REASONS = Object.freeze([
  "feature_not_modeled",
  "feature_has_no_cases",
  "rule_not_found",
  "rule_uncovered",
  "target_case_missing",
  "no_affects_specified",
]);

/**
 * Options for `resolveImpactTargets`.
 * @typedef {{
 *   targetGraph?: Graph,
 *   tiers?: readonly ImpactTier[],
 *   directOnly?: boolean,
 *   forwardClosureCache?: Map<string, Map<string, Map<string, Reach>>>,
 * }} ResolveImpactTargetsOptions
 */

/**
 * One resolved Test Case hit emitted by `resolveImpactTargets`.
 * @typedef {{
 *   tcId: string,
 *   tier: ImpactTier,
 *   riskTier: RiskTier,
 *   minHop: number | null,
 *   action: ImpactAction | null,
 *   viaRule: string | null,
 *   triggerRule: string | null,
 *   impactId: string,
 *   target: string,
 * }} ResolvedImpactHit
 */

/**
 * One uncovered or unmodeled impact entry emitted by `resolveImpactTargets` or `synthesizeTaskPlan`.
 * @typedef {{
 *   impact_id: string | null,
 *   tier: ImpactTier,
 *   reason: UncoveredImpactReason,
 *   target: string | null,
 *   feature: string | null,
 *   summary: string,
 *   next_step: string,
 * }} UncoveredImpactItem
 */

/**
 * Result of `resolveImpactTargets`.
 * @typedef {{
 *   hits: ResolvedImpactHit[],
 *   uncovered: UncoveredImpactItem[],
 *   excludedByTierCount: number,
 * }} ResolveImpactTargetsResult
 */

/**
 * Mutable per-case accumulator shared by `synthesizePlan` and `task-plan.mjs`.
 * @typedef {{
 *   riskTier: RiskTier,
 *   inclusionSources: Set<InclusionSource>,
 *   minHop: number | null,
 *   actions: Set<ImpactAction>,
 *   sourceTasks: Set<string>,
 *   edgeSourceTasks: Set<string>,
 *   viaRules: Set<string>,
 *   collisionViaRules: Set<string>,
 * }} PlanCandidateAccumulator
 */

/**
 * Input hit recorded onto a shared `PlanCandidateAccumulator`.
 * @typedef {{
 *   caseId: string,
 *   riskTier: RiskTier,
 *   hop: number | null,
 *   action: ImpactAction | null,
 *   taskId: string | null,
 *   viaRule: string | null,
 *   inclusionSource: InclusionSource,
 *   trackEdgeCollision?: boolean,
 * }} PlanCandidateHitInput
 */

/**
 * Structured warning emitted during plan risk synthesis.
 * @typedef {{
 *   code: string,
 *   hint: string,
 *   ref?: string,
 *   slug?: string,
 *   task_id?: string,
 *   rule_id?: string,
 *   feature?: string,
 *   case_id?: string,
 *   impact_id?: string,
 *   target?: string,
 *   path?: string,
 *   cause?: string,
 *   declared?: number | null,
 *   count?: number,
 *   case_ids?: string[],
 *   finding_ids?: string[],
 *   unscoped?: boolean,
 *   release_id?: string,
 *   expected?: string,
 *   actual?: string,
 *   git_error?: string,
 * }} PlanSynthesisWarning
 */

/**
 * Input to `synthesizePlan`.
 * @typedef {{
 *   targetGraph: Graph,
 *   baseGraph?: Graph | null,
 *   baseStatus?: BaseGraphStatus | null,
 *   audits: readonly AuditDoc[],
 *   project?: Project | { p0InflationMaxCount?: number | null } | null,
 *   baselineMode?: BaselineMode,
 *   includeCases?: readonly string[],
 *   includeFeatures?: readonly string[],
 *   unauditedFiles?: readonly string[],
 *   staleness?: readonly TaskStalenessEntry[],
 *   proofVerdicts?: ReadonlyMap<string, CaseProofVerdict> | Readonly<Record<string, CaseProofVerdict>> | null,
 *   impactVerdicts?: readonly ImpactVerdictEntry[],
 *   verdictBaseGraph?: Graph | null,
 *   verdictBaseCommit?: string | null,
 * }} SynthesizePlanInput
 */

/**
 * One impacted Case suppressed from the manual queue by a fresh persisted dismissal verdict.
 * @typedef {{
 *   id: string,
 *   feature: string,
 *   path: string,
 *   trigger_rules: string[],
 *   reason: string,
 * }} DismissedImpactCase
 */

/**
 * Synthesized release risk matrix and non-case diagnostics.
 * @typedef {{
 *   counts: PlanCounts,
 *   cases: PlanCaseRow[],
 *   dismissed_impact_cases: DismissedImpactCase[],
 *   test_hints: PlanTestHint[],
 *   uncovered_affected_rules: string[],
 *   unscoped_feature_risks: UnscopedFeatureRisk[],
 *   file_overlaps: FileOverlap[],
 *   unaudited_files: string[],
 *   unaudited_rules: UnauditedRule[],
 *   task_staleness: TaskStalenessEntry[],
 *   warnings: PlanSynthesisWarning[],
 * }} SynthesizedPlan
 */

/** @type {Readonly<Record<InclusionSource, number>>} */
export const INCLUSION_SOURCE_RANK = Object.freeze({
  impact: 0,
  audit_impact: 1,
  explicit_include: 2,
  baseline_p0: 3,
});

/**
 * Ensures a `PlanCandidateAccumulator` entry exists for `caseId`.
 * @param {Map<string, PlanCandidateAccumulator>} candidates
 * @param {string} caseId
 * @returns {PlanCandidateAccumulator}
 */
export function ensurePlanCandidate(candidates, caseId) {
  let entry = candidates.get(caseId);
  if (!entry) {
    entry = {
      riskTier: "baseline",
      inclusionSources: new Set(),
      minHop: null,
      actions: new Set(),
      sourceTasks: new Set(),
      edgeSourceTasks: new Set(),
      viaRules: new Set(),
      collisionViaRules: new Set(),
    };
    candidates.set(caseId, entry);
  }
  return entry;
}

/**
 * Merges one candidate hit into `candidates` using monotonic Risk Tier and min-hop semantics.
 * @param {Map<string, PlanCandidateAccumulator>} candidates
 * @param {PlanCandidateHitInput} hit
 * @returns {PlanCandidateAccumulator}
 */
export function recordPlanCandidateHit(candidates, {
  caseId,
  riskTier,
  hop,
  action,
  taskId,
  viaRule,
  inclusionSource,
  trackEdgeCollision = true,
}) {
  const entry = ensurePlanCandidate(candidates, caseId);
  if (riskTier === "high") entry.riskTier = "high";
  else if (riskTier === "medium" && entry.riskTier === "baseline") entry.riskTier = "medium";
  entry.inclusionSources.add(inclusionSource);
  if (hop !== null && (entry.minHop === null || hop < entry.minHop)) entry.minHop = hop;
  if (action !== null) entry.actions.add(action);
  if (taskId !== null) entry.sourceTasks.add(taskId);
  if (viaRule !== null) {
    entry.viaRules.add(viaRule);
    if (trackEdgeCollision) {
      entry.collisionViaRules.add(viaRule);
      if (taskId !== null) entry.edgeSourceTasks.add(taskId);
    }
  }
  return entry;
}

/**
 * Whether `graph` models `slug` via at least one node or declared feature file.
 * @param {Graph} graph
 * @param {string} slug
 * @returns {boolean}
 */
export function hasModeledFeature(graph, slug) {
  return (
    graph.nodes.some((n) => n.feature === slug)
    || (graph.rule_features?.includes(slug) ?? false)
    || (graph.case_features?.includes(slug) ?? false)
  );
}

/**
 * @param {ImpactTier} tier
 * @param {"rule" | "case" | "feature"} kind
 * @param {string | null} edge
 * @param {number | null} hop
 * @returns {RiskTier}
 */
function riskTierForImpactHit(tier, kind, edge, hop) {
  if (tier === "sanity_check") return "baseline";
  if (tier === "cross_feature_regression") return "medium";
  if (kind === "case") return "high";
  if (kind === "feature") return "medium";
  return edge === "verifies" && hop === 0 ? "high" : "medium";
}

/**
 * Pure impact-resolution kernel shared by release plan synthesis and single-task execution plans.
 * Resolves active `audit.impacts` entries (`feature:<slug>`, `rule_<8>`, `tc_<8>`) against
 * `analysisGraph` (closure) and `targetGraph` (modeled existence and target filtering).
 * @param {Graph} analysisGraph
 * @param {{ impacts?: readonly AuditImpactItem[] }} audit
 * @param {ResolveImpactTargetsOptions} [options]
 * @returns {ResolveImpactTargetsResult}
 */
export function resolveImpactTargets(analysisGraph, audit, options = {}) {
  const targetGraph = options.targetGraph ?? analysisGraph;
  const tierSet = new Set(options.tiers ?? IMPACT_TIERS);
  const directOnly = options.directOnly ?? false;
  const closureCache = options.forwardClosureCache ?? new Map();
  const impacts = [...(audit.impacts ?? [])].sort(
    (a, b) => (a.number ?? 0) - (b.number ?? 0) || byCodeUnit(a.id, b.id),
  );

  /** @type {ResolvedImpactHit[]} */
  const hits = [];
  /** @type {UncoveredImpactItem[]} */
  const uncovered = [];
  let excludedByTierCount = 0;

  for (const impact of impacts) {
    if (impact.dismissed) continue;
    if (!tierSet.has(impact.tier)) {
      excludedByTierCount++;
      continue;
    }

    const affects = [...new Set(impact.affects ?? [])].sort(byCodeUnit);
    if (affects.length === 0) {
      uncovered.push({
        impact_id: impact.id,
        tier: impact.tier,
        reason: "no_affects_specified",
        target: null,
        feature: null,
        summary: impact.summary,
        next_step: `Add \`Affects:\` targets or dismiss \`${impact.id}\` via \`/qa-audit\`, or run an exploratory check.`,
      });
      continue;
    }

    for (const target of affects) {
      if (target.startsWith("feature:")) {
        const slug = target.slice("feature:".length);
        if (!hasModeledFeature(targetGraph, slug)) {
          uncovered.push({
            impact_id: impact.id,
            tier: impact.tier,
            reason: "feature_not_modeled",
            target,
            feature: slug,
            summary: impact.summary,
            next_step: `Model \`${slug}\` via \`/qa-deep-dive\` (or run an exploratory check) and re-audit.`,
          });
          continue;
        }
        const featureCases = targetGraph.nodes
          .filter((n) => n.kind === "case" && n.feature === slug)
          .sort((a, b) => byCodeUnit(a.id, b.id));
        if (featureCases.length === 0) {
          uncovered.push({
            impact_id: impact.id,
            tier: impact.tier,
            reason: "feature_has_no_cases",
            target,
            feature: slug,
            summary: impact.summary,
            next_step: `Design Test Cases for \`${slug}\` via \`/qa-design ${slug}\`.`,
          });
          continue;
        }
        const riskTier = riskTierForImpactHit(impact.tier, "feature", null, null);
        for (const tc of featureCases) {
          hits.push({
            tcId: tc.id,
            tier: impact.tier,
            riskTier,
            minHop: null,
            action: null,
            viaRule: null,
            triggerRule: null,
            impactId: impact.id,
            target,
          });
        }
        continue;
      }

      if (CASE_ID.test(target)) {
        const targetNode = lookup(targetGraph, target);
        if (targetNode?.kind !== "case") {
          const analysisNode = lookup(analysisGraph, target);
          const knownFeature = analysisNode?.kind === "case" ? analysisNode.feature : null;
          uncovered.push({
            impact_id: impact.id,
            tier: impact.tier,
            reason: "target_case_missing",
            target,
            feature: knownFeature,
            summary: impact.summary,
            next_step: `Update or remove missing Test Case \`${target}\` in \`${impact.id}\` via \`/qa-audit\`.`,
          });
          continue;
        }
        hits.push({
          tcId: targetNode.id,
          tier: impact.tier,
          riskTier: riskTierForImpactHit(impact.tier, "case", null, 0),
          minHop: 0,
          action: null,
          viaRule: null,
          triggerRule: null,
          impactId: impact.id,
          target,
        });
        continue;
      }

      if (RULE_ID.test(target)) {
        const analysisNode = lookup(analysisGraph, target);
        if (analysisNode?.kind !== "rule") {
          uncovered.push({
            impact_id: impact.id,
            tier: impact.tier,
            reason: "rule_not_found",
            target,
            feature: null,
            summary: impact.summary,
            next_step: `Verify \`${target}\` in \`.qa/features/\` or update \`${impact.id}\` via \`/qa-audit\`.`,
          });
          continue;
        }
        let closure = closureCache.get(target);
        if (!closure) {
          closure = forwardClosure(analysisGraph, [target]);
          closureCache.set(target, closure);
        }
        const { reasonsByCase } = collectImpactedCases(analysisGraph, targetGraph, closure);
        const targetNode = lookup(targetGraph, target);
        const ruleFeature = targetNode?.kind === "rule" ? targetNode.feature : analysisNode.feature;
        let resolvedForRule = 0;
        for (const [caseId, reasons] of [...reasonsByCase.entries()].sort(([a], [b]) => byCodeUnit(a, b))) {
          const orderedReasons = [...reasons].sort(
            (a, b) => a.hop - b.hop || byCodeUnit(a.edge, b.edge) || byCodeUnit(a.via_rule, b.via_rule),
          );
          for (const reason of orderedReasons) {
            if (directOnly && !(reason.edge === "verifies" && reason.hop === 0)) continue;
            resolvedForRule++;
            hits.push({
              tcId: caseId,
              tier: impact.tier,
              riskTier: riskTierForImpactHit(impact.tier, "rule", reason.edge, reason.hop),
              minHop: reason.hop,
              action: reason.action,
              viaRule: reason.via_rule,
              triggerRule: target,
              impactId: impact.id,
              target,
            });
          }
        }
        if (resolvedForRule === 0) {
          if (targetNode?.kind !== "rule") {
            uncovered.push({
              impact_id: impact.id,
              tier: impact.tier,
              reason: "rule_not_found",
              target,
              feature: ruleFeature,
              summary: impact.summary,
              next_step: `Verify \`${target}\` in \`.qa/features/\` or update \`${impact.id}\` via \`/qa-audit\`.`,
            });
          } else {
            uncovered.push({
              impact_id: impact.id,
              tier: impact.tier,
              reason: "rule_uncovered",
              target,
              feature: ruleFeature,
              summary: impact.summary,
              next_step: `Design covering Test Cases for \`${target}\` via \`/qa-design ${ruleFeature}\`.`,
            });
          }
        }
        continue;
      }

      uncovered.push({
        impact_id: impact.id,
        tier: impact.tier,
        reason: "rule_not_found",
        target,
        feature: null,
        summary: impact.summary,
        next_step: `Verify \`${target}\` in \`.qa/features/\` or update \`${impact.id}\` via \`/qa-audit\`.`,
      });
    }
  }

  return { hits, uncovered, excludedByTierCount };
}

/**
 * Collects the inclusive `verifies`/`requires`/`observed_via` Rule targets plus their transitive
 * `depends_on` upstream ancestor Rule IDs and Features for a Test Case `caseId`.
 * @param {Graph} graph
 * @param {string} caseId
 * @returns {{ ruleIds: Set<string>, ruleFeatures: Set<string> }}
 */
export function collectCaseNeighborhood(graph, caseId) {
  /** @type {Set<string>} */
  const seedRuleIds = new Set();
  for (const edge of outbound(graph, caseId)) {
    if (edge.type !== "dependency") seedRuleIds.add(edge.to);
  }
  const ruleIds = collectUpstreamRuleAncestors(graph, seedRuleIds);
  /** @type {Set<string>} */
  const ruleFeatures = new Set();
  for (const ruleId of ruleIds) {
    const node = lookup(graph, ruleId);
    if (node?.kind === "rule") ruleFeatures.add(node.feature);
  }
  return { ruleIds, ruleFeatures };
}

/**
 * Evaluates unconditional Open Regression Check (b) for a Test Case against all included audits.
 * Blocks on `[open]` `C-xx` (matched via `implicatesMatchesCase`), `[open]` `G-xx`/`W-xx`/`Q-xx`,
 * and unfixed `[resolved:defect]` `W-xx` (matched via audit `features_touched` or `rules_touched`,
 * failing closed across all cases when both are empty).
 * `[deferred]` `Q-xx`, `[resolved:defect-fixed]`, `[resolved:test-hint]`, resolved `C`/`G`/`Q`,
 * and `[settled:rule_<8>]` never block.
 * @param {{ feature: string }} tc
 * @param {CaseNeighborhood} neighborhood
 * @param {readonly AuditDoc[]} audits
 * @returns {BlockingAuditRegression[]}
 */
export function findBlockingAuditRegressions(tc, neighborhood, audits) {
  const ruleIds = toReadonlySet(neighborhood.ruleIds);
  const ruleFeatures = toReadonlySet(neighborhood.ruleFeatures);
  /** @type {Map<string, BlockingAuditRegression>} */
  const found = new Map();

  for (const audit of audits) {
    const unscoped = audit.features_touched.length === 0 && audit.rules_touched.length === 0;
    const scopeMatches = auditScopeMatchesCase(audit, tc.feature, ruleIds, ruleFeatures);
    for (const finding of audit.findings) {
      if (finding.status === "open") {
        if (finding.prefix === "C") {
          if (implicatesMatchesCase(finding, tc.feature, ruleIds, ruleFeatures)) {
            const reasonCode = `conflict_open:${finding.id}`;
            const key = `${audit.task_id}\0${reasonCode}`;
            if (!found.has(key)) found.set(key, { reasonCode, findingId: finding.id, task_id: audit.task_id, unscoped });
          }
        } else if (scopeMatches) {
          const reasonCode = `regression_open:${finding.id}`;
          const key = `${audit.task_id}\0${reasonCode}`;
          if (!found.has(key)) found.set(key, { reasonCode, findingId: finding.id, task_id: audit.task_id, unscoped });
        }
      } else if (finding.prefix === "W" && finding.status === "resolved:defect" && scopeMatches) {
        const reasonCode = `unfixed_defect:${finding.id}`;
        const key = `${audit.task_id}\0${reasonCode}`;
        if (!found.has(key)) found.set(key, { reasonCode, findingId: finding.id, task_id: audit.task_id, unscoped });
      }
    }
  }

  return [...found.values()].sort(
    (a, b) => byCodeUnit(a.reasonCode, b.reasonCode) || byCodeUnit(a.task_id, b.task_id),
  );
}

/**
 * Whether unconditional Open Regression Check (b) finds any blocking regression for `tc`.
 * @param {{ feature: string }} tc
 * @param {CaseNeighborhood} neighborhood
 * @param {readonly AuditDoc[]} audits
 * @returns {boolean}
 */
export function hasBlockingAuditRegression(tc, neighborhood, audits) {
  return findBlockingAuditRegressions(tc, neighborhood, audits).length > 0;
}

/**
 * Classifies one candidate Test Case using the single truth table, calling
 * `hasBlockingAuditRegression` unconditionally so static `automates` cannot mask regressions.
 * @param {ClassifyPlanCaseInput} input
 * @returns {PlanCaseClassification}
 */
export function classifyPlanCase({ tc, risk_tier, collision, neighborhood, audits, proofVerdict = null }) {
  const regressions = findBlockingAuditRegressions(tc, neighborhood, audits);
  const open_regressions = regressions.length > 0;
  const proofQualified = Boolean(proofVerdict?.qualified) && !open_regressions;
  const hasAutomates = (tc.automates?.length ?? 0) > 0;

  /** @type {Disposition} */
  let disposition;
  if (proofQualified) {
    disposition = "verified_skip";
  } else if (collision || !hasAutomates || open_regressions) {
    disposition = "manual_required";
  } else {
    disposition = "automated_conditional";
  }

  /** @type {Set<string>} */
  const rejectionReasons = new Set(proofVerdict?.proof_rejection_reasons ?? []);
  if (proofVerdict && open_regressions) {
    for (const reg of regressions) {
      rejectionReasons.add(reg.reasonCode);
    }
  }

  return {
    risk_tier,
    disposition,
    open_regressions,
    proof_rejection_reasons: [...rejectionReasons].sort(byCodeUnit),
  };
}

/**
 * The hint for P0 cases `--baseline automated` left out: automating is suggested only for those
 * still waiting for a test, while the ones marked `automation: never` are run under `all`.
 * @param {number} excluded
 * @param {number} never
 * @returns {string}
 */
function excludedP0Hint(excluded, never) {
  const pending = excluded - never;
  if (never === 0) return `${excluded} unautomated P0 Test Case(s) were excluded by \`--baseline automated\`. Automate them or switch to \`--baseline all\`.`;
  if (pending === 0) return `${never} P0 Test Case(s) marked \`automation: never\` were excluded by \`--baseline automated\`. Switch to \`--baseline all\` to run them by hand.`;
  return `${excluded} unautomated P0 Test Case(s) were excluded by \`--baseline automated\`, ${never} of them marked \`automation: never\`. Automate the other ${pending}, or switch to \`--baseline all\` to run them all.`;
}

/**
 * Synthesizes the live release risk matrix, 3-rule Graph/Behavioral Collisions,
 * advisory file overlaps, unscoped feature risks, unaudited rules, and white-box test hints.
 * @param {SynthesizePlanInput} input
 * @returns {SynthesizedPlan}
 */
export function synthesizePlan({
  targetGraph,
  baseGraph = null,
  baseStatus = null,
  audits,
  project = null,
  baselineMode = "all",
  includeCases = [],
  includeFeatures = [],
  unauditedFiles = [],
  staleness = [],
  proofVerdicts = null,
  impactVerdicts = [],
  verdictBaseGraph = undefined,
  verdictBaseCommit = null,
}) {
  const analysisGraph = baseGraph ? union(baseGraph, targetGraph) : targetGraph;
  const effectiveVerdictBaseGraph = verdictBaseGraph !== undefined ? verdictBaseGraph : baseGraph;
  const sortedAudits = [...audits].sort((a, b) => byCodeUnit(a.task_id, b.task_id));

  /** @type {PlanSynthesisWarning[]} */
  const warnings = [];
  if (baseStatus?.status === "base_graph_absent") {
    warnings.push({
      code: "base_graph_absent",
      ref: baseStatus.ref,
      ...(baseStatus.cause !== undefined && { cause: baseStatus.cause }),
      ...(baseStatus.declared !== undefined && { declared: baseStatus.declared }),
      hint: baseStatus.hint ?? `\`${baseStatus.ref}\` has no v2 .qa/ tree; falling back to target graph without base comparison.`,
    });
  }

  /** @type {Map<string, PlanCandidateAccumulator>} */
  const candidates = new Map();
  /** @type {Set<string>} */
  const uncoveredAffectedRules = new Set();
  /** @type {Map<string, Map<string, Map<string, Reach>>>} */
  const forwardClosureCache = new Map();
  /** @type {Array<{ caseId: string, riskTier: RiskTier, hop: number, action: ImpactAction, taskId: string | null, viaRule: string, triggerRule: string }>} */
  const rawClosureHits = [];
  /** @type {Map<string, Set<string>>} */
  const rawEdgeSourceTasks = new Map();

  // 1. Optional --base unaudited Rule diff & separate closure seeding (no synthetic Collision Rule 1).
  /** @type {UnauditedRule[]} */
  const unauditedRules = [];
  if (baseGraph) {
    const allAuditedRules = new Set(sortedAudits.flatMap((a) => a.rules_touched));
    const changed = compareRules(baseGraph, targetGraph).filter((c) => c.class !== "moved");
    for (const c of changed) {
      if (allAuditedRules.has(c.id)) continue;
      unauditedRules.push({
        id: c.id,
        change_class: /** @type {"added" | "modified" | "removed"} */ (c.class),
        feature: c.feature.target ?? c.feature.base ?? "",
      });
    }
    unauditedRules.sort((a, b) => byCodeUnit(a.id, b.id));

    if (unauditedRules.length > 0) {
      const unauditedClosure = forwardClosure(analysisGraph, unauditedRules.map((u) => u.id));
      const { reasonsByCase, uncoveredAffectedRules: uncovered } = collectImpactedCases(
        analysisGraph,
        targetGraph,
        unauditedClosure,
      );
      for (const r of uncovered) uncoveredAffectedRules.add(r);
      for (const [caseId, reasons] of reasonsByCase) {
        for (const reason of reasons) {
          rawClosureHits.push({
            caseId,
            riskTier: reason.hop === 0 ? "high" : "medium",
            hop: reason.hop,
            action: reason.action,
            taskId: null,
            viaRule: reason.via_rule,
            triggerRule: reason.trigger_rule,
          });
        }
      }
    }
  }

  // 2. Per-task Rule-seeded closure, per-feature unscoped fallback, collision tracking, file overlaps, test hints.
  /** @type {Map<string, Set<string>>} */
  const tasksReachingRule = new Map();
  /** @type {Map<string, Set<string>>} */
  const tasksTouchingFeature = new Map();
  /** @type {Map<string, Set<string>>} */
  const unscopedTasksOnFeature = new Map();
  /** @type {UnscopedFeatureRisk[]} */
  const unscopedFeatureRisks = [];
  /** @type {Map<string, Set<string>>} */
  const fileTasks = new Map();
  /** @type {PlanTestHint[]} */
  const testHints = [];

  for (const audit of sortedAudits) {
    /** @type {string[]} */
    const presentRules = [];
    /** @type {Set<string>} */
    const absentRules = new Set();
    /** @type {Set<string>} */
    const ruleFeaturesTouched = new Set();

    for (const ruleId of audit.rules_touched) {
      const node = lookup(analysisGraph, ruleId);
      if (node?.kind === "rule") {
        presentRules.push(ruleId);
        ruleFeaturesTouched.add(node.feature);
        addToSetMap(tasksTouchingFeature, node.feature, audit.task_id);
      } else {
        absentRules.add(ruleId);
      }
    }

    for (const ruleId of [...absentRules].sort(byCodeUnit)) {
      warnings.push({
        code: "unresolved_rule_touched",
        task_id: audit.task_id,
        rule_id: ruleId,
        hint: `Rule \`${ruleId}\` in \`${audit.task_id}\` \`rules_touched\` was not found in the graph.`,
      });
    }

    if (presentRules.length > 0) {
      const taskClosure = forwardClosure(analysisGraph, presentRules);
      for (const reachedRule of taskClosure.keys()) {
        addToSetMap(tasksReachingRule, reachedRule, audit.task_id);
      }
      const { reasonsByCase, uncoveredAffectedRules: uncovered } = collectImpactedCases(
        analysisGraph,
        targetGraph,
        taskClosure,
      );
      for (const r of uncovered) uncoveredAffectedRules.add(r);
      for (const [caseId, reasons] of reasonsByCase) {
        addToSetMap(rawEdgeSourceTasks, caseId, audit.task_id);
        for (const reason of reasons) {
          const baseTier = reason.edge === "verifies" && reason.hop === 0 ? "high" : "medium";
          rawClosureHits.push({
            caseId,
            riskTier: baseTier,
            hop: reason.hop,
            action: reason.action,
            taskId: audit.task_id,
            viaRule: reason.via_rule,
            triggerRule: reason.trigger_rule,
          });
        }
      }
    }

    for (const feature of [...new Set(audit.features_touched)].sort(byCodeUnit)) {
      addToSetMap(tasksTouchingFeature, feature, audit.task_id);
      const hasFeatureInTarget = targetGraph.nodes.some((n) => n.feature === feature);
      if (!hasFeatureInTarget) {
        warnings.push({
          code: "unresolved_feature_touched",
          task_id: audit.task_id,
          feature,
          hint: `Feature \`${feature}\` in \`${audit.task_id}\` \`features_touched\` has no Rules or Cases in target graph.`,
        });
      }
      if (!ruleFeaturesTouched.has(feature)) {
        addToSetMap(unscopedTasksOnFeature, feature, audit.task_id);
        unscopedFeatureRisks.push({
          task_id: audit.task_id,
          feature,
          hint: `No rules_touched in ${feature}; settle rules via /qa-deep-dive.`,
        });
        for (const node of targetGraph.nodes) {
          if (node.kind === "case" && node.feature === feature) {
            recordPlanCandidateHit(candidates, {
              caseId: node.id,
              riskTier: "medium",
              hop: null,
              action: null,
              taskId: audit.task_id,
              viaRule: null,
              inclusionSource: "impact",
            });
          }
        }
      }
    }

    // 2b. Modeled ## Impact (I-xx) ingestion under InclusionSource "audit_impact",
    // exempt from Collision Rules 1-3 and uncoveredAffectedRules[]; ignores sanity_check & [dismissed].
    const resolvedImpact = resolveImpactTargets(analysisGraph, audit, {
      targetGraph,
      tiers: ["direct_change", "cross_feature_regression"],
      directOnly: false,
      forwardClosureCache,
    });
    for (const hit of resolvedImpact.hits) {
      recordPlanCandidateHit(candidates, {
        caseId: hit.tcId,
        riskTier: hit.riskTier,
        hop: hit.minHop,
        action: hit.action,
        taskId: audit.task_id,
        viaRule: hit.viaRule,
        inclusionSource: "audit_impact",
        trackEdgeCollision: false,
      });
    }
    for (const item of resolvedImpact.uncovered) {
      if (item.target === null) continue;
      warnings.push({
        code: "unresolved_audit_impact",
        task_id: audit.task_id,
        ...(item.impact_id !== null && { impact_id: item.impact_id }),
        target: item.target,
        ...(item.feature !== null && { feature: item.feature }),
        cause: item.reason,
        hint: `Audit \`${audit.task_id}\` impact \`${item.impact_id ?? "impact"}\` (\`${item.target}\`) could not be resolved (${item.reason}). ${item.next_step}`,
      });
    }

    for (const rawPath of audit.code_touched) {
      const normalizedPath = normalizeTouchedCodePath(rawPath);
      if (normalizedPath.length > 0) {
        addToSetMap(fileTasks, normalizedPath, audit.task_id);
      }
    }

    const hintFeatures = [...new Set([...audit.features_touched, ...ruleFeaturesTouched])].sort(byCodeUnit);
    for (const finding of audit.findings) {
      if (finding.prefix === "W" && finding.status === "resolved:test-hint") {
        testHints.push({
          task_id: audit.task_id,
          finding_id: finding.id,
          features: hintFeatures,
          text: formatHintText(finding.summary, finding.body),
          finding_priority: finding.priority ?? null,
        });
      }
    }
  }

  // 3. Explicit baseline inclusions (--include-case / --include-feature).
  for (const caseId of [...new Set(includeCases)].sort(byCodeUnit)) {
    const node = lookup(targetGraph, caseId);
    if (node?.kind !== "case") {
      warnings.push({
        code: "included_case_missing",
        case_id: caseId,
        hint: `Included case \`${caseId}\` was not found in the target graph.`,
      });
    } else {
      recordPlanCandidateHit(candidates, {
        caseId,
        riskTier: "medium",
        hop: null,
        action: null,
        taskId: null,
        viaRule: null,
        inclusionSource: "explicit_include",
      });
    }
  }

  for (const slug of [...new Set(includeFeatures)].sort(byCodeUnit)) {
    const hasFeature = targetGraph.nodes.some((n) => n.feature === slug);
    if (!hasFeature) {
      warnings.push({
        code: "included_feature_missing",
        feature: slug,
        hint: `Included feature \`${slug}\` has no Rules or Cases in the target graph.`,
      });
    } else {
      for (const node of targetGraph.nodes) {
        if (node.kind === "case" && node.feature === slug) {
          recordPlanCandidateHit(candidates, {
            caseId: node.id,
            riskTier: "medium",
            hop: null,
            action: null,
            taskId: null,
            viaRule: null,
            inclusionSource: "explicit_include",
          });
        }
      }
    }
  }

  // 4. Three-rule Graph/Behavioral Collisions (computed BEFORE verdict suppression).
  /** @type {Set<string>} */
  const sharedRules = new Set();
  for (const [ruleId, tasks] of tasksReachingRule) {
    if (tasks.size >= 2) sharedRules.add(ruleId);
  }

  /** @type {Set<string>} */
  const unscopedOverlappingFeatures = new Set();
  for (const [feature, touchingTasks] of tasksTouchingFeature) {
    if (touchingTasks.size >= 2 && (unscopedTasksOnFeature.get(feature)?.size ?? 0) >= 1) {
      unscopedOverlappingFeatures.add(feature);
    }
  }

  /** @type {Set<string>} */
  const collidingCaseIds = new Set();
  for (const hit of rawClosureHits) {
    if (sharedRules.has(hit.viaRule) || (rawEdgeSourceTasks.get(hit.caseId)?.size ?? 0) >= 2) {
      collidingCaseIds.add(hit.caseId);
    }
  }
  for (const feature of unscopedOverlappingFeatures) {
    for (const node of targetGraph.nodes) {
      if (node.kind === "case" && node.feature === feature) {
        collidingCaseIds.add(node.id);
      }
    }
  }

  // Evaluate persisted dismissal verdicts against targetGraph and effectiveVerdictBaseGraph.
  /** @type {Map<string, ImpactVerdictEntry>} */
  const freshDismissalByCase = new Map();
  /** @type {Map<string, { status: "stale" | "require_base", entry: ImpactVerdictEntry }>} */
  const rejectedDismissalByCase = new Map();

  /** @type {Map<string, Set<string>> | null} */
  let headChangedTriggersByCase = null;
  if (
    effectiveVerdictBaseGraph !== null
    && impactVerdicts.some((v) => v.verdict === "dismissed")
  ) {
    const verdictChangedIds = compareRules(effectiveVerdictBaseGraph, targetGraph)
      .filter((c) => c.class !== "moved")
      .map((c) => c.id);
    if (verdictChangedIds.length > 0) {
      const verdictAnalysisGraph = baseGraph !== null && effectiveVerdictBaseGraph === baseGraph
        ? analysisGraph
        : union(effectiveVerdictBaseGraph, targetGraph);
      const verdictChangedClosure = forwardClosure(verdictAnalysisGraph, verdictChangedIds);
      const { reasonsByCase: verdictChangedByCase } = collectImpactedCases(
        verdictAnalysisGraph,
        targetGraph,
        verdictChangedClosure,
      );
      headChangedTriggersByCase = new Map();
      for (const [caseId, reasons] of verdictChangedByCase) {
        headChangedTriggersByCase.set(caseId, new Set(reasons.map((r) => r.trigger_rule)));
      }
    }
  }

  for (const entry of impactVerdicts) {
    if (entry.verdict !== "dismissed") continue;
    const caseNode = lookup(targetGraph, entry.case);
    if (caseNode?.kind !== "case") continue;

    const status = impactVerdictStatus(entry, {
      baseGraph: effectiveVerdictBaseGraph,
      targetGraph,
      baseCommit: verdictBaseCommit,
      changedTriggers: headChangedTriggersByCase?.get(entry.case),
    });
    if (status === "fresh") freshDismissalByCase.set(entry.case, entry);
    else rejectedDismissalByCase.set(entry.case, { status, entry });
  }

  /** @type {Map<string, { entry: ImpactVerdictEntry, triggerRules: Set<string> }>} */
  const suppressedImpactByCase = new Map();
  /** @type {Map<string, "stale" | "require_base">} */
  const verdictWarningByCase = new Map();

  for (const hit of rawClosureHits) {
    if (!collidingCaseIds.has(hit.caseId)) {
      const fresh = freshDismissalByCase.get(hit.caseId);
      if (fresh !== undefined && fresh.trigger_rules.some((tr) => tr.rule === hit.triggerRule)) {
        let suppressed = suppressedImpactByCase.get(hit.caseId);
        if (!suppressed) {
          suppressed = { entry: fresh, triggerRules: new Set() };
          suppressedImpactByCase.set(hit.caseId, suppressed);
        }
        suppressed.triggerRules.add(hit.triggerRule);
        continue;
      }
      const rejected = rejectedDismissalByCase.get(hit.caseId);
      if (rejected !== undefined && rejected.entry.trigger_rules.some((tr) => tr.rule === hit.triggerRule)) {
        if (!verdictWarningByCase.has(hit.caseId)) {
          verdictWarningByCase.set(hit.caseId, rejected.status);
        }
      }
    }

    recordPlanCandidateHit(candidates, {
      caseId: hit.caseId,
      riskTier: hit.riskTier,
      hop: hit.hop,
      action: hit.action,
      taskId: hit.taskId,
      viaRule: hit.viaRule,
      inclusionSource: "impact",
    });
  }

  for (const [caseId, kind] of [...verdictWarningByCase.entries()].sort(([a], [b]) => byCodeUnit(a, b))) {
    if (kind === "stale") {
      warnings.push({
        code: "impact_verdict_stale",
        case_id: caseId,
        hint: `Persisted impact dismissal for \`${caseId}\` is stale after Rule or Case changes; re-run \`/qa-impact\` and refresh \`verdicts.json\`.`,
      });
    } else {
      warnings.push({
        code: "impact_verdicts_require_base",
        case_id: caseId,
        hint: `Persisted impact dismissal for \`${caseId}\` requires \`--base <ref>\` matching its Rule comparison; keeping \`${caseId}\` in the plan.`,
      });
    }
  }

  // Rule 3 escalates all targetGraph cases on an unscoped-overlapping Feature even if not yet in `candidates`.
  for (const feature of unscopedOverlappingFeatures) {
    for (const node of targetGraph.nodes) {
      if (node.kind === "case" && node.feature === feature) {
        ensurePlanCandidate(candidates, node.id).inclusionSources.add("impact");
      }
    }
  }

  // 4b. Automatic P0 baseline selection & baseline debt/inflation warnings.
  const p0Cases = targetGraph.nodes
    .filter(/** @returns {n is CaseNode} */ (n) => n.kind === "case" && n.priority === "P0")
    .sort((a, b) => byCodeUnit(a.id, b.id));

  let unautomatedBaselineP0 = 0;
  if (baselineMode !== "none") {
    /** @type {string[]} */
    const excludedUnautomatedP0Ids = [];
    /** @type {string[]} The excluded ones marked `automation: never`, which no test will cover. */
    const excludedNeverP0Ids = [];
    for (const node of p0Cases) {
      if (baselineMode === "all") {
        if (node.automates.length === 0) unautomatedBaselineP0++;
        recordPlanCandidateHit(candidates, {
          caseId: node.id,
          riskTier: "baseline",
          hop: null,
          action: null,
          taskId: null,
          viaRule: null,
          inclusionSource: "baseline_p0",
        });
      } else if (baselineMode === "automated") {
        if (node.automates.length > 0) {
          recordPlanCandidateHit(candidates, {
            caseId: node.id,
            riskTier: "baseline",
            hop: null,
            action: null,
            taskId: null,
            viaRule: null,
            inclusionSource: "baseline_p0",
          });
        } else {
          unautomatedBaselineP0++;
          excludedUnautomatedP0Ids.push(node.id);
          if (node.automation === "never") excludedNeverP0Ids.push(node.id);
        }
      } else if (baselineMode === "impacted") {
        if (tasksTouchingFeature.has(node.feature)) {
          if (node.automates.length === 0) unautomatedBaselineP0++;
          recordPlanCandidateHit(candidates, {
            caseId: node.id,
            riskTier: "baseline",
            hop: null,
            action: null,
            taskId: null,
            viaRule: null,
            inclusionSource: "baseline_p0",
          });
        }
      }
    }

    if (excludedUnautomatedP0Ids.length > 0) {
      warnings.push({
        code: "unautomated_baseline_p0_excluded",
        count: excludedUnautomatedP0Ids.length,
        case_ids: excludedUnautomatedP0Ids,
        ...(excludedNeverP0Ids.length > 0 && { never_case_ids: excludedNeverP0Ids }),
        hint: excludedP0Hint(excludedUnautomatedP0Ids.length, excludedNeverP0Ids.length),
      });
    }

    const unclassifiedCount = targetGraph.nodes.filter((n) => n.kind === "case" && n.priority === null).length;
    if (unclassifiedCount > 0) {
      warnings.push({
        code: "unclassified_cases_unassessed",
        count: unclassifiedCount,
        hint: `${unclassifiedCount} Test Case(s) have no static priority and could not be assessed for the P0 baseline. Classify them via \`/qa-design\`.`,
      });
    }

    const p0InflationDiagnostics = checkP0Inflation(targetGraph, project);
    for (const d of p0InflationDiagnostics) {
      warnings.push({
        code: d.code,
        count: d.ids.length,
        case_ids: d.ids,
        hint: LINT_CODES[d.code]?.hint ?? "Keep P0 scarce for release-blocking critical paths.",
      });
    }
  }

  // 5. Build, classify, and sort output case rows.
  /** @type {PlanCaseRow[]} */
  const rawCases = [];
  /** @type {Map<string, { findingIds: Set<string>, unscoped: boolean }>} */
  const auditEscalations = new Map();
  for (const [caseId, entry] of candidates) {
    const caseNode = lookup(targetGraph, caseId);
    if (caseNode?.kind !== "case") continue;

    /** @type {Set<string>} */
    const collisionReasons = new Set();
    // Rule 1: Shared Rule / forwardClosure overlap.
    for (const viaRule of entry.collisionViaRules) {
      if (sharedRules.has(viaRule)) {
        collisionReasons.add(`shared_rule:${viaRule}`);
      }
    }
    // Rule 2: Shared Multi-Rule Case overlap across verifies/requires/observed_via edges.
    if (entry.edgeSourceTasks.size >= 2) {
      collisionReasons.add("shared_case");
    }
    // Rule 3: Unscoped Feature overlap.
    if (unscopedOverlappingFeatures.has(caseNode.feature)) {
      collisionReasons.add(`unscoped_feature_overlap:${caseNode.feature}`);
    }

    const collision = collisionReasons.size > 0;
    /** @type {RiskTier} */
    const riskTier = collision ? "high" : entry.riskTier;
    const neighborhood = collectCaseNeighborhood(analysisGraph, caseId);
    for (const reg of findBlockingAuditRegressions(caseNode, neighborhood, sortedAudits)) {
      let esc = auditEscalations.get(reg.task_id);
      if (!esc) {
        esc = { findingIds: new Set(), unscoped: reg.unscoped };
        auditEscalations.set(reg.task_id, esc);
      }
      esc.findingIds.add(reg.findingId);
    }
    const proofVerdict = readProofVerdict(proofVerdicts, caseId);
    const classified = classifyPlanCase({
      tc: caseNode,
      risk_tier: riskTier,
      collision,
      neighborhood,
      audits: sortedAudits,
      proofVerdict,
    });

    rawCases.push({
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
      collision,
      collision_reasons: [...collisionReasons].sort(byCodeUnit),
      automates: [...caseNode.automates],
      source_tasks: [...entry.sourceTasks].sort(byCodeUnit),
      proof_rejection_reasons: classified.proof_rejection_reasons,
    });
  }

  for (const [taskId, esc] of auditEscalations) {
    const findingIds = [...esc.findingIds].sort(byCodeUnit);
    warnings.push({
      code: "audit_regression_escalation",
      task_id: taskId,
      finding_ids: findingIds,
      unscoped: esc.unscoped,
      hint: esc.unscoped
        ? `Unscoped audit \`${taskId}\` escalated release plan case(s) to manual_required (${findingIds.join(", ")}). Scope \`features_touched\`/\`rules_touched\` or resolve the finding(s).`
        : `Audit \`${taskId}\` escalated release plan case(s) to manual_required (${findingIds.join(", ")}).`,
    });
  }

  const { cases, counts } = sortAndCountPlanCases(rawCases, unautomatedBaselineP0);

  /** @type {DismissedImpactCase[]} */
  const dismissedImpactCases = [];
  for (const [caseId, suppressed] of [...suppressedImpactByCase.entries()].sort(([a], [b]) => byCodeUnit(a, b))) {
    if (candidates.has(caseId)) continue;
    const caseNode = lookup(targetGraph, caseId);
    if (caseNode?.kind !== "case") continue;
    dismissedImpactCases.push({
      id: caseNode.id,
      feature: caseNode.feature,
      path: caseNode.path,
      trigger_rules: [...suppressed.triggerRules].sort(byCodeUnit),
      reason: suppressed.entry.reason,
    });
  }

  /** @type {FileOverlap[]} */
  const fileOverlaps = [...fileTasks]
    .filter(([, tasks]) => tasks.size >= 2)
    .map(([path, tasks]) => ({ path, tasks: [...tasks].sort(byCodeUnit) }))
    .sort((a, b) => byCodeUnit(a.path, b.path));

  unscopedFeatureRisks.sort(
    (a, b) => byCodeUnit(a.task_id, b.task_id) || byCodeUnit(a.feature, b.feature),
  );
  testHints.sort(comparePlanTestHints);
  const sortedUnauditedFiles = [...new Set(unauditedFiles.map(normalizeTouchedCodePath).filter(Boolean))].sort(byCodeUnit);
  const sortedStaleness = [...staleness]
    .map((s) => ({
      ...s,
      drifted_files: [...s.drifted_files].sort(byCodeUnit),
      ...(s.unavailable_repos !== undefined && { unavailable_repos: [...s.unavailable_repos].sort(byCodeUnit) }),
      ...(s.repo_staleness !== undefined && {
        repo_staleness: [...s.repo_staleness]
          .map((r) => ({ ...r, drifted_files: [...r.drifted_files].sort(byCodeUnit) }))
          .sort((a, b) => byCodeUnit(a.slug, b.slug)),
      }),
    }))
    .sort((a, b) => byCodeUnit(a.task_id, b.task_id));

  const sortedWarnings = sortPlanWarnings(warnings);

  return {
    counts,
    cases,
    dismissed_impact_cases: dismissedImpactCases,
    test_hints: testHints,
    uncovered_affected_rules: [...uncoveredAffectedRules].sort(byCodeUnit),
    unscoped_feature_risks: unscopedFeatureRisks,
    file_overlaps: fileOverlaps,
    unaudited_files: sortedUnauditedFiles,
    unaudited_rules: unauditedRules,
    task_staleness: sortedStaleness,
    warnings: sortedWarnings,
  };
}

/** @type {Readonly<Record<string, number>>} */
export const STALENESS_STATUS_PRECEDENCE = Object.freeze({
  code_changed_since_head: 0,
  head_not_ancestor: 1,
  head_commit_missing: 2,
  head_missing: 3,
  code_audit_pending: 4,
  source_repo_unavailable: 5,
  external_diff_unverified_locally: 6,
  code_unconfigured: 7,
  no_code_touched: 8,
  not_applicable: 9,
  fresh: 10,
});

/**
 * Compares two staleness statuses by aggregate precedence (`< 0` means `a` takes precedence over `b`).
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function compareStalenessStatus(a, b) {
  const rankA = Object.hasOwn(STALENESS_STATUS_PRECEDENCE, a) ? STALENESS_STATUS_PRECEDENCE[a] : 99;
  const rankB = Object.hasOwn(STALENESS_STATUS_PRECEDENCE, b) ? STALENESS_STATUS_PRECEDENCE[b] : 99;
  return rankA - rankB || byCodeUnit(a, b);
}

/**
 * Aggregates per-repository staleness entries into one deterministic `TaskStalenessEntry`.
 * @param {string} taskId
 * @param {readonly RepoStalenessEntry[]} repoEntries
 * @param {{ unavailableRepos?: readonly string[], includeRepoBreakdown?: boolean }} [options]
 * @returns {TaskStalenessEntry}
 */
export function aggregateRepoStaleness(taskId, repoEntries, options = {}) {
  const sortedRepos = [...repoEntries]
    .map((r) => ({
      slug: r.slug,
      status: r.status,
      drifted_files: [...new Set(r.drifted_files)].sort(byCodeUnit),
    }))
    .sort((a, b) => byCodeUnit(a.slug, b.slug));

  let aggregateStatus = "fresh";
  if (sortedRepos.length > 0) {
    aggregateStatus = sortedRepos[0].status;
    for (let i = 1; i < sortedRepos.length; i++) {
      if (compareStalenessStatus(sortedRepos[i].status, aggregateStatus) < 0) {
        aggregateStatus = sortedRepos[i].status;
      }
    }
  }

  const driftedFiles = [...new Set(sortedRepos.flatMap((r) => r.drifted_files))].sort(byCodeUnit);
  const unavailableRepos = [...new Set(options.unavailableRepos ?? [])].sort(byCodeUnit);
  const includeBreakdown = Boolean(options.includeRepoBreakdown)
    || sortedRepos.length > 1
    || unavailableRepos.length > 0
    || sortedRepos.some((r) => r.status === "external_diff_unverified_locally");

  return {
    task_id: taskId,
    status: aggregateStatus,
    drifted_files: driftedFiles,
    ...(unavailableRepos.length > 0 && { unavailable_repos: unavailableRepos }),
    ...(includeBreakdown && sortedRepos.length > 0 && { repo_staleness: sortedRepos }),
  };
}

/**
 * Partitions an audit's `code_touched` list by `<slug>:` prefix, falling back to bare paths
 * ONLY when `sameRepoSlugValue` is non-null (monorepo `same_repo: true` opt-in).
 * @param {readonly string[]} codeTouched
 * @param {ReadonlySet<string>} knownSlugs
 * @param {string | null} [sameRepoSlugValue]
 * @returns {{ bySlug: Map<string, PartitionedCodePath[]>, barePaths: string[] }}
 */
export function partitionAuditCodeTouched(codeTouched, knownSlugs, sameRepoSlugValue = null) {
  /** @type {Map<string, PartitionedCodePath[]>} */
  const bySlug = new Map();
  /** @type {string[]} */
  const barePaths = [];
  /** @type {Map<string, Set<string>>} */
  const seenPerSlug = new Map();

  /**
   * @param {string} slug
   * @param {string} barePath
   * @param {string} displayPath
   */
  const pushForSlug = (slug, barePath, displayPath) => {
    let seen = seenPerSlug.get(slug);
    if (!seen) {
      seen = new Set();
      seenPerSlug.set(slug, seen);
    }
    const key = `${barePath}\0${displayPath}`;
    if (seen.has(key)) return;
    seen.add(key);
    let list = bySlug.get(slug);
    if (!list) {
      list = [];
      bySlug.set(slug, list);
    }
    list.push({ barePath, displayPath });
  };

  for (const rawPath of codeTouched) {
    const normalized = normalizeTouchedCodePath(rawPath, knownSlugs);
    if (!normalized) continue;
    const colonIdx = normalized.indexOf(":");
    if (colonIdx > 0) {
      const slug = normalized.slice(0, colonIdx);
      const rest = normalized.slice(colonIdx + 1);
      const isWindowsDrive = /^[a-zA-Z]$/.test(slug) && /^[\\/]/.test(rest);
      const isUrl = rest.startsWith("//");
      if (isSourceCommitSlug(slug) && knownSlugs.has(slug) && !isWindowsDrive && !isUrl && rest.length > 0) {
        pushForSlug(slug, rest, normalized);
        continue;
      }
    }
    barePaths.push(normalized);
    if (sameRepoSlugValue !== null) {
      pushForSlug(sameRepoSlugValue, normalized, normalized);
    }
  }

  return { bySlug, barePaths };
}

/**
 * Returns sorted source repo slugs marked `pending` when `audit.code_status` is `"pending"` or `"partial"`.
 * @param {Pick<AuditDoc, "code_status" | "source_statuses">} audit
 * @returns {string[]}
 */
export function pendingCodeAuditRepos(audit) {
  if (audit.code_status !== "pending" && audit.code_status !== "partial") return [];
  /** @type {string[]} */
  const pending = [];
  for (const entry of audit.source_statuses ?? []) {
    const eq = entry.indexOf("=");
    if (eq > 0 && entry.slice(eq + 1) === "pending") {
      pending.push(entry.slice(0, eq));
    }
  }
  return pending.sort(byCodeUnit);
}

/**
 * Whether an audit still has a pending Shift-Left code audit (`code_status: "pending"`, or
 * `"partial"` with any `pending` repo in `source_statuses`).
 * @param {Pick<AuditDoc, "code_status" | "source_statuses">} audit
 * @returns {boolean}
 */
export function hasPendingCodeAudit(audit) {
  if (audit.code_status === "pending") return true;
  return audit.code_status === "partial" && pendingCodeAuditRepos(audit).length > 0;
}

/**
 * Whether a shipped audit skipped code auditing (`code_status === "unconfigured"`, or
 * `"partial"` with `unavailable` / `empty_diff` repos in `source_statuses`).
 * @param {Pick<AuditDoc, "code_status" | "source_statuses">} audit
 * @returns {boolean}
 */
export function hasSkippedCodeAudit(audit) {
  if (audit.code_status === "unconfigured") return true;
  if (audit.code_status !== "partial") return false;
  return (audit.source_statuses ?? []).some((entry) => {
    const eq = entry.indexOf("=");
    if (eq <= 0) return false;
    const status = entry.slice(eq + 1);
    return status === "unavailable" || status === "empty_diff";
  });
}

/**
 * Deterministically sorts plan synthesis and CLI warnings by `code` and identifying facts.
 * @template {{ code: string, task_id?: string, slug?: string, rule_id?: string, feature?: string, case_id?: string, impact_id?: string, target?: string, path?: string, release_id?: string, ref?: string }} T
 * @param {readonly T[]} warnings
 * @returns {T[]}
 */
export function sortPlanWarnings(warnings) {
  return [...warnings].sort(
    (a, b) =>
      byCodeUnit(a.code, b.code)
      || byCodeUnit(a.task_id ?? "", b.task_id ?? "")
      || byCodeUnit(a.slug ?? "", b.slug ?? "")
      || byCodeUnit(a.impact_id ?? "", b.impact_id ?? "")
      || byCodeUnit(a.target ?? "", b.target ?? "")
      || byCodeUnit(a.path ?? "", b.path ?? "")
      || byCodeUnit(a.rule_id ?? "", b.rule_id ?? "")
      || byCodeUnit(a.feature ?? "", b.feature ?? "")
      || byCodeUnit(a.case_id ?? "", b.case_id ?? "")
      || byCodeUnit(a.release_id ?? "", b.release_id ?? "")
      || byCodeUnit(a.ref ?? "", b.ref ?? ""),
  );
}

/**
 * @param {ReadonlySet<string> | readonly string[]} value
 * @returns {ReadonlySet<string>}
 */
function toReadonlySet(value) {
  return Array.isArray(value) ? new Set(value) : /** @type {ReadonlySet<string>} */ (value);
}

/**
 * @param {AuditDoc} audit
 * @param {string} caseFeature
 * @param {ReadonlySet<string>} ruleIds
 * @param {ReadonlySet<string>} ruleFeatures
 * @returns {boolean}
 */
function auditScopeMatchesCase(audit, caseFeature, ruleIds, ruleFeatures) {
  if (audit.features_touched.length === 0 && audit.rules_touched.length === 0) return true;
  for (const f of audit.features_touched) {
    if (f === caseFeature || ruleFeatures.has(f)) return true;
  }
  for (const r of audit.rules_touched) {
    if (ruleIds.has(r)) return true;
  }
  return false;
}

/**
 * @param {Map<string, Set<string>>} map
 * @param {string} key
 * @param {string} value
 */
function addToSetMap(map, key, value) {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(value);
}

/**
 * Formats a `resolved:test-hint` finding's summary and body into one canonical hint line.
 * @param {string} summary
 * @param {string} body
 * @returns {string}
 */
export function formatHintText(summary, body) {
  const s = canonicalText(summary);
  const b = canonicalText(body);
  if (!b || b === s) return s;
  if (!s) return b;
  return `${s} — ${b}`;
}

/**
 * @param {ReadonlyMap<string, CaseProofVerdict> | Readonly<Record<string, CaseProofVerdict>> | null | undefined} verdicts
 * @param {string} caseId
 * @returns {CaseProofVerdict | null}
 */
function readProofVerdict(verdicts, caseId) {
  if (!verdicts) return null;
  if (verdicts instanceof Map) return verdicts.get(caseId) ?? null;
  return Object.hasOwn(verdicts, caseId) ? /** @type {Readonly<Record<string, CaseProofVerdict>>} */ (verdicts)[caseId] : null;
}
