// @ts-check
// One-way sharded tracker publishing `publish` mode engine for `qa.mjs`:
// `publish brief [<feature>]` reports pending Cases (`current_digest !== published_digest`) and
// unpublished `.qa/bugs/<bg_8>.md` drafts without making remote HTTP calls;
// `publish apply --input <file>` validates `hasPublishTracker`, verifies `published_digest`,
// enforces bug immutability (`bug_published_immutable`), and atomically persists
// `.qa/tracker/<feature>.json` and `.qa/bugs/<bg_8>.md` (`status: "published"`) via `writeQaV2`.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve, win32 } from "node:path";
import { scrubText } from "../credentials.mjs";
import { withTrimmedSecrets } from "../execution-guard.mjs";
import { loadAllKnownSecrets } from "../header-credential.mjs";
import { isSafeRelativePath, resolvesInside } from "../paths.mjs";
import { credentialLines, PLACEHOLDER_HINT } from "../secret-scan.mjs";
import { isUsageError, usageError } from "./args.mjs";
import { loadActiveAuditDoc } from "./audit.mjs";
import { isValidTaskId } from "./audit-schema.mjs";
import { parseBug, renderBug } from "./bug-parse.mjs";
import { isBugPath, isValidBugId } from "./bug-schema.mjs";
import { isPlainObject, readProjectRawText } from "./codegen.mjs";
import { readConventionsTopics } from "./conventions.mjs";
import { testedBuild } from "./execution-instance.mjs";
import { parseExecution } from "./execution-parse.mjs";
import { AUTOMATION_EXECUTION_STATUSES, CASE_EXECUTION_STATUSES, isValidRunId } from "./execution-schema.mjs";
import { byCodeUnit, lookup, outbound } from "./graph.mjs";
import { classifyFeatureStatus, loadWorkingGraph, scanWorkingFeatureFiles } from "./graph-index.mjs";
import { isValidFeatureSlug } from "./id-rules.mjs";
import { normalizeText } from "./parse.mjs";
import { parseArchivedPlanSummary, parsePlan } from "./plan-parse.mjs";
import { isValidReleaseId } from "./plan-schema.mjs";
import { extractRawCaseBlocks } from "./proof-verify.mjs";
import { resultLines } from "./row-results.mjs";
import { FIELD_MIN_VERSIONS, PASSTHROUGH_WRITE_CODES, fileKind, toPosix } from "./schema.mjs";
import {
  buildAuditCommentBatch,
  buildExecutionSummaryBatch,
  buildPlanSummaryBatch,
  hasPublishTracker,
  mergePublishedLedgerEntries,
  parsePublishedLedger,
  readTrackerProjectConfig,
  renderPublishedLedger,
  validatePublishActionsInput,
} from "./tracker-publish-schema.mjs";
import {
  computePublishedDigest,
  findActiveTrackerKeyConflict,
  isTrackerPath,
  parseTrackerSidecar,
  renderTrackerSidecar,
  trackerFeatureFromPath,
} from "./tracker-schema.mjs";
import { writeQaV2 } from "./write-qa.mjs";

/** @import { ConventionsTopic } from "../conventions-parse.mjs" */
/** @import { KnownSecretInput } from "../credentials.mjs" */
/** @import { KnownSecretsBundle } from "../header-credential.mjs" */
/** @import { AuditDoc, AuditFinding } from "./audit-parse.mjs" */
/** @import { BugDoc } from "./bug-schema.mjs" */
/** @import { ExecutionDoc } from "./execution-schema.mjs" */
/** @import { IndexDeps, WorkingGraph } from "./graph-index.mjs" */
/** @import { V2Context, V2Mode, V2Result } from "./modes.mjs" */
/** @import { CaseNode } from "./parse.mjs" */
/** @import { ArchivedPlanDoc, OpenPlanDoc, PlanCounts } from "./plan-schema.mjs" */
/** @import { BuiltAuditCommentBatch, BuiltSummaryCommentBatch, ExecutionAutomationCounts, ExecutionCaseCounts, PlanSummaryInput, PublishedLedgerDoc, PublishedLedgerEntry, TrackerCapabilities, TrackerProjectConfig, ValidatedPublishAction } from "./tracker-publish-schema.mjs" */
/** @import { TrackerSidecarDoc } from "./tracker-schema.mjs" */

export { hasPublishTracker, readTrackerProjectConfig };

/**
 * Refusal codes owned by `publish` mode.
 * @type {readonly string[]}
 */
export const PUBLISH_REFUSAL_CODES = Object.freeze([
  "tracker_unconfigured",
  "tracker_policy_invalid",
  "capability_disabled",
  "destructive_action_forbidden",
  "field_not_allowed",
  "transition_not_allowed",
  "feature_unknown",
  "feature_rules_missing",
  "invalid_task_id",
  "audit_not_found",
  "audit_archived_immutable",
  "invalid_release_id",
  "plan_not_found",
  "invalid_run_id",
  "execution_not_found",
  "invalid_bug_id",
  "bug_not_found",
  "invalid_issue_key",
  "publish_invalid_payload",
  "digest_mismatch",
  "bug_published_immutable",
  "secret_detected",
  "secrets_unavailable",
  "write_failed",
]);

/**
 * Structured refusal returned by `publish` operations.
 * @typedef {{ code: string, hint: string, [fact: string]: unknown }} PublishRefusal
 */

/**
 * Shallow `.qa/` write result at the `publish` dependency seam.
 * @typedef {{ ok: true, written: string[], deleted: string[] } | { ok: false, refusal: PublishRefusal }} PublishWriteResult
 */

/**
 * File-system and transactional writer dependencies for `publishMode`.
 * @typedef {IndexDeps & {
 *   exists: (path: string) => boolean,
 *   writeQa: (input: { root: string, writes: readonly { path: string, content: string, absent?: boolean }[], deletes?: readonly string[] }) => PublishWriteResult,
 * }} PublishFsDeps
 */

/**
 * Secret loading and text scrubbing dependencies for `publishMode`.
 * @typedef {{
 *   loadAllKnownSecrets: typeof loadAllKnownSecrets,
 *   scrubText: (text: unknown, entries?: readonly KnownSecretInput[], headerNames?: readonly string[]) => string,
 * }} PublishScrubDeps
 */

/**
 * Injectable dependencies for `publishMode`.
 * @typedef {{
 *   fs: PublishFsDeps,
 *   loadWorkingGraph: typeof loadWorkingGraph,
 *   scrub: PublishScrubDeps,
 *   now?: () => string,
 * }} PublishDeps
 */

/**
 * Pending Test Case summary emitted by `publish brief`.
 * @typedef {{
 *   id: string,
 *   feature: string,
 *   path: string,
 *   title: string,
 *   status: "new" | "modified",
 *   tracker_key: string | null,
 *   suite_key: string | null,
 *   published_digest: string | null,
 *   current_digest: string,
 *   verifies: string[],
 *   requires: string[],
 *   observed_via: string[],
 *   automates: string[],
 *   raw_block: string,
 * }} PublishPendingCase
 */

/**
 * Pending Test Case summary emitted by `publish brief --summary-only` (omitting `raw_block`).
 * @typedef {Omit<PublishPendingCase, "raw_block">} PublishPendingCaseSummary
 */

/**
 * Pending unpublished Bug draft summary emitted by `publish brief`.
 * @typedef {{
 *   id: string,
 *   path: string,
 *   status: "draft" | "published",
 *   provenance: string,
 *   case: string | null,
 *   features: string[],
 *   commit_sha: string | null,
 *   tracker_key: string | null,
 *   summary: string,
 * }} PublishPendingBug
 */

/** @type {PublishDeps} */
export const PUBLISH_DEFAULT_DEPS = {
  fs: {
    exists: existsSync,
    readFile: readFileSync,
    readdir: readdirSync,
    writeQa: writeQaV2,
  },
  loadWorkingGraph,
  scrub: {
    loadAllKnownSecrets,
    scrubText,
  },
  now: () => new Date().toISOString(),
};

const PUBLISH_CONVENTIONS_TOPICS = /** @type {readonly ConventionsTopic[]} */ (["general", "bug-reports"]);

const PUBLISH_REFUSAL_CODE_SET = new Set(PUBLISH_REFUSAL_CODES);
const CONTROL_CHARS = /[\u0000-\u001f\u007f\u2028\u2029]/;
const SHA256_HEX = /^[0-9a-f]{64}$/i;
const LEDGER_DELTA_KEYS = new Set([
  "kind",
  "id",
  "target_key",
  "batch_kind",
  "item_ids",
  "expected_digest",
  "plan_cases_path",
]);
const REMOTE_RETIREMENT_KEYS = new Set(["feature", "tracker_key"]);

/**
 * Builds an exit-1 JSON refusal for `publish` mode.
 * @param {string} action
 * @param {PublishRefusal} refusal
 * @returns {V2Result}
 */
function refuse(action, refusal) {
  return { exit: 1, json: { mode: "publish", action, ok: false, refusals: [refusal] } };
}

/**
 * Safely lists entries of a directory under `.qa/`, returning `[]` when absent or unreadable.
 * @param {Pick<PublishFsDeps, "exists" | "readdir">} fs
 * @param {string} dirPath
 * @returns {Array<{ name: string, isFile(): boolean, isDirectory(): boolean }>}
 */
