// @ts-check
// Evidence-gated defect drafting `bug` mode engine for `qa.mjs` (Wave 4 PR 3):
// implements `bug draft` (`--run <dir> --case <tc_8>`, `--execution <path> --case <tc_8>`, or
// `--audit <TASK-ID> --finding <W-xx>`) and `bug discard <bg_8>`, enforcing active
// `W-xx [resolved:defect]` gating, offline `## Observed Facts` ingestion, `loadKnownSecrets` +
// `scrubText` scrubbing, provenance deduplication (`draft_exists_for_provenance`), and
// transactional `.qa/bugs/<bg_8>.md` persistence via `writeQaV2`.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { aliasOrigins, aliasSourcePaths, scrubText, stripUrlQueries } from "../credentials.mjs";
import { withTrimmedSecrets } from "../execution-guard.mjs";
import { loadKnownSecrets } from "../header-credential.mjs";
import { isUsageError, usageError } from "./args.mjs";
import { parseAudit } from "./audit-parse.mjs";
import { FINDING_ID, GIT_SHA40, isValidTaskId } from "./audit-schema.mjs";
import { parseBug, renderBug } from "./bug-parse.mjs";
import { isBugPath } from "./bug-schema.mjs";
import { runInstance, testedBuild } from "./execution-instance.mjs";
import { parseExecution } from "./execution-parse.mjs";
import { byCodeUnit, lookup } from "./graph.mjs";
import { loadWorkingGraph } from "./graph-index.mjs";
import { isValidFeatureSlug } from "./id-rules.mjs";
import { BUG_ID, CASE_ID, drawId } from "./keys.mjs";
import { localOriginAliases } from "./local-overlay.mjs";
import { mocksInWords } from "./mocked-routes.mjs";
import { normalizeText } from "./parse.mjs";
import { extractRawCaseBlocks } from "./proof-verify.mjs";
import { repeatTable } from "./repeat-table.mjs";
import { resultLines } from "./row-results.mjs";
import { isFinished, openRun } from "./run-journal.mjs";
import { PASSTHROUGH_WRITE_CODES } from "./schema.mjs";
import {
  localSourcePathAliases,
  parseSourceOverrides,
  sameRepoSlug,
  scrubSourceRepoRefusal,
} from "./source-repo.mjs";
import { writeQaV2 } from "./write-qa.mjs";

/** @import { KnownSecretInput, OriginAlias, SourcePathAlias } from "../credentials.mjs" */
/** @import { AuditDoc, AuditFinding } from "./audit-parse.mjs" */
/** @import { BugCommitRepo } from "./bug-schema.mjs" */
/** @import { CaseNode } from "./parse.mjs" */
/** @import { ExecutionInstance } from "./execution-instance.mjs" */
/** @import { ExecutionAutomationEntry, ExecutionCaseEntry, ExecutionDoc, ExecutionMock } from "./execution-schema.mjs" */
/** @import { Graph } from "./graph.mjs" */
/** @import { IndexDeps } from "./graph-index.mjs" */
/** @import { V2Context, V2Mode, V2Result } from "./modes.mjs" */

/**
 * Refusal codes owned by `bug` mode.
 * @type {readonly string[]}
 */
export const BUG_REFUSAL_CODES = Object.freeze([
  "finding_not_defect",
  "audit_archived",
  "draft_exists_for_provenance",
  "bug_published_immutable",
  "bug_unknown",
  "bug_invalid_payload",
  "secret_detected",
  "write_failed",
]);

/**
 * Structured refusal returned by `bug` operations.
 * @typedef {{ code: string, hint: string, [fact: string]: unknown }} BugModeRefusal
 */

/**
 * Shallow `.qa/` write result at the `bug` dependency seam.
 * @typedef {{ ok: true, written: string[], deleted: string[] } | { ok: false, refusal: BugModeRefusal }} BugWriteResult
 */

/**
 * File-system and transactional writer dependencies for `bugMode`.
 * @typedef {IndexDeps & {
 *   exists: (path: string) => boolean,
 *   writeQa: (input: { root: string, writes: readonly { path: string, content: string, absent?: boolean }[], deletes?: readonly string[] }) => BugWriteResult,
 * }} BugFsDeps
 */

/**
 * Secret loading and scrubbing dependencies for `bugMode`.
 * @typedef {{
 *   loadKnownSecrets: (root: string) => { entries: KnownSecretInput[], headerNames: string[] },
 *   scrubText: (text: unknown, entries?: readonly KnownSecretInput[], headerNames?: readonly string[]) => string,
 * }} BugScrubDeps
 */

/**
 * Injectable dependencies for `bugMode`.
 * @typedef {{
 *   fs: BugFsDeps,
 *   scrub: BugScrubDeps,
 *   loadWorkingGraph: typeof loadWorkingGraph,
 *   drawBugId: (taken: ReadonlySet<string>) => string,
 * }} BugDeps
 */

/**
 * Resolved source context before text overrides and scrubbing.
 * @typedef {{
 *   provenance: string,
 *   caseId: string | null,
 *   features: string[],
 *   commitSha: string | null,
 *   commitRepo: BugCommitRepo | null,
 *   sourceCommits: string[],
 *   defaultSummary: string,
 *   defaultSteps: string,
 *   defaultExpected: string,
 *   defaultActual: string,
 *   defaultObservedFacts: string[],
 *   localOriginAliases?: readonly OriginAlias[],
 *   testedBuild?: string | null,
 *   mocks?: string | null,
 * }} BugSourceContext
 */

/**
 * Parsed text override options from CLI flags or `--input <file>`.
 * @typedef {{
 *   summary?: string,
 *   steps?: string,
 *   expected?: string,
 *   actual?: string,
 *   expectedVsActual?: string,
 *   observedFacts?: string[],
 * }} BugTextOverrides
 */

/** @type {BugDeps} */
export const BUG_DEFAULT_DEPS = {
  fs: {
    exists: existsSync,
    readFile: readFileSync,
    readdir: readdirSync,
    writeQa: writeQaV2,
  },
  scrub: {
    loadKnownSecrets: (root) => loadKnownSecrets(root, undefined, { verifyIgnored: false }),
    scrubText,
  },
  loadWorkingGraph,
  drawBugId: (taken) => drawId("bug", taken),
};

const BUG_REFUSAL_CODE_SET = new Set(BUG_REFUSAL_CODES);
const ALLOWED_INPUT_KEYS = new Set([
  "summary",
  "steps",
  "steps_context",
  "expected",
  "actual",
  "expected_vs_actual",
  "observed_facts",
]);

