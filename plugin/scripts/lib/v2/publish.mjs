// @ts-check
// One-way sharded tracker publishing `publish` mode engine for `qa.mjs`:
// `publish brief [<feature>]` reports pending Cases (`current_digest !== published_digest`) and
// unpublished `.qa/bugs/<bg_8>.md` drafts without making remote HTTP calls;
// `publish apply --input <file>` validates `hasPublishTracker`, verifies `published_digest`,
// enforces bug immutability (`bug_published_immutable`), and atomically persists
// `.qa/tracker/<feature>.json` and `.qa/bugs/<bg_8>.md` (`status: "published"`) via `writeQaV2`.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isMap, parseYaml } from "../dialect.mjs";
import { splitFile } from "../markdown.mjs";
import { isSafeRelativePath, resolvesInside } from "../paths.mjs";
import { isUsageError, usageError } from "./args.mjs";
import { parseBug, renderBug } from "./bug-parse.mjs";
import { isBugPath } from "./bug-schema.mjs";
import { isPlainObject, readProjectRawText } from "./codegen.mjs";
import { byCodeUnit, lookup, outbound } from "./graph.mjs";
import { classifyFeatureStatus, loadWorkingGraph, scanWorkingFeatureFiles } from "./graph-index.mjs";
import { isValidFeatureSlug } from "./id-rules.mjs";
import { normalizeText } from "./parse.mjs";
import { extractRawCaseBlocks } from "./proof-verify.mjs";
import { PASSTHROUGH_WRITE_CODES, fileKind, toPosix } from "./schema.mjs";
import {
  computePublishedDigest,
  findActiveTrackerKeyConflict,
  isTrackerPath,
  parseTrackerSidecar,
  renderTrackerSidecar,
  trackerFeatureFromPath,
} from "./tracker-schema.mjs";
import { writeQaV2 } from "./write-qa.mjs";

/** @import { BugDoc } from "./bug-schema.mjs" */
/** @import { IndexDeps, WorkingGraph } from "./graph-index.mjs" */
/** @import { V2Context, V2Mode, V2Result } from "./modes.mjs" */
/** @import { CaseNode } from "./parse.mjs" */
/** @import { TrackerSidecarDoc } from "./tracker-schema.mjs" */

/**
 * Refusal codes owned by `publish` mode.
 * @type {readonly string[]}
 */
export const PUBLISH_REFUSAL_CODES = Object.freeze([
  "tracker_unconfigured",
  "feature_unknown",
  "feature_rules_missing",
  "publish_invalid_payload",
  "digest_mismatch",
  "bug_published_immutable",
  "secret_detected",
  "write_failed",
]);

/**
 * Structured refusal returned by `publish` operations.
 * @typedef {{ code: string, hint: string, [fact: string]: unknown }} PublishRefusal
 */

/**
 * Parsed `tracker` and `bug_publish` slices from `.qa/project.md`.
 * @typedef {{
 *   configured: boolean,
 *   tracker: Record<string, unknown> | null,
 *   bug_publish: Record<string, unknown> | null,
 * }} TrackerProjectConfig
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
 * Injectable dependencies for `publishMode`.
 * @typedef {{
 *   fs: PublishFsDeps,
 *   loadWorkingGraph: typeof loadWorkingGraph,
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
};

const PUBLISH_REFUSAL_CODE_SET = new Set(PUBLISH_REFUSAL_CODES);
const CONTROL_CHARS = /[\u0000-\u001f\u007f\u2028\u2029]/;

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
 * Checks whether a YAML map carries at least one non-empty string setting and is not explicitly
 * disabled (`enabled: false`).
 * @param {unknown} rawMap
 * @returns {Record<string, unknown> | null}
 */
function nonEmptyConfigSlice(rawMap) {
  if (!isMap(rawMap)) return null;
  if (rawMap.enabled === false) return null;
  const hasValue = Object.values(rawMap).some((v) => {
    if (typeof v === "string") return v.trim().length > 0;
    if (Array.isArray(v)) return v.length > 0;
    return false;
  });
  return hasValue ? { ...rawMap } : null;
}

/**
 * Parses `tracker` and `bug_publish` configuration slices from `.qa/project.md` raw text.
 * @param {string | null | undefined} projectRawText
 * @returns {TrackerProjectConfig}
 */