export function safeReaddirEntries(fs, dirPath) {
  if (!fs.exists(dirPath)) return [];
  try {
    return fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

/**
 * The refusal for a feature slug that has no `rules.md` (`feature_unknown` when absent or invalid,
 * `feature_rules_missing` when only scenario files exist), or `null` when the feature exists.
 * @param {WorkingGraph} working
 * @param {string} feature
 * @returns {PublishRefusal | null}
 */
export function featureStatusRefusal(working, feature) {
  const status = isValidFeatureSlug(feature) ? classifyFeatureStatus(working.graph, feature) : "absent";
  if (status === "exists") return null;
  if (status === "rules_missing") {
    return {
      code: "feature_rules_missing",
      feature,
      hint: `Feature \`${feature}\` has scenario files but no \`features/${feature}/rules.md\`; run \`/qa-deep-dive ${feature}\` first.`,
    };
  }
  return { code: "feature_unknown", feature, hint: `Feature \`${feature}\` was not found under \`.qa/features/\`.` };
}

/**
 * Loads `.qa/tracker/<feature>.json` sidecars (all valid sidecars, or a single `<feature>`).
 * @param {Pick<PublishFsDeps, "exists" | "readdir" | "readFile">} fs
 * @param {string} qaRoot
 * @param {string | null} featureScope
 * @param {string} invalidCode
 * @returns {{ ok: true, sidecars: Map<string, { path: string, doc: TrackerSidecarDoc }> } | { ok: false, refusal: PublishRefusal }}
 */
export function loadTrackerSidecars(fs, qaRoot, featureScope, invalidCode) {
  /** @type {Map<string, { path: string, doc: TrackerSidecarDoc }>} */
  const sidecars = new Map();
  const trackerDir = join(qaRoot, "tracker");

  /** @type {string[]} */
  const candidates = [];
  if (featureScope !== null) {
    const fileName = `${featureScope}.json`;
    if (fs.exists(join(trackerDir, fileName))) {
      candidates.push(fileName);
    }
  } else {
    for (const entry of safeReaddirEntries(fs, trackerDir)) {
      if (entry.isFile() && entry.name.endsWith(".json")) {
        candidates.push(entry.name);
      }
    }
  }

  for (const fileName of candidates.sort(byCodeUnit)) {
    const relPath = `tracker/${fileName}`;
    if (!isTrackerPath(relPath)) continue;
    const expectedFeature = trackerFeatureFromPath(relPath);
    if (expectedFeature === null) continue;

    /** @type {string} */
    let rawText;
    try {
      rawText = fs.readFile(join(trackerDir, fileName), "utf8");
    } catch (err) {
      // The system's own message can name an absolute path, so only its code is shown.
      const reason = err instanceof Error && "code" in err ? ` (${String(err.code)})` : "";
      return {
        ok: false,
        refusal: {
          code: invalidCode,
          path: relPath,
          hint: `Cannot read tracker sidecar \`.qa/${relPath}\`${reason}.`,
        },
      };
    }

    const parsed = parseTrackerSidecar(rawText);
    if (!parsed.ok) {
      return {
        ok: false,
        refusal: {
          ...parsed.refusal,
          code: invalidCode,
          path: relPath,
        },
      };
    }
    if (parsed.doc.feature !== expectedFeature) {
      return {
        ok: false,
        refusal: {
          code: invalidCode,
          path: relPath,
          field: "feature",
          expected: expectedFeature,
          actual: parsed.doc.feature,
          hint: `Tracker sidecar \`feature\` (\`${parsed.doc.feature}\`) does not match filename \`${expectedFeature}\`.`,
        },
      };
    }
    sidecars.set(expectedFeature, { path: relPath, doc: parsed.doc });
  }

  return { ok: true, sidecars };
}

/**
 * Extracts raw case blocks and canonical `published_digest` values for working-tree scenario files.
 * @param {Pick<PublishFsDeps, "exists" | "readdir" | "readFile">} fs
 * @param {string} qaRoot
 * @param {ReadonlyMap<string, string>} [overrideFiles]
 * @returns {{ ok: true, digests: Map<string, { feature: string, path: string, rawBlock: string, digest: string }> } | { ok: false, refusal: PublishRefusal }}
 */
export function collectWorkingCaseDigests(fs, qaRoot, overrideFiles = new Map()) {
  /** @type {Map<string, { feature: string, path: string, rawBlock: string, digest: string }>} */
  const byCaseId = new Map();
  /** @type {Set<string>} */
  const candidateRelPaths = new Set();

  const scan = scanWorkingFeatureFiles(qaRoot, fs);
  if (!scan.ok) return scan;
  for (const relPath of scan.files) {
    if (fileKind(relPath)?.kind === "case") candidateRelPaths.add(relPath);
  }
  for (const relPath of overrideFiles.keys()) {
    if (fileKind(relPath)?.kind === "case") candidateRelPaths.add(relPath);
  }

  for (const relPath of [...candidateRelPaths].sort(byCodeUnit)) {
    /** @type {string} */
    let text;
    if (overrideFiles.has(relPath)) {
      text = /** @type {string} */ (overrideFiles.get(relPath));
    } else {
      try {
        text = fs.readFile(join(qaRoot, ...relPath.split("/")), "utf8");
      } catch {
        continue;
      }
    }
    for (const [caseId, block] of extractRawCaseBlocks(relPath, text)) {
      if (!byCaseId.has(caseId)) {
        byCaseId.set(caseId, {
          feature: block.feature,
          path: relPath,
          rawBlock: block.rawBlock,
          digest: computePublishedDigest(block.rawBlock),
        });
      }
    }
  }

  return { ok: true, digests: byCaseId };
}

/**
 * Reads and parses all `.qa/bugs/<bg_8>.md` files in canonical filename order.
 * @param {PublishDeps} deps
 * @param {string} qaRoot
 * @returns {{ ok: true, bugs: Array<{ path: string, doc: BugDoc }> } | { ok: false, refusal: PublishRefusal }}
 */
function readAllBugDocs(deps, qaRoot) {
  const bugsDir = join(qaRoot, "bugs");
  const entries = safeReaddirEntries(deps.fs, bugsDir)
    .filter((e) => e.isFile() && isBugPath(`bugs/${e.name}`))
    .sort((a, b) => byCodeUnit(a.name, b.name));

  /** @type {Array<{ path: string, doc: BugDoc }>} */
  const docs = [];
  for (const entry of entries) {
    const relPath = `bugs/${entry.name}`;
    /** @type {string} */
    let text;
    try {
      text = deps.fs.readFile(join(bugsDir, entry.name), "utf8");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        refusal: {
          code: "publish_invalid_payload",
          path: relPath,
          hint: `Cannot read bug file \`.qa/${relPath}\`: ${msg}`,
        },
      };
    }

    const parsed = parseBug(text);
    if (!parsed.ok) {
      return {
        ok: false,
        refusal: {
          code: "publish_invalid_payload",
          path: relPath,
          cause: parsed.refusal.code,
          hint: parsed.refusal.hint,
        },
      };
    }

    docs.push({ path: relPath, doc: parsed.doc });
  }

  return { ok: true, bugs: docs };
}

/**
 * Converts a `BugDoc` to the brief's `PublishPendingBug` summary shape.
 * @param {string} relPath
 * @param {BugDoc} doc
 * @returns {PublishPendingBug}
 */
function toPublishPendingBug(relPath, doc) {
  return {
    id: doc.id,
    path: relPath,
    status: doc.status,
    provenance: doc.provenance,
    case: doc.case,
    features: [...doc.features].sort(byCodeUnit),
    commit_sha: doc.commit_sha,
    tracker_key: doc.tracker_key,
    summary: doc.summary,
  };
}

/**
 * Scans `.qa/bugs/<bg_8>.md` drafts (`status !== "published"`).
 * @param {PublishDeps} deps
 * @param {string} qaRoot
 * @param {WorkingGraph["graph"]} graph
 * @param {string | null} featureScope
 * @returns {{ ok: true, bugs: PublishPendingBug[] } | { ok: false, refusal: PublishRefusal }}
 */
function collectPendingBugs(deps, qaRoot, graph, featureScope) {
  const docsRes = readAllBugDocs(deps, qaRoot);
  if (!docsRes.ok) return docsRes;

  /** @type {PublishPendingBug[]} */
  const pending = [];
  for (const { path: relPath, doc } of docsRes.bugs) {
    if (doc.status === "published") continue;

    if (featureScope !== null) {
      const caseNode = doc.case ? lookup(graph, doc.case) : null;
      const matchesFeature =
        doc.features.includes(featureScope) ||
        (caseNode?.kind === "case" && caseNode.feature === featureScope);
      if (!matchesFeature) continue;
    }

    pending.push(toPublishPendingBug(relPath, doc));
  }

  return {
    ok: true,
    bugs: pending.sort((a, b) => byCodeUnit(a.id, b.id)),
  };
}

/**
 * Executes `publish brief --issue <TRACKER-KEY>`.
 * @param {PublishDeps} deps
 * @param {V2Context} ctx
 * @param {TrackerProjectConfig} trackerConfig
 * @param {string} rawIssueKey
 * @returns {V2Result}
 */
function runIssueBrief(deps, ctx, trackerConfig, rawIssueKey) {
  const issueKey = rawIssueKey.trim();
  if (issueKey.length === 0 || CONTROL_CHARS.test(rawIssueKey) || /\s/.test(issueKey)) {
    return refuse("brief", {
      code: "invalid_issue_key",
      issue_key: rawIssueKey,
      hint: `Tracker key \`${rawIssueKey}\` must be a non-empty single-line key without whitespace or control characters.`,
    });
  }

  const working = deps.loadWorkingGraph(ctx.root, deps.fs);
  if ("refusal" in working) return refuse("brief", working.refusal);

  const sidecarsRes = loadTrackerSidecars(deps.fs, ctx.root, null, "publish_invalid_payload");
  if (!sidecarsRes.ok) return refuse("brief", sidecarsRes.refusal);

  const bugsRes = readAllBugDocs(deps, ctx.root);
  if (!bugsRes.ok) return refuse("brief", bugsRes.refusal);

  const linkedBugs = bugsRes.bugs
    .filter(({ doc }) => doc.tracker_key === issueKey)
    .map(({ path: relPath, doc }) => ({
      id: doc.id,
      path: relPath,
      status: doc.status,
      provenance: doc.provenance,
      case: doc.case,
      features: [...doc.features].sort(byCodeUnit),
      commit_sha: doc.commit_sha,
      source_commits: [...doc.source_commits],
      tracker_key: doc.tracker_key,
      summary: doc.summary,
    }))
    .sort((a, b) => byCodeUnit(a.id, b.id));

  /** @type {Array<{ id: string, feature: string, path: string | null, title: string | null, tracker_key: string, suite_key: string | null }>} */
  const linkedCases = [];
  for (const feat of [...sidecarsRes.sidecars.keys()].sort(byCodeUnit)) {
    const sidecar = /** @type {{ path: string, doc: TrackerSidecarDoc }} */ (sidecarsRes.sidecars.get(feat)).doc;
    for (const caseId of Object.keys(sidecar.cases).sort(byCodeUnit)) {
      const mapping = sidecar.cases[caseId];
      if (mapping.tracker_key !== issueKey) continue;
      const node = lookup(working.graph, caseId);
      linkedCases.push({
        id: caseId,
        feature: feat,
        path: node?.kind === "case" ? node.path : null,
        title: node?.kind === "case" ? node.title : null,
        tracker_key: mapping.tracker_key,
        suite_key: sidecar.suite_key,
      });
    }
  }

  const conventions = readConventionsTopics(deps, ctx.root, PUBLISH_CONVENTIONS_TOPICS);
  return {
    exit: 0,
    json: {
      mode: "publish",
      action: "brief",
      ok: true,
      scope: "issue",
      feature: null,
      issue_key: issueKey,
      tracker_configured: trackerConfig.configured,
      capabilities: trackerConfig.capabilities,
      linked_bugs: linkedBugs,
      linked_cases: linkedCases,
      conventions,
    },
  };
}

/**
 * Executes `publish brief --bug <bg_8>`.
 * @param {PublishDeps} deps
 * @param {V2Context} ctx
 * @param {TrackerProjectConfig} trackerConfig
 * @param {string} rawBugId
 * @returns {V2Result}
 */
function runBugBrief(deps, ctx, trackerConfig, rawBugId) {
  const bugId = rawBugId.trim();
  if (!isValidBugId(bugId)) {
    return refuse("brief", {
      code: "invalid_bug_id",
      bug_id: rawBugId,
      hint: `Bug ID \`${rawBugId}\` must match \`bg_<8>\`.`,
    });
  }

  const relPath = `bugs/${bugId}.md`;
  const absBug = join(ctx.root, "bugs", `${bugId}.md`);
  if (!deps.fs.exists(absBug)) {
    return refuse("brief", {
      code: "bug_not_found",
      bug_id: bugId,
      path: relPath,
      hint: `Bug file \`.qa/${relPath}\` does not exist.`,
    });
  }

  /** @type {string} */
  let rawText;
  try {
    rawText = deps.fs.readFile(absBug, "utf8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return refuse("brief", {
      code: "publish_invalid_payload",
      bug_id: bugId,
      path: relPath,
      hint: `Cannot read bug file \`.qa/${relPath}\`: ${msg}`,
    });
  }

  const parsed = parseBug(rawText);
  if (!parsed.ok) {
    return refuse("brief", {
      code: "publish_invalid_payload",
      bug_id: bugId,
      path: relPath,
      cause: parsed.refusal.code,
      hint: parsed.refusal.hint,
    });
  }

  const doc = parsed.doc;
  const conventions = readConventionsTopics(deps, ctx.root, PUBLISH_CONVENTIONS_TOPICS);

  if (doc.status === "draft") {
    return {
      exit: 0,
      json: {
        mode: "publish",
        action: "brief",
        ok: true,
        scope: "bug",
        feature: null,
        bug_id: doc.id,
        tracker_configured: trackerConfig.configured,
        capabilities: trackerConfig.capabilities,
        pending_bugs: [toPublishPendingBug(relPath, doc)],
        bug_context: null,
        conventions,
      },
    };
  }

  if (doc.tracker_key === null) {
    return refuse("brief", {
      code: "publish_invalid_payload",
      bug_id: doc.id,
      path: relPath,
      hint: `Published bug \`.qa/${relPath}\` is missing \`tracker_key\`.`,
    });
  }

  return {
    exit: 0,
    json: {
      mode: "publish",
      action: "brief",
      ok: true,
      scope: "bug",
      feature: null,
      bug_id: doc.id,
      tracker_configured: trackerConfig.configured,
      capabilities: trackerConfig.capabilities,
      pending_bugs: [],
      bug_context: {
        id: doc.id,
        path: relPath,
        status: doc.status,
        provenance: doc.provenance,
        tracker_key: doc.tracker_key,
        summary: doc.summary,
        case: doc.case,
        features: [...doc.features].sort(byCodeUnit),
        commit_sha: doc.commit_sha,
        source_commits: [...doc.source_commits],
      },
      conventions,
    },
  };
}

/**
 * Loads an active `.qa/audits/<TASK-ID>.md` document for publishing, refusing archived or
 * missing audits while mapping parse errors into `publish_invalid_payload`.
 * @param {PublishDeps} deps
 * @param {string} qaRoot
 * @param {string} taskId
 * @returns {{ ok: true, doc: AuditDoc } | { ok: false, refusal: PublishRefusal }}
 */
function loadAuditForPublish(deps, qaRoot, taskId) {
  const loaded = loadActiveAuditDoc({ fs: deps.fs }, qaRoot, taskId, {
    archivedCode: "audit_archived_immutable",
  });
  if (!loaded.ok) {
    const refusal = PUBLISH_REFUSAL_CODE_SET.has(loaded.refusal.code)
      ? loaded.refusal
      : { ...loaded.refusal, code: "publish_invalid_payload", cause: loaded.refusal.code };
    return { ok: false, refusal };
  }
  return { ok: true, doc: loaded.doc };
}

/**
 * Loads `.qa/tracker/published/<kind>-<id>.json` if present, or returns an empty ledger.
 * @param {PublishDeps} deps
 * @param {string} qaRoot
 * @param {"audit" | "plan" | "execution"} kind
 * @param {string} id
 * @returns {{ ok: true, relPath: string, doc: PublishedLedgerDoc } | { ok: false, refusal: PublishRefusal }}
 */
function loadPublishedLedger(deps, qaRoot, kind, id) {
  const relPath = `tracker/published/${kind}-${id}.json`;
  const absPath = join(qaRoot, "tracker", "published", `${kind}-${id}.json`);
  if (!deps.fs.exists(absPath)) {
    return {
      ok: true,
      relPath,
      doc: { schema_version: 1, artifact_kind: kind, artifact_id: id, entries: [] },
    };
  }
  /** @type {string} */
  let rawText;
  try {
    rawText = deps.fs.readFile(absPath, "utf8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      refusal: {
        code: "publish_invalid_payload",
        path: relPath,
        hint: `Cannot read published ledger \`.qa/${relPath}\`: ${msg}`,
      },
    };
  }
  const parsed = parsePublishedLedger(rawText);
  if (!parsed.ok) {
    return {
      ok: false,
      refusal: {
        ...parsed.refusal,
        code: "publish_invalid_payload",
        path: relPath,
      },
    };
  }
  if (parsed.doc.artifact_kind !== kind || parsed.doc.artifact_id !== id) {
    return {
      ok: false,
      refusal: {
        code: "publish_invalid_payload",
        path: relPath,
        hint: `Published ledger \`.qa/${relPath}\` does not match ${kind} \`${id}\`.`,
      },
    };
  }
  return { ok: true, relPath, doc: parsed.doc };
}

/**
 * Returns eligible audit findings for `batchKind` (`audit_questions` -> `Q-xx` open/deferred;
 * `audit_findings` -> `C/G/W-xx` open).
 * @param {AuditDoc} auditDoc
 * @param {"audit_questions" | "audit_findings"} batchKind
 * @returns {AuditFinding[]}
 */