/**
 * Builds an exit-1 JSON refusal for `bug` mode.
 * @param {string} action
 * @param {BugModeRefusal} refusal
 * @returns {V2Result}
 */
function refuse(action, refusal) {
  return { exit: 1, json: { mode: "bug", action, ok: false, refusals: [refusal] } };
}

/**
 * Checks whether a value is a plain non-array object.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Reads an optional non-empty single string option from `ctx.options`.
 * @param {V2Context} ctx
 * @param {string} name
 * @param {string} action
 * @returns {string | undefined}
 */
function readOptionalStringOption(ctx, name, action) {
  const raw = ctx.options[name];
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || raw.trim() === "") {
    throw usageError(`\`--${name}\` requires a non-empty value.`, { mode: "bug", action, option: name });
  }
  return raw.trim();
}

/**
 * Reads optional repeatable `--source <slug>=<path>` overrides from `ctx.options`.
 * @param {V2Context} ctx
 * @param {string} action
 * @returns {string[]}
 */
function readSourceOverridesOption(ctx, action) {
  const raw = ctx.options.source;
  if (raw === undefined) return [];
  const arr = Array.isArray(raw) ? raw : [raw];
  /** @type {string[]} */
  const out = [];
  for (const item of arr) {
    if (typeof item !== "string" || item.trim() === "") {
      throw usageError("`--source` requires `<slug>=<path>` values.", { mode: "bug", action, option: "source" });
    }
    out.push(item);
  }
  return out;
}

/**
 * Safely creates a scrubber backed by `loadKnownSecrets` + `scrubText` + `stripUrlQueries` +
 * `aliasOrigins` + `aliasSourcePaths`.
 * @param {BugDeps} deps
 * @param {string} root
 * @param {readonly OriginAlias[]} [originAliases]
 * @param {readonly SourcePathAlias[]} [sourcePathAliases]
 * @returns {(text: unknown) => string}
 */
function makeScrubber(deps, root, originAliases = [], sourcePathAliases = []) {
  /** @type {{ entries: KnownSecretInput[], headerNames: string[] }} */
  let bundle = { entries: [], headerNames: [] };
  try {
    bundle = deps.scrub.loadKnownSecrets(root);
  } catch {
    // Fall back to baseline 7-pattern and auth-header scrubbing when `.qa/auth` is absent.
  }
  const entries = withTrimmedSecrets(bundle.entries);
  return (text) =>
    aliasSourcePaths(
      aliasOrigins(stripUrlQueries(deps.scrub.scrubText(text ?? "", entries, bundle.headerNames)), originAliases),
      sourcePathAliases,
    );
}

/**
 * Neutralizes level-1/2 headings and git conflict markers in untrusted markdown body text outside
 * fenced blocks so rendered `.qa/bugs/<bg_8>.md` remains structurally valid.
 * @param {string} text
 * @returns {string}
 */
function sanitizeMarkdownSectionText(text) {
  const lines = normalizeText(text).split("\n");
  /** @type {string | null} */
  let openFence = null;
  /** @type {string[]} */
  const out = [];
  for (const line of lines) {
    if (openFence === null) {
      const fenceMatch = line.match(/^(`{3,}|~{3,})\s*([^\s`~]*)\s*$/);
      if (fenceMatch) {
        openFence = fenceMatch[1];
        out.push(line);
        continue;
      }
      if (/^(?:<{7}|>{7}|\|{7})(?:\s|$)/.test(line)) {
        out.push(`> ${line}`);
        continue;
      }
      if (/^#{1,2}(?:\s|$)/.test(line)) {
        out.push(`> ${line}`);
        continue;
      }
      out.push(line);
      continue;
    }
    const closePattern = new RegExp(`^${openFence[0] === "`" ? "`" : "~"}{${openFence.length},}\\s*$`);
    if (closePattern.test(line)) {
      openFence = null;
    }
    if (/^(?:<{7}|>{7}|\|{7})(?:\s|$)/.test(line)) {
      out.push(`> ${line}`);
      continue;
    }
    out.push(line);
  }
  return out.join("\n").trim();
}

/**
 * Safely lists directory entries, returning `[]` when missing or unreadable.
 * @param {BugDeps} deps
 * @param {string} dirPath
 * @returns {Array<{ name: string, isFile(): boolean, isDirectory(): boolean }>}
 */
