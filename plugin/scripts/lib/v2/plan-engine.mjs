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
import { compareRules } from "./rule-compare.mjs";
import { EDGE_ACTION } from "./schema.mjs";
import { implicatesMatchesCase } from "./audit-schema.mjs";
import { normalizeTouchedCodePath } from "./audit-parse.mjs";
import { canonicalText } from "./parse.mjs";

/** @import { Graph } from "./graph.mjs" */
/** @import { ImpactAction } from "./schema.mjs" */
/** @import { AuditDoc } from "./audit-parse.mjs" */
/** @import { Disposition, Priority, RiskTier } from "./plan-schema.mjs" */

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
 *   priority: Priority,
 *   open_regressions: boolean,
 *   proof_rejection_reasons: string[],
 * }} PlanCaseClassification
 */

/**
 * Status of optional `--base <ref>` graph loading passed into `synthesizePlan`.
 * @typedef {{ status: "none" | "ok" } | { status: "base_graph_absent", ref: string, hint?: string }} BaseGraphStatus
 */

/**
 * Per-task staleness entry passed through by `synthesizePlan`.
 * @typedef {{
 *   task_id: string,
 *   status: string,
 *   drifted_files: string[],
 * }} TaskStalenessEntry
 */

/**
 * One prioritized Test Case row in `SynthesizedPlan.cases`.
 * @typedef {{
 *   id: string,
 *   feature: string,
 *   path: string,
 *   priority: Priority,
 *   risk_tier: RiskTier,
 *   disposition: Disposition,
 *   actions: ImpactAction[],
 *   min_hop: number | null,
 *   collision: boolean,
 *   collision_reasons: string[],
 *   automates: string[],
 *   source_tasks: string[],
 *   proof_rejection_reasons: string[],
 * }} PlanCaseRow
 */

/**
 * Priority and disposition counts for a synthesized release plan.
 * @typedef {{
 *   total: number,
 *   P0: number,
 *   P1: number,
 *   P2: number,
 *   manual_required: number,
 *   automated_conditional: number,
 *   verified_skip: number,
 * }} PlanCounts
 */

/**
 * White-box test hint aggregated from `[resolved:test-hint]` findings.
 * @typedef {{
 *   task_id: string,
 *   finding_id: string,
 *   features: string[],
 *   text: string,
 * }} PlanTestHint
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

/**
 * Structured warning emitted during plan risk synthesis.
 * @typedef {{
 *   code: string,
 *   hint: string,
 *   ref?: string,
 *   task_id?: string,
 *   rule_id?: string,
 *   feature?: string,
 *   case_id?: string,
 * }} PlanSynthesisWarning
 */

/**
 * Input to `synthesizePlan`.
 * @typedef {{
 *   targetGraph: Graph,
 *   baseGraph?: Graph | null,
 *   baseStatus?: BaseGraphStatus | null,
 *   audits: readonly AuditDoc[],
 *   includeCases?: readonly string[],
 *   includeFeatures?: readonly string[],
 *   unauditedFiles?: readonly string[],
 *   staleness?: readonly TaskStalenessEntry[],
 *   proofVerdicts?: ReadonlyMap<string, CaseProofVerdict> | Readonly<Record<string, CaseProofVerdict>> | null,
 * }} SynthesizePlanInput
 */

/**
 * Synthesized release risk matrix and non-case diagnostics.
 * @typedef {{
 *   counts: PlanCounts,
 *   cases: PlanCaseRow[],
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

/** @type {Readonly<Record<Priority, number>>} */
const PRIORITY_RANK = Object.freeze({ P0: 0, P1: 1, P2: 2 });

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
    const scopeMatches = auditScopeMatchesCase(audit, tc.feature, ruleIds, ruleFeatures);
    for (const finding of audit.findings) {
      if (finding.status === "open") {
        if (finding.prefix === "C") {
          if (implicatesMatchesCase(finding, tc.feature, ruleIds, ruleFeatures)) {
            const reasonCode = `conflict_open:${finding.id}`;
            if (!found.has(reasonCode)) found.set(reasonCode, { reasonCode, findingId: finding.id });
          }
        } else if (scopeMatches) {
          const reasonCode = `regression_open:${finding.id}`;
          if (!found.has(reasonCode)) found.set(reasonCode, { reasonCode, findingId: finding.id });
        }
      } else if (finding.prefix === "W" && finding.status === "resolved:defect" && scopeMatches) {
        const reasonCode = `unfixed_defect:${finding.id}`;
        if (!found.has(reasonCode)) found.set(reasonCode, { reasonCode, findingId: finding.id });
      }
    }
  }

  return [...found.values()].sort((a, b) => byCodeUnit(a.reasonCode, b.reasonCode));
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
 * Derives final priority (`P0 | P1 | P2`) from `(risk_tier, disposition)`.
 * @param {RiskTier} riskTier
 * @param {Disposition} disposition
 * @returns {Priority}
 */