function eligibleAuditItems(auditDoc, batchKind) {
  if (batchKind === "audit_questions") {
    return auditDoc.findings.filter((f) => f.prefix === "Q" && (f.status === "open" || f.status === "deferred"));
  }
  return auditDoc.findings.filter(
    (f) => (f.prefix === "C" || f.prefix === "G" || f.prefix === "W") && f.status === "open",
  );
}

/**
 * Builds an audit comment batch filtered by optional `requestedIds`.
 * @param {AuditDoc} auditDoc
 * @param {"audit_questions" | "audit_findings"} batchKind
 * @param {ReadonlySet<string> | null} requestedIds
 * @returns {BuiltAuditCommentBatch | null}
 */
function selectAuditBatch(auditDoc, batchKind, requestedIds) {
  const eligible = eligibleAuditItems(auditDoc, batchKind);
  const selected = requestedIds === null ? eligible : eligible.filter((f) => requestedIds.has(f.id));
  return buildAuditCommentBatch({
    task_id: auditDoc.task_id,
    batch_kind: batchKind,
    items: selected,
  });
}

/**
 * Projects a `BuiltAuditCommentBatch` into the `publish brief --audit` JSON shape with
 * per-item and batch-level `already_published_targets`.
 * @param {BuiltAuditCommentBatch | null} batch
 * @param {readonly PublishedLedgerEntry[]} ledgerEntries
 * @returns {Record<string, unknown> | null}
 */
function formatBriefAuditBatch(batch, ledgerEntries) {
  if (batch === null) return null;

  /** @type {Map<string, Set<string>>} */
  const itemTargets = new Map();
  /** @type {Set<string>} */
  const candidateTargets = new Set();

  for (const entry of ledgerEntries) {
    if (entry.batch_kind !== batch.batch_kind) continue;
    candidateTargets.add(entry.target_key);
    for (const id of batch.item_ids) {
      if (entry.item_digests[id] === batch.item_digests[id]) {
        let set = itemTargets.get(id);
        if (!set) {
          set = new Set();
          itemTargets.set(id, set);
        }
        set.add(entry.target_key);
      }
    }
  }

  /** @type {Set<string>} */
  const batchTargets = new Set();
  for (const targetKey of candidateTargets) {
    const exactMatch = ledgerEntries.some(
      (e) =>
        e.batch_kind === batch.batch_kind &&
        e.target_key === targetKey &&
        e.content_digest === batch.content_digest,
    );
    const allItemsCovered =
      batch.item_ids.length > 0 && batch.item_ids.every((id) => itemTargets.get(id)?.has(targetKey));
    if (exactMatch || allItemsCovered) {
      batchTargets.add(targetKey);
    }
  }

  return {
    artifact_id: batch.artifact_id,
    batch_kind: batch.batch_kind,
    item_ids: batch.item_ids,
    item_digests: batch.item_digests,
    items: batch.items.map((it) => ({
      id: it.id,
      status: it.status,
      priority: it.priority ?? null,
      summary: it.summary,
      already_published_targets: [...(itemTargets.get(it.id) ?? [])].sort(byCodeUnit),
    })),
    content_digest: batch.content_digest,
    rendered_body: batch.rendered_body,
    already_published_targets: [...batchTargets].sort(byCodeUnit),
  };
}

/**
 * Executes `publish brief --audit <TASK-ID> [--items <id,...>]`.
 * @param {PublishDeps} deps
 * @param {V2Context} ctx
 * @param {TrackerProjectConfig} trackerConfig
 * @param {string} rawTaskId
 * @param {string | undefined} rawItemsOpt
 * @returns {V2Result}
 */
function runAuditBrief(deps, ctx, trackerConfig, rawTaskId, rawItemsOpt) {
  const taskId = rawTaskId.trim();
  if (!isValidTaskId(taskId)) {
    return refuse("brief", {
      code: "invalid_task_id",
      task_id: rawTaskId,
      hint: `Invalid task ID \`${rawTaskId}\`.`,
    });
  }

  const auditRes = loadAuditForPublish(deps, ctx.root, taskId);
  if (!auditRes.ok) return refuse("brief", auditRes.refusal);
  const auditDoc = auditRes.doc;

  /** @type {Set<string> | null} */
  let requestedIds = null;
  if (rawItemsOpt !== undefined) {
    const parts = rawItemsOpt.split(",").map((s) => s.trim());
    if (parts.length === 0 || parts.some((p) => p === "")) {
      return refuse("brief", {
        code: "publish_invalid_payload",
        task_id: taskId,
        field: "items",
        hint: "`--items` must be a non-empty comma-separated list of finding IDs (e.g. `Q-01,G-01`).",
      });
    }
    const eligibleSet = new Set([
      ...eligibleAuditItems(auditDoc, "audit_questions").map((f) => f.id),
      ...eligibleAuditItems(auditDoc, "audit_findings").map((f) => f.id),
    ]);
    for (const id of parts) {
      if (!eligibleSet.has(id)) {
        return refuse("brief", {
          code: "publish_invalid_payload",
          task_id: taskId,
          item_id: id,
          hint: `Item \`${id}\` is not an eligible open/deferred question or open finding in audit \`${taskId}\`.`,
        });
      }
    }
    requestedIds = new Set(parts);
  }

  const ledgerRes = loadPublishedLedger(deps, ctx.root, "audit", taskId);
  if (!ledgerRes.ok) return refuse("brief", ledgerRes.refusal);

  const questionsBatch = selectAuditBatch(auditDoc, "audit_questions", requestedIds);
  const findingsBatch = selectAuditBatch(auditDoc, "audit_findings", requestedIds);
  const conventions = readConventionsTopics(deps, ctx.root, PUBLISH_CONVENTIONS_TOPICS);

  return {
    exit: 0,
    json: {
      mode: "publish",
      action: "brief",
      ok: true,
      scope: "audit",
      feature: null,
      task_id: taskId,
      audit_status: auditDoc.status,
      tracker_configured: trackerConfig.configured,
      capabilities: trackerConfig.capabilities,
      comments_enabled: trackerConfig.capabilities?.comments ?? false,
      questions_batch: formatBriefAuditBatch(questionsBatch, ledgerRes.doc.entries),
      findings_batch: formatBriefAuditBatch(findingsBatch, ledgerRes.doc.entries),
      conventions,
    },
  };
}

/**
 * Validates that `v` is a non-negative integer.
 * @param {unknown} v
 * @returns {v is number}
 */
function isNonNegInt(v) {
  return typeof v === "number" && Number.isInteger(v) && v >= 0;
}

/**
 * Validates a `plan_cases_path` / `--plan-cases` file path, enforcing `ctx.cwd` or OS temp-dir
 * containment when `enforceSafeContainment` is `true` (for JSON payloads passed to `publish apply`).
 * @param {V2Context} ctx
 * @param {unknown} rawPath
 * @param {boolean} enforceSafeContainment
 * @returns {string | null}
 */
function resolvePlanCasesFilePath(ctx, rawPath, enforceSafeContainment) {
  if (typeof rawPath !== "string" || rawPath.trim() === "" || rawPath.includes("\0") || CONTROL_CHARS.test(rawPath)) {
    return null;
  }
  const candidate = rawPath.trim();
  if (!enforceSafeContainment) {
    return resolve(ctx.cwd, candidate);
  }
  const isAbs = isAbsolute(candidate) || win32.isAbsolute(candidate) || /^[A-Za-z]:/.test(candidate);
  if (!isAbs) {
    return isSafeRelativePath(candidate) && resolvesInside(ctx.cwd, candidate) ? resolve(ctx.cwd, candidate) : null;
  }
  if (resolvesInside(ctx.cwd, candidate) || resolvesInside(tmpdir(), candidate)) {
    return resolve(ctx.cwd, candidate);
  }
  if (typeof ctx.env?.TMPDIR === "string" && ctx.env.TMPDIR.trim() !== "" && resolvesInside(ctx.env.TMPDIR, candidate)) {
    return resolve(ctx.cwd, candidate);
  }
  return null;
}

/**
 * Validates and extracts `PlanCounts` from a `--plan-cases` JSON payload.
 * @param {unknown} raw
 * @param {string} releaseId
 * @param {string} displayPath
 * @returns {{ ok: true, counts: PlanCounts } | { ok: false, refusal: PublishRefusal }}
 */
function parsePlanCasesCountsPayload(raw, releaseId, displayPath) {
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      refusal: {
        code: "publish_invalid_payload",
        release_id: releaseId,
        path: displayPath,
        hint: `Plan cases file \`${displayPath}\` must contain a JSON object with \`counts\`.`,
      },
    };
  }
  if (raw.ok !== undefined && raw.ok !== true) {
    return {
      ok: false,
      refusal: {
        code: "publish_invalid_payload",
        release_id: releaseId,
        path: displayPath,
        hint: `Plan cases file \`${displayPath}\` does not represent a successful \`plan cases\` run.`,
      },
    };
  }
  if (raw.mode !== undefined && raw.mode !== "plan") {
    return {
      ok: false,
      refusal: {
        code: "publish_invalid_payload",
        release_id: releaseId,
        path: displayPath,
        hint: `Plan cases file \`${displayPath}\` has unexpected \`mode\`: \`${String(raw.mode)}\`.`,
      },
    };
  }
  if (raw.action !== undefined && raw.action !== "cases") {
    return {
      ok: false,
      refusal: {
        code: "publish_invalid_payload",
        release_id: releaseId,
        path: displayPath,
        hint: `Plan cases file \`${displayPath}\` has unexpected \`action\`: \`${String(raw.action)}\`.`,
      },
    };
  }
  if (raw.release_id !== undefined && raw.release_id !== releaseId) {
    return {
      ok: false,
      refusal: {
        code: "publish_invalid_payload",
        release_id: releaseId,
        path: displayPath,
        actual_release_id: raw.release_id,
        hint: `Plan cases file \`${displayPath}\` is for release \`${String(raw.release_id)}\`, expected \`${releaseId}\`.`,
      },
    };
  }

  const counts = raw.counts;
  if (
    !isPlainObject(counts) ||
    !isNonNegInt(counts.total) ||
    !isNonNegInt(counts.unautomated_baseline_p0) ||
    !isPlainObject(counts.by_disposition) ||
    !isNonNegInt(counts.by_disposition.manual_required) ||
    !isNonNegInt(counts.by_disposition.automated_conditional) ||
    !isNonNegInt(counts.by_disposition.verified_skip) ||
    !isPlainObject(counts.by_risk_tier) ||
    !isNonNegInt(counts.by_risk_tier.high) ||
    !isNonNegInt(counts.by_risk_tier.medium) ||
    !isNonNegInt(counts.by_risk_tier.baseline) ||
    !isPlainObject(counts.by_priority) ||
    !isNonNegInt(counts.by_priority.P0) ||
    !isNonNegInt(counts.by_priority.P1) ||
    !isNonNegInt(counts.by_priority.P2) ||
    !isNonNegInt(counts.by_priority.P3) ||
    !isNonNegInt(counts.by_priority.unclassified)
  ) {
    return {
      ok: false,
      refusal: {
        code: "publish_invalid_payload",
        release_id: releaseId,
        path: displayPath,
        field: "counts",
        hint: `Plan cases file \`${displayPath}\` is missing a valid \`counts\` summary object.`,
      },
    };
  }

  return {
    ok: true,
    counts: {
      total: counts.total,
      by_disposition: {
        manual_required: counts.by_disposition.manual_required,
        automated_conditional: counts.by_disposition.automated_conditional,
        verified_skip: counts.by_disposition.verified_skip,
      },
      by_risk_tier: {
        high: counts.by_risk_tier.high,
        medium: counts.by_risk_tier.medium,
        baseline: counts.by_risk_tier.baseline,
      },
      by_priority: {
        P0: counts.by_priority.P0,
        P1: counts.by_priority.P1,
        P2: counts.by_priority.P2,
        P3: counts.by_priority.P3,
        unclassified: counts.by_priority.unclassified,
      },
      unautomated_baseline_p0: counts.unautomated_baseline_p0,
    },
  };
}

/**
 * Reads and validates an optional `--plan-cases` / `plan_cases_path` JSON file.
 * @param {PublishDeps} deps
 * @param {V2Context} ctx
 * @param {string} releaseId
 * @param {unknown} rawPath
 * @param {boolean} enforceSafeContainment
 * @returns {{ ok: true, counts: PlanCounts } | { ok: false, refusal: PublishRefusal }}
 */
function readPlanCasesCountsFile(deps, ctx, releaseId, rawPath, enforceSafeContainment) {
  const absPath = resolvePlanCasesFilePath(ctx, rawPath, enforceSafeContainment);
  if (absPath === null) {
    return {
      ok: false,
      refusal: {
        code: "publish_invalid_payload",
        release_id: releaseId,
        field: "plan_cases_path",
        hint: "Plan cases path must be a safe non-empty path inside the working directory or OS temp directory.",
      },
    };
  }
  const displayPath = String(rawPath).trim();
  /** @type {string} */
  let rawText;
  try {
    rawText = deps.fs.readFile(absPath, "utf8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      refusal: {
        code: "publish_invalid_payload",
        release_id: releaseId,
        path: displayPath,
        hint: `Cannot read plan cases file \`${displayPath}\`: ${msg}`,
      },
    };
  }
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(normalizeText(rawText));
  } catch {
    return {
      ok: false,
      refusal: {
        code: "publish_invalid_payload",
        release_id: releaseId,
        path: displayPath,
        hint: `Plan cases file \`${displayPath}\` must contain valid JSON.`,
      },
    };
  }
  return parsePlanCasesCountsPayload(parsed, releaseId, displayPath);
}

