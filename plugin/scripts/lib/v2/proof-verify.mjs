// @ts-check
// Pure fail-closed `--proof <file>` verification engine (Wave 3b §6):
// raw `### tc_<8>` block comparison, transitive `depends_on` Rule neighborhood stability,
// automation/case pass qualification, and Checks (a)/(b)/(c). A manual pass counts only for the text it
// was run with, and only when every mock was named (`manualPassProblems`, ADR-0096). A "Repeat for" case passes only with
// every row of its table passed, and a failed or blocked row holds only the Rules it checks. No I/O.
import { scanBlocks } from "./block-scan.mjs";
import { caseDigest } from "./case-digest.mjs";
import { byCodeUnit, inbound, lookup, outbound, union } from "./graph.mjs";
import { compareRules } from "./rule-compare.mjs";
import { caseRows, heldRules, rowShortfalls, worstStatus } from "./row-results.mjs";
import { fileKind, toPosix } from "./schema.mjs";
import { collectCaseNeighborhood, findBlockingAuditRegressions } from "./plan-engine.mjs";

/** @import { Graph } from "./graph.mjs" */
/** @import { AuditDoc } from "./audit-parse.mjs" */
/** @import { AutomationProofEntry, CaseProofEntry, ProofPayload } from "./plan-schema.mjs" */
/** @import { CaseProofVerdict } from "./plan-engine.mjs" */
/** @import { RepeatSection } from "./repeat-table.mjs" */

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
 *   version?: number,
 * }} VerifyPlanProofInput
 */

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

  const scanned = scanBlocks(text);
  for (const block of scanned.blocks) {
    if (block.kind !== "case" || !block.isValidId || blocks.has(block.id)) continue;
    blocks.set(block.id, { feature: file.feature, rawBlock: block.rawBlock });
  }

  return blocks;
}

/**
 * Why a manual pass can't count, each with what to do about it.
 * @type {Readonly<Record<"case_digest_missing" | "case_digest_differs" | "mock_not_named", string>>}
 */
export const MANUAL_PASS_PROBLEMS = Object.freeze({
  case_digest_missing: "The record of this pass doesn't say which text was run: an older version of qa-skills made it, or it was written by hand. Run the whole Test Case again with `/qa-execute`, by its ID. `--rerun` keeps a pass, so it doesn't help here.",
  case_digest_differs: "This pass was run with another text than the Test Case has at the released commit. Commit the text you want to release, or undo its change, then run the whole Test Case again with `/qa-execute`, by its ID. `--rerun` keeps a pass, so it doesn't help here.",
  mock_not_named: "The Tester mocked an endpoint that neither the Test Case nor the team's Conventions name, so this pass doesn't show how the application works. The record lists it under `routes` with `named: false`. Write the endpoint's path in the Test Case or in the Conventions and commit it, or see that the run needs no such mock, then run the whole Test Case again with `/qa-execute`, by its ID. `--rerun` keeps a pass, so it doesn't help here.",
});

/**
 * Why a manual pass doesn't count for the released commit: the one place that decides it. Empty when
 * it counts, and for a result that is no pass, which is judged by its status. Every result that gives
 * a row must have been run with the text at that commit, and with no mock that nothing named. A row the table doesn't have counts for nothing.
 * @param {CaseProofEntry} entry
 * @param {{ block: RawCaseBlock | null, table: RepeatSection | null }} released The Case at the
 *   released commit, `null` when it isn't there, and its table.
 * @returns {Array<keyof typeof MANUAL_PASS_PROBLEMS>}
 */
