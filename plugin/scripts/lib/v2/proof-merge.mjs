// @ts-check
// Pure deterministic multi-run Execution proof merger (Wave 4 PR 3):
// merges parsed `.qa/executions/<run-id>.md` records into a `validateProofPayload`-compliant
// `ProofPayload`, refusing dirty trees (`execution_dirty_tree`), commit mismatches
// (`proof_commit_mismatch`), unparseable timestamps (`proof_invalid`), and empty merged
// payloads (`proof_empty`), while filtering manual `incomplete` / `skipped` statuses before
// `Date.parse(finished_at)` + worst-status deduplication. Pure: no I/O.
import { byCodeUnit } from "./graph.mjs";
import {
  AUTOMATION_PROOF_STATUSES,
  CASE_PROOF_STATUSES,
  validateProofPayload,
} from "./plan-schema.mjs";
import {
  isFullCommitSha,
  isValidCaseExecutionStatus,
  isValidExecutionCaseId,
} from "./execution-schema.mjs";

/** @import { ExecutionDoc, ExecutionRefusal } from "./execution-schema.mjs" */
/** @import { AutomationProofEntry, CaseProofEntry, ProofPayload } from "./plan-schema.mjs" */

/**
 * Result of `mergeExecutionProofs`.
 * @typedef {{ ok: true, proof: ProofPayload } | { ok: false, refusal: ExecutionRefusal }} MergeProofResult
 */

/** @type {Readonly<Record<string, number>>} */
const STATUS_SEVERITY = Object.freeze({
  failed: 5,
  blocked: 4,
  flaky: 3,
  skipped: 2,
  passed: 1,
});

/**
 * Merges one or more parsed `.qa/executions/<run-id>.md` documents into a single commit-pinned
 * `ProofPayload` validated via `plan-schema.mjs:validateProofPayload`.
 * @param {readonly ExecutionDoc[]} executions
 * @returns {MergeProofResult}
 */