/**
 * Loads an open `.qa/plans/<release-id>.md` or archived `.qa/audits/archive/<release-id>/plan.md`
 * plan document and builds its canonical `plan_summary` comment batch.
 * @param {PublishDeps} deps
 * @param {V2Context} ctx
 * @param {string} releaseId
 * @param {unknown} rawPlanCasesPath
 * @param {boolean} enforceSafeContainment
 * @returns {{
 *   ok: true,
 *   doc: OpenPlanDoc | (ArchivedPlanDoc & { body: string }),
 *   counts: PlanCounts | null,
 *   synthesisStatus: "synthesized" | "manifest_only",
 *   candidateTargets: string[],
 *   batch: BuiltSummaryCommentBatch,
 * } | { ok: false, refusal: PublishRefusal }}
 */
function loadAndBuildPlanSummary(deps, ctx, releaseId, rawPlanCasesPath, enforceSafeContainment) {
  const openRel = `plans/${releaseId}.md`;
  const openAbs = join(ctx.root, "plans", `${releaseId}.md`);
  const archivedRel = `audits/archive/${releaseId}/plan.md`;
  const archivedAbs = join(ctx.root, "audits", "archive", releaseId, "plan.md");

  /** @type {string} */
  let relPath;
  /** @type {string} */
  let absPath;
  /** @type {"open" | "archived"} */
  let expectedStatus;
  if (deps.fs.exists(openAbs)) {
    relPath = openRel;
    absPath = openAbs;
    expectedStatus = "open";
  } else if (deps.fs.exists(archivedAbs)) {
    relPath = archivedRel;
    absPath = archivedAbs;
    expectedStatus = "archived";
  } else {
    return {
      ok: false,
      refusal: {
        code: "plan_not_found",
        release_id: releaseId,
        hint: `Release plan \`${releaseId}\` was not found in \`.qa/plans/\` or \`.qa/audits/archive/\`.`,
      },
    };
  }

  /** @type {string} */
  let rawText;
  try {
    rawText = deps.fs.readFile(absPath, "utf8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      refusal: {
        code: "publish_invalid_payload",
        release_id: releaseId,
        path: relPath,
        hint: `Cannot read release plan \`.qa/${relPath}\`: ${msg}`,
      },
    };
  }

  const parsed = parsePlan(rawText, { expectedStatus });
  if (!parsed.ok) {
    return {
      ok: false,
      refusal: {
        code: "publish_invalid_payload",
        release_id: releaseId,
        path: relPath,
        cause: parsed.refusal.code,
        hint: parsed.refusal.hint,
      },
    };
  }

  /** @type {PlanCounts | null} */
  let planCasesCounts = null;
  if (rawPlanCasesPath !== undefined) {
    const casesRes = readPlanCasesCountsFile(deps, ctx, releaseId, rawPlanCasesPath, enforceSafeContainment);
    if (!casesRes.ok) return casesRes;
    planCasesCounts = casesRes.counts;
  }

  const doc = parsed.doc;
  /** @type {PlanCounts | null} */
  let counts = null;
  /** @type {PlanSummaryInput} */
  let planSummaryInput;
  /** @type {string[]} */
  let candidateTargets;

  if (doc.status === "archived") {
    counts = parseArchivedPlanSummary(doc.body) ?? planCasesCounts;
    planSummaryInput = {
      status: "archived",
      baseline: doc.baseline,
      shipped_tasks: doc.shipped_tasks,
      rolled_over_tasks: doc.rolled_over_tasks,
      include_cases: doc.include_cases,
      include_features: doc.include_features,
      counts,
    };
    candidateTargets = [...new Set([...doc.shipped_tasks, ...doc.rolled_over_tasks])].sort(byCodeUnit);
  } else {
    counts = planCasesCounts;
    planSummaryInput = {
      status: "open",
      baseline: doc.baseline,
      tasks: doc.tasks,
      include_cases: doc.include_cases,
      include_features: doc.include_features,
      counts,
    };
    candidateTargets = [...new Set(doc.tasks)].sort(byCodeUnit);
  }

  const batch = buildPlanSummaryBatch({ release_id: releaseId, plan_summary: planSummaryInput });
  return {
    ok: true,
    doc,
    counts,
    synthesisStatus: counts !== null ? "synthesized" : "manifest_only",
    candidateTargets,
    batch,
  };
}

/**
 * Loads `.qa/executions/<run-id>.md`, normalizes `task_id` and status counts (omitting
 * `note_key`, `seen`, `actual`, `diagnostics`, and local paths), and builds `execution_summary`.
 * @param {PublishDeps} deps
 * @param {string} qaRoot
 * @param {string} runId
 * @param {number} version
 * @returns {{
 *   ok: true,
 *   doc: ExecutionDoc,
 *   execSummary: {
 *     run_id: string,
 *     target: string,
 *     mode: ExecutionDoc["mode"],
 *     commit_sha: string,
 *     finished_at: string,
 *     dirty: boolean,
 *     plan_id: string | null,
 *     task_id: string | null,
 *     cases: ExecutionCaseCounts,
 *     automations: ExecutionAutomationCounts,
 *     results?: string[],
 *     tested_build?: string,
 *   },
 *   batch: BuiltSummaryCommentBatch,
 * } | { ok: false, refusal: PublishRefusal }}
 */
function loadAndBuildExecutionSummary(deps, qaRoot, runId, version) {
  const relPath = `executions/${runId}.md`;
  const absPath = join(qaRoot, "executions", `${runId}.md`);
  if (!deps.fs.exists(absPath)) {
    return {
      ok: false,
      refusal: {
        code: "execution_not_found",
        run_id: runId,
        path: relPath,
        hint: `Execution record \`.qa/${relPath}\` does not exist.`,
      },
    };
  }

  /** @type {string} */
  let rawText;
  try {
    rawText = deps.fs.readFile(absPath, "utf8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      refusal: {
        code: "publish_invalid_payload",
        run_id: runId,
        path: relPath,
        hint: `Cannot read execution record \`.qa/${relPath}\`: ${msg}`,
      },
    };
  }

  const parsed = parseExecution(rawText);
  if (!parsed.ok) {
    return {
      ok: false,
      refusal: {
        code: "publish_invalid_payload",
        run_id: runId,
        path: relPath,
        cause: parsed.refusal.code,
        hint: parsed.refusal.hint,
      },
    };
  }

  const doc = parsed.doc;
  /** @type {ExecutionCaseCounts} */
  const caseCounts = { total: doc.cases.length, passed: 0, failed: 0, blocked: 0, incomplete: 0, skipped: 0 };
  for (const c of doc.cases) {
    if (CASE_EXECUTION_STATUSES.includes(c.status)) caseCounts[c.status]++;
  }
  /** @type {ExecutionAutomationCounts} */
  const autoCounts = { total: doc.automations.length, passed: 0, failed: 0, skipped: 0, flaky: 0, blocked: 0, incomplete: 0 };
  for (const a of doc.automations) {
    if (AUTOMATION_EXECUTION_STATUSES.includes(a.status)) autoCounts[a.status]++;
  }

  // Rows and their Rules are told only on a project that repeats cases, from its Cases.
  /** @type {string[]} */
  let results = [];
  if (version >= FIELD_MIN_VERSIONS.row_results) {
    const working = deps.loadWorkingGraph(qaRoot, deps.fs);
    if ("refusal" in working) return { ok: false, refusal: working.refusal };
    results = resultLines(working.graph, version, doc);
  }

  const tested = testedBuild(doc.instance, doc.task_id);
  const execSummary = {
    run_id: doc.run_id,
    target: doc.target,
    mode: doc.mode,
    commit_sha: doc.commit_sha,
    finished_at: doc.finished_at,
    dirty: doc.dirty,
    plan_id: doc.plan_id,
    task_id: doc.task_id ?? null,
    cases: caseCounts,
    automations: autoCounts,
    ...(results.length > 0 && { results }),
    ...(tested !== null && { tested_build: tested }),
  };
  const batch = buildExecutionSummaryBatch({ run_id: runId, exec_summary: execSummary });
  return { ok: true, doc, execSummary, batch };
}

/**
 * Computes sorted `target_key` strings from a published ledger matching `(batchKind, contentDigest)`.
 * @param {readonly PublishedLedgerEntry[]} entries
 * @param {"plan_summary" | "execution_summary"} batchKind
 * @param {string} contentDigest
 * @returns {string[]}
 */
function publishedSummaryTargets(entries, batchKind, contentDigest) {
  return [
    ...new Set(
      entries
        .filter((e) => e.batch_kind === batchKind && e.content_digest === contentDigest)
        .map((e) => e.target_key),
    ),
  ].sort(byCodeUnit);
}

/**
 * Executes `publish brief --plan <release-id> [--plan-cases <file>]`.
 * @param {PublishDeps} deps
 * @param {V2Context} ctx
 * @param {TrackerProjectConfig} trackerConfig
 * @param {string} rawReleaseId
 * @param {string | undefined} rawPlanCasesOpt
 * @returns {V2Result}
 */
function runPlanBrief(deps, ctx, trackerConfig, rawReleaseId, rawPlanCasesOpt) {
  const releaseId = rawReleaseId.trim();
  if (!isValidReleaseId(releaseId)) {
    return refuse("brief", {
      code: "invalid_release_id",
      release_id: rawReleaseId,
      hint: `Invalid release ID \`${rawReleaseId}\`.`,
    });
  }

  const planRes = loadAndBuildPlanSummary(deps, ctx, releaseId, rawPlanCasesOpt, true);
  if (!planRes.ok) return refuse("brief", planRes.refusal);

  const ledgerRes = loadPublishedLedger(deps, ctx.root, "plan", releaseId);
  if (!ledgerRes.ok) return refuse("brief", ledgerRes.refusal);

  const alreadyPublishedTargets = publishedSummaryTargets(
    ledgerRes.doc.entries,
    "plan_summary",
    planRes.batch.content_digest,
  );
  const conventions = readConventionsTopics(deps, ctx.root, PUBLISH_CONVENTIONS_TOPICS);

  return {
    exit: 0,
    json: {
      mode: "publish",
      action: "brief",
      ok: true,
      scope: "plan",
      feature: null,
      release_id: releaseId,
      plan_status: planRes.doc.status,
      synthesis_status: planRes.synthesisStatus,
      counts: planRes.counts,
      candidate_targets: planRes.candidateTargets,
      tracker_configured: trackerConfig.configured,
      capabilities: trackerConfig.capabilities,
      comments_enabled: trackerConfig.capabilities?.comments ?? false,
      plan_summary_batch: {
        artifact_id: planRes.batch.artifact_id,
        batch_kind: planRes.batch.batch_kind,
        item_ids: planRes.batch.item_ids,
        item_digests: planRes.batch.item_digests,
        synthesis_status: planRes.synthesisStatus,
        counts: planRes.counts,
        content_digest: planRes.batch.content_digest,
        rendered_body: planRes.batch.rendered_body,
        already_published_targets: alreadyPublishedTargets,
      },
      already_published_targets: alreadyPublishedTargets,
      conventions,
    },
  };
}

/**
 * Executes `publish brief --execution <run-id>`.
 * @param {PublishDeps} deps
 * @param {V2Context} ctx
 * @param {TrackerProjectConfig} trackerConfig
 * @param {string} rawRunId
 * @returns {V2Result}
 */
function runExecutionBrief(deps, ctx, trackerConfig, rawRunId) {
  const runId = rawRunId.trim();
  if (!isValidRunId(runId)) {
    return refuse("brief", {
      code: "invalid_run_id",
      run_id: rawRunId,
      hint: `Invalid run ID \`${rawRunId}\`.`,
    });
  }

  const execRes = loadAndBuildExecutionSummary(deps, ctx.root, runId, ctx.project.version);
  if (!execRes.ok) return refuse("brief", execRes.refusal);

  const ledgerRes = loadPublishedLedger(deps, ctx.root, "execution", runId);
  if (!ledgerRes.ok) return refuse("brief", ledgerRes.refusal);

  const alreadyPublishedTargets = publishedSummaryTargets(
    ledgerRes.doc.entries,
    "execution_summary",
    execRes.batch.content_digest,
  );
  const conventions = readConventionsTopics(deps, ctx.root, PUBLISH_CONVENTIONS_TOPICS);

  return {
    exit: 0,
    json: {
      mode: "publish",
      action: "brief",
      ok: true,
      scope: "execution",
      feature: null,
      run_id: runId,
      plan_id: execRes.doc.plan_id,
      task_id: execRes.execSummary.task_id,
      tracker_configured: trackerConfig.configured,
      capabilities: trackerConfig.capabilities,
      comments_enabled: trackerConfig.capabilities?.comments ?? false,
      exec_summary: execRes.execSummary,
      execution_summary_batch: {
        artifact_id: execRes.batch.artifact_id,
        batch_kind: execRes.batch.batch_kind,
        item_ids: execRes.batch.item_ids,
        item_digests: execRes.batch.item_digests,
        content_digest: execRes.batch.content_digest,
        rendered_body: execRes.batch.rendered_body,
        already_published_targets: alreadyPublishedTargets,
      },
      already_published_targets: alreadyPublishedTargets,
      conventions,
    },
  };
}

/**
 * Collects all active `tracker_key` claims across loaded sidecars (`{ feature, case_id }`).
 * @param {ReadonlyMap<string, { path: string, doc: TrackerSidecarDoc } | TrackerSidecarDoc>} sidecars
 * @returns {Map<string, { feature: string, case_id: string }>}
 */
function collectActiveTrackerKeys(sidecars) {
  /** @type {Map<string, { feature: string, case_id: string }>} */
  const active = new Map();
  for (const feat of [...sidecars.keys()].sort(byCodeUnit)) {
    const entry = sidecars.get(feat);
    if (!entry) continue;
    const doc = "doc" in entry ? entry.doc : entry;
    for (const caseId of Object.keys(doc.cases).sort(byCodeUnit)) {
      const key = doc.cases[caseId].tracker_key;
      if (!active.has(key)) {
        active.set(key, { feature: doc.feature, case_id: caseId });
      }
    }
  }
  return active;
}

