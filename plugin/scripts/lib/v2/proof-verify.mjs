// @ts-check
// Pure fail-closed `--proof <file>` verification engine (Wave 3b §6):
// raw `### tc_<8>` block comparison, transitive `depends_on` Rule neighborhood stability,
// automation/case pass qualification, and Checks (a)/(b)/(c). No I/O.
import { splitFile } from "../markdown.mjs";
import { byCodeUnit, inbound, lookup, outbound, union } from "./graph.mjs";
import { CASE_ID } from "./keys.mjs";
import { normalizeText } from "./parse.mjs";
import { compareRules } from "./rule-compare.mjs";
import { fileKind, stripCaseYamlKeys, toPosix } from "./schema.mjs";
import { collectCaseNeighborhood, findBlockingAuditRegressions } from "./plan-engine.mjs";

/** @import { Graph } from "./graph.mjs" */
/** @import { AuditDoc } from "./audit-parse.mjs" */
/** @import { AutomationProofEntry, CaseProofEntry, ProofPayload } from "./plan-schema.mjs" */
/** @import { CaseProofVerdict } from "./plan-engine.mjs" */

/**
 * Canonical `### tc_<8>` Markdown block slice extracted from a `.qa/features/<f>/<scenario>.md` file.
 * @typedef {{
 *   feature: string,
 *   rawBlock: string,
 * }} RawCaseBlock
 */

/**
 * Input to `verifyPlanProof`.
 * @typedef {{
 *   proof?: ProofPayload | null,
 *   proofPinClean: boolean,
 *   proofPinReasons?: readonly string[],
 *   proofGraph?: Graph | null,
 *   proofRawBlocks?: ReadonlyMap<string, RawCaseBlock> | Readonly<Record<string, RawCaseBlock>> | null,
 *   targetGraph: Graph,
 *   targetRawBlocks: ReadonlyMap<string, RawCaseBlock> | Readonly<Record<string, RawCaseBlock>>,
 *   audits: readonly AuditDoc[],
 *   planCases: readonly { id: string, feature?: string, automates?: readonly string[] }[],
 * }} VerifyPlanProofInput
 */

const HEADING = /^### (.*)$/;
const SECTION_BOUNDARY = /^#{1,2}(?:\s|$)/;

/**
 * Extracts `{ feature, rawBlock }` slices for every `### tc_<8>` block in a case scenario file,
 * matching `parse.mjs:parseFile` section/fence boundaries without mutating `CaseNode`.
 * @param {string} relPath
 * @param {string} text
 * @returns {Map<string, RawCaseBlock>}
 */
export function extractRawCaseBlocks(relPath, text) {
  const path = toPosix(relPath);
  const file = fileKind(path);
  /** @type {Map<string, RawCaseBlock>} */
  const blocks = new Map();
  if (file?.kind !== "case") return blocks;

  const normalized = normalizeText(text);
  const lines = normalized.split("\n");
  const split = splitFile(normalized);
  const fences = split.elements.filter((el) => el.kind === "fence");
  const bodyFrom = split.frontmatter ? split.frontmatter.endLine : 0;
  const isFenced = (/** @type {number} */ idx) => fences.some((f) => idx >= f.line - 1 && idx <= f.endLine - 1);
  const starts = split.elements
    .filter((el) => el.kind === "heading" && el.level === 3 && HEADING.test(lines[el.line - 1]))
    .map((el) => el.line - 1);
  /** @type {number[]} */
  const stops = [];
  if (!(lines[0] === "---" && split.frontmatter === null)) {
    for (let i = bodyFrom; i < lines.length; i++) {
      if (!isFenced(i) && SECTION_BOUNDARY.test(lines[i])) stops.push(i);
    }
  }

  for (let n = 0; n < starts.length; n++) {
    const start = starts[n];
    const nextStart = n + 1 < starts.length ? starts[n + 1] : lines.length;
    const nextStop = stops.find((s) => s > start) ?? lines.length;
    const end = Math.min(nextStart, nextStop);
    const heading = (/** @type {RegExpMatchArray} */ (lines[start].match(HEADING)))[1].trim();
    const id = heading.split(/\s+/)[0] ?? "";
    if (!CASE_ID.test(id) || blocks.has(id)) continue;
    const rawBlock = lines.slice(start, end).join("\n").replace(/\n+$/, "");
    blocks.set(id, { feature: file.feature, rawBlock });
  }

  return blocks;
}

/**
 * Executes the 5-step fail-closed `--proof` verification pipeline for candidate `planCases`.
 * Returns a `Map` keyed by case ID in `byCodeUnit` order with `{ qualified, proof_rejection_reasons }`.
 * @param {VerifyPlanProofInput} input
 * @returns {Map<string, CaseProofVerdict>}
 */