export function derivePriority(riskTier, disposition) {
  return disposition === "manual_required" ? riskTier : "P2";
}

/**
 * Classifies one candidate Test Case using the single truth table, calling
 * `hasBlockingAuditRegression` unconditionally so static `automates` cannot mask regressions.
 * @param {ClassifyPlanCaseInput} input
 * @returns {PlanCaseClassification}
 */
export function classifyPlanCase({ tc, risk_tier, collision, neighborhood, audits, proofVerdict = null }) {
  const open_regressions = hasBlockingAuditRegression(tc, neighborhood, audits);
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
    for (const reg of findBlockingAuditRegressions(tc, neighborhood, audits)) {
      rejectionReasons.add(reg.reasonCode);
    }
  }

  return {
    risk_tier,
    disposition,
    priority: derivePriority(risk_tier, disposition),
    open_regressions,
    proof_rejection_reasons: [...rejectionReasons].sort(byCodeUnit),
  };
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
  includeCases = [],
  includeFeatures = [],
  unauditedFiles = [],
  staleness = [],
  proofVerdicts = null,
}) {
  const analysisGraph = baseGraph ? union(baseGraph, targetGraph) : targetGraph;
  const sortedAudits = [...audits].sort((a, b) => byCodeUnit(a.task_id, b.task_id));

  /** @type {PlanSynthesisWarning[]} */
  const warnings = [];
  if (baseStatus?.status === "base_graph_absent") {
    warnings.push({
      code: "base_graph_absent",
      ref: baseStatus.ref,
      hint: baseStatus.hint ?? `\`${baseStatus.ref}\` has no v2 .qa/ tree; falling back to target graph without base comparison.`,
    });
  }

  /** @type {Map<string, {
   *   riskTier: RiskTier,
   *   minHop: number | null,
   *   actions: Set<ImpactAction>,
   *   sourceTasks: Set<string>,
   *   edgeSourceTasks: Map<string, Set<string>>,
   *   viaRules: Set<string>,
   * }>} */
  const candidates = new Map();
  /** @type {Set<string>} */
  const uncoveredAffectedRules = new Set();

  /**
   * @param {string} caseId
   */
  const ensureCandidate = (caseId) => {
    let entry = candidates.get(caseId);
    if (!entry) {
      entry = {
        riskTier: "P1",
        minHop: null,
        actions: new Set(),
        sourceTasks: new Set(),
        edgeSourceTasks: new Map(),
        viaRules: new Set(),
      };
      candidates.set(caseId, entry);
    }
    return entry;
  };

  /**
   * @param {string} caseId
   * @param {RiskTier} riskTier
   * @param {number | null} hop
   * @param {ImpactAction | null} action
   * @param {string | null} taskId
   * @param {string | null} viaRule
   */
  const recordCaseHit = (caseId, riskTier, hop, action, taskId, viaRule) => {
    const entry = ensureCandidate(caseId);
    if (riskTier === "P0") entry.riskTier = "P0";
    if (hop !== null && (entry.minHop === null || hop < entry.minHop)) entry.minHop = hop;
    if (action !== null) entry.actions.add(action);
    if (taskId !== null) entry.sourceTasks.add(taskId);
    if (viaRule !== null) {
      entry.viaRules.add(viaRule);
      if (taskId !== null) addToSetMap(entry.edgeSourceTasks, caseId, taskId);
    }
  };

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
          recordCaseHit(
            caseId,
            reason.hop === 0 ? "P0" : "P1",
            reason.hop,
            reason.action,
            null,
            reason.via_rule,
          );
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
        for (const reason of reasons) {
          const baseTier = reason.edge === "verifies" && reason.hop === 0 ? "P0" : "P1";
          recordCaseHit(caseId, baseTier, reason.hop, reason.action, audit.task_id, reason.via_rule);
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
            recordCaseHit(node.id, "P1", null, null, audit.task_id, null);
          }
        }
      }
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
      recordCaseHit(caseId, "P1", null, null, null, null);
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
          recordCaseHit(node.id, "P1", null, null, null, null);
        }
      }
    }
  }

  // 4. Three-rule Graph/Behavioral Collisions.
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

  // Rule 3 escalates all targetGraph cases on an unscoped-overlapping Feature even if not yet in `candidates`.
  for (const feature of unscopedOverlappingFeatures) {
    for (const node of targetGraph.nodes) {
      if (node.kind === "case" && node.feature === feature) {
        ensureCandidate(node.id);
      }
    }
  }

  // 5. Build, classify, and sort output case rows.
  /** @type {PlanCaseRow[]} */
  const cases = [];
  for (const [caseId, entry] of candidates) {
    const caseNode = lookup(targetGraph, caseId);
    if (caseNode?.kind !== "case") continue;

    /** @type {Set<string>} */
    const collisionReasons = new Set();
    // Rule 1: Shared Rule / forwardClosure overlap.
    for (const viaRule of entry.viaRules) {
      if (sharedRules.has(viaRule)) {
        collisionReasons.add(`shared_rule:${viaRule}`);
      }
    }
    // Rule 2: Shared Multi-Rule Case overlap across verifies/requires/observed_via edges.
    if ((entry.edgeSourceTasks.get(caseId)?.size ?? 0) >= 2) {
      collisionReasons.add("shared_case");
    }
    // Rule 3: Unscoped Feature overlap.
    if (unscopedOverlappingFeatures.has(caseNode.feature)) {
      collisionReasons.add(`unscoped_feature_overlap:${caseNode.feature}`);
    }

    const collision = collisionReasons.size > 0;
    /** @type {RiskTier} */
    const riskTier = collision ? "P0" : entry.riskTier;
    const neighborhood = collectCaseNeighborhood(analysisGraph, caseId);
    const proofVerdict = readProofVerdict(proofVerdicts, caseId);
    const classified = classifyPlanCase({
      tc: caseNode,
      risk_tier: riskTier,
      collision,
      neighborhood,
      audits: sortedAudits,
      proofVerdict,
    });

    cases.push({
      id: caseNode.id,
      feature: caseNode.feature,
      path: caseNode.path,
      priority: classified.priority,
      risk_tier: classified.risk_tier,
      disposition: classified.disposition,
      actions: [...entry.actions].sort(byCodeUnit),
      min_hop: entry.minHop,
      collision,
      collision_reasons: [...collisionReasons].sort(byCodeUnit),
      automates: [...caseNode.automates],
      source_tasks: [...entry.sourceTasks].sort(byCodeUnit),
      proof_rejection_reasons: classified.proof_rejection_reasons,
    });
  }

  cases.sort(
    (a, b) =>
      PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]
      || (a.min_hop ?? Number.POSITIVE_INFINITY) - (b.min_hop ?? Number.POSITIVE_INFINITY)
      || byCodeUnit(a.id, b.id),
  );

  /** @type {PlanCounts} */
  const counts = {
    total: cases.length,
    P0: 0,
    P1: 0,
    P2: 0,
    manual_required: 0,
    automated_conditional: 0,
    verified_skip: 0,
  };
  for (const c of cases) {
    counts[c.priority]++;
    counts[c.disposition]++;
  }

  /** @type {FileOverlap[]} */
  const fileOverlaps = [...fileTasks]
    .filter(([, tasks]) => tasks.size >= 2)
    .map(([path, tasks]) => ({ path, tasks: [...tasks].sort(byCodeUnit) }))
    .sort((a, b) => byCodeUnit(a.path, b.path));

  unscopedFeatureRisks.sort(
    (a, b) => byCodeUnit(a.task_id, b.task_id) || byCodeUnit(a.feature, b.feature),
  );
  testHints.sort(
    (a, b) => byCodeUnit(a.task_id, b.task_id) || byCodeUnit(a.finding_id, b.finding_id),
  );
  const sortedUnauditedFiles = [...new Set(unauditedFiles.map(normalizeTouchedCodePath).filter(Boolean))].sort(byCodeUnit);
  const sortedStaleness = [...staleness]
    .map((s) => ({ ...s, drifted_files: [...s.drifted_files].sort(byCodeUnit) }))
    .sort((a, b) => byCodeUnit(a.task_id, b.task_id));

  warnings.sort(
    (a, b) =>
      byCodeUnit(a.code, b.code)
      || byCodeUnit(a.task_id ?? "", b.task_id ?? "")
      || byCodeUnit(a.rule_id ?? "", b.rule_id ?? "")
      || byCodeUnit(a.feature ?? "", b.feature ?? "")
      || byCodeUnit(a.case_id ?? "", b.case_id ?? "")
      || byCodeUnit(a.ref ?? "", b.ref ?? ""),
  );

  return {
    counts,
    cases,
    test_hints: testHints,
    uncovered_affected_rules: [...uncoveredAffectedRules].sort(byCodeUnit),
    unscoped_feature_risks: unscopedFeatureRisks,
    file_overlaps: fileOverlaps,
    unaudited_files: sortedUnauditedFiles,
    unaudited_rules: unauditedRules,
    task_staleness: sortedStaleness,
    warnings,
  };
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
 * @param {string} summary
 * @param {string} body
 * @returns {string}
 */
function formatHintText(summary, body) {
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