export function mergeExecutionProofs(executions) {
  if (!Array.isArray(executions) || executions.length === 0) {
    return fail("proof_empty", "At least one execution record is required to build a proof payload.");
  }

  // Step 1: Refuse any dirty execution record first.
  for (let i = 0; i < executions.length; i++) {
    const exec = executions[i];
    if (!exec || typeof exec !== "object") {
      return fail("proof_invalid", `Execution record at index ${i} must be an object.`);
    }
    if (exec.dirty !== false) {
      if (exec.dirty === true) {
        return fail("execution_dirty_tree", `Execution record \`${String(exec.run_id ?? i)}\` was captured on a dirty working tree.`, {
          run_id: exec.run_id,
        });
      }
      return fail("proof_invalid", `Execution record \`${String(exec.run_id ?? i)}\` has invalid \`dirty\` flag.`, {
        run_id: exec.run_id,
      });
    }
  }

  // Step 2: Enforce identical full 40- or 64-hex `commit_sha` across all inputs.
  /** @type {string | null} */
  let commitSha = null;
  for (let i = 0; i < executions.length; i++) {
    const exec = executions[i];
    if (!isFullCommitSha(exec.commit_sha)) {
      return fail("proof_invalid", `Execution record \`${String(exec.run_id ?? i)}\` is missing a full 40- or 64-character hex \`commit_sha\`.`, {
        run_id: exec.run_id,
        field: "commit_sha",
      });
    }
    const sha = exec.commit_sha.toLowerCase();
    if (commitSha === null) {
      commitSha = sha;
    } else if (sha !== commitSha) {
      return fail(
        "proof_commit_mismatch",
        `Execution record \`${String(exec.run_id ?? i)}\` targets commit \`${sha}\`, expected \`${commitSha}\`.`,
        { run_id: exec.run_id, expected: commitSha, actual: sha },
      );
    }
  }

  // Step 3 & 4: Filter manual `incomplete` / `skipped` before deduplicating by latest
  // `Date.parse(finished_at)`, breaking ties by worst status (`failed > blocked > flaky > skipped > passed`).
  /** @type {Map<string, { key: string, status: AutomationProofEntry["status"], time: number }>} */
  const automationBest = new Map();
  /** @type {Map<string, { id: string, status: CaseProofEntry["status"], time: number }>} */
  const caseBest = new Map();

  for (const exec of executions) {
    if (!Array.isArray(exec.automations) || !Array.isArray(exec.cases)) {
      return fail("proof_invalid", `Execution record \`${String(exec.run_id)}\` must have \`automations\` and \`cases\` arrays.`, {
        run_id: exec.run_id,
      });
    }

    for (const entry of exec.automations) {
      if (!entry || typeof entry !== "object" || typeof entry.key !== "string" || entry.key.trim() === "") {
        return fail("proof_invalid", `Execution record \`${String(exec.run_id)}\` contains an automation entry with an invalid \`key\`.`, {
          run_id: exec.run_id,
        });
      }
      if (!/** @type {readonly string[]} */ (AUTOMATION_PROOF_STATUSES).includes(entry.status)) {
        return fail("proof_invalid", `Invalid automation status \`${String(entry.status)}\` for \`${entry.key}\`.`, {
          run_id: exec.run_id,
          key: entry.key,
          status: entry.status,
        });
      }
      const time = parseTimestamp(entry.finished_at);
      if (time === null) {
        return fail("proof_invalid", `Unparseable \`finished_at\` timestamp on automation \`${entry.key}\`.`, {
          run_id: exec.run_id,
          key: entry.key,
          finished_at: entry.finished_at,
        });
      }
      const candidate = { key: entry.key, status: entry.status, time };
      const current = automationBest.get(entry.key);
      if (!current || isPreferred(candidate, current)) {
        automationBest.set(entry.key, candidate);
      }
    }

    for (const entry of exec.cases) {
      if (!entry || typeof entry !== "object" || !isValidExecutionCaseId(entry.id)) {
        return fail("proof_invalid", `Execution record \`${String(exec.run_id)}\` contains a case entry with an invalid \`id\`.`, {
          run_id: exec.run_id,
        });
      }
      if (!isValidCaseExecutionStatus(entry.status)) {
        return fail("proof_invalid", `Invalid case status \`${String(entry.status)}\` for \`${entry.id}\`.`, {
          run_id: exec.run_id,
          id: entry.id,
          status: entry.status,
        });
      }
      const time = parseTimestamp(entry.finished_at);
      if (time === null) {
        return fail("proof_invalid", `Unparseable \`finished_at\` timestamp on case \`${entry.id}\`.`, {
          run_id: exec.run_id,
          id: entry.id,
          finished_at: entry.finished_at,
        });
      }
      // Omit non-proof statuses (`incomplete`, `skipped`) BEFORE deduplication so a later
      // `incomplete` never overwrites an earlier `failed` result.
      if (!/** @type {readonly string[]} */ (CASE_PROOF_STATUSES).includes(entry.status)) {
        continue;
      }
      const status = /** @type {CaseProofEntry["status"]} */ (entry.status);
      const candidate = { id: entry.id, status, time };
      const current = caseBest.get(entry.id);
      if (!current || isPreferred(candidate, current)) {
        caseBest.set(entry.id, candidate);
      }
    }
  }

  /** @type {AutomationProofEntry[]} */
  const automations = [...automationBest.values()]
    .map(({ key, status }) => ({ key, status }))
    .sort((a, b) => byCodeUnit(a.key, b.key));

  /** @type {CaseProofEntry[]} */
  const cases = [...caseBest.values()]
    .map(({ id, status }) => ({ id, status }))
    .sort((a, b) => byCodeUnit(a.id, b.id));

  // Step 5: Refuse empty merged payloads and validate via `validateProofPayload`.
  if (automations.length === 0 && cases.length === 0) {
    return fail("proof_empty", "Merged execution records contain no verifiable automation or case proof entries.");
  }

  const validated = validateProofPayload({
    commit_sha: /** @type {string} */ (commitSha),
    automations,
    cases,
  });
  if (!validated.ok) {
    return {
      ok: false,
      refusal: validated.refusal,
    };
  }
  return { ok: true, proof: validated.proof };
}

/**
 * @param {unknown} raw
 * @returns {number | null}
 */
function parseTimestamp(raw) {
  if (typeof raw !== "string" || raw.trim().length === 0) return null;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Returns true if `candidate` beats `current`: strictly newer timestamp wins; equal timestamp
 * breaks ties by worst status (`failed > blocked > flaky > skipped > passed`).
 * @param {{ status: string, time: number }} candidate
 * @param {{ status: string, time: number }} current
 * @returns {boolean}
 */
function isPreferred(candidate, current) {
  if (candidate.time !== current.time) {
    return candidate.time > current.time;
  }
  return (STATUS_SEVERITY[candidate.status] ?? 0) > (STATUS_SEVERITY[current.status] ?? 0);
}

/**
 * @param {string} code
 * @param {string} hint
 * @param {Record<string, unknown>} [extra]
 * @returns {{ ok: false, refusal: ExecutionRefusal }}
 */
function fail(code, hint, extra = {}) {
  return { ok: false, refusal: { code, ...extra, hint } };
}