function safeReaddir(deps, dirPath) {
  if (!deps.fs.exists(dirPath)) return [];
  try {
    return deps.fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

/**
 * Maps a `writeQaV2` refusal into `BUG_REFUSAL_CODES`.
 * @param {BugModeRefusal} refusal
 * @returns {BugModeRefusal}
 */
function mapWriteRefusal(refusal) {
  if (BUG_REFUSAL_CODE_SET.has(refusal.code) || PASSTHROUGH_WRITE_CODES.includes(refusal.code)) return refusal;
  if (refusal.code === "invalid_input") return { ...refusal, code: "bug_invalid_payload" };
  return { ...refusal, code: "write_failed" };
}

/**
 * Scans `.qa/bugs/*.md` to collect all taken `bg_<8>` IDs and check for duplicate provenance.
 * @param {BugDeps} deps
 * @param {string} qaRoot
 * @param {string} provenance
 * @returns {{ taken: Set<string>, duplicate: { id: string, path: string } | null }}
 */
function scanExistingBugs(deps, qaRoot, provenance) {
  const bugsDir = join(qaRoot, "bugs");
  const entries = safeReaddir(deps, bugsDir)
    .filter((e) => e.isFile() && isBugPath(`bugs/${e.name}`))
    .sort((a, b) => byCodeUnit(a.name, b.name));

  /** @type {Set<string>} */
  const taken = new Set();
  /** @type {{ id: string, path: string } | null} */
  let duplicate = null;

  for (const entry of entries) {
    const relPath = `bugs/${entry.name}`;
    const stem = entry.name.slice(0, -".md".length);
    taken.add(stem);
    if (duplicate !== null) continue;
    try {
      const text = deps.fs.readFile(join(bugsDir, entry.name), "utf8");
      const parsed = parseBug(text);
      if (parsed.ok && parsed.doc.provenance === provenance) {
        duplicate = { id: parsed.doc.id, path: relPath };
      }
    } catch {
      // Unreadable existing file still reserves its ID stem in `taken`.
    }
  }

  return { taken, duplicate };
}

/**
 * Finds an active audit filename under `.qa/audits/` (exact or case-insensitive match).
 * @param {BugDeps} deps
 * @param {string} qaRoot
 * @param {string} taskId
 * @returns {string | null}
 */
function findActiveAuditFile(deps, qaRoot, taskId) {
  const exactName = `${taskId}.md`;
  if (deps.fs.exists(join(qaRoot, "audits", exactName))) return exactName;
  const target = exactName.toLowerCase();
  const entries = safeReaddir(deps, join(qaRoot, "audits"))
    .filter((e) => e.isFile() && e.name.toLowerCase().endsWith(".md"))
    .sort((a, b) => byCodeUnit(a.name, b.name));
  for (const entry of entries) {
    if (entry.name.toLowerCase() === target) return entry.name;
  }
  return null;
}

/**
 * Checks whether `<TASK-ID>` exists in `.qa/audits/archive/<release-id>/<TASK-ID>.md`.
 * @param {BugDeps} deps
 * @param {string} qaRoot
 * @param {string} taskId
 * @returns {string | null}
 */
function findArchivedAuditPath(deps, qaRoot, taskId) {
  const archiveDir = join(qaRoot, "audits", "archive");
  const target = `${taskId.toLowerCase()}.md`;
  const releaseDirs = safeReaddir(deps, archiveDir)
    .filter((e) => e.isDirectory())
    .sort((a, b) => byCodeUnit(a.name, b.name));
  for (const relDir of releaseDirs) {
    const files = safeReaddir(deps, join(archiveDir, relDir.name))
      .filter((e) => e.isFile() && e.name.toLowerCase() !== "plan.md")
      .sort((a, b) => byCodeUnit(a.name, b.name));
    for (const file of files) {
      if (file.name.toLowerCase() === target) {
        return `audits/archive/${relDir.name}/${file.name}`;
      }
    }
  }
  return null;
}

/**
 * Resolves `--audit <TASK-ID> --finding <W-xx>` strictly to an active `W-xx [resolved:defect]`.
 * @param {BugDeps} deps
 * @param {string} qaRoot
 * @param {import("./schema-guard.mjs").Project | null | undefined} project
 * @param {string} taskId
 * @param {string} findingId
 * @returns {{ ok: true, source: BugSourceContext } | { ok: false, refusal: BugModeRefusal }}
 */
function resolveAuditSource(deps, qaRoot, project, taskId, findingId) {
  if (!isValidTaskId(taskId)) {
    return {
      ok: false,
      refusal: {
        code: "bug_invalid_payload",
        task_id: taskId,
        hint: `Invalid audit task ID \`${taskId}\`.`,
      },
    };
  }
  if (!FINDING_ID.test(findingId)) {
    return {
      ok: false,
      refusal: {
        code: "bug_invalid_payload",
        finding: findingId,
        hint: `Invalid finding ID \`${findingId}\`; expected \`W-xx\` (for example \`W-01\`).`,
      },
    };
  }

  const activeFile = findActiveAuditFile(deps, qaRoot, taskId);
  if (activeFile === null) {
    const archivedRel = findArchivedAuditPath(deps, qaRoot, taskId);
    if (archivedRel !== null) {
      return {
        ok: false,
        refusal: {
          code: "audit_archived",
          task_id: taskId,
          path: archivedRel,
          hint: `Audit \`${taskId}\` is archived at \`.qa/${archivedRel}\`; bugs can only be drafted from active audits.`,
        },
      };
    }
    return {
      ok: false,
      refusal: {
        code: "bug_invalid_payload",
        task_id: taskId,
        hint: `No active audit file found at \`.qa/audits/${taskId}.md\`.`,
      },
    };
  }

  const relAudit = `audits/${activeFile}`;
  /** @type {string} */
  let rawText;
  try {
    rawText = deps.fs.readFile(join(qaRoot, "audits", activeFile), "utf8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      refusal: {
        code: "bug_invalid_payload",
        task_id: taskId,
        path: relAudit,
        hint: `Cannot read \`.qa/${relAudit}\`: ${msg}`,
      },
    };
  }

  const parsed = parseAudit(rawText, { allowArchived: false });
  if (!parsed.ok) {
    if (parsed.refusal.code === "audit_archived_immutable") {
      return {
        ok: false,
        refusal: {
          code: "audit_archived",
          task_id: taskId,
          path: relAudit,
          hint: `Audit \`${taskId}\` has \`status: "archived"\`; bugs can only be drafted from active audits.`,
        },
      };
    }
    return {
      ok: false,
      refusal: {
        code: "bug_invalid_payload",
        task_id: taskId,
        path: relAudit,
        cause: parsed.refusal.code,
        hint: parsed.refusal.hint,
      },
    };
  }

  /** @type {AuditDoc} */
  const auditDoc = parsed.doc;
  /** @type {AuditFinding | undefined} */
  const finding = auditDoc.findings.find((f) => f.id === findingId);
  if (!finding) {
    if (/^[CGQ]-/.test(findingId)) {
      return {
        ok: false,
        refusal: {
          code: "finding_not_defect",
          task_id: taskId,
          finding: findingId,
          hint: `Finding \`${findingId}\` is not a \`W-xx [resolved:defect]\` finding; only confirmed white-box defects can be drafted as bugs.`,
        },
      };
    }
    return {
      ok: false,
      refusal: {
        code: "bug_invalid_payload",
        task_id: taskId,
        finding: findingId,
        hint: `Finding \`${findingId}\` was not found in \`.qa/${relAudit}\`.`,
      },
    };
  }

  if (finding.prefix !== "W" || finding.status !== "resolved:defect") {
    return {
      ok: false,
      refusal: {
        code: "finding_not_defect",
        task_id: taskId,
        finding: finding.id,
        prefix: finding.prefix,
        status: finding.status,
        hint: `Finding \`${finding.id}\` (${finding.label}, [${finding.status}]) is not \`W-xx [resolved:defect]\`; only confirmed white-box defects can be drafted as bugs.`,
      },
    };
  }

  const features = [...new Set(auditDoc.features_touched.filter((f) => isValidFeatureSlug(f)))].sort(byCodeUnit);
  const codePart = auditDoc.code_touched.length > 0 ? ` (code touched: ${auditDoc.code_touched.join(", ")})` : "";
  const defaultSteps = [
    `Audit \`${auditDoc.task_id}\` finding \`${finding.id}\`${codePart}.`,
    ...(finding.body ? ["", finding.body] : []),
  ].join("\n");
  const defaultExpected = `System behavior conforms to specification without defect \`${finding.id}\`.`;
  const defaultActual = [finding.summary, ...(finding.body ? ["", finding.body] : [])].join("\n");

  const sourceCommits = [...auditDoc.source_commits];
  const isLegacySingleRepoAudit =
    sourceCommits.length === 0 &&
    auditDoc.code_status === null &&
    auditDoc.source_statuses.length === 0 &&
    auditDoc.tiers_audited.length === 0;
  /** @type {string | null} */
  let commitSha = null;
  if (sourceCommits.length === 1) {
    const eqIdx = sourceCommits[0].indexOf("=");
    commitSha = eqIdx > 0 ? sourceCommits[0].slice(eqIdx + 1) : null;
  } else if (isLegacySingleRepoAudit && sameRepoSlug(project) !== null) {
    commitSha = auditDoc.head_sha;
  }
  /** @type {BugCommitRepo | null} */
  const commitRepo = commitSha ? "source" : null;

  return {
    ok: true,
    source: {
      provenance: `audit:${auditDoc.task_id}#${finding.id}`,
      caseId: null,
      features,
      commitSha,
      commitRepo,
      sourceCommits,
      defaultSummary: finding.summary,
      defaultSteps,
      defaultExpected,
      defaultActual,
      defaultObservedFacts: [...auditDoc.observed_facts],
    },
  };
}

/**
 * One case or Automation result as a run or a record holds it.
 * @typedef {{ status: string, rows?: Array<{ name: string, status: string, expected?: string | null, seen?: string | null, actual?: string | null }>, rows_not_reported?: boolean }} DraftResult
 */

/**
 * What a draft says about the rows of a Case's results, in the names every report uses: the report
 * lines, what each failed row showed, the failed rows' names, and what did not hold in each.
 * @param {{ graph: Graph | null, node: CaseNode | null }} graphCase
 * @param {string} caseId
 * @param {number} version
 * @param {{ cases: Array<DraftResult & { id: string }>, automations: Array<DraftResult & { key: string }> }} results
 * @returns {{ lines: string[], failed: string[], expected: string[] }}
 */
function draftRows({ graph, node }, caseId, version, results) {
  if (!graph || !node) return { lines: [], failed: [], expected: [] };
  const names = new Set(repeatTable(node, version)?.rows.map((row) => row.name) ?? []);
  const failing = [...results.cases, ...results.automations]
    .flatMap((result) => result.rows ?? [])
    .filter((row) => row.status === "failed" && names.has(row.name));
  return {
    lines: [
      ...resultLines(graph, version, results).filter((line) => line.startsWith(caseId)),
      ...failing.flatMap((row) => [
        ...(row.seen ? [`Row "${row.name}" seen: ${row.seen}`] : []),
        ...(row.actual ? [`Row "${row.name}" actual: ${row.actual}`] : []),
      ]),
    ],
    failed: [...new Set(failing.map((row) => row.name))],
    expected: failing.flatMap((row) => (row.expected ? [`Row "${row.name}": ${row.expected}`] : [])),
  };
}

/**
 * What a failed manual result says, for a draft: its Seen, Actual and Evidence, each with its name.
 * @param {{ seen?: string | null, actual?: string | null, evidence?: string | null } | undefined} result
 * @returns {string[]}
 */
const manualFacts = (result) => [
  ...(result?.seen?.trim() ? [`Seen: ${result.seen.trim()}`] : []),
  ...(result?.actual?.trim() ? [`Actual: ${result.actual.trim()}`] : []),
  ...(result?.evidence?.trim() ? [`Evidence: ${result.evidence.trim()}`] : []),
];

/**
 * The responses that were mocked when a manual result failed, as a sentence of a draft.
 * @param {{ routes?: readonly ExecutionMock[] } | undefined} result
 * @returns {string | null}
 */
function mocksOf(result) {
  const mocks = mocksInWords(result?.routes);
  return mocks && `The Tester used ${mocks}`;
}

/**
 * What was expected, for a draft: what the Tester says did not hold, else that the Case passes.
 * @param {string} caseId
 * @param {string | null | undefined} expected
 * @param {readonly string[]} rows What did not hold in each failed row.
 * @returns {string}
 */
const expectedText = (caseId, expected, rows) =>
  [...(expected?.trim() ? [expected.trim()] : []), ...rows].join("\n") || `Case \`${caseId}\` passes without error.`;

/**
 * The rows of a Case in a run, in the table's order: what the Tester recorded, and the rows blocked
 * at planning, which only the queue item holds.
 * @param {Record<string, unknown>} item
 * @param {Record<string, unknown>} recorded
 * @returns {{ rows?: NonNullable<DraftResult["rows"]> }}
 */
function runRows(item, recorded) {
  if (!Array.isArray(item.rows)) return {};
  const ran = /** @type {NonNullable<DraftResult["rows"]>} */ (Array.isArray(recorded.rows) ? recorded.rows : []);
  return {
    rows: item.rows.flatMap((row) => (row.blocked !== undefined ? [{ name: row.name, status: "blocked" }] : ran.filter((r) => r.name === row.name))),
  };
}

/** @param {string} title @param {readonly string[]} rows @returns {string} */
const namingRows = (title, rows) => (rows.length > 0 ? `${title} for ${rows.map((name) => `"${name}"`).join(", ")}` : title);

/**
 * Safely loads the working graph and returns a case node + its raw markdown block when readable.
 * @param {BugDeps} deps
 * @param {string} qaRoot
 * @param {string} caseId
 * @returns {{ feature: string | null, title: string | null, automates: string[], rawBlock: string, graph: Graph | null, node: CaseNode | null }}
 */
function readCaseFromGraph(deps, qaRoot, caseId) {
  /** @type {Graph | null} */
  let graph = null;
  try {
    const working = deps.loadWorkingGraph(qaRoot, deps.fs);
    if (!("refusal" in working)) graph = working.graph;
  } catch {
    graph = null;
  }
  const none = { feature: null, title: null, automates: [], rawBlock: "", graph: null, node: null };
  if (!graph) return none;
  const node = lookup(graph, caseId);
  if (!node || node.kind !== "case") return none;

  let rawBlock = "";
  try {
    const text = deps.fs.readFile(join(qaRoot, ...node.path.split("/")), "utf8");
    rawBlock = extractRawCaseBlocks(node.path, text).get(caseId)?.rawBlock ?? "";
  } catch {
    rawBlock = "";
  }
  return {
    feature: isValidFeatureSlug(node.feature) ? node.feature : null,
    title: node.title,
    automates: [...node.automates],
    rawBlock,
    graph,
    node: /** @type {CaseNode} */ (node),
  };
}

/**
 * What a run on another Target instance adds to its bug drafts: the commits of the engineer's
 * checkouts, and which build was tested.
 * @param {ExecutionInstance | null | undefined} instance
 * @param {unknown} taskId
 * @returns {Pick<BugSourceContext, "sourceCommits" | "testedBuild">}
 */
const instanceSource = (instance, taskId) => ({
  // `source_commits` of a bug holds SHA-1 commits only; the sentence names any other.
  sourceCommits: (instance?.checkouts ?? []).filter((c) => GIT_SHA40.test(c.commit)).map((c) => `${c.slug}=${c.commit}`),
  testedBuild: testedBuild(instance, typeof taskId === "string" ? taskId : null),
});

/**
 * Resolves `--run <dir> --case <tc_8>` against the Run in `<run-dir>` (manual failure or
 * automated failure / fix-handoff).
 * @param {BugDeps} deps
 * @param {V2Context} ctx
 * @param {string} rawRunDir
 * @param {string} caseId
 * @returns {{ ok: true, source: BugSourceContext } | { ok: false, refusal: BugModeRefusal }}
 */
function resolveRunSource(deps, ctx, rawRunDir, caseId) {
  if (!CASE_ID.test(caseId)) {
    return {
      ok: false,
      refusal: { code: "bug_invalid_payload", case: caseId, hint: `\`--case\` must match \`tc_<8>\`, got \`${caseId}\`.` },
    };
  }
  const opened = openRun(resolve(ctx.cwd, rawRunDir));
  if (!opened.ok) return { ok: false, refusal: { code: "bug_invalid_payload", dir: rawRunDir, hint: opened.hint } };
  const manifest = opened.run;
  /** @type {ExecutionInstance | null} */
  let instance;
  try {
    instance = runInstance(manifest);
  } catch (err) {
    return { ok: false, refusal: { code: "bug_invalid_payload", dir: rawRunDir, hint: err instanceof Error ? err.message : String(err) } };
  }
  const runId = String(manifest.run_id).trim();
  const commitSha = typeof manifest.commit_sha === "string" && manifest.commit_sha.trim() !== ""
    ? manifest.commit_sha.trim()
    : null;
  const targetSlug = isPlainObject(manifest.target) && typeof manifest.target.slug === "string"
    ? manifest.target.slug
    : "unknown";
  const execMode = typeof manifest.mode === "string" ? manifest.mode : "auto";

  const manualQueue = Array.isArray(manifest.manual_queue) ? manifest.manual_queue : [];
  const manualMatch = manualQueue.find((m) => {
    if (!isPlainObject(m)) return false;
    if (m.case_id === caseId) return true;
    return Array.isArray(m.recorded_cases) && m.recorded_cases.some((/** @type {unknown} */ rc) => isPlainObject(rc) && rc.id === caseId);
  });
  const manualRecordedCase = manualMatch && Array.isArray(manualMatch.recorded_cases)
    ? manualMatch.recorded_cases.find((/** @type {unknown} */ rc) => isPlainObject(rc) && rc.id === caseId)
    : undefined;
  const manualFailed = Boolean(
    manualMatch &&
      (manualRecordedCase?.status === "failed" ||
        (manualRecordedCase === undefined && manualMatch.result_status === "failed")),
  );

  const automated = Array.isArray(manifest.automated) ? manifest.automated : [];
  const matchingAutos = automated.filter(
    (a) => isPlainObject(a) && Array.isArray(a.case_ids) && a.case_ids.includes(caseId),
  );
  const failedAutos = matchingAutos.filter(isFinished).filter((a) => a.status === "failed");

  if (!manualFailed && failedAutos.length === 0) {
    const inRun = Boolean(manualMatch) || matchingAutos.length > 0;
    return {
      ok: false,
      refusal: {
        code: "bug_invalid_payload",
        run_id: runId,
        case: caseId,
        hint: inRun
          ? `Case \`${caseId}\` has no failed manual or automated result in run \`${runId}\`.`
          : `Case \`${caseId}\` was not part of run \`${runId}\`.`,
      },
    };
  }

  const graphCase = readCaseFromGraph(deps, ctx.root, caseId);
  /** @type {Set<string>} */
  const featureSet = new Set();
  if (manualMatch && typeof manualMatch.feature === "string" && isValidFeatureSlug(manualMatch.feature)) {
    featureSet.add(manualMatch.feature);
  }
  if (graphCase.feature !== null) featureSet.add(graphCase.feature);
  const features = [...featureSet].sort(byCodeUnit);

  const caseTitle = (manualMatch && typeof manualMatch.title === "string" ? manualMatch.title : null) ?? graphCase.title;
  const rows = draftRows(graphCase, caseId, ctx.project.version, {
    cases: manualFailed && manualMatch && manualRecordedCase ? [/** @type {DraftResult & { id: string }} */ ({ ...manualRecordedCase, ...runRows(manualMatch, manualRecordedCase) })] : [],
    automations: /** @type {Array<DraftResult & { key: string }>} */ (failedAutos),
  });
  const defaultSummary = namingRows(caseTitle ? `${caseTitle} (${caseId}) failed` : `Case ${caseId} failed in run ${runId}`, rows.failed);

  const noteKey = (manualMatch?.logins ?? [])
    .flatMap((login) => (login.note_key !== null && login.note_in_shared !== false ? [login.note_key] : []))
    .join(", ");
  const runOriginAliases = Array.isArray(manifest.local_origin_aliases)
    ? /** @type {OriginAlias[]} */ (manifest.local_origin_aliases)
    : manifest.target_source !== undefined
      ? []
      : undefined;
  const stepContextParts = [
    `Run \`${runId}\` for \`${caseId}\` (target: ${targetSlug}, mode: ${execMode}${noteKey ? `, access: ${noteKey}` : ""}).`,
  ];
  if (graphCase.rawBlock) {
    stepContextParts.push("", graphCase.rawBlock);
  }

  const actualParts = [...rows.lines];
  const facts = [...rows.lines];
  if (manualFailed) {
    actualParts.push(...manualFacts(manualRecordedCase));
    facts.push(...manualFacts(manualRecordedCase));
  }
  for (const aut of failedAutos) {
    const key = typeof aut.key === "string" ? aut.key : "automation";
    const diags = Array.isArray(aut.diagnostics)
      ? aut.diagnostics.filter((/** @type {unknown} */ d) => typeof d === "string" && d.trim() !== "")
      : [];
    if (diags.length > 0) {
      for (const d of diags) {
        actualParts.push(`@${key}: ${d.trim()}`);
        facts.push(`@${key}: ${d.trim()}`);
      }
    } else {
      actualParts.push(`Automation \`@${key}\` failed.`);
      facts.push(`Automation @${key} failed.`);
    }
  }

  return {
    ok: true,
    source: {
      provenance: `execution:${runId}#${caseId}`,
      caseId,
      features,
      commitSha,
      commitRepo: commitSha ? "qa" : null,
      ...instanceSource(instance, manifest.task_id),
      mocks: manualFailed ? mocksOf(manualRecordedCase) : null,
      defaultSummary,
      defaultSteps: stepContextParts.join("\n"),
      defaultExpected: expectedText(caseId, manualFailed ? manualRecordedCase?.expected : null, rows.expected),
      defaultActual: actualParts.length > 0 ? actualParts.join("\n") : `Case \`${caseId}\` failed in run \`${runId}\`.`,
      defaultObservedFacts: facts,
      ...(runOriginAliases !== undefined && { localOriginAliases: runOriginAliases }),
    },
  };
}

/**
 * Resolves `--execution <path> --case <tc_8>` against a committed `.qa/executions/<run-id>.md`.
 * @param {BugDeps} deps
 * @param {V2Context} ctx
 * @param {string} rawExecPath
 * @param {string} caseId
 * @returns {{ ok: true, source: BugSourceContext } | { ok: false, refusal: BugModeRefusal }}
 */
function resolveExecutionSource(deps, ctx, rawExecPath, caseId) {
  if (!CASE_ID.test(caseId)) {
    return {
      ok: false,
      refusal: { code: "bug_invalid_payload", case: caseId, hint: `\`--case\` must match \`tc_<8>\`, got \`${caseId}\`.` },
    };
  }
  const cwdCandidate = resolve(ctx.cwd, rawExecPath);
  const qaCandidate = resolve(ctx.root, rawExecPath);
  const absPath = deps.fs.exists(cwdCandidate) || !deps.fs.exists(qaCandidate) ? cwdCandidate : qaCandidate;

  /** @type {string} */
  let rawText;
  try {
    rawText = deps.fs.readFile(absPath, "utf8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      refusal: {
        code: "bug_invalid_payload",
        path: rawExecPath,
        hint: `Cannot read execution record \`${rawExecPath}\`: ${msg}`,
      },
    };
  }

  const parsed = parseExecution(rawText);
  if (!parsed.ok) {
    return {
      ok: false,
      refusal: {
        code: "bug_invalid_payload",
        path: rawExecPath,
        cause: parsed.refusal.code,
        hint: parsed.refusal.hint,
      },
    };
  }

  /** @type {ExecutionDoc} */
  const execDoc = parsed.doc;
  const graphCase = readCaseFromGraph(deps, ctx.root, caseId);
  /** @type {ExecutionCaseEntry | undefined} */
  const caseEntry = execDoc.cases.find((c) => c.id === caseId);
  const boundAutKeys = new Set(graphCase.automates);
  /** @type {ExecutionAutomationEntry[]} */
  const failedAutos = execDoc.automations.filter((a) => a.status === "failed" && boundAutKeys.has(a.key));

  const manualFailed = caseEntry?.status === "failed";
  if (!manualFailed && failedAutos.length === 0) {
    return {
      ok: false,
      refusal: {
        code: "bug_invalid_payload",
        run_id: execDoc.run_id,
        case: caseId,
        hint: `Case \`${caseId}\` has no failed result in execution \`${execDoc.run_id}\`.`,
      },
    };
  }

  const features = graphCase.feature !== null ? [graphCase.feature] : [];
  const rows = draftRows(graphCase, caseId, ctx.project.version, {
    cases: manualFailed && caseEntry ? [caseEntry] : [],
    automations: failedAutos,
  });
  const defaultSummary = namingRows(graphCase.title
    ? `${graphCase.title} (${caseId}) failed`
    : `Case ${caseId} failed in execution ${execDoc.run_id}`, rows.failed);

  const stepContextParts = [
    `Execution \`${execDoc.run_id}\` for \`${caseId}\` (target: ${execDoc.target}, mode: ${execDoc.mode}${caseEntry?.note_key ? `, access: ${caseEntry.note_key}` : ""}).`,
  ];
  if (graphCase.rawBlock) {
    stepContextParts.push("", graphCase.rawBlock);
  }

  const actualParts = [...rows.lines];
  const facts = [...rows.lines];
  if (manualFailed) {
    actualParts.push(...manualFacts(caseEntry));
    facts.push(...manualFacts(caseEntry));
  }
  for (const aut of failedAutos) {
    if (aut.diagnostics.length > 0) {
      for (const d of aut.diagnostics) {
        actualParts.push(`@${aut.key}: ${d}`);
        facts.push(`@${aut.key}: ${d}`);
      }
    } else {
      actualParts.push(`Automation \`@${aut.key}\` failed.`);
      facts.push(`Automation @${aut.key} failed.`);
    }
  }

  return {
    ok: true,
    source: {
      provenance: `execution:${execDoc.run_id}#${caseId}`,
      caseId,
      features,
      commitSha: execDoc.commit_sha,
      commitRepo: execDoc.commit_sha ? "qa" : null,
      ...instanceSource(execDoc.instance, execDoc.task_id),
      mocks: manualFailed ? mocksOf(caseEntry) : null,
      defaultSummary,
      defaultSteps: stepContextParts.join("\n"),
      defaultExpected: expectedText(caseId, manualFailed ? caseEntry?.expected : null, rows.expected),
      defaultActual: actualParts.length > 0 ? actualParts.join("\n") : `Case \`${caseId}\` failed in execution \`${execDoc.run_id}\`.`,
      defaultObservedFacts: facts,
    },
  };
}