/**
 * Executes `qa.mjs publish brief [<feature>] [--summary-only] [--audit <TASK-ID>] [--plan <release-id>] [--plan-cases <file>] [--execution <run-id>] [--issue <TRACKER-KEY>] [--bug <bg_8>] [--items <id,...>]`.
 * @param {PublishDeps} deps
 * @param {readonly string[]} args
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runBrief(deps, args, ctx) {
  const summaryOnly = ctx.options["summary-only"] === true;
  const hasAuditOpt = ctx.options.audit !== undefined;
  const hasPlanOpt = ctx.options.plan !== undefined;
  const hasPlanCasesOpt = ctx.options["plan-cases"] !== undefined;
  const hasExecutionOpt = ctx.options.execution !== undefined;
  const hasItemsOpt = ctx.options.items !== undefined;
  const hasIssueOpt = ctx.options.issue !== undefined;
  const hasBugOpt = ctx.options.bug !== undefined;
  const hasFeatureArg = args.length > 0;

  if (hasAuditOpt && (typeof ctx.options.audit !== "string" || ctx.options.audit.trim() === "")) {
    throw usageError("`--audit <TASK-ID>` requires a non-empty task ID.", {
      mode: "publish",
      action: "brief",
    });
  }
  if (hasPlanOpt && (typeof ctx.options.plan !== "string" || ctx.options.plan.trim() === "")) {
    throw usageError("`--plan <release-id>` requires a non-empty release ID.", {
      mode: "publish",
      action: "brief",
    });
  }
  if (hasPlanCasesOpt && (typeof ctx.options["plan-cases"] !== "string" || ctx.options["plan-cases"].trim() === "")) {
    throw usageError("`--plan-cases <file>` requires a non-empty file path.", {
      mode: "publish",
      action: "brief",
    });
  }
  if (hasPlanCasesOpt && !hasPlanOpt) {
    throw usageError("`--plan-cases <file>` is allowed only with `--plan <release-id>`.", {
      mode: "publish",
      action: "brief",
    });
  }
  if (hasExecutionOpt && (typeof ctx.options.execution !== "string" || ctx.options.execution.trim() === "")) {
    throw usageError("`--execution <run-id>` requires a non-empty run ID.", {
      mode: "publish",
      action: "brief",
    });
  }
  if (hasItemsOpt && (typeof ctx.options.items !== "string" || ctx.options.items.trim() === "")) {
    throw usageError("`--items <id,...>` requires a non-empty comma-separated list of item IDs.", {
      mode: "publish",
      action: "brief",
    });
  }
  if (hasItemsOpt && !hasAuditOpt) {
    throw usageError("`--items <id,...>` is allowed only with `--audit <TASK-ID>`.", {
      mode: "publish",
      action: "brief",
    });
  }
  if (hasIssueOpt && (typeof ctx.options.issue !== "string" || ctx.options.issue.trim() === "")) {
    throw usageError("`--issue <TRACKER-KEY>` requires a non-empty tracker key.", {
      mode: "publish",
      action: "brief",
    });
  }
  if (hasBugOpt && (typeof ctx.options.bug !== "string" || ctx.options.bug.trim() === "")) {
    throw usageError("`--bug <bg_8>` requires a non-empty bug ID.", {
      mode: "publish",
      action: "brief",
    });
  }

  const scopeCount =
    (hasFeatureArg ? 1 : 0) +
    (hasAuditOpt ? 1 : 0) +
    (hasPlanOpt ? 1 : 0) +
    (hasExecutionOpt ? 1 : 0) +
    (hasIssueOpt ? 1 : 0) +
    (hasBugOpt ? 1 : 0);
  if (scopeCount > 1) {
    throw usageError(
      "Pass at most one scope: `<feature>`, `--audit <TASK-ID>`, `--plan <release-id>`, `--execution <run-id>`, `--issue <TRACKER-KEY>`, or `--bug <bg_8>`.",
      {
        mode: "publish",
        action: "brief",
      },
    );
  }

  const projectRawText = readProjectRawText(deps.fs.readFile, ctx.root);
  const trackerConfig = readTrackerProjectConfig(projectRawText);
  if (trackerConfig.policy_refusal !== null) {
    return refuse("brief", trackerConfig.policy_refusal);
  }

  if (hasAuditOpt) {
    return runAuditBrief(
      deps,
      ctx,
      trackerConfig,
      /** @type {string} */ (ctx.options.audit),
      /** @type {string | undefined} */ (ctx.options.items),
    );
  }
  if (hasPlanOpt) {
    return runPlanBrief(
      deps,
      ctx,
      trackerConfig,
      /** @type {string} */ (ctx.options.plan),
      /** @type {string | undefined} */ (ctx.options["plan-cases"]),
    );
  }
  if (hasExecutionOpt) {
    return runExecutionBrief(deps, ctx, trackerConfig, /** @type {string} */ (ctx.options.execution));
  }
  if (hasIssueOpt) {
    return runIssueBrief(deps, ctx, trackerConfig, /** @type {string} */ (ctx.options.issue));
  }
  if (hasBugOpt) {
    return runBugBrief(deps, ctx, trackerConfig, /** @type {string} */ (ctx.options.bug));
  }

  const feature = hasFeatureArg ? args[0].trim() : null;
  if (feature !== null && !isValidFeatureSlug(feature)) {
    return refuse("brief", {
      code: "feature_unknown",
      feature,
      hint: `Unknown or invalid feature slug \`${feature}\`.`,
    });
  }

  const working = deps.loadWorkingGraph(ctx.root, deps.fs);
  if ("refusal" in working) return refuse("brief", working.refusal);

  const statusRefusal = feature !== null ? featureStatusRefusal(working, feature) : null;
  if (statusRefusal?.code === "feature_rules_missing") return refuse("brief", statusRefusal);

  const allSidecarsRes = loadTrackerSidecars(deps.fs, ctx.root, null, "publish_invalid_payload");
  if (!allSidecarsRes.ok) return refuse("brief", allSidecarsRes.refusal);
  const sidecarsRes = allSidecarsRes;

  if (statusRefusal && !sidecarsRes.sidecars.has(/** @type {string} */ (feature))) {
    return refuse("brief", statusRefusal);
  }

  const activeTrackerKeys = collectActiveTrackerKeys(sidecarsRes.sidecars);

  const digestsRes = collectWorkingCaseDigests(deps.fs, ctx.root);
  if (!digestsRes.ok) return refuse("brief", digestsRes.refusal);
  const workingDigests = digestsRes.digests;
  const caseNodes = working.graph.nodes
    .filter(/** @returns {n is CaseNode} */ (n) => n.kind === "case" && (feature === null || n.feature === feature))
    .sort((a, b) => byCodeUnit(a.feature, b.feature) || byCodeUnit(a.id, b.id));

  /** @type {Array<PublishPendingCase | PublishPendingCaseSummary>} */
  const pendingCases = [];
  for (const c of caseNodes) {
    const digestEntry = workingDigests.get(c.id);
    if (!digestEntry) continue;
    const sidecar = sidecarsRes.sidecars.get(c.feature)?.doc ?? null;
    const existing = sidecar?.cases[c.id] ?? null;
    const publishedDigest = existing?.published_digest ?? null;
    if (digestEntry.digest === publishedDigest) continue;

    /** @type {PublishPendingCaseSummary} */
    const summaryEntry = {
      id: c.id,
      feature: c.feature,
      path: c.path,
      title: c.title,
      status: existing ? "modified" : "new",
      tracker_key: existing?.tracker_key ?? null,
      suite_key: sidecar?.suite_key ?? null,
      published_digest: publishedDigest,
      current_digest: digestEntry.digest,
      verifies: outbound(working.graph, c.id, "verifies").map((e) => e.to).sort(byCodeUnit),
      requires: outbound(working.graph, c.id, "requires").map((e) => e.to).sort(byCodeUnit),
      observed_via: outbound(working.graph, c.id, "observed_via").map((e) => e.to).sort(byCodeUnit),
      automates: [...c.automates].sort(byCodeUnit),
    };
    pendingCases.push(summaryOnly ? summaryEntry : { ...summaryEntry, raw_block: digestEntry.rawBlock });
  }

  const retireEnabled = trackerConfig.capabilities?.retire === true;
  /** @type {Array<{ feature: string, tracker_key: string, retire_action: "label" | "archive" | "close", retire_label: string | null }>} */
  const pendingRetirements = [];
  let pendingRetirementsCount = 0;
  const retirementFeatures = feature !== null
    ? (sidecarsRes.sidecars.has(feature) ? [feature] : [])
    : [...sidecarsRes.sidecars.keys()].sort(byCodeUnit);
  for (const feat of retirementFeatures) {
    const doc = /** @type {{ path: string, doc: TrackerSidecarDoc }} */ (sidecarsRes.sidecars.get(feat)).doc;
    const remoteRetiredSet = new Set(doc.remote_retired_keys ?? []);
    for (const key of [...doc.retired_keys].sort(byCodeUnit)) {
      if (remoteRetiredSet.has(key) || activeTrackerKeys.has(key)) continue;
      pendingRetirementsCount++;
      if (retireEnabled && trackerConfig.capabilities !== null) {
        pendingRetirements.push({
          feature: feat,
          tracker_key: key,
          retire_action: trackerConfig.capabilities.retire_action,
          retire_label: trackerConfig.capabilities.retire_label,
        });
      }
    }
  }

  const bugsRes = collectPendingBugs(deps, ctx.root, working.graph, feature);
  if (!bugsRes.ok) return refuse("brief", bugsRes.refusal);
  const conventions = readConventionsTopics(deps, ctx.root, PUBLISH_CONVENTIONS_TOPICS);

  return {
    exit: 0,
    json: {
      mode: "publish",
      action: "brief",
      ok: true,
      scope: feature !== null ? "feature" : "default",
      feature: feature ?? null,
      tracker_configured: trackerConfig.configured,
      capabilities: trackerConfig.capabilities,
      pending_cases: pendingCases,
      pending_bugs: bugsRes.bugs,
      ...(retireEnabled
        ? { pending_retirements: pendingRetirements }
        : { pending_retirements_count: pendingRetirementsCount }),
      conventions,
    },
  };
}

/**
 * Recursively scans an outbound scalar or array value for credentials and URL-query secrets,
 * emitting action-scoped `secret_detected` refusals without `"File ..."` wording.
 * @param {unknown} value
 * @param {number} actionIndex
 * @param {string} fieldPath
 * @param {KnownSecretsBundle} secrets
 * @returns {PublishRefusal | null}
 */
function scanOutboundValueForSecrets(value, actionIndex, fieldPath, secrets) {
  if (typeof value === "string") {
    const [hit] = credentialLines(value, secrets.entries, secrets.headerNames);
    if (hit !== undefined) {
      return {
        code: "secret_detected",
        action_index: actionIndex,
        field: fieldPath,
        line: hit.line,
        detector: hit.detector,
        hint: `Line ${hit.line} of \`${fieldPath}\` holds a credential${hit.detector === "url_query" ? " in a URL" : ""}. ${PLACEHOLDER_HINT}`,
      };
    }
    return null;
  }
  if (Array.isArray(value)) {
    for (let k = 0; k < value.length; k++) {
      const hit = scanOutboundValueForSecrets(value[k], actionIndex, `${fieldPath}[${k}]`, secrets);
      if (hit !== null) return hit;
    }
  }
  return null;
}

/**
 * Scans all outbound fields across validated `publish validate` actions for known or floor secrets.
 * @param {readonly ValidatedPublishAction[]} actions
 * @param {KnownSecretsBundle} knownSecrets
 * @returns {PublishRefusal | null}
 */
function scanValidatedActionsForSecrets(actions, knownSecrets) {
  for (let i = 0; i < actions.length; i++) {
    const action = actions[i];
    const targetHit = scanOutboundValueForSecrets(action.target_key, i, `actions[${i}].target_key`, knownSecrets);
    if (targetHit !== null) return targetHit;

    if (action.type === "comment") {
      const bodyHit = scanOutboundValueForSecrets(action.body, i, `actions[${i}].body`, knownSecrets);
      if (bodyHit !== null) return bodyHit;
    } else if (action.type === "edit") {
      for (let j = 0; j < action.fields.length; j++) {
        const entry = action.fields[j];
        const fieldHit = scanOutboundValueForSecrets(
          entry.field,
          i,
          `actions[${i}].fields[${j}].field`,
          knownSecrets,
        );
        if (fieldHit !== null) return fieldHit;
        const afterHit = scanOutboundValueForSecrets(
          entry.after,
          i,
          `actions[${i}].fields[${j}].after`,
          knownSecrets,
        );
        if (afterHit !== null) return afterHit;
      }
    } else if (action.type === "link") {
      const linkTypeHit = scanOutboundValueForSecrets(
        action.link_type,
        i,
        `actions[${i}].link_type`,
        knownSecrets,
      );
      if (linkTypeHit !== null) return linkTypeHit;
      const targetToHit = scanOutboundValueForSecrets(
        action.target_to,
        i,
        `actions[${i}].target_to`,
        knownSecrets,
      );
      if (targetToHit !== null) return targetToHit;
    } else if (action.type === "transition") {
      const statusHit = scanOutboundValueForSecrets(
        action.to_status,
        i,
        `actions[${i}].to_status`,
        knownSecrets,
      );
      if (statusHit !== null) return statusHit;
    } else if (action.type === "retire" && action.retire_label !== null) {
      const labelHit = scanOutboundValueForSecrets(
        action.retire_label,
        i,
        `actions[${i}].retire_label`,
        knownSecrets,
      );
      if (labelHit !== null) return labelHit;
    }
  }
  return null;
}