export function readTrackerProjectConfig(projectRawText) {
  /** @type {TrackerProjectConfig} */
  const empty = { configured: false, tracker: null, bug_publish: null };
  if (typeof projectRawText !== "string" || projectRawText.trim() === "") return empty;

  const doc = splitFile(normalizeText(projectRawText));
  if (!doc.frontmatter) return empty;
  const parsed = parseYaml(doc.frontmatter.text, doc.frontmatter.firstLine);
  if (parsed.errors.length > 0 || !isMap(parsed.data)) return empty;

  const tracker = nonEmptyConfigSlice(parsed.data.tracker);
  const bugPublish = nonEmptyConfigSlice(parsed.data.bug_publish);
  return {
    configured: tracker !== null || bugPublish !== null,
    tracker,
    bug_publish: bugPublish,
  };
}

/**
 * Single authoritative predicate answering whether external tracker publishing is configured
 * in `.qa/project.md` (`tracker` or `bug_publish` slice).
 * @param {string | TrackerProjectConfig | { data?: { tracker?: unknown, bug_publish?: unknown } } | null | undefined} input
 * @returns {boolean}
 */
export function hasPublishTracker(input) {
  if (typeof input === "string" || input === null || input === undefined) {
    return readTrackerProjectConfig(input).configured;
  }
  if ("configured" in input && typeof input.configured === "boolean") {
    return input.configured;
  }
  if ("data" in input && isPlainObject(input.data)) {
    return (
      nonEmptyConfigSlice(input.data.tracker) !== null ||
      nonEmptyConfigSlice(input.data.bug_publish) !== null
    );
  }
  return false;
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
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        refusal: {
          code: invalidCode,
          path: relPath,
          hint: `Cannot read tracker sidecar \`.qa/${relPath}\`: ${msg}`,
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
 * Scans `.qa/bugs/<bg_8>.md` drafts (`status !== "published"`).
 * @param {PublishDeps} deps
 * @param {string} qaRoot
 * @param {WorkingGraph["graph"]} graph
 * @param {string | null} featureScope
 * @returns {{ ok: true, bugs: PublishPendingBug[] } | { ok: false, refusal: PublishRefusal }}
 */
function collectPendingBugs(deps, qaRoot, graph, featureScope) {
  const bugsDir = join(qaRoot, "bugs");
  const entries = safeReaddirEntries(deps.fs, bugsDir)
    .filter((e) => e.isFile() && isBugPath(`bugs/${e.name}`))
    .sort((a, b) => byCodeUnit(a.name, b.name));

  /** @type {PublishPendingBug[]} */
  const pending = [];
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
          hint: `Cannot read bug draft \`.qa/${relPath}\`: ${msg}`,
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

    /** @type {BugDoc} */
    const doc = parsed.doc;
    if (doc.status === "published") continue;

    if (featureScope !== null) {
      const caseNode = doc.case ? lookup(graph, doc.case) : null;
      const matchesFeature =
        doc.features.includes(featureScope) ||
        (caseNode?.kind === "case" && caseNode.feature === featureScope);
      if (!matchesFeature) continue;
    }

    pending.push({
      id: doc.id,
      path: relPath,
      status: doc.status,
      provenance: doc.provenance,
      case: doc.case,
      features: [...doc.features].sort(byCodeUnit),
      commit_sha: doc.commit_sha,
      tracker_key: doc.tracker_key,
      summary: doc.summary,
    });
  }

  return {
    ok: true,
    bugs: pending.sort((a, b) => byCodeUnit(a.id, b.id)),
  };
}

/**
 * Executes `qa.mjs publish brief [<feature>]`.
 * @param {PublishDeps} deps
 * @param {readonly string[]} args
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runBrief(deps, args, ctx) {
  const feature = args.length > 0 ? args[0].trim() : null;
  if (feature !== null && !isValidFeatureSlug(feature)) {
    return refuse("brief", {
      code: "feature_unknown",
      feature,
      hint: `Unknown or invalid feature slug \`${feature}\`.`,
    });
  }

  const working = deps.loadWorkingGraph(ctx.root, deps.fs);
  if ("refusal" in working) return refuse("brief", working.refusal);

  if (feature !== null) {
    const statusRefusal = featureStatusRefusal(working, feature);
    if (statusRefusal) return refuse("brief", statusRefusal);
  }

  const projectRawText = readProjectRawText(deps.fs.readFile, ctx.root);
  const trackerConfigured = hasPublishTracker(projectRawText);

  const sidecarsRes = loadTrackerSidecars(deps.fs, ctx.root, feature, "publish_invalid_payload");
  if (!sidecarsRes.ok) return refuse("brief", sidecarsRes.refusal);

  const digestsRes = collectWorkingCaseDigests(deps.fs, ctx.root);
  if (!digestsRes.ok) return refuse("brief", digestsRes.refusal);
  const workingDigests = digestsRes.digests;
  const caseNodes = working.graph.nodes
    .filter(/** @returns {n is CaseNode} */ (n) => n.kind === "case" && (feature === null || n.feature === feature))
    .sort((a, b) => byCodeUnit(a.feature, b.feature) || byCodeUnit(a.id, b.id));

  /** @type {PublishPendingCase[]} */
  const pendingCases = [];
  for (const c of caseNodes) {
    const digestEntry = workingDigests.get(c.id);
    if (!digestEntry) continue;
    const sidecar = sidecarsRes.sidecars.get(c.feature)?.doc ?? null;
    const existing = sidecar?.cases[c.id] ?? null;
    const publishedDigest = existing?.published_digest ?? null;
    if (digestEntry.digest === publishedDigest) continue;

    pendingCases.push({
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
      raw_block: digestEntry.rawBlock,
    });
  }

  const bugsRes = collectPendingBugs(deps, ctx.root, working.graph, feature);
  if (!bugsRes.ok) return refuse("brief", bugsRes.refusal);

  return {
    exit: 0,
    json: {
      mode: "publish",
      action: "brief",
      ok: true,
      feature,
      tracker_configured: trackerConfigured,
      pending_cases: pendingCases,
      pending_bugs: bugsRes.bugs,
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
  if (!hasPublishTracker(projectRawText)) {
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
      hint: "`--input` file must contain valid JSON `{ tracker_writes?, bug_updates? }`.",
    });
  }

  if (!isPlainObject(payload)) {
    return refuse("apply", {
      code: "publish_invalid_payload",
      hint: "`--input` JSON must be an object `{ tracker_writes?, bug_updates? }`.",
    });
  }
  for (const key of Object.keys(payload)) {
    if (key !== "tracker_writes" && key !== "bug_updates") {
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

  const rawTrackerWrites = /** @type {unknown[]} */ (payload.tracker_writes ?? []);
  const rawBugUpdates = /** @type {unknown[]} */ (payload.bug_updates ?? []);
  if (rawTrackerWrites.length === 0 && rawBugUpdates.length === 0) {
    return refuse("apply", {
      code: "publish_invalid_payload",
      hint: "Provide at least one entry in `tracker_writes` or `bug_updates`.",
    });
  }

  const working = deps.loadWorkingGraph(ctx.root, deps.fs);
  if ("refusal" in working) return refuse("apply", working.refusal);

  const digestsRes = collectWorkingCaseDigests(deps.fs, ctx.root);
  if (!digestsRes.ok) return refuse("apply", digestsRes.refusal);
  const workingDigests = digestsRes.digests;

  /** @type {Map<string, { path: string, doc: TrackerSidecarDoc }>} */
  let existingSidecars = new Map();
  if (rawTrackerWrites.length > 0) {
    const existingSidecarsRes = loadTrackerSidecars(deps.fs, ctx.root, null, "publish_invalid_payload");
    if (!existingSidecarsRes.ok) return refuse("apply", existingSidecarsRes.refusal);
    existingSidecars = existingSidecarsRes.sidecars;
  }

  /** @type {Set<string>} */
  const seenPathsLower = new Set();
  /** @type {Map<string, TrackerSidecarDoc>} */
  const stagedSidecars = new Map();
  /** @type {Array<{ path: string, content: string }>} */
  const qaWrites = [];
  /** @type {string[]} */
  const publishedBugs = [];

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

    stagedSidecars.set(parsed.doc.feature, parsed.doc);
    const rendered = renderTrackerSidecar(parsed.doc);
    if (!rendered.ok) {
      return refuse("apply", {
        ...rendered.refusal,
        code: "publish_invalid_payload",
        path: relPath,
      });
    }
    qaWrites.push({ path: relPath, content: rendered.text });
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
    },
  };
}

/**
 * The `publish` mode for `qa.mjs` (`brief [<feature>]`, `apply --input <file>`).
 * @param {PublishDeps} [deps]
 * @returns {V2Mode}
 */
export function publishMode(deps = PUBLISH_DEFAULT_DEPS) {
  return {
    usage: "publish <brief [<feature>] | apply --input <file>>",
    actions: {
      brief: {
        usage: "publish brief [<feature>]",
        options: {},
        positionals: { min: 0, max: 1 },
        run: (args, ctx) => runBrief(deps, args, ctx),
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
