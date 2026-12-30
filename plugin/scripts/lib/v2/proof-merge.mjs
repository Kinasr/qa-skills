// @ts-check
// Pure deterministic multi-run Execution proof merger (Wave 4 PR 3):
// merges parsed `.qa/executions/<run-id>.md` records into a `validateProofPayload`-compliant
// `ProofPayload`, refusing dirty trees (`execution_dirty_tree`), commit mismatches
// (`proof_commit_mismatch`), unparseable timestamps (`proof_invalid`), and empty merged
// payloads (`proof_empty`), while leaving out what has no result (`incomplete`, and a manual `skipped`) before
// `Date.parse(finished_at)` + worst-status deduplication. A case that repeats for a table keeps the
// newest result of each row, so re-running some rows keeps the others. Each result keeps the digest of
// the text it was run with and the mocks nothing named, which `proof-verify.mjs` judges. Pure: no I/O.
import { byCodeUnit } from "./graph.mjs";
import { unnamedMocks } from "./mocked-routes.mjs";
import { worstStatus } from "./row-results.mjs";
import {
  AUTOMATION_PROOF_STATUSES,
  CASE_PROOF_STATUSES,
  validateProofPayload,
} from "./plan-schema.mjs";
import {
  isFullCommitSha,
  isValidAutomationExecutionStatus,
  isValidCaseExecutionStatus,
  isValidExecutionCaseId,
} from "./execution-schema.mjs";

/** @import { ExecutionAutomationRow, ExecutionCaseEntry, ExecutionDoc, ExecutionRefusal } from "./execution-schema.mjs" */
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
 * How a result came about: the digest of the text that was run, and the mocks that nothing named.
 * A record gives all its rows the same, since nothing says which row a mock was for.
 * @typedef {{ digest: string | undefined, unnamed: string[] }} CaseRunFacts
 */

/**
 * One record's result for a case, with its rows.
 * @typedef {CaseRunFacts & { status: string, time: number, rows: ReadonlyArray<{ name: string, status: string }> }} CaseResult
 */

/** @param {ExecutionCaseEntry} entry @param {number} time @returns {CaseResult} */
const caseResult = ({ status, case_digest, routes, rows }, time) =>
  ({ status, time, digest: case_digest, unnamed: unnamedMocks(routes), rows: rows ?? [] });

/** @param {string} status @returns {status is AutomationProofEntry["status"]} */
const isAutomationProof = (status) => /** @type {readonly string[]} */ (AUTOMATION_PROOF_STATUSES).includes(status);

/** @param {string} status */
const isCaseProof = (status) => /** @type {readonly string[]} */ (CASE_PROOF_STATUSES).includes(status);

/**
 * What a case's results say, oldest first: the newest result of each row, every row name seen, and
 * the newest result of the case. A result without rows replaces the rows before it. A row or case
 * with no result yet (`incomplete`, `skipped`) never replaces one.
 * @param {readonly CaseResult[]} results
 * @returns {{ rows: Map<string, CaseRunFacts & { status: string, time: number }>, names: Set<string>, newest: CaseResult | null }}
 */
function rowHistory(results) {
  /** @type {Map<string, CaseRunFacts & { status: string, time: number }>} */
  const rows = new Map();
  /** @type {Set<string>} */
  const names = new Set();
  /** @type {CaseResult | null} */
  let newest = null;
  const oldestFirst = [...results].sort((a, b) => a.time - b.time || (STATUS_SEVERITY[a.status] ?? 0) - (STATUS_SEVERITY[b.status] ?? 0));
  for (const result of oldestFirst) {
    if (result.rows.length === 0 && isCaseProof(result.status)) {
      rows.clear();
      names.clear();
    }
    for (const { name, status } of result.rows) {
      names.add(name);
      const candidate = { status, time: result.time, digest: result.digest, unnamed: result.unnamed };
      const current = rows.get(name);
      if (isCaseProof(status) && (!current || isPreferred(candidate, current))) rows.set(name, candidate);
    }
    if (isCaseProof(result.status)) newest = result;
  }
  return { rows, names, newest };
}

/**
 * The proof entry of one case, or `null` when it has no result to prove: nothing finished, or a row
 * seen in the records has none while every other row passed. `case_digest`, and `unnamed_mocks` for a
 * pass, stand beside each result they belong to: the rows, or a case without rows. `replaced_status` is the worst failed or blocked
 * result that newer passes replaced.
 * @param {string} id
 * @param {readonly CaseResult[]} results
 * @returns {CaseProofEntry | null}
 */