/**
 * Executes `qa.mjs publish validate --input <file>`.
 * @param {PublishDeps} deps
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runValidate(deps, ctx) {
  const inputOpt = ctx.options.input;
  if (typeof inputOpt !== "string" || inputOpt.trim() === "") {
    throw usageError("`--input <file>` is required and must be a non-empty file path.", {
      mode: "publish",
      action: "validate",
    });
  }

  const projectRawText = readProjectRawText(deps.fs.readFile, ctx.root);
  const trackerConfig = readTrackerProjectConfig(projectRawText);
  if (trackerConfig.policy_refusal !== null) {
    return refuse("validate", trackerConfig.policy_refusal);
  }
  if (!hasPublishTracker(trackerConfig) || trackerConfig.capabilities === null) {
    return refuse("validate", {
      code: "tracker_unconfigured",
      hint: "External tracker publishing is not configured in `.qa/project.md`; configure `tracker` via `/qa-init`.",
    });
  }

  /** @type {unknown} */
  let payload;
  try {
    payload = JSON.parse(ctx.readInput());
  } catch (error) {
    if (isUsageError(error)) throw error;
    return refuse("validate", {
      code: "publish_invalid_payload",
      hint: "`--input` file must contain valid JSON `{ actions: [...] }`.",
    });
  }

  const validated = validatePublishActionsInput(payload, trackerConfig.capabilities);
  if (!validated.ok) return refuse("validate", validated.refusal);

  const hasRetireAction = validated.actions.some((a) => a.type === "retire");
  /** @type {Map<string, { path: string, doc: TrackerSidecarDoc }>} */
  let validateAllSidecars = new Map();
  /** @type {Map<string, { feature: string, case_id: string }>} */
  let validateActiveKeys = new Map();
  if (hasRetireAction) {
    const allRes = loadTrackerSidecars(deps.fs, ctx.root, null, "publish_invalid_payload");
    if (!allRes.ok) return refuse("validate", allRes.refusal);
    validateAllSidecars = allRes.sidecars;
    validateActiveKeys = collectActiveTrackerKeys(validateAllSidecars);
  }
  for (let i = 0; i < validated.actions.length; i++) {
    const action = validated.actions[i];
    if (action.type !== "retire") continue;

    const sidecar = validateAllSidecars.get(action.feature)?.doc ?? null;
    if (sidecar === null) {
      return refuse("validate", {
        code: "publish_invalid_payload",
        action_index: i,
        feature: action.feature,
        target_key: action.target_key,
        hint: `Tracker sidecar \`.qa/tracker/${action.feature}.json\` does not exist for remote retirement.`,
      });
    }
    if (!sidecar.retired_keys.includes(action.target_key)) {
      return refuse("validate", {
        code: "publish_invalid_payload",
        action_index: i,
        feature: action.feature,
        target_key: action.target_key,
        hint: `Tracker key \`${action.target_key}\` is not in \`retired_keys\` of \`.qa/tracker/${action.feature}.json\`.`,
      });
    }
    const activeOwner = validateActiveKeys.get(action.target_key);
    if (activeOwner) {
      return refuse("validate", {
        code: "publish_invalid_payload",
        action_index: i,
        feature: action.feature,
        target_key: action.target_key,
        active_feature: activeOwner.feature,
        active_case: activeOwner.case_id,
        hint: `Tracker key \`${action.target_key}\` is still active on \`${activeOwner.feature}/${activeOwner.case_id}\` and cannot be retired remotely.`,
      });
    }
    if ((sidecar.remote_retired_keys ?? []).includes(action.target_key)) {
      return refuse("validate", {
        code: "publish_invalid_payload",
        action_index: i,
        feature: action.feature,
        target_key: action.target_key,
        hint: `Tracker key \`${action.target_key}\` is already recorded in \`remote_retired_keys\` of \`.qa/tracker/${action.feature}.json\`.`,
      });
    }
  }

  const loaded = deps.scrub.loadAllKnownSecrets(ctx.root);
  if (!loaded.ok) {
    const { hint, ...facts } = loaded.problem;
    return refuse("validate", {
      code: "secrets_unavailable",
      ...facts,
      hint: `${hint} Without the project's credentials, this text can't be checked for them. Set it up with \`/qa-access\`, then validate again.`,
    });
  }

  const secretRefusal = scanValidatedActionsForSecrets(validated.actions, {
    entries: withTrimmedSecrets(loaded.secrets.entries),
    headerNames: loaded.secrets.headerNames,
  });
  if (secretRefusal !== null) return refuse("validate", secretRefusal);

  const actionsSummary = validated.actions.map((a, index) => ({
    index,
    type: a.type,
    target_key: a.target_key,
    ...(a.type === "edit" && { fields: a.fields.map((f) => f.field) }),
    ...(a.type === "link" && { link_type: a.link_type, direction: a.direction, target_to: a.target_to }),
    ...(a.type === "transition" && { to_status: a.to_status }),
    ...(a.type === "retire" && { feature: a.feature, retire_action: a.retire_action }),
  }));

  return {
    exit: 0,
    json: {
      mode: "publish",
      action: "validate",
      ok: true,
      validated_count: validated.actions.length,
      actions_summary: actionsSummary,
    },
  };
}

/**
 * Maps a `writeQaV2` refusal into `PUBLISH_REFUSAL_CODES`.
 * @param {PublishRefusal} refusal
 * @returns {PublishRefusal}
 */
function mapWriteRefusal(refusal) {
  if (PUBLISH_REFUSAL_CODE_SET.has(refusal.code) || PASSTHROUGH_WRITE_CODES.includes(refusal.code)) return refusal;
  if (refusal.code === "tracker_invalid" || refusal.code === "invalid_input") {
    return { ...refusal, code: "publish_invalid_payload" };
  }
  return { ...refusal, code: "write_failed" };
}