/**
 * Reads and validates `--input <file>` or inline `--summary`/`--steps`/`--expected`/`--actual`.
 * @param {V2Context} ctx
 * @returns {{ ok: true, overrides: BugTextOverrides } | { ok: false, refusal: BugModeRefusal }}
 */
function readTextOverrides(ctx) {
  const inputOpt = readOptionalStringOption(ctx, "input", "draft");
  const summaryOpt = readOptionalStringOption(ctx, "summary", "draft");
  const stepsOpt = readOptionalStringOption(ctx, "steps", "draft");
  const expectedOpt = readOptionalStringOption(ctx, "expected", "draft");
  const actualOpt = readOptionalStringOption(ctx, "actual", "draft");

  if (
    inputOpt !== undefined &&
    (summaryOpt !== undefined || stepsOpt !== undefined || expectedOpt !== undefined || actualOpt !== undefined)
  ) {
    throw usageError("Pass either `--input <file>` or `--summary`/`--steps`/`--expected`/`--actual`, not both.", {
      mode: "bug",
      action: "draft",
    });
  }

  if (inputOpt === undefined) {
    return {
      ok: true,
      overrides: {
        ...(summaryOpt !== undefined && { summary: summaryOpt }),
        ...(stepsOpt !== undefined && { steps: stepsOpt }),
        ...(expectedOpt !== undefined && { expected: expectedOpt }),
        ...(actualOpt !== undefined && { actual: actualOpt }),
      },
    };
  }

  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(ctx.readInput());
  } catch (err) {
    if (isUsageError(err)) throw err;
    return {
      ok: false,
      refusal: { code: "bug_invalid_payload", hint: "`--input` file must contain valid JSON." },
    };
  }
  if (!isPlainObject(parsed)) {
    return {
      ok: false,
      refusal: { code: "bug_invalid_payload", hint: "`--input` JSON must be an object." },
    };
  }

  for (const key of Object.keys(parsed)) {
    if (!ALLOWED_INPUT_KEYS.has(key)) {
      return {
        ok: false,
        refusal: {
          code: "bug_invalid_payload",
          field: key,
          hint: `Unexpected key \`${key}\` in \`--input\` JSON.`,
        },
      };
    }
  }

  /** @type {BugTextOverrides} */
  const overrides = {};
  if (parsed.summary !== undefined) {
    if (typeof parsed.summary !== "string" || parsed.summary.trim() === "") {
      return {
        ok: false,
        refusal: { code: "bug_invalid_payload", field: "summary", hint: "`summary` must be a non-empty string." },
      };
    }
    overrides.summary = parsed.summary.trim();
  }
  const rawSteps = parsed.steps_context !== undefined ? parsed.steps_context : parsed.steps;
  if (rawSteps !== undefined) {
    if (typeof rawSteps !== "string") {
      return {
        ok: false,
        refusal: { code: "bug_invalid_payload", field: "steps", hint: "`steps` / `steps_context` must be a string." },
      };
    }
    overrides.steps = rawSteps;
  }
  if (parsed.expected_vs_actual !== undefined) {
    if (typeof parsed.expected_vs_actual !== "string") {
      return {
        ok: false,
        refusal: {
          code: "bug_invalid_payload",
          field: "expected_vs_actual",
          hint: "`expected_vs_actual` must be a string.",
        },
      };
    }
    overrides.expectedVsActual = parsed.expected_vs_actual;
  }
  if (parsed.expected !== undefined) {
    if (typeof parsed.expected !== "string") {
      return {
        ok: false,
        refusal: { code: "bug_invalid_payload", field: "expected", hint: "`expected` must be a string." },
      };
    }
    overrides.expected = parsed.expected;
  }
  if (parsed.actual !== undefined) {
    if (typeof parsed.actual !== "string") {
      return {
        ok: false,
        refusal: { code: "bug_invalid_payload", field: "actual", hint: "`actual` must be a string." },
      };
    }
    overrides.actual = parsed.actual;
  }
  if (parsed.observed_facts !== undefined) {
    if (typeof parsed.observed_facts === "string") {
      overrides.observedFacts = parsed.observed_facts
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .map((line) => (line.startsWith("- ") ? line.slice(2).trim() : line));
    } else if (Array.isArray(parsed.observed_facts) && parsed.observed_facts.every((item) => typeof item === "string")) {
      overrides.observedFacts = parsed.observed_facts.map((item) => item.trim()).filter((item) => item.length > 0);
    } else {
      return {
        ok: false,
        refusal: {
          code: "bug_invalid_payload",
          field: "observed_facts",
          hint: "`observed_facts` must be a string or an array of strings.",
        },
      };
    }
  }

  return { ok: true, overrides };
}