export function verifyPlanProof({
  proof = null,
  proofPinClean,
  proofPinReasons = [],
  proofGraph = null,
  proofRawBlocks = null,
  targetGraph,
  targetRawBlocks,
  audits,
  planCases,
}) {
  const sortedCases = [...planCases].sort((a, b) => byCodeUnit(a.id, b.id));
  /** @type {Map<string, CaseProofVerdict>} */
  const verdicts = new Map();

  const mergedGraph = proofGraph ? union(proofGraph, targetGraph) : targetGraph;
  const changedSinceProof = proofGraph
    ? new Set(compareRules(proofGraph, targetGraph).filter((c) => c.class !== "moved").map((c) => c.id))
    : new Set();

  /** @type {Map<string, AutomationProofEntry>} */
  const automationByKey = new Map();
  /** @type {Map<string, CaseProofEntry>} */
  const caseById = new Map();
  if (proof) {
    for (const a of proof.automations) automationByKey.set(a.key, a);
    for (const c of proof.cases) caseById.set(c.id, c);
  }

  const pinHealthy = proofPinClean && proof !== null && proofGraph !== null;

  for (const tc of sortedCases) {
    /** @type {Set<string>} */
    const reasons = new Set();

    // Step 1: Commit & Clean Non-.qa/ Tree Pin.
    if (!proofPinClean) {
      if (proofPinReasons.length > 0) {
        for (const r of proofPinReasons) reasons.add(r);
      } else {
        reasons.add("proof_not_pinned");
      }
    } else if (!proof || !proofGraph) {
      reasons.add("proof_not_pinned");
    }

    const targetNode = lookup(targetGraph, tc.id);
    const tcFeature = targetNode?.kind === "case" ? targetNode.feature : (tc.feature ?? "");
    const automates = targetNode?.kind === "case" ? targetNode.automates : (tc.automates ?? []);

    const { ruleIds: ancestorRuleIds, ruleFeatures: ancestorRuleFeatures } = collectCaseNeighborhood(mergedGraph, tc.id);

    if (pinHealthy) {
      // Step 2: Case Identity & Raw `### tc_<8>` Block Comparison.
      const proofBlock = readRawBlock(proofRawBlocks, tc.id);
      const targetBlock = readRawBlock(targetRawBlocks, tc.id);
      if (
        !proofBlock
        || !targetBlock
        || proofBlock.feature !== targetBlock.feature
        || proofBlock.feature !== tcFeature
        || stripCaseYamlKeys(proofBlock.rawBlock, ["priority"]) !== stripCaseYamlKeys(targetBlock.rawBlock, ["priority"])
      ) {
        reasons.add("case_block_changed");
      }

      // Step 3: Transitive `depends_on` Rule Neighborhood Stability.
      for (const ruleId of [...ancestorRuleIds].sort(byCodeUnit)) {
        if (changedSinceProof.has(ruleId)) {
          reasons.add(`rule_neighborhood_changed:${ruleId}`);
        }
      }

      // Step 4 & Check (a): Pass Qualification & Self-Failures.
      if (automates.length > 0) {
        for (const key of automates) {
          const entry = automationByKey.get(key);
          if (!entry) {
            reasons.add(`missing_automation_proof:${key}`);
          } else if (entry.status !== "passed") {
            reasons.add(`automation_not_passed:${key}:${entry.status}`);
          }
        }
        const caseEntry = caseById.get(tc.id);
        if (caseEntry && caseEntry.status !== "passed") {
          reasons.add(`case_not_passed:${caseEntry.status}`);
        }
      } else {
        const caseEntry = caseById.get(tc.id);
        if (!caseEntry) {
          reasons.add("case_proof_missing");
        } else if (caseEntry.status !== "passed") {
          reasons.add(`case_not_passed:${caseEntry.status}`);
        }
      }

      // Step 5 Check (c): Sibling Verification Failures.
      const verifiedRules = new Set(outbound(targetGraph, tc.id, "verifies").map((e) => e.to));
      for (const ruleId of verifiedRules) {
        for (const edge of inbound(targetGraph, ruleId, "verifies")) {
          if (edge.from === tc.id) continue;
          const sibling = lookup(targetGraph, edge.from);
          if (sibling?.kind !== "case") continue;
          const sibCase = caseById.get(sibling.id);
          if (sibCase && (sibCase.status === "failed" || sibCase.status === "blocked")) {
            reasons.add(`sibling_case_failed:${sibling.id}`);
          }
          for (const key of sibling.automates) {
            const sibAuto = automationByKey.get(key);
            if (sibAuto && (sibAuto.status === "failed" || sibAuto.status === "blocked")) {
              reasons.add(`sibling_automation_failed:${key}:${sibAuto.status}`);
            }
          }
        }
      }
    }

    // Step 5 Check (b): Included-audit open risks & unfixed defects (always evaluated fail-closed).
    const regressions = findBlockingAuditRegressions(
      { feature: tcFeature },
      { ruleIds: ancestorRuleIds, ruleFeatures: ancestorRuleFeatures },
      audits,
    );
    for (const reg of regressions) {
      reasons.add(reg.reasonCode);
    }

    verdicts.set(tc.id, {
      qualified: pinHealthy && reasons.size === 0,
      proof_rejection_reasons: [...reasons].sort(byCodeUnit),
    });
  }

  return verdicts;
}

/**
 * @param {ReadonlyMap<string, RawCaseBlock> | Readonly<Record<string, RawCaseBlock>> | null | undefined} blocks
 * @param {string} caseId
 * @returns {RawCaseBlock | null}
 */
function readRawBlock(blocks, caseId) {
  if (!blocks) return null;
  if (blocks instanceof Map) return blocks.get(caseId) ?? null;
  return Object.hasOwn(blocks, caseId) ? /** @type {Readonly<Record<string, RawCaseBlock>>} */ (blocks)[caseId] : null;
}