/**
 * Executes `qa.mjs publish apply --input <file>`.
 * @param {PublishDeps} deps
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runApply(deps, ctx) {
  const inputOpt = ctx.options.input;
  if (typeof inputOpt !== "string" || inputOpt.trim() === "") {
    throw usageError("`--input <file>` is required and must be a non-empty file path.", {
      mode: "publish",
      action: "apply",
    });
  }

  const projectRawText = readProjectRawText(deps.fs.readFile, ctx.root);
  const trackerConfig = readTrackerProjectConfig(projectRawText);
  if (trackerConfig.policy_refusal !== null) {
    return refuse("apply", trackerConfig.policy_refusal);
  }
  if (!hasPublishTracker(trackerConfig)) {
    return refuse("apply", {
      code: "tracker_unconfigured",
      hint: "External tracker publishing is not configured in `.qa/project.md`; configure `tracker` via `/qa-init`.",
    });
  }

  /** @type {unknown} */
  let payload;
  try {
    payload = JSON.parse(ctx.readInput());
  } catch (error) {
    if (isUsageError(error)) throw error;
    return refuse("apply", {
      code: "publish_invalid_payload",
      hint: "`--input` file must contain valid JSON `{ tracker_writes?, bug_updates?, published_ledger_deltas?, remote_retirements? }`.",
    });
  }

  if (!isPlainObject(payload)) {
    return refuse("apply", {
      code: "publish_invalid_payload",
      hint: "`--input` JSON must be an object `{ tracker_writes?, bug_updates?, published_ledger_deltas?, remote_retirements? }`.",
    });
  }
  for (const key of Object.keys(payload)) {
    if (
      key !== "tracker_writes" &&
      key !== "bug_updates" &&
      key !== "published_ledger_deltas" &&
      key !== "remote_retirements"
    ) {
      return refuse("apply", {
        code: "publish_invalid_payload",
        field: key,
        hint: `Unexpected key \`${key}\` in \`publish apply\` input.`,
      });
    }
  }
  if (payload.tracker_writes !== undefined && !Array.isArray(payload.tracker_writes)) {
    return refuse("apply", {
      code: "publish_invalid_payload",
      field: "tracker_writes",
      hint: "`tracker_writes` must be an array of `{ path, content }` entries.",
    });
  }
  if (payload.bug_updates !== undefined && !Array.isArray(payload.bug_updates)) {
    return refuse("apply", {
      code: "publish_invalid_payload",
      field: "bug_updates",
      hint: "`bug_updates` must be an array of `{ path, tracker_key, status: \"published\" }` entries.",
    });
  }
  if (payload.published_ledger_deltas !== undefined && !Array.isArray(payload.published_ledger_deltas)) {
    return refuse("apply", {
      code: "publish_invalid_payload",
      field: "published_ledger_deltas",
      hint: "`published_ledger_deltas` must be an array of published batch delta entries.",
    });
  }
  if (payload.remote_retirements !== undefined && !Array.isArray(payload.remote_retirements)) {
    return refuse("apply", {
      code: "publish_invalid_payload",
      field: "remote_retirements",
      hint: "`remote_retirements` must be an array of `{ feature, tracker_key }` entries.",
    });
  }

  const rawTrackerWrites = /** @type {unknown[]} */ (payload.tracker_writes ?? []);
  const rawBugUpdates = /** @type {unknown[]} */ (payload.bug_updates ?? []);
  const rawLedgerDeltas = /** @type {unknown[]} */ (payload.published_ledger_deltas ?? []);
  const rawRemoteRetirements = /** @type {unknown[]} */ (payload.remote_retirements ?? []);
  if (
    rawTrackerWrites.length === 0 &&
    rawBugUpdates.length === 0 &&
    rawLedgerDeltas.length === 0 &&
    rawRemoteRetirements.length === 0
  ) {
    return refuse("apply", {
      code: "publish_invalid_payload",
      hint: "Provide at least one entry in `tracker_writes`, `bug_updates`, `published_ledger_deltas`, or `remote_retirements`.",
    });
  }

  if (rawLedgerDeltas.length > 0 && trackerConfig.capabilities?.comments !== true) {
    return refuse("apply", {
      code: "capability_disabled",
      capability: "comments",
      hint: "Tracker `comments` capability is disabled in `.qa/project.md` (`allow_comments: true` required).",
    });
  }
  if (rawRemoteRetirements.length > 0 && trackerConfig.capabilities?.retire !== true) {
    return refuse("apply", {
      code: "capability_disabled",
      capability: "retire",
      hint: "Tracker `retire` capability is disabled in `.qa/project.md` (`allow_retire: true` required).",
    });
  }

  const working = deps.loadWorkingGraph(ctx.root, deps.fs);
  if ("refusal" in working) return refuse("apply", working.refusal);

  const digestsRes = collectWorkingCaseDigests(deps.fs, ctx.root);
  if (!digestsRes.ok) return refuse("apply", digestsRes.refusal);
  const workingDigests = digestsRes.digests;

  /** @type {Map<string, { path: string, doc: TrackerSidecarDoc }>} */
  let existingSidecars = new Map();
  if (rawTrackerWrites.length > 0 || rawRemoteRetirements.length > 0) {
    const existingSidecarsRes = loadTrackerSidecars(deps.fs, ctx.root, null, "publish_invalid_payload");
    if (!existingSidecarsRes.ok) return refuse("apply", existingSidecarsRes.refusal);
    existingSidecars = existingSidecarsRes.sidecars;
  }

  /** @type {Set<string>} */
  const seenPathsLower = new Set();
  /** @type {Map<string, TrackerSidecarDoc>} */
  const stagedSidecars = new Map();
  /** @type {Set<string>} */
  const dirtySidecarFeatures = new Set();
  /** @type {Array<{ path: string, content: string }>} */
  const qaWrites = [];
  /** @type {string[]} */
  const publishedBugs = [];
  /** @type {string[]} */
  const retiredKeysApplied = [];

  for (let i = 0; i < rawTrackerWrites.length; i++) {
    const entry = rawTrackerWrites[i];
    if (!isPlainObject(entry) || typeof entry.path !== "string" || typeof entry.content !== "string") {
      return refuse("apply", {
        code: "publish_invalid_payload",
        field: `tracker_writes[${i}]`,
        hint: "Each `tracker_writes` entry must have string `path` and `content`.",
      });
    }
    if (!isSafeRelativePath(entry.path)) {
      return refuse("apply", {
        code: "publish_invalid_payload",
        path: entry.path,
        hint: `Unsafe path \`${entry.path}\`.`,
      });
    }
    const relPath = toPosix(entry.path).replace(/^\.qa\//, "");
    const trackerMatch = relPath.match(/^tracker\/([^/]+)\.json$/);
    if (!trackerMatch) {
      return refuse("apply", {
        code: "publish_invalid_payload",
        path: relPath,
        hint: `\`tracker_writes\` accepts only \`tracker/<feature>.json\` paths, got \`${relPath}\`.`,
      });
    }
    const rawSlug = trackerMatch[1];
    const statusRefusal = featureStatusRefusal(working, rawSlug);
    if (statusRefusal) {
      return refuse("apply", {
        ...statusRefusal,
        path: relPath,
        hint: statusRefusal.code === "feature_unknown" ? `Feature \`${rawSlug}\` does not exist or has an invalid slug.` : statusRefusal.hint,
      });
    }
    if (!resolvesInside(ctx.root, relPath)) {
      return refuse("apply", {
        code: "publish_invalid_payload",
        path: relPath,
        hint: `Path \`${relPath}\` escapes \`.qa/\`.`,
      });
    }
    const lower = relPath.toLowerCase();
    if (seenPathsLower.has(lower)) {
      return refuse("apply", {
        code: "publish_invalid_payload",
        path: relPath,
        hint: `Duplicate write path \`${relPath}\`.`,
      });
    }
    seenPathsLower.add(lower);

    const parsed = parseTrackerSidecar(entry.content);
    if (!parsed.ok) {
      return refuse("apply", {
        ...parsed.refusal,
        code: "publish_invalid_payload",
        path: relPath,
      });
    }
    const expectedFeature = trackerFeatureFromPath(relPath);
    if (parsed.doc.feature !== expectedFeature) {
      return refuse("apply", {
        code: "publish_invalid_payload",
        path: relPath,
        field: "feature",
        expected: expectedFeature,
        actual: parsed.doc.feature,
        hint: `Tracker sidecar \`feature\` (\`${parsed.doc.feature}\`) must match filename \`${expectedFeature}\`.`,
      });
    }

    const retiredSet = new Set(parsed.doc.retired_keys);
    for (const [caseId, mapping] of Object.entries(parsed.doc.cases)) {
      const node = lookup(working.graph, caseId);
      if (node?.kind !== "case" || node.feature !== parsed.doc.feature) {
        return refuse("apply", {
          code: "publish_invalid_payload",
          path: relPath,
          case_id: caseId,
          feature: parsed.doc.feature,
          hint: `Case \`${caseId}\` does not belong to feature \`${parsed.doc.feature}\`.`,
        });
      }
      const digestEntry = workingDigests.get(caseId);
      if (!digestEntry || digestEntry.digest !== mapping.published_digest) {
        return refuse("apply", {
          code: "digest_mismatch",
          path: relPath,
          case_id: caseId,
          feature: parsed.doc.feature,
          expected: digestEntry?.digest ?? null,
          actual: mapping.published_digest,
          hint: `Published digest mismatch for \`${caseId}\` in \`${relPath}\`; re-run \`publish brief\` against the current feature files.`,
        });
      }
      if (retiredSet.has(mapping.tracker_key) || mapping.former_keys.includes(mapping.tracker_key)) {
        return refuse("apply", {
          code: "publish_invalid_payload",
          path: relPath,
          case_id: caseId,
          tracker_key: mapping.tracker_key,
          hint: `Tracker key \`${mapping.tracker_key}\` for \`${caseId}\` conflicts with \`retired_keys\` or \`former_keys\`.`,
        });
      }
    }

    const prevSidecar = existingSidecars.get(parsed.doc.feature)?.doc ?? null;
    const activeKeys = new Set(Object.values(parsed.doc.cases).map((m) => m.tracker_key));
    const expectedRemoteRetired = [
      ...new Set((prevSidecar?.remote_retired_keys ?? []).filter((k) => retiredSet.has(k) && !activeKeys.has(k))),
    ].sort(byCodeUnit);
    const actualRemoteRetired = [...(parsed.doc.remote_retired_keys ?? [])].sort(byCodeUnit);
    if (
      expectedRemoteRetired.length !== actualRemoteRetired.length ||
      !expectedRemoteRetired.every((k, idx) => k === actualRemoteRetired[idx])
    ) {
      return refuse("apply", {
        code: "publish_invalid_payload",
        path: relPath,
        field: "remote_retired_keys",
        expected: expectedRemoteRetired,
        actual: actualRemoteRetired,
        hint: `\`tracker_writes\` for \`${relPath}\` must preserve \`remote_retired_keys\` matching existing retirements; use \`remote_retirements\` to record new remote retirements.`,
      });
    }

    const rendered = renderTrackerSidecar(parsed.doc);
    if (!rendered.ok) {
      return refuse("apply", {
        ...rendered.refusal,
        code: "publish_invalid_payload",
        path: relPath,
      });
    }
    stagedSidecars.set(parsed.doc.feature, rendered.doc);
    dirtySidecarFeatures.add(parsed.doc.feature);
  }

  // Enforce global uniqueness of active tracker_keys across staged and untouched sidecars.
  if (stagedSidecars.size > 0) {
    /** @type {Map<string, TrackerSidecarDoc>} */
    const combinedSidecars = new Map();
    if (existingSidecars.size > 0) {
      for (const [feat, { doc }] of existingSidecars) combinedSidecars.set(feat, doc);
    }
    for (const [feat, doc] of stagedSidecars) combinedSidecars.set(feat, doc);

    const conflict = findActiveTrackerKeyConflict(combinedSidecars);
    if (conflict) {
      return refuse("apply", {
        code: "publish_invalid_payload",
        tracker_key: conflict.tracker_key,
        cases: conflict.cases,
        hint: `Tracker key \`${conflict.tracker_key}\` is claimed by multiple cases (\`${conflict.cases[0].feature}/${conflict.cases[0].case_id}\` and \`${conflict.cases[1].feature}/${conflict.cases[1].case_id}\`).`,
      });
    }
  }

  /** @type {Map<string, { feature: string, case_id: string }>} */
  let applyActiveKeys = new Map();
  if (rawRemoteRetirements.length > 0) {
    /** @type {Map<string, TrackerSidecarDoc>} */
    const combinedForRetire = new Map();
    for (const [feat, { doc }] of existingSidecars) combinedForRetire.set(feat, doc);
    for (const [feat, doc] of stagedSidecars) combinedForRetire.set(feat, doc);
    applyActiveKeys = collectActiveTrackerKeys(combinedForRetire);
  }

  for (let i = 0; i < rawRemoteRetirements.length; i++) {
    const entry = rawRemoteRetirements[i];
    if (!isPlainObject(entry)) {
      return refuse("apply", {
        code: "publish_invalid_payload",
        field: `remote_retirements[${i}]`,
        hint: "Each `remote_retirements` entry must be an object `{ feature, tracker_key }`.",
      });
    }
    for (const key of Object.keys(entry)) {
      if (!REMOTE_RETIREMENT_KEYS.has(key)) {
        return refuse("apply", {
          code: "publish_invalid_payload",
          field: `remote_retirements[${i}].${key}`,
          hint: `Unexpected key \`${key}\` in \`remote_retirements[${i}]\`.`,
        });
      }
    }
    if (!isValidFeatureSlug(entry.feature)) {
      return refuse("apply", {
        code: "publish_invalid_payload",
        field: `remote_retirements[${i}].feature`,
        feature: entry.feature,
        hint: `\`remote_retirements[${i}].feature\` must be a valid feature slug.`,
      });
    }
    if (typeof entry.tracker_key !== "string" || entry.tracker_key.trim() === "" || CONTROL_CHARS.test(entry.tracker_key)) {
      return refuse("apply", {
        code: "publish_invalid_payload",
        field: `remote_retirements[${i}].tracker_key`,
        hint: `\`remote_retirements[${i}].tracker_key\` must be a non-empty single-line string.`,
      });
    }
    const feature = entry.feature;
    const trackerKey = entry.tracker_key.trim();
    const relPath = `tracker/${feature}.json`;
    const sidecar = stagedSidecars.get(feature) ?? existingSidecars.get(feature)?.doc ?? null;
    if (sidecar === null) {
      return refuse("apply", {
        code: "publish_invalid_payload",
        feature,
        tracker_key: trackerKey,
        path: relPath,
        hint: `Tracker sidecar \`.qa/${relPath}\` does not exist for remote retirement.`,
      });
    }
    if (!sidecar.retired_keys.includes(trackerKey)) {
      return refuse("apply", {
        code: "publish_invalid_payload",
        feature,
        tracker_key: trackerKey,
        path: relPath,
        hint: `Tracker key \`${trackerKey}\` is not in \`retired_keys\` of \`.qa/${relPath}\`.`,
      });
    }
    const activeOwner = applyActiveKeys.get(trackerKey);
    if (activeOwner) {
      return refuse("apply", {
        code: "publish_invalid_payload",
        feature,
        tracker_key: trackerKey,
        path: relPath,
        active_feature: activeOwner.feature,
        active_case: activeOwner.case_id,
        hint: `Tracker key \`${trackerKey}\` is still active on \`${activeOwner.feature}/${activeOwner.case_id}\` and cannot be retired remotely.`,
      });
    }
    if ((sidecar.remote_retired_keys ?? []).includes(trackerKey)) {
      return refuse("apply", {
        code: "publish_invalid_payload",
        feature,
        tracker_key: trackerKey,
        path: relPath,
        hint: `Tracker key \`${trackerKey}\` is already recorded in \`remote_retired_keys\` of \`.qa/${relPath}\`.`,
      });
    }
    const rendered = renderTrackerSidecar({
      ...sidecar,
      remote_retired_keys: [...(sidecar.remote_retired_keys ?? []), trackerKey],
    });
    if (!rendered.ok) {
      return refuse("apply", {
        ...rendered.refusal,
        code: "publish_invalid_payload",
        path: relPath,
      });
    }
    stagedSidecars.set(feature, rendered.doc);
    dirtySidecarFeatures.add(feature);
    retiredKeysApplied.push(trackerKey);
  }

  for (const feat of [...dirtySidecarFeatures].sort(byCodeUnit)) {
    const doc = /** @type {TrackerSidecarDoc} */ (stagedSidecars.get(feat));
    const rendered = renderTrackerSidecar(doc);
    if (!rendered.ok) {
      return refuse("apply", {
        ...rendered.refusal,
        code: "publish_invalid_payload",
        path: `tracker/${feat}.json`,
      });
    }
    qaWrites.push({ path: `tracker/${feat}.json`, content: rendered.text });
  }

  for (let i = 0; i < rawBugUpdates.length; i++) {
    const entry = rawBugUpdates[i];
    if (
      !isPlainObject(entry) ||
      typeof entry.path !== "string" ||
      typeof entry.tracker_key !== "string" ||
      entry.tracker_key.trim() === "" ||
      CONTROL_CHARS.test(entry.tracker_key) ||
      entry.status !== "published"
    ) {
      return refuse("apply", {
        code: "publish_invalid_payload",
        field: `bug_updates[${i}]`,
        hint: "Each `bug_updates` entry must have `path`, non-empty single-line `tracker_key`, and `status: \"published\"`.",
      });
    }
    if (!isSafeRelativePath(entry.path)) {
      return refuse("apply", {
        code: "publish_invalid_payload",
        path: entry.path,
        hint: `Unsafe path \`${entry.path}\`.`,
      });
    }
    const relPath = toPosix(entry.path).replace(/^\.qa\//, "");
    if (!isBugPath(relPath)) {
      return refuse("apply", {
        code: "publish_invalid_payload",
        path: relPath,
        hint: `\`bug_updates\` accepts only \`bugs/<bg_8>.md\` paths, got \`${relPath}\`.`,
      });
    }
    if (!resolvesInside(ctx.root, relPath)) {
      return refuse("apply", {
        code: "publish_invalid_payload",
        path: relPath,
        hint: `Path \`${relPath}\` escapes \`.qa/\`.`,
      });
    }
    const lower = relPath.toLowerCase();
    if (seenPathsLower.has(lower)) {
      return refuse("apply", {
        code: "publish_invalid_payload",
        path: relPath,
        hint: `Duplicate write path \`${relPath}\`.`,
      });
    }
    seenPathsLower.add(lower);

    const absBug = join(ctx.root, ...relPath.split("/"));
    if (!deps.fs.exists(absBug)) {
      return refuse("apply", {
        code: "publish_invalid_payload",
        path: relPath,
        hint: `Bug file \`.qa/${relPath}\` does not exist.`,
      });
    }

    /** @type {string} */
    let rawBugText;
    try {
      rawBugText = deps.fs.readFile(absBug, "utf8");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return refuse("apply", {
        code: "publish_invalid_payload",
        path: relPath,
        hint: `Cannot read bug file \`.qa/${relPath}\`: ${msg}`,
      });
    }

    const parsedBug = parseBug(rawBugText);
    if (!parsedBug.ok) {
      return refuse("apply", {
        ...parsedBug.refusal,
        code: "publish_invalid_payload",
        path: relPath,
      });
    }
    if (parsedBug.doc.status === "published") {
      return refuse("apply", {
        code: "bug_published_immutable",
        path: relPath,
        id: parsedBug.doc.id,
        hint: `Published bug \`${relPath}\` is immutable and cannot be republished.`,
      });
    }

    const renderedBug = renderBug({
      ...parsedBug.doc,
      status: "published",
      tracker_key: entry.tracker_key.trim(),
    });
    if (!renderedBug.ok) {
      return refuse("apply", {
        ...renderedBug.refusal,
        code: "publish_invalid_payload",
        path: relPath,
      });
    }

    qaWrites.push({ path: relPath, content: renderedBug.text });
    publishedBugs.push(parsedBug.doc.id);
  }

  /** @type {string[]} */
  const writtenLedgers = [];
  if (rawLedgerDeltas.length > 0) {
    const nowFn = deps.now ?? PUBLISH_DEFAULT_DEPS.now;
    const publishedAt = /** @type {() => string} */ (nowFn)();
    if (typeof publishedAt !== "string" || publishedAt.trim() === "" || CONTROL_CHARS.test(publishedAt)) {
      return refuse("apply", {
        code: "publish_invalid_payload",
        hint: "Clock `now()` must return a non-empty single-line timestamp.",
      });
    }

    /** @type {Map<string, PublishedLedgerDoc>} */
    const stagedLedgers = new Map();
    /** @type {Map<string, AuditDoc>} */
    const auditCache = new Map();

    for (let i = 0; i < rawLedgerDeltas.length; i++) {
      const entry = rawLedgerDeltas[i];
      if (!isPlainObject(entry)) {
        return refuse("apply", {
          code: "publish_invalid_payload",
          field: `published_ledger_deltas[${i}]`,
          hint: "Each `published_ledger_deltas` entry must be an object.",
        });
      }
      for (const key of Object.keys(entry)) {
        if (!LEDGER_DELTA_KEYS.has(key)) {
          return refuse("apply", {
            code: "publish_invalid_payload",
            field: `published_ledger_deltas[${i}].${key}`,
            hint: `Unexpected key \`${key}\` in \`published_ledger_deltas[${i}]\`.`,
          });
        }
      }
      if (entry.kind !== "audit" && entry.kind !== "plan" && entry.kind !== "execution") {
        return refuse("apply", {
          code: "publish_invalid_payload",
          field: `published_ledger_deltas[${i}].kind`,
          hint: "`published_ledger_deltas[].kind` must be `audit`, `plan`, or `execution`.",
        });
      }
      if (typeof entry.target_key !== "string" || entry.target_key.trim() === "" || CONTROL_CHARS.test(entry.target_key)) {
        return refuse("apply", {
          code: "publish_invalid_payload",
          field: `published_ledger_deltas[${i}].target_key`,
          hint: `\`published_ledger_deltas[${i}].target_key\` must be a non-empty single-line string.`,
        });
      }
      const targetKey = entry.target_key.trim();

      if (typeof entry.expected_digest !== "string" || !SHA256_HEX.test(entry.expected_digest)) {
        return refuse("apply", {
          code: "publish_invalid_payload",
          field: `published_ledger_deltas[${i}].expected_digest`,
          hint: `\`published_ledger_deltas[${i}].expected_digest\` must be a 64-character SHA-256 hex digest.`,
        });
      }
      const expectedDigest = entry.expected_digest.toLowerCase();

      if (entry.kind !== "plan" && entry.plan_cases_path !== undefined) {
        return refuse("apply", {
          code: "publish_invalid_payload",
          field: `published_ledger_deltas[${i}].plan_cases_path`,
          hint: "`plan_cases_path` is allowed only when `kind` is `plan`.",
        });
      }

      if (entry.kind === "audit") {
        if (typeof entry.id !== "string" || !isValidTaskId(entry.id.trim())) {
          return refuse("apply", {
            code: "invalid_task_id",
            task_id: entry.id,
            field: `published_ledger_deltas[${i}].id`,
            hint: `Invalid task ID \`${String(entry.id)}\` in \`published_ledger_deltas[${i}]\`.`,
          });
        }
        const taskId = entry.id.trim();

        if (entry.batch_kind !== "audit_questions" && entry.batch_kind !== "audit_findings") {
          return refuse("apply", {
            code: "publish_invalid_payload",
            field: `published_ledger_deltas[${i}].batch_kind`,
            hint: `\`published_ledger_deltas[${i}].batch_kind\` must be \`audit_questions\` or \`audit_findings\`.`,
          });
        }
        const batchKind = /** @type {"audit_questions" | "audit_findings"} */ (entry.batch_kind);

        /** @type {Set<string> | null} */
        let requestedIds = null;
        if (entry.item_ids !== undefined) {
          if (!Array.isArray(entry.item_ids) || entry.item_ids.length === 0) {
            return refuse("apply", {
              code: "publish_invalid_payload",
              field: `published_ledger_deltas[${i}].item_ids`,
              hint: `\`published_ledger_deltas[${i}].item_ids\` must be a non-empty array of item IDs when provided.`,
            });
          }
          /** @type {Set<string>} */
          const idSet = new Set();
          for (let j = 0; j < entry.item_ids.length; j++) {
            const id = entry.item_ids[j];
            if (typeof id !== "string" || id.trim() === "" || CONTROL_CHARS.test(id)) {
              return refuse("apply", {
                code: "publish_invalid_payload",
                field: `published_ledger_deltas[${i}].item_ids[${j}]`,
                hint: `Invalid item ID in \`published_ledger_deltas[${i}].item_ids\`.`,
              });
            }
            idSet.add(id.trim());
          }
          requestedIds = idSet;
        }

        let auditDoc = auditCache.get(taskId);
        if (auditDoc === undefined) {
          const loadedAudit = loadAuditForPublish(deps, ctx.root, taskId);
          if (!loadedAudit.ok) return refuse("apply", loadedAudit.refusal);
          auditDoc = loadedAudit.doc;
          auditCache.set(taskId, auditDoc);
        }

        if (requestedIds !== null) {
          const eligibleSet = new Set(eligibleAuditItems(auditDoc, batchKind).map((f) => f.id));
          for (const id of requestedIds) {
            if (!eligibleSet.has(id)) {
              return refuse("apply", {
                code: "publish_invalid_payload",
                task_id: taskId,
                batch_kind: batchKind,
                item_id: id,
                hint: `Item \`${id}\` is not eligible for \`${batchKind}\` on audit \`${taskId}\`.`,
              });
            }
          }
        }

        const batch = selectAuditBatch(auditDoc, batchKind, requestedIds);
        if (batch === null) {
          return refuse("apply", {
            code: "publish_invalid_payload",
            task_id: taskId,
            batch_kind: batchKind,
            hint: `Audit \`${taskId}\` has no eligible items for \`${batchKind}\`.`,
          });
        }

        if (batch.content_digest !== expectedDigest) {
          return refuse("apply", {
            code: "digest_mismatch",
            kind: "audit",
            id: taskId,
            batch_kind: batchKind,
            expected: batch.content_digest,
            actual: expectedDigest,
            hint: `Published batch digest mismatch for \`${batchKind}\` on audit \`${taskId}\`; re-run \`publish brief --audit ${taskId}\`.`,
          });
        }

        const relLedgerPath = `tracker/published/audit-${taskId}.json`;
        let ledgerDoc = stagedLedgers.get(relLedgerPath);
        if (ledgerDoc === undefined) {
          const loadedLedger = loadPublishedLedger(deps, ctx.root, "audit", taskId);
          if (!loadedLedger.ok) return refuse("apply", loadedLedger.refusal);
          ledgerDoc = loadedLedger.doc;
        }

        /** @type {PublishedLedgerEntry} */
        const newEntry = {
          target_key: targetKey,
          batch_kind: batchKind,
          item_ids: batch.item_ids,
          item_digests: batch.item_digests,
          content_digest: batch.content_digest,
          published_at: publishedAt.trim(),
        };
        stagedLedgers.set(relLedgerPath, {
          ...ledgerDoc,
          entries: mergePublishedLedgerEntries(ledgerDoc.entries, [newEntry]),
        });
      } else if (entry.kind === "plan") {
        if (typeof entry.id !== "string" || !isValidReleaseId(entry.id.trim())) {
          return refuse("apply", {
            code: "invalid_release_id",
            release_id: entry.id,
            field: `published_ledger_deltas[${i}].id`,
            hint: `Invalid release ID \`${String(entry.id)}\` in \`published_ledger_deltas[${i}]\`.`,
          });
        }
        const releaseId = entry.id.trim();

        if (entry.batch_kind !== "plan_summary") {
          return refuse("apply", {
            code: "publish_invalid_payload",
            field: `published_ledger_deltas[${i}].batch_kind`,
            hint: `\`published_ledger_deltas[${i}].batch_kind\` must be \`plan_summary\` when \`kind\` is \`plan\`.`,
          });
        }
        if (entry.item_ids !== undefined && (!Array.isArray(entry.item_ids) || entry.item_ids.length > 0)) {
          return refuse("apply", {
            code: "publish_invalid_payload",
            field: `published_ledger_deltas[${i}].item_ids`,
            hint: "`published_ledger_deltas[].item_ids` must be empty or omitted for `plan_summary`.",
          });
        }

        const planRes = loadAndBuildPlanSummary(deps, ctx, releaseId, entry.plan_cases_path, true);
        if (!planRes.ok) return refuse("apply", planRes.refusal);

        if (planRes.batch.content_digest !== expectedDigest) {
          return refuse("apply", {
            code: "digest_mismatch",
            kind: "plan",
            id: releaseId,
            batch_kind: "plan_summary",
            expected: planRes.batch.content_digest,
            actual: expectedDigest,
            hint: `Published batch digest mismatch for \`plan_summary\` on release \`${releaseId}\`; re-run \`publish brief --plan ${releaseId}\`.`,
          });
        }

        const relLedgerPath = `tracker/published/plan-${releaseId}.json`;
        let ledgerDoc = stagedLedgers.get(relLedgerPath);
        if (ledgerDoc === undefined) {
          const loadedLedger = loadPublishedLedger(deps, ctx.root, "plan", releaseId);
          if (!loadedLedger.ok) return refuse("apply", loadedLedger.refusal);
          ledgerDoc = loadedLedger.doc;
        }

        /** @type {PublishedLedgerEntry} */
        const newEntry = {
          target_key: targetKey,
          batch_kind: "plan_summary",
          item_ids: [],
          item_digests: {},
          content_digest: planRes.batch.content_digest,
          published_at: publishedAt.trim(),
        };
        stagedLedgers.set(relLedgerPath, {
          ...ledgerDoc,
          entries: mergePublishedLedgerEntries(ledgerDoc.entries, [newEntry]),
        });
      } else {
        // entry.kind === "execution"
        if (typeof entry.id !== "string" || !isValidRunId(entry.id.trim())) {
          return refuse("apply", {
            code: "invalid_run_id",
            run_id: entry.id,
            field: `published_ledger_deltas[${i}].id`,
            hint: `Invalid run ID \`${String(entry.id)}\` in \`published_ledger_deltas[${i}]\`.`,
          });
        }
        const runId = entry.id.trim();

        if (entry.batch_kind !== "execution_summary") {
          return refuse("apply", {
            code: "publish_invalid_payload",
            field: `published_ledger_deltas[${i}].batch_kind`,
            hint: `\`published_ledger_deltas[${i}].batch_kind\` must be \`execution_summary\` when \`kind\` is \`execution\`.`,
          });
        }
        if (entry.item_ids !== undefined && (!Array.isArray(entry.item_ids) || entry.item_ids.length > 0)) {
          return refuse("apply", {
            code: "publish_invalid_payload",
            field: `published_ledger_deltas[${i}].item_ids`,
            hint: "`published_ledger_deltas[].item_ids` must be empty or omitted for `execution_summary`.",
          });
        }

        const execRes = loadAndBuildExecutionSummary(deps, ctx.root, runId, ctx.project.version);
        if (!execRes.ok) return refuse("apply", execRes.refusal);

        if (execRes.batch.content_digest !== expectedDigest) {
          return refuse("apply", {
            code: "digest_mismatch",
            kind: "execution",
            id: runId,
            batch_kind: "execution_summary",
            expected: execRes.batch.content_digest,
            actual: expectedDigest,
            hint: `Published batch digest mismatch for \`execution_summary\` on run \`${runId}\`; re-run \`publish brief --execution ${runId}\`.`,
          });
        }

        const relLedgerPath = `tracker/published/execution-${runId}.json`;
        let ledgerDoc = stagedLedgers.get(relLedgerPath);
        if (ledgerDoc === undefined) {
          const loadedLedger = loadPublishedLedger(deps, ctx.root, "execution", runId);
          if (!loadedLedger.ok) return refuse("apply", loadedLedger.refusal);
          ledgerDoc = loadedLedger.doc;
        }

        /** @type {PublishedLedgerEntry} */
        const newEntry = {
          target_key: targetKey,
          batch_kind: "execution_summary",
          item_ids: [],
          item_digests: {},
          content_digest: execRes.batch.content_digest,
          published_at: publishedAt.trim(),
        };
        stagedLedgers.set(relLedgerPath, {
          ...ledgerDoc,
          entries: mergePublishedLedgerEntries(ledgerDoc.entries, [newEntry]),
        });
      }
    }

    for (const relLedgerPath of [...stagedLedgers.keys()].sort(byCodeUnit)) {
      const ledgerDoc = /** @type {PublishedLedgerDoc} */ (stagedLedgers.get(relLedgerPath));
      const renderedLedger = renderPublishedLedger(ledgerDoc);
      if (!renderedLedger.ok) {
        return refuse("apply", {
          ...renderedLedger.refusal,
          code: "publish_invalid_payload",
          path: relLedgerPath,
        });
      }
      qaWrites.push({ path: relLedgerPath, content: renderedLedger.text });
      writtenLedgers.push(relLedgerPath);
    }
  }

  const writeRes = deps.fs.writeQa({
    root: ctx.root,
    writes: qaWrites,
  });
  if (!writeRes.ok) {
    return refuse("apply", mapWriteRefusal(writeRes.refusal));
  }

  return {
    exit: 0,
    json: {
      mode: "publish",
      action: "apply",
      ok: true,
      written: [...writeRes.written].sort(byCodeUnit),
      published_bugs: [...publishedBugs].sort(byCodeUnit),
      ...(writtenLedgers.length > 0 && { published_ledgers: [...writtenLedgers].sort(byCodeUnit) }),
      ...(retiredKeysApplied.length > 0 && { retired_keys: [...retiredKeysApplied].sort(byCodeUnit) }),
    },
  };
}

/**
 * The `publish` mode for `qa.mjs` (`brief`, `validate`, `apply`).
 * @param {PublishDeps} [deps]
 * @returns {V2Mode}
 */
export function publishMode(deps = PUBLISH_DEFAULT_DEPS) {
  return {
    usage: "publish <brief [<feature>] [--summary-only] [--audit <TASK-ID>] [--plan <release-id>] [--plan-cases <file>] [--execution <run-id>] [--issue <TRACKER-KEY>] [--bug <bg_8>] [--items <id,...>] | validate --input <file> | apply --input <file>>",
    actions: {
      brief: {
        usage: "publish brief [<feature>] [--summary-only] [--audit <TASK-ID>] [--plan <release-id>] [--plan-cases <file>] [--execution <run-id>] [--issue <TRACKER-KEY>] [--bug <bg_8>] [--items <id,...>]",
        options: {
          "summary-only": "flag",
          audit: "value",
          plan: "value",
          "plan-cases": "value",
          execution: "value",
          issue: "value",
          bug: "value",
          items: "value",
        },
        positionals: { min: 0, max: 1 },
        run: (args, ctx) => runBrief(deps, args, ctx),
      },
      validate: {
        usage: "publish validate --input <file>",
        options: { input: "value" },
        positionals: { min: 0, max: 0 },
        run: (_args, ctx) => runValidate(deps, ctx),
      },
      apply: {
        usage: "publish apply --input <file>",
        options: { input: "value" },
        positionals: { min: 0, max: 0 },
        run: (_args, ctx) => runApply(deps, ctx),
      },
    },
  };
}