/**
 * Executes `qa.mjs bug draft ...`.
 * @param {BugDeps} deps
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runDraft(deps, ctx) {
  const runOpt = readOptionalStringOption(ctx, "run", "draft");
  const executionOpt = readOptionalStringOption(ctx, "execution", "draft");
  const caseOpt = readOptionalStringOption(ctx, "case", "draft");
  const auditOpt = readOptionalStringOption(ctx, "audit", "draft");
  const findingOpt = readOptionalStringOption(ctx, "finding", "draft");

  const hasRunOrExec = runOpt !== undefined || executionOpt !== undefined;
  const hasAuditOrFinding = auditOpt !== undefined || findingOpt !== undefined;

  if ((hasRunOrExec && hasAuditOrFinding) || (!hasRunOrExec && !hasAuditOrFinding)) {
    throw usageError(
      "Specify either `--run <dir>` / `--execution <path>` with `--case <tc_8>`, or `--audit <TASK-ID> --finding <W-xx>`.",
      { mode: "bug", action: "draft" },
    );
  }
  if (runOpt !== undefined && executionOpt !== undefined) {
    throw usageError("Pass either `--run <dir>` or `--execution <path>`, not both.", {
      mode: "bug",
      action: "draft",
    });
  }
  if (hasRunOrExec && caseOpt === undefined) {
    throw usageError("`--case <tc_8>` is required with `--run <dir>` or `--execution <path>`.", {
      mode: "bug",
      action: "draft",
    });
  }
  if (hasAuditOrFinding && (auditOpt === undefined || findingOpt === undefined)) {
    throw usageError("Both `--audit <TASK-ID>` and `--finding <W-xx>` are required together.", {
      mode: "bug",
      action: "draft",
    });
  }
  if (hasAuditOrFinding && caseOpt !== undefined) {
    throw usageError("`--case` cannot be combined with `--audit <TASK-ID> --finding <W-xx>`.", {
      mode: "bug",
      action: "draft",
    });
  }

  const rawSourceOverrides = readSourceOverridesOption(ctx, "draft");
  const parsedSourceOverrides = parseSourceOverrides(rawSourceOverrides, ctx.project, ctx.cwd);
  if (!parsedSourceOverrides.ok) {
    const scrubbedRefusal = scrubSourceRepoRefusal(
      parsedSourceOverrides.refusal,
      localSourcePathAliases(ctx.project, [], ctx.cwd, ctx.root),
    );
    return refuse("draft", { ...scrubbedRefusal, code: "bug_invalid_payload" });
  }

  const overridesRes = readTextOverrides(ctx);
  if (!overridesRes.ok) return refuse("draft", overridesRes.refusal);
  const overrides = overridesRes.overrides;

  const sourceRes = hasAuditOrFinding
    ? resolveAuditSource(deps, ctx.root, ctx.project, /** @type {string} */ (auditOpt), /** @type {string} */ (findingOpt))
    : runOpt !== undefined
      ? resolveRunSource(deps, ctx, runOpt, /** @type {string} */ (caseOpt))
      : resolveExecutionSource(deps, ctx, /** @type {string} */ (executionOpt), /** @type {string} */ (caseOpt));

  if (!sourceRes.ok) return refuse("draft", sourceRes.refusal);
  const src = sourceRes.source;

  const existing = scanExistingBugs(deps, ctx.root, src.provenance);
  if (existing.duplicate !== null) {
    return refuse("draft", {
      code: "draft_exists_for_provenance",
      provenance: src.provenance,
      existing_id: existing.duplicate.id,
      existing_path: existing.duplicate.path,
      hint: `A bug draft (\`.qa/${existing.duplicate.path}\`) already exists for provenance \`${src.provenance}\`.`,
    });
  }

  const originAliases = src.localOriginAliases ?? localOriginAliases(ctx.sharedProject ?? ctx.project, ctx.project);
  const sourcePathAliases = localSourcePathAliases(ctx.project, rawSourceOverrides, ctx.cwd, ctx.root);
  const scrub = makeScrubber(deps, ctx.root, originAliases, sourcePathAliases);
  const cleanSection = (/** @type {string} */ text) => sanitizeMarkdownSectionText(scrub(text));

  const summary = cleanSection(overrides.summary ?? src.defaultSummary);
  if (summary.length === 0) {
    return refuse("draft", {
      code: "bug_invalid_payload",
      field: "summary",
      hint: "Bug summary cannot be empty after scrubbing.",
    });
  }
  // Said even over the engineer's own steps, since a reader can't otherwise tell which build failed, or
  // that the application didn't answer itself.
  const steps = overrides.steps ?? src.defaultSteps;
  const unsaid = [src.testedBuild, src.mocks].filter((fact) => fact && !steps.includes(fact)).map((fact) => `${fact}.`);
  const stepsContext = cleanSection([...unsaid, steps].join("\n\n"));
  const expectedText = cleanSection(overrides.expected ?? src.defaultExpected);
  const actualText = cleanSection(overrides.actual ?? src.defaultActual);
  const expectedVsActual = overrides.expectedVsActual !== undefined
    ? cleanSection(overrides.expectedVsActual)
    : `Expected: ${expectedText}\n\nActual: ${actualText}`;

  const rawFacts = overrides.observedFacts ?? src.defaultObservedFacts;
  const observedFacts = rawFacts
    .map((f) => scrub(f).replace(/[\r\n\u2028\u2029]+/g, " ").trim())
    .filter((f) => f.length > 0);

  const id = deps.drawBugId(existing.taken);
  const bugPath = `bugs/${id}.md`;
  const rendered = renderBug({
    id,
    status: "draft",
    provenance: src.provenance,
    case: src.caseId,
    features: src.features,
    commit_sha: src.commitSha,
    commit_repo: src.commitRepo,
    source_commits: src.sourceCommits,
    tracker_key: null,
    summary,
    steps_context: stepsContext,
    expected_vs_actual: expectedVsActual,
    observed_facts: observedFacts,
  });
  if (!rendered.ok) {
    return refuse("draft", rendered.refusal);
  }

  const writeRes = deps.fs.writeQa({
    root: ctx.root,
    writes: [{ path: bugPath, content: rendered.text, absent: true }],
  });
  if (!writeRes.ok) {
    return refuse("draft", mapWriteRefusal(writeRes.refusal));
  }

  return {
    exit: 0,
    json: {
      mode: "bug",
      action: "draft",
      ok: true,
      id,
      bug_path: bugPath,
      status: "draft",
      provenance: src.provenance,
    },
  };
}