export function manualPassProblems(entry, { block, table }) {
  if (entry.status !== "passed") return [];
  const rows = entry.rows?.filter(({ name }) => !table || table.rows.some((row) => row.name === name));
  const digests = [
    ...(rows ?? []).map((row) => row.case_digest),
    ...(!rows || entry.case_digest !== undefined ? [entry.case_digest] : []),
  ];
  const released = block && caseDigest(block.rawBlock);
  /** @type {Array<keyof typeof MANUAL_PASS_PROBLEMS>} */
  const problems = [];
  if (digests.includes(undefined)) problems.push("case_digest_missing");
  if (digests.some((digest) => digest !== undefined && digest !== released)) problems.push("case_digest_differs");
  if ([...(rows ?? []), entry].some((result) => result.unnamed_mocks?.length)) problems.push("mock_not_named");
  return problems;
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
  version = 0,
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

  const passProblems = (/** @type {CaseProofEntry} */ entry) => manualPassProblems(entry, {
    block: readRawBlock(proofRawBlocks, entry.id),
    table: caseRows(targetGraph, entry.id, version).table,
  });
  /** A pass that doesn't count clears no failure either, so the result it replaced stands. @param {string} id */
  const standingResult = (id) => {
    const entry = caseById.get(id);
    return entry?.replaced_status && passProblems(entry).length > 0 ? { ...entry, status: entry.replaced_status } : entry;
  };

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
        || caseDigest(proofBlock.rawBlock) !== caseDigest(targetBlock.rawBlock)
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
      const { table } = caseRows(targetGraph, tc.id, version);
      if (automates.length > 0) {
        for (const key of automates) {
          const entry = automationByKey.get(key);
          if (!entry) {
            reasons.add(`missing_automation_proof:${key}`);
            continue;
          }
          if (entry.status !== "passed") {
            reasons.add(`automation_not_passed:${key}:${entry.status}`);
          }
          // A test that reports no row names has one result, so it has no rows to check.
          for (const { name, status } of rowShortfalls(entry, table)) {
            reasons.add(status === null ? `automation_row_missing:${key}:${name}` : `automation_row_not_passed:${key}:${name}:${status}`);
          }
        }
        // A manual pass proves nothing here, so one that doesn't count matters only for what it replaced.
        const claimed = caseById.get(tc.id);
        const caseEntry = standingResult(tc.id);
        if (claimed && caseEntry !== claimed) {
          for (const problem of passProblems(claimed)) reasons.add(problem);
        }
        if (caseEntry && caseEntry.status !== "passed") {
          reasons.add(`case_not_passed:${caseEntry.status}`);
        }
        // A Tester may have re-run only some rows beside the test, so only a bad row counts here.
        for (const { name, status } of caseEntry ? rowShortfalls(caseEntry, null) : []) {
          reasons.add(`case_row_not_passed:${name}:${status}`);
        }
      } else {
        const caseEntry = caseById.get(tc.id);
        if (!caseEntry) {
          reasons.add("case_proof_missing");
        } else {
          if (caseEntry.status !== "passed") {
            reasons.add(`case_not_passed:${caseEntry.status}`);
          }
          for (const problem of passProblems(caseEntry)) reasons.add(problem);
          if (table && !caseEntry.rows) reasons.add("case_rows_missing");
          for (const { name, status } of rowShortfalls(caseEntry, table)) {
            reasons.add(status === null ? `case_row_missing:${name}` : `case_row_not_passed:${name}:${status}`);
          }
        }
      }

      // Step 5 Check (c): Sibling Verification Failures.
      const verifiedRules = new Set(outbound(targetGraph, tc.id, "verifies").map((e) => e.to));
      for (const ruleId of verifiedRules) {
        for (const edge of inbound(targetGraph, ruleId, "verifies")) {
          if (edge.from === tc.id) continue;
          const sibling = lookup(targetGraph, edge.from);
          if (sibling?.kind !== "case") continue;
          const of = caseRows(targetGraph, sibling.id, version);
          if (heldRules(standingResult(sibling.id), of).has(ruleId)) {
            reasons.add(`sibling_case_failed:${sibling.id}`);
          }
          for (const key of sibling.automates) {
            const sibAuto = automationByKey.get(key);
            if (sibAuto && heldRules(sibAuto, of, { owesRows: true }).has(ruleId)) {
              const rows = rowShortfalls(sibAuto, of.table).map(({ status }) => status ?? "blocked");
              reasons.add(`sibling_automation_failed:${key}:${worstStatus([sibAuto.status, ...rows])}`);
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