function caseProofEntry(id, results) {
  const { rows: latest, names, newest } = rowHistory(results);
  const factsOf = (/** @type {CaseRunFacts & { status: string }} */ { status, digest, unnamed }) => ({
    ...(digest !== undefined && { case_digest: digest }),
    ...(status === "passed" && unnamed.length > 0 && { unnamed_mocks: unnamed }),
  });
  const rows = [...latest].map(([name, row]) => ({ name, status: /** @type {CaseProofEntry["status"]} */ (row.status), ...factsOf(row) }));
  const failing = worstStatus(results.map((result) => result.status).filter((status) => status === "failed" || status === "blocked"));
  const replaced = (/** @type {string} */ status) => (status !== "passed" || failing === "passed" ? {} : { replaced_status: /** @type {"failed" | "blocked"} */ (failing) });
  if (rows.length === 0) return newest && { id, status: /** @type {CaseProofEntry["status"]} */ (newest.status), ...factsOf(newest), ...replaced(newest.status) };
  const worst = (/** @type {readonly string[]} */ statuses) => /** @type {CaseProofEntry["status"]} */ (worstStatus(statuses));
  let status = worst(rows.map((row) => row.status));
  // A newest result worse than its own rows says something failed outside them.
  if (newest && newest.rows.length > 0) {
    const own = worst(newest.rows.map((row) => row.status).filter(isCaseProof));
    if (worst([own, newest.status]) !== own) status = worst([status, newest.status]);
  }
  if (status === "passed" && [...names].some((name) => !latest.has(name))) return null;
  return { id, status, rows, ...replaced(status) };
}

/**
 * What records of one commit say last: each case's status with the newest result of each of its
 * rows, and each Automation's status. A case or an Automation nothing finished has the status null.
 * @typedef {{ cases: Map<string, { status: string | null, rows: Map<string, string> }>, automations: Map<string, string | null> }} NewestResults
 */

/**
 * The newest result of everything the records hold.
 * @param {readonly ExecutionDoc[]} executions Records of one commit.
 * @returns {NewestResults}
 */
export function newestResults(executions) {
  /** @type {Map<string, CaseResult[]>} */
  const byCase = new Map();
  /** @type {Map<string, { status: string, time: number } | null>} */
  const byKey = new Map();
  for (const exec of executions) {
    for (const entry of exec.cases) {
      const results = byCase.get(entry.id) ?? [];
      results.push(caseResult(entry, parseTimestamp(entry.finished_at) ?? 0));
      byCase.set(entry.id, results);
    }
    for (const { key, status, finished_at } of exec.automations) {
      const candidate = { status, time: parseTimestamp(finished_at) ?? 0 };
      const current = byKey.get(key) ?? null;
      // One that never ran (`incomplete`) replaces no result, however new its record is.
      if (!isAutomationProof(status)) byKey.set(key, current);
      else if (!current || isPreferred(candidate, current)) byKey.set(key, candidate);
    }
  }
  return {
    cases: new Map([...byCase].map(([id, results]) => [id, {
      status: caseProofEntry(id, results)?.status ?? null,
      rows: new Map([...rowHistory(results).rows].map(([name, row]) => [name, row.status])),
    }])),
    automations: new Map([...byKey].map(([key, result]) => [key, result?.status ?? null])),
  };
}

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

  // Step 1: Refuse records of another Target instance and dirty ones first.
  for (let i = 0; i < executions.length; i++) {
    const exec = executions[i];
    if (!exec || typeof exec !== "object") {
      return fail("proof_invalid", `Execution record at index ${i} must be an object.`);
    }
    if (exec.instance) {
      return fail("execution_other_instance", `Execution record \`${String(exec.run_id ?? i)}\` was made on another Target instance, so it can't prove the commit. Run the tests at the Target's normal origin.`, {
        run_id: exec.run_id,
      });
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

  // Step 3 & 4: Leave out what has no result (`incomplete`, a manual `skipped`), then deduplicate by latest
  // `Date.parse(finished_at)`, breaking ties by worst status (`failed > blocked > flaky > skipped > passed`).
  /** @type {Map<string, { key: string, status: AutomationProofEntry["status"], rows?: AutomationProofEntry["rows"], time: number }>} */
  const automationBest = new Map();
  /** @type {Map<string, CaseResult[]>} */
  const caseResults = new Map();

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
      if (!isValidAutomationExecutionStatus(entry.status)) {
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
      if (!isAutomationProof(entry.status)) continue;
      const ran = /** @type {ExecutionAutomationRow[] | undefined} */ (entry.rows);
      const candidate = { key: entry.key, status: entry.status, rows: ran?.map(({ name, status }) => ({ name, status })), time };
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
      // A result without a proof status is kept for its rows; on its own it never overwrites an
      // earlier `failed` result.
      const results = caseResults.get(entry.id) ?? [];
      results.push(caseResult(entry, time));
      caseResults.set(entry.id, results);
    }
  }

  /** @type {AutomationProofEntry[]} */
  const automations = [...automationBest.values()]
    .map(({ key, status, rows }) => ({ key, status, ...(rows && { rows }) }))
    .sort((a, b) => byCodeUnit(a.key, b.key));

  /** @type {CaseProofEntry[]} */
  const cases = [...caseResults]
    .flatMap(([id, results]) => caseProofEntry(id, results) ?? [])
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