/**
 * Executes `qa.mjs bug discard <bg_8>`.
 * @param {BugDeps} deps
 * @param {readonly string[]} args
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runDiscard(deps, [bugId], ctx) {
  if (!BUG_ID.test(bugId)) {
    return refuse("discard", {
      code: "bug_unknown",
      id: bugId,
      hint: `Unknown bug ID \`${bugId}\`; expected \`bg_<8>\`.`,
    });
  }
  const bugPath = `bugs/${bugId}.md`;
  const absPath = join(ctx.root, "bugs", `${bugId}.md`);
  if (!deps.fs.exists(absPath)) {
    return refuse("discard", {
      code: "bug_unknown",
      id: bugId,
      path: bugPath,
      hint: `No bug file found at \`.qa/${bugPath}\`.`,
    });
  }

  try {
    const existingText = deps.fs.readFile(absPath, "utf8");
    const parsed = parseBug(existingText);
    if (parsed.ok && parsed.doc.status === "published") {
      return refuse("discard", {
        code: "bug_published_immutable",
        id: bugId,
        path: bugPath,
        hint: `Published bug \`.qa/${bugPath}\` is immutable and cannot be discarded.`,
      });
    }
  } catch {
    // Let writeQaV2 check/handle unreadable files if needed.
  }

  const writeRes = deps.fs.writeQa({
    root: ctx.root,
    writes: [],
    deletes: [bugPath],
  });
  if (!writeRes.ok) {
    return refuse("discard", mapWriteRefusal(writeRes.refusal));
  }

  return {
    exit: 0,
    json: {
      mode: "bug",
      action: "discard",
      ok: true,
      id: bugId,
      discarded: true,
    },
  };
}

/**
 * The `bug` mode for `qa.mjs` (`draft`, `discard`).
 * @param {BugDeps} [deps]
 * @returns {V2Mode}
 */
export function bugMode(deps = BUG_DEFAULT_DEPS) {
  return {
    usage: "bug <draft | discard <bg_8>>",
    actions: {
      draft: {
        usage:
          "bug draft [--run <dir> | --execution <path>] --case <tc_8> [--source <slug>=<path>...] [--summary <text> --steps <text> --expected <text> --actual <text> | --input <file>] | bug draft --audit <TASK-ID> --finding <W-xx> [--source <slug>=<path>...] [--summary <text> --steps <text> --expected <text> --actual <text> | --input <file>]",
        options: {
          run: "value",
          execution: "value",
          case: "value",
          audit: "value",
          finding: "value",
          source: "values",
          summary: "value",
          steps: "value",
          expected: "value",
          actual: "value",
          input: "value",
        },
        positionals: { min: 0, max: 0 },
        run: (_args, ctx) => runDraft(deps, ctx),
      },
      discard: {
        usage: "bug discard <bg_8>",
        options: {},
        positionals: { min: 1, max: 1 },
        run: (args, ctx) => runDiscard(deps, args, ctx),
      },
    },
  };
}
