// @ts-check
// Code-first and sharded-tracker reconciliation `sync` mode engine for `qa.mjs`:
// `sync brief [<feature>]` reconciles `@AutomationKey` annotations (`../sync-code.mjs` +
// `../code-index.mjs` + `../stacks/*` <-> `automates:`, working with zero tracker configured)
// and, when a tracker is configured, inspects `.qa/tracker/<feature>.json` for `former_keys` /
// `retired_keys` transitions on re-keyed, deleted, or cross-feature-moved `tc_<8>` items.
// `sync apply --input <file>` atomically writes `automates:`-only `feature_writes` and
// `tracker_writes` via `writeQaV2`.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { buildCodeIndex, keyPatterns } from "../code-index.mjs";
import { scrubText } from "../credentials.mjs";
import { loadKnownSecrets } from "../header-credential.mjs";
import { isSafeRelativePath, resolvesInside } from "../paths.mjs";
import { resolveAdapter } from "../stack.mjs";
import { annotation } from "../sync-code.mjs";
import { isUsageError, usageError } from "./args.mjs";
import {
  isPlainObject,
  readAutomationProjectConfig,
  readProjectRawText,
  resolveRepoTop,
} from "./codegen.mjs";
import { readConventionsTopics } from "./conventions.mjs";
import { lintModifiedFeatures } from "./feature.mjs";
import { repositoryOf } from "../git.mjs";
import { ALPHABET } from "../keys.mjs";
import { byCodeUnit, lookup } from "./graph.mjs";
import { loadWorkingGraph } from "./graph-index.mjs";
import { isValidFeatureSlug } from "./id-rules.mjs";
import { parseFile } from "./parse.mjs";
import {
  collectWorkingCaseDigests,
  featureStatusRefusal,
  hasPublishTracker,
  loadTrackerSidecars,
} from "./publish.mjs";
import { LINT_CODES, PASSTHROUGH_WRITE_CODES, featurePathRefusal, fileKind, toPosix } from "./schema.mjs";
import { checkAutomationKeys } from "./schema-guard.mjs";
import {
  canonicalScenarioWithoutAutomates,
  findActiveTrackerKeyConflict,
  isTrackerPath,
  parseTrackerSidecar,
  renderTrackerSidecar,
  trackerFeatureFromPath,
} from "./tracker-schema.mjs";
import { writeQaV2 } from "./write-qa.mjs";

/** @import { CodeIndex, KeyPatterns } from "../code-index.mjs" */
/** @import { ConventionsTopic } from "../conventions-parse.mjs" */
/** @import { KnownSecretInput } from "../credentials.mjs" */
/** @import { StackAdapter } from "../stack.mjs" */
/** @import { SyncCodeAnnotation, SyncCodeContext } from "../sync-code.mjs" */
/** @import { ProjectStackConfig, ShallowCodeIndex, ShallowResolvedStack } from "./codegen.mjs" */
/** @import { IndexDeps, WorkingGraph } from "./graph-index.mjs" */
/** @import { V2Context, V2Mode, V2Result } from "./modes.mjs" */
/** @import { CaseNode, Fragment } from "./parse.mjs" */
/** @import { TrackerSidecarDoc } from "./tracker-schema.mjs" */

/**
 * Refusal codes owned by `sync` mode.
 * @type {readonly string[]}
 */
export const SYNC_REFUSAL_CODES = Object.freeze([
  "feature_unknown",
  "feature_rules_missing",
  "reserved_rules_filename",
  "sync_invalid_payload",
  "digest_mismatch",
  "sync_conflict",
  "secret_detected",
  "write_failed",
]);

/**
 * Structured refusal returned by `sync` operations.
 * @typedef {{ code: string, hint: string, [fact: string]: unknown }} SyncRefusal
 */

/**
 * Shallow `.qa/` write result at the `sync` dependency seam.
 * @typedef {{ ok: true, written: string[], deleted: string[] } | { ok: false, refusal: SyncRefusal }} SyncWriteResult
 */

/**
 * File-system and transactional writer dependencies for `syncMode`.
 * @typedef {IndexDeps & {
 *   exists: (path: string) => boolean,
 *   writeQa: (input: { root: string, writes: readonly { path: string, content: string, absent?: boolean }[], deletes?: readonly string[] }) => SyncWriteResult,
 * }} SyncFsDeps
 */

/**
 * Secret loading and text scrubbing dependencies for `syncMode`.
 * @typedef {{
 *   loadKnownSecrets: (root: string) => { entries: KnownSecretInput[], headerNames: string[] },
 *   scrubText: (text: unknown, entries?: readonly KnownSecretInput[], headerNames?: readonly string[]) => string,
 * }} SyncScrubDeps
 */

/**
 * Injectable dependencies for `syncMode`.
 * @typedef {{
 *   fs: SyncFsDeps,
 *   repositoryOf: (dir: string) => { top: string, prefix: string } | null,
 *   loadWorkingGraph: typeof loadWorkingGraph,
 *   resolveAdapter: (stack: ProjectStackConfig | null, repo: string) => ShallowResolvedStack,
 *   buildCodeIndex: (repo: string, modulePaths: readonly string[], annotationMap: Record<string, string[]>, adapter: unknown, patterns: KeyPatterns) => ShallowCodeIndex,
 *   scrub: SyncScrubDeps,
 * }} SyncDeps
 */

/**
 * Code-side `@AutomationKey` reconciliation summary returned by `sync brief`.
 * @typedef {{
 *   configured: boolean,
 *   reason: string | null,
 *   annotation: SyncCodeAnnotation | null,
 *   matched: Array<{ case_id: string, feature: string, path: string, key: string, file: string, line: number, name: string, class: string }>,
 *   dead_automates: Array<{ case_id: string, feature: string, path: string, key: string }>,
 *   unclaimed_automations: Array<{
 *     key: string,
 *     file: string,
 *     line: number,
 *     name: string,
 *     class: string,
 *     suggested_case_id?: string,
 *     suggested_case_feature?: string,
 *     suggested_case_path?: string,
 *     suggested_case_already_automated?: boolean,
 *     suggested_case_ambiguous?: boolean,
 *   }>,
 *   duplicate_keys: Array<{ key: string, functions: Array<{ file: string, line: number, name: string, class: string }>, cases: string[] }>,
 *   malformed_keys: Array<{ key: string, file: string, line: number, name: string, class: string }>,
 *   unkeyed_tests: Array<{ file: string, line: number, name: string, class: string }>,
 *   unautomated_cases: Array<{ case_id: string, feature: string, path: string, title: string }>,
 * }} SyncCodeSummary
 */

/**
 * Tracker-side `.qa/tracker/<feature>.json` reconciliation summary returned by `sync brief`.
 * @typedef {{
 *   configured: boolean,
 *   sidecars: Array<{ feature: string, path: string, suite_key: string | null, case_count: number, retired_count: number, remote_retired_count: number }>,
 *   deleted_cases: Array<{ case_id: string, feature: string, path: string, tracker_key: string, former_keys: string[], action: "retire_key" }>,
 *   moved_cases: Array<{ case_id: string, from_feature: string, to_feature: string, path: string, tracker_key: string, former_keys: string[], action: "retire_key" }>,
 *   mapped_cases: Array<{ case_id: string, feature: string, tracker_key: string, former_keys: string[], published_digest: string, current_digest: string, digest_changed: boolean }>,
 *   retired_keys: Array<{ feature: string, keys: string[] }>,
 *   remote_retired_keys: Array<{ feature: string, keys: string[] }>,
 *   proposed_retired_transitions: Array<{ feature: string, path: string, case_id: string, reason: "deleted" | "moved", to_feature?: string, retire_key: string }>,
 * }} SyncTrackerDiff
 */

/** @type {SyncDeps} */
export const SYNC_DEFAULT_DEPS = {
  fs: {
    exists: existsSync,
    readFile: readFileSync,
    readdir: readdirSync,
    writeQa: writeQaV2,
  },
  repositoryOf,
  loadWorkingGraph,
  resolveAdapter,
  buildCodeIndex: (repo, modulePaths, annotationMap, adapter, patterns) =>
    buildCodeIndex(repo, modulePaths, annotationMap, /** @type {StackAdapter} */ (adapter), patterns),
  scrub: {
    loadKnownSecrets: (root) => loadKnownSecrets(root, undefined, { verifyIgnored: false }),
    scrubText,
  },
};

const SYNC_CONVENTIONS_TOPICS = /** @type {readonly ConventionsTopic[]} */ (["general", "test-code", "bug-reports"]);

const SYNC_REFUSAL_CODE_SET = new Set(SYNC_REFUSAL_CODES);

/**
 * Builds an exit-1 JSON refusal for `sync` mode.
 * @param {string} action
 * @param {SyncRefusal} refusal
 * @returns {V2Result}
 */
function refuse(action, refusal) {
  return { exit: 1, json: { mode: "sync", action, ok: false, refusals: [refusal] } };
}

/**
 * Maps a `writeQaV2` refusal into `SYNC_REFUSAL_CODES`.
 * @param {SyncRefusal} refusal
 * @returns {SyncRefusal}
 */
function mapWriteRefusal(refusal) {
  if (SYNC_REFUSAL_CODE_SET.has(refusal.code) || PASSTHROUGH_WRITE_CODES.includes(refusal.code)) return refusal;
  if (refusal.code === "tracker_invalid" || refusal.code === "invalid_input") {
    return { ...refusal, code: "sync_invalid_payload" };
  }
  return { ...refusal, code: "write_failed" };
}

/**
 * Builds `code_sync` reconciliation summary between `@AutomationKey`s in test code and `automates:`
 * on working-graph Cases. Works cleanly when stack or code is unconfigured.
 * @param {SyncDeps} deps
 * @param {string} qaRoot
 * @param {WorkingGraph} working
 * @param {string} projectRawText
 * @param {string | null} featureScope
 * @returns {SyncCodeSummary}
 */
function buildCodeSyncSummary(deps, qaRoot, working, projectRawText, featureScope) {
  const allCases = working.graph.nodes
    .filter(/** @returns {n is CaseNode} */ (n) => n.kind === "case")
    .sort((a, b) => byCodeUnit(a.feature, b.feature) || byCodeUnit(a.id, b.id));
  const scopedCases = featureScope === null ? allCases : allCases.filter((c) => c.feature === featureScope);
  const unautomatedCases = scopedCases
    .filter((c) => c.automates.length === 0)
    .map((c) => ({ case_id: c.id, feature: c.feature, path: c.path, title: c.title }));

  /** @param {string} reason @returns {SyncCodeSummary} */
  const unconfigured = (reason) => ({
    configured: false,
    reason,
    annotation: null,
    matched: [],
    dead_automates: [],
    unclaimed_automations: [],
    duplicate_keys: [],
    malformed_keys: [],
    unkeyed_tests: [],
    unautomated_cases: unautomatedCases,
  });

  const config = readAutomationProjectConfig(projectRawText);
  if (!config.stack || config.module_paths.length === 0) {
    return unconfigured("stack_unconfigured");
  }

  const repoTop = resolveRepoTop(deps.repositoryOf, qaRoot);
  const stackRes = deps.resolveAdapter(config.stack, repoTop);
  if (!stackRes.adapter) {
    return unconfigured(stackRes.unavailable ? "adapter_unavailable" : "stack_unconfigured");
  }

  const syncCodeCtx = /** @type {SyncCodeContext} */ ({
    repo: repoTop,
    config: {
      annotationMap: config.annotation_map,
      modulePaths: config.module_paths,
      autRecipe: config.aut_recipe,
      autMints: Boolean(config.aut_recipe),
      autExternal: Boolean(working.project.automationKey),
    },
    stack: { adapter: stackRes.adapter },
    scan: { run_health: [], results: [] },
    index: { cases: new Set(allCases.map((c) => c.id)) },
  });
  const ann = annotation(syncCodeCtx);

  const patterns = keyPatterns({
    autPattern: working.project.automationKey,
    autRecipe: config.aut_recipe,
  });
  const codeIndex = deps.buildCodeIndex(
    repoTop,
    config.module_paths,
    config.annotation_map,
    stackRes.adapter,
    patterns,
  );

  if (codeIndex.files === 0) {
    return {
      configured: true,
      reason: "no_code",
      annotation: ann,
      matched: [],
      dead_automates: [],
      unclaimed_automations: [],
      duplicate_keys: [],
      malformed_keys: [],
      unkeyed_tests: [],
      unautomated_cases: unautomatedCases,
    };
  }

  const autPattern = working.project.automationKey;
  /** @type {Map<string, Array<{ file: string, line: number, name: string, class: string }>>} */
  const functionsByKey = new Map();
  /** @type {Array<{ key: string, file: string, line: number, name: string, class: string }>} */
  const malformedKeys = [];
  /** @type {Array<{ file: string, line: number, name: string, class: string }>} */
  const unkeyedTests = [];

  for (const fn of codeIndex.functions) {
    const fnRef = { file: fn.file, line: fn.line, name: fn.name, class: fn.class };
    if (fn.automationKeys.length === 0) {
      unkeyedTests.push(fnRef);
      continue;
    }
    for (const k of fn.automationKeys) {
      if (autPattern && !autPattern.test(k.key)) {
        malformedKeys.push({ key: k.key, ...fnRef });
        continue;
      }
      let list = functionsByKey.get(k.key);
      if (!list) {
        list = [];
        functionsByKey.set(k.key, list);
      }
      list.push(fnRef);
    }
  }

  /** @type {Map<string, string[]>} */
  const allBoundCaseIdsByKey = new Map();
  for (const c of allCases) {
    for (const key of c.automates) {
      let list = allBoundCaseIdsByKey.get(key);
      if (!list) {
        list = [];
        allBoundCaseIdsByKey.set(key, list);
      }
      list.push(c.id);
    }
  }

  /** @type {SyncCodeSummary["matched"]} */
  const matched = [];
  /** @type {SyncCodeSummary["dead_automates"]} */
  const deadAutomates = [];
  for (const c of scopedCases) {
    for (const key of [...c.automates].sort(byCodeUnit)) {
      const fns = functionsByKey.get(key) ?? [];
      if (fns.length === 0) {
        deadAutomates.push({ case_id: c.id, feature: c.feature, path: c.path, key });
      } else {
        for (const fn of fns) {
          matched.push({ case_id: c.id, feature: c.feature, path: c.path, key, ...fn });
        }
      }
    }
  }

  /** @type {SyncCodeSummary["unclaimed_automations"]} */
  const unclaimedAutomations = [];
  /** @type {SyncCodeSummary["duplicate_keys"]} */
  const duplicateKeys = [];

  const leadingCaseIdTitle = new RegExp(`^(tc_[${ALPHABET}]{8})\\s*:`);
  const allCasesById = new Map(allCases.map((c) => [c.id, c]));
  /** @type {Array<{ key: string, fn: { file: string, line: number, name: string, class: string }, matchedCase: CaseNode | null }>} */
  const rawUnclaimed = [];
  /** @type {Map<string, number>} */
  const suggestionCounts = new Map();

  for (const [key, fns] of [...functionsByKey.entries()].sort(([a], [b]) => byCodeUnit(a, b))) {
    const sortedFns = [...fns].sort((a, b) => byCodeUnit(a.file, b.file) || a.line - b.line);
    if (sortedFns.length > 1) {
      duplicateKeys.push({
        key,
        functions: sortedFns,
        cases: [...new Set(allBoundCaseIdsByKey.get(key) ?? [])].sort(byCodeUnit),
      });
    }
    if (!allBoundCaseIdsByKey.has(key)) {
      for (const fn of sortedFns) {
        const titleMatch = fn.name.trim().match(leadingCaseIdTitle);
        const matchedCase = titleMatch ? (allCasesById.get(titleMatch[1]) ?? null) : null;
        if (matchedCase) {
          suggestionCounts.set(matchedCase.id, (suggestionCounts.get(matchedCase.id) ?? 0) + 1);
        }
        rawUnclaimed.push({ key, fn, matchedCase });
      }
    }
  }

  for (const { key, fn, matchedCase } of rawUnclaimed) {
    unclaimedAutomations.push({
      key,
      ...fn,
      ...(matchedCase && {
        suggested_case_id: matchedCase.id,
        suggested_case_feature: matchedCase.feature,
        suggested_case_path: matchedCase.path,
        ...(matchedCase.automates.length > 0 && { suggested_case_already_automated: true }),
        ...((suggestionCounts.get(matchedCase.id) ?? 0) > 1 && { suggested_case_ambiguous: true }),
      }),
    });
  }

  return {
    configured: true,
    reason: null,
    annotation: ann,
    matched: matched.sort((a, b) => byCodeUnit(a.case_id, b.case_id) || byCodeUnit(a.key, b.key)),
    dead_automates: deadAutomates.sort((a, b) => byCodeUnit(a.case_id, b.case_id) || byCodeUnit(a.key, b.key)),
    unclaimed_automations: unclaimedAutomations,
    duplicate_keys: duplicateKeys,
    malformed_keys: malformedKeys.sort((a, b) => byCodeUnit(a.key, b.key) || byCodeUnit(a.file, b.file) || a.line - b.line),
    unkeyed_tests: unkeyedTests.sort((a, b) => byCodeUnit(a.file, b.file) || a.line - b.line),
    unautomated_cases: unautomatedCases,
  };
}

/**
 * Builds `tracker_diff` comparing `.qa/tracker/<feature>.json` sidecars against the working graph.
 * @param {SyncDeps} deps
 * @param {string} qaRoot
 * @param {WorkingGraph} working
 * @param {boolean} trackerConfigured
 * @param {string | null} featureScope
 * @returns {{ ok: true, trackerDiff: SyncTrackerDiff } | { ok: false, refusal: SyncRefusal }}
 */
function buildTrackerDiff(deps, qaRoot, working, trackerConfigured, featureScope) {
  if (!trackerConfigured) {
    return {
      ok: true,
      trackerDiff: {
        configured: false,
        sidecars: [],
        deleted_cases: [],
        moved_cases: [],
        mapped_cases: [],
        retired_keys: [],
        remote_retired_keys: [],
        proposed_retired_transitions: [],
      },
    };
  }

  const sidecarsRes = loadTrackerSidecars(deps.fs, qaRoot, featureScope, "sync_invalid_payload");
  if (!sidecarsRes.ok) return sidecarsRes;

  const digestsRes = collectWorkingCaseDigests(deps.fs, qaRoot);
  if (!digestsRes.ok) return digestsRes;
  const workingDigests = digestsRes.digests;

  /** @type {SyncTrackerDiff["sidecars"]} */
  const sidecars = [];
  /** @type {SyncTrackerDiff["deleted_cases"]} */
  const deletedCases = [];
  /** @type {SyncTrackerDiff["moved_cases"]} */
  const movedCases = [];
  /** @type {SyncTrackerDiff["mapped_cases"]} */
  const mappedCases = [];
  /** @type {SyncTrackerDiff["retired_keys"]} */
  const retiredKeys = [];
  /** @type {SyncTrackerDiff["remote_retired_keys"]} */
  const remoteRetiredKeys = [];
  /** @type {SyncTrackerDiff["proposed_retired_transitions"]} */
  const proposedRetiredTransitions = [];

  for (const [feat, { path, doc }] of [...sidecarsRes.sidecars.entries()].sort(([a], [b]) => byCodeUnit(a, b))) {
    const caseEntries = Object.entries(doc.cases).sort(([a], [b]) => byCodeUnit(a, b));
    const remoteRetiredList = [...(doc.remote_retired_keys ?? [])].sort(byCodeUnit);
    sidecars.push({
      feature: feat,
      path,
      suite_key: doc.suite_key,
      case_count: caseEntries.length,
      retired_count: doc.retired_keys.length,
      remote_retired_count: remoteRetiredList.length,
    });
    if (doc.retired_keys.length > 0) {
      retiredKeys.push({ feature: feat, keys: [...doc.retired_keys].sort(byCodeUnit) });
    }
    if (remoteRetiredList.length > 0) {
      remoteRetiredKeys.push({ feature: feat, keys: remoteRetiredList });
    }

    for (const [caseId, mapping] of caseEntries) {
      const node = lookup(working.graph, caseId);
      if (node?.kind !== "case") {
        deletedCases.push({
          case_id: caseId,
          feature: feat,
          path,
          tracker_key: mapping.tracker_key,
          former_keys: [...mapping.former_keys],
          action: "retire_key",
        });
        proposedRetiredTransitions.push({
          feature: feat,
          path,
          case_id: caseId,
          reason: "deleted",
          retire_key: mapping.tracker_key,
        });
        continue;
      }
      if (node.feature !== feat) {
        movedCases.push({
          case_id: caseId,
          from_feature: feat,
          to_feature: node.feature,
          path,
          tracker_key: mapping.tracker_key,
          former_keys: [...mapping.former_keys],
          action: "retire_key",
        });
        proposedRetiredTransitions.push({
          feature: feat,
          path,
          case_id: caseId,
          reason: "moved",
          to_feature: node.feature,
          retire_key: mapping.tracker_key,
        });
        continue;
      }

      const currentDigest = workingDigests.get(caseId)?.digest ?? mapping.published_digest;
      mappedCases.push({
        case_id: caseId,
        feature: feat,
        tracker_key: mapping.tracker_key,
        former_keys: [...mapping.former_keys],
        published_digest: mapping.published_digest,
        current_digest: currentDigest,
        digest_changed: currentDigest !== mapping.published_digest,
      });
    }
  }

  return {
    ok: true,
    trackerDiff: {
      configured: true,
      sidecars,
      deleted_cases: deletedCases,
      moved_cases: movedCases,
      mapped_cases: mappedCases,
      retired_keys: retiredKeys,
      remote_retired_keys: remoteRetiredKeys,
      proposed_retired_transitions: proposedRetiredTransitions,
    },
  };
}

/**
 * Executes `qa.mjs sync brief [<feature>]`.
 * @param {SyncDeps} deps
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
    if (statusRefusal?.code === "feature_rules_missing") return refuse("brief", statusRefusal);
    if (statusRefusal && !deps.fs.exists(join(ctx.root, "tracker", `${feature}.json`))) {
      return refuse("brief", {
        code: "feature_unknown",
        feature,
        hint: `Feature \`${feature}\` was not found under \`.qa/features/\` or \`.qa/tracker/\`.`,
      });
    }
  }

  const projectRawText = readProjectRawText(deps.fs.readFile, ctx.root);
  const trackerConfigured = hasPublishTracker(projectRawText);
  const codeSync = buildCodeSyncSummary(deps, ctx.root, working, projectRawText, feature);
  const trackerDiffRes = buildTrackerDiff(deps, ctx.root, working, trackerConfigured, feature);
  if (!trackerDiffRes.ok) return refuse("brief", trackerDiffRes.refusal);
  const conventions = readConventionsTopics(deps, ctx.root, SYNC_CONVENTIONS_TOPICS);

  return {
    exit: 0,
    json: {
      mode: "sync",
      action: "brief",
      ok: true,
      feature,
      tracker_configured: trackerConfigured,
      code_sync: codeSync,
      tracker_diff: trackerDiffRes.trackerDiff,
      conventions,
    },
  };
}

/**
 * Executes `qa.mjs sync apply --input <file>`.
 * @param {SyncDeps} deps
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runApply(deps, ctx) {
  const inputOpt = ctx.options.input;
  if (typeof inputOpt !== "string" || inputOpt.trim() === "") {
    throw usageError("`--input <file>` is required and must be a non-empty file path.", {
      mode: "sync",
      action: "apply",
    });
  }

  /** @type {unknown} */
  let payload;
  try {
    payload = JSON.parse(ctx.readInput());
  } catch (error) {
    if (isUsageError(error)) throw error;
    return refuse("apply", {
      code: "sync_invalid_payload",
      hint: "`--input` file must contain valid JSON `{ feature_writes?, tracker_writes? }`.",
    });
  }

  if (!isPlainObject(payload)) {
    return refuse("apply", {
      code: "sync_invalid_payload",
      hint: "`--input` JSON must be an object `{ feature_writes?, tracker_writes? }`.",
    });
  }
  for (const key of Object.keys(payload)) {
    if (key !== "feature_writes" && key !== "tracker_writes") {
      return refuse("apply", {
        code: "sync_invalid_payload",
        field: key,
        hint: `Unexpected key \`${key}\` in \`sync apply\` input.`,
      });
    }
  }
  if (payload.feature_writes !== undefined && !Array.isArray(payload.feature_writes)) {
    return refuse("apply", {
      code: "sync_invalid_payload",
      field: "feature_writes",
      hint: "`feature_writes` must be an array of `{ path, content }` entries.",
    });
  }
  if (payload.tracker_writes !== undefined && !Array.isArray(payload.tracker_writes)) {
    return refuse("apply", {
      code: "sync_invalid_payload",
      field: "tracker_writes",
      hint: "`tracker_writes` must be an array of `{ path, content }` entries.",
    });
  }

  const rawFeatureWrites = /** @type {unknown[]} */ (payload.feature_writes ?? []);
  const rawTrackerWrites = /** @type {unknown[]} */ (payload.tracker_writes ?? []);
  if (rawFeatureWrites.length === 0 && rawTrackerWrites.length === 0) {
    return refuse("apply", {
      code: "sync_invalid_payload",
      hint: "Provide at least one entry in `feature_writes` or `tracker_writes`.",
    });
  }

  const working = deps.loadWorkingGraph(ctx.root, deps.fs);
  if ("refusal" in working) return refuse("apply", working.refusal);

  /** @type {Set<string>} */
  const seenPathsLower = new Set();
  /** @type {Array<{ path: string, content: string }>} */
  const featureWrites = [];
  /** @type {Fragment[]} */
  const nextFragments = [];
  /** @type {Map<string, string>} */
  const featureOverrideFiles = new Map();

  for (let i = 0; i < rawFeatureWrites.length; i++) {
    const entry = rawFeatureWrites[i];
    if (!isPlainObject(entry) || typeof entry.path !== "string" || typeof entry.content !== "string") {
      return refuse("apply", {
        code: "sync_invalid_payload",
        field: `feature_writes[${i}]`,
        hint: "Each `feature_writes` entry must have string `path` and `content`.",
      });
    }
    if (!isSafeRelativePath(entry.path)) {
      return refuse("apply", {
        code: "sync_invalid_payload",
        path: entry.path,
        hint: `Unsafe path \`${entry.path}\`.`,
      });
    }
    const relPath = toPosix(entry.path).replace(/^\.qa\//, "");
    const layout = featurePathRefusal(relPath, { rejectRules: true });
    if (layout) return refuse("apply", layout);
    const kind = fileKind(relPath);
    if (!kind || kind.kind !== "case") {
      return refuse("apply", {
        code: "sync_invalid_payload",
        path: relPath,
        hint: `\`sync apply\` may only update scenario files (\`features/<feature>/<scenario>.md\`), got \`${relPath}\`.`,
      });
    }
    if (!isValidFeatureSlug(kind.feature)) {
      return refuse("apply", {
        code: "feature_unknown",
        feature: kind.feature,
        path: relPath,
        hint: `Invalid feature slug \`${kind.feature}\`.`,
      });
    }
    const lower = relPath.toLowerCase();
    if (seenPathsLower.has(lower)) {
      return refuse("apply", {
        code: "sync_invalid_payload",
        path: relPath,
        hint: `Duplicate write path \`${relPath}\`.`,
      });
    }
    seenPathsLower.add(lower);

    if (!resolvesInside(ctx.root, relPath)) {
      return refuse("apply", {
        code: "sync_invalid_payload",
        path: relPath,
        hint: `Path \`${relPath}\` escapes \`.qa/\`.`,
      });
    }

    const absPath = join(ctx.root, ...relPath.split("/"));
    if (!deps.fs.exists(absPath)) {
      return refuse("apply", {
        code: "sync_invalid_payload",
        path: relPath,
        hint: `Scenario file \`${relPath}\` does not exist.`,
      });
    }

    const existingContent = deps.fs.readFile(absPath, "utf8");
    const nextFragment = parseFile(relPath, entry.content);
    const parseErrors = nextFragment.diagnostics.filter((d) => d.severity === "error");
    if (parseErrors.length > 0) {
      return refuse("apply", {
        code: "sync_invalid_payload",
        path: relPath,
        diagnostics: parseErrors,
        hint: LINT_CODES[parseErrors[0].code]?.hint ?? "Invalid scenario file syntax.",
      });
    }

    const existingCanonical = canonicalScenarioWithoutAutomates(relPath, existingContent);
    const nextCanonical = canonicalScenarioWithoutAutomates(relPath, entry.content);
    if (
      existingCanonical.caseIds.length !== nextCanonical.caseIds.length ||
      !existingCanonical.caseIds.every((id, idx) => id === nextCanonical.caseIds[idx]) ||
      existingCanonical.skeleton !== nextCanonical.skeleton
    ) {
      return refuse("apply", {
        code: "sync_invalid_payload",
        path: relPath,
        hint: `\`sync apply\` may modify ONLY \`automates:\` on \`### tc_<8>\` in \`${relPath}\`; \`verifies\`, \`requires\`, \`observed_via\`, \`priority\`, and Case prose must stay untouched.`,
      });
    }

    const autDiagnostics = checkAutomationKeys(nextFragment.nodes, working.project);
    if (autDiagnostics.length > 0) {
      return refuse("apply", {
        code: "sync_invalid_payload",
        path: relPath,
        diagnostics: autDiagnostics,
        hint: LINT_CODES[autDiagnostics[0].code]?.hint ?? "Automation key does not match the project's pattern.",
      });
    }

    nextFragments.push(nextFragment);
    featureOverrideFiles.set(relPath, entry.content);
    featureWrites.push({ path: relPath, content: entry.content });
  }

  let effectiveGraph = working.graph;
  if (featureWrites.length > 0) {
    const modifiedPaths = new Set(featureWrites.map((w) => w.path));
    const lintRes = lintModifiedFeatures(deps.fs, ctx.root, working, modifiedPaths, nextFragments);
    if (!lintRes.ok) return refuse("apply", lintRes.refusal);
    effectiveGraph = lintRes.graph;
    const rulesMissing = lintRes.blocking.find((d) => d.code === "feature_rules_missing");
    if (rulesMissing) {
      return refuse("apply", {
        code: "feature_rules_missing",
        feature: rulesMissing.ids[0],
        diagnostics: lintRes.blocking,
        hint: LINT_CODES.feature_rules_missing.hint,
      });
    }
    if (lintRes.blocking.length > 0) {
      return refuse("apply", {
        code: "sync_invalid_payload",
        diagnostics: lintRes.blocking,
        hint: LINT_CODES[lintRes.blocking[0].code]?.hint ?? "Scenario write failed graph lint.",
      });
    }
  }

  const existingSidecarsRes = loadTrackerSidecars(deps.fs, ctx.root, null, "sync_invalid_payload");
  if (!existingSidecarsRes.ok) return refuse("apply", existingSidecarsRes.refusal);
  const existingSidecars = existingSidecarsRes.sidecars;

  const digestsRes = collectWorkingCaseDigests(deps.fs, ctx.root, featureOverrideFiles);
  if (!digestsRes.ok) return refuse("apply", digestsRes.refusal);
  const workingDigests = digestsRes.digests;

  /** @type {Map<string, TrackerSidecarDoc>} */
  const stagedSidecars = new Map();
  /** @type {Array<{ path: string, content: string }>} */
  const trackerWrites = [];

  for (let i = 0; i < rawTrackerWrites.length; i++) {
    const entry = rawTrackerWrites[i];
    if (!isPlainObject(entry) || typeof entry.path !== "string" || typeof entry.content !== "string") {
      return refuse("apply", {
        code: "sync_invalid_payload",
        field: `tracker_writes[${i}]`,
        hint: "Each `tracker_writes` entry must have string `path` and `content`.",
      });
    }
    if (!isSafeRelativePath(entry.path)) {
      return refuse("apply", {
        code: "sync_invalid_payload",
        path: entry.path,
        hint: `Unsafe path \`${entry.path}\`.`,
      });
    }
    const relPath = toPosix(entry.path).replace(/^\.qa\//, "");
    const trackerMatch = relPath.match(/^tracker\/([^/]+)\.json$/);
    if (!trackerMatch) {
      return refuse("apply", {
        code: "sync_invalid_payload",
        path: relPath,
        hint: `\`tracker_writes\` accepts only \`tracker/<feature>.json\` paths, got \`${relPath}\`.`,
      });
    }
    const slug = trackerMatch[1];
    const statusRefusal = featureStatusRefusal(working, slug);
    if (statusRefusal?.code === "feature_rules_missing") return refuse("apply", { ...statusRefusal, path: relPath });
    if (statusRefusal && (!isValidFeatureSlug(slug) || !existingSidecars.has(slug))) {
      return refuse("apply", {
        code: "feature_unknown",
        feature: slug,
        path: relPath,
        hint: `Feature \`${slug}\` does not exist or has an invalid slug.`,
      });
    }
    const lower = relPath.toLowerCase();
    if (seenPathsLower.has(lower)) {
      return refuse("apply", {
        code: "sync_invalid_payload",
        path: relPath,
        hint: `Duplicate write path \`${relPath}\`.`,
      });
    }
    seenPathsLower.add(lower);

    if (!resolvesInside(ctx.root, relPath)) {
      return refuse("apply", {
        code: "sync_invalid_payload",
        path: relPath,
        hint: `Path \`${relPath}\` escapes \`.qa/\`.`,
      });
    }

    const parsed = parseTrackerSidecar(entry.content);
    if (!parsed.ok) {
      return refuse("apply", {
        ...parsed.refusal,
        code: "sync_invalid_payload",
        path: relPath,
      });
    }
    const expectedFeature = trackerFeatureFromPath(relPath);
    if (parsed.doc.feature !== expectedFeature) {
      return refuse("apply", {
        code: "sync_invalid_payload",
        path: relPath,
        field: "feature",
        expected: expectedFeature,
        actual: parsed.doc.feature,
        hint: `Tracker sidecar \`feature\` (\`${parsed.doc.feature}\`) must match filename \`${expectedFeature}\`.`,
      });
    }

    const prevSidecar = existingSidecars.get(parsed.doc.feature)?.doc ?? null;
    const retiredSet = new Set(parsed.doc.retired_keys);

    for (const [caseId, mapping] of Object.entries(parsed.doc.cases)) {
      const node = lookup(effectiveGraph, caseId);
      if (node?.kind !== "case") {
        return refuse("apply", {
          code: "sync_conflict",
          path: relPath,
          case_id: caseId,
          tracker_key: mapping.tracker_key,
          hint: `Deleted case \`${caseId}\` cannot remain in \`cases\`; retire \`${mapping.tracker_key}\` into \`retired_keys\`.`,
        });
      }
      if (node.feature !== parsed.doc.feature) {
        return refuse("apply", {
          code: "sync_conflict",
          path: relPath,
          case_id: caseId,
          from_feature: parsed.doc.feature,
          to_feature: node.feature,
          tracker_key: mapping.tracker_key,
          hint: `Cross-feature-moved case \`${caseId}\` (moved to \`${node.feature}\`) cannot remain in \`${relPath}\`; retire \`${mapping.tracker_key}\` into \`retired_keys\`.`,
        });
      }
      if (retiredSet.has(mapping.tracker_key) || mapping.former_keys.includes(mapping.tracker_key)) {
        return refuse("apply", {
          code: "sync_conflict",
          path: relPath,
          case_id: caseId,
          tracker_key: mapping.tracker_key,
          hint: `Tracker key \`${mapping.tracker_key}\` for \`${caseId}\` conflicts with \`retired_keys\` or \`former_keys\`.`,
        });
      }

      const currentDigest = workingDigests.get(caseId)?.digest ?? null;
      const prevDigest = prevSidecar?.cases[caseId]?.published_digest ?? null;
      const digestMatchesCurrent = currentDigest !== null && mapping.published_digest === currentDigest;
      const digestMatchesPrevious = prevDigest !== null && mapping.published_digest === prevDigest;
      if (!digestMatchesCurrent && !digestMatchesPrevious) {
        return refuse("apply", {
          code: "digest_mismatch",
          path: relPath,
          case_id: caseId,
          feature: parsed.doc.feature,
          expected: prevDigest ?? currentDigest,
          actual: mapping.published_digest,
          hint: `Published digest mismatch for \`${caseId}\` in \`${relPath}\`.`,
        });
      }
    }

    const activeTrackerKeys = new Set(Object.values(parsed.doc.cases).map((m) => m.tracker_key));
    const preservedRemoteRetired = [
      ...new Set((prevSidecar?.remote_retired_keys ?? []).filter((key) => retiredSet.has(key) && !activeTrackerKeys.has(key))),
    ].sort(byCodeUnit);
    /** @type {TrackerSidecarDoc} */
    const nextDoc = {
      ...parsed.doc,
      remote_retired_keys: preservedRemoteRetired,
    };
    stagedSidecars.set(nextDoc.feature, nextDoc);
    const rendered = renderTrackerSidecar(nextDoc);
    if (!rendered.ok) {
      return refuse("apply", {
        ...rendered.refusal,
        code: "sync_invalid_payload",
        path: relPath,
      });
    }
    trackerWrites.push({ path: relPath, content: rendered.text });
  }

  // Enforce global uniqueness of active tracker_keys across staged and untouched sidecars.
  if (trackerWrites.length > 0) {
    /** @type {Map<string, TrackerSidecarDoc>} */
    const combinedSidecars = new Map();
    for (const [feat, { doc }] of existingSidecars) combinedSidecars.set(feat, doc);
    for (const [feat, doc] of stagedSidecars) combinedSidecars.set(feat, doc);

    const conflict = findActiveTrackerKeyConflict(combinedSidecars);
    if (conflict) {
      return refuse("apply", {
        code: "sync_conflict",
        tracker_key: conflict.tracker_key,
        cases: conflict.cases,
        hint: `Tracker key \`${conflict.tracker_key}\` is claimed by multiple cases (\`${conflict.cases[0].feature}/${conflict.cases[0].case_id}\` and \`${conflict.cases[1].feature}/${conflict.cases[1].case_id}\`).`,
      });
    }
  }

  const allWrites = [...featureWrites, ...trackerWrites];
  const writeRes = deps.fs.writeQa({
    root: ctx.root,
    writes: allWrites,
  });
  if (!writeRes.ok) {
    return refuse("apply", mapWriteRefusal(writeRes.refusal));
  }

  return {
    exit: 0,
    json: {
      mode: "sync",
      action: "apply",
      ok: true,
      written: [...writeRes.written].sort(byCodeUnit),
    },
  };
}

/**
 * The `sync` mode for `qa.mjs` (`brief [<feature>]`, `apply --input <file>`).
 * @param {SyncDeps} [deps]
 * @returns {V2Mode}
 */
export function syncMode(deps = SYNC_DEFAULT_DEPS) {
  return {
    usage: "sync <brief [<feature>] | apply --input <file>>",
    actions: {
      brief: {
        usage: "sync brief [<feature>]",
        options: {},
        positionals: { min: 0, max: 1 },
        run: (args, ctx) => runBrief(deps, args, ctx),
      },
      apply: {
        usage: "sync apply --input <file>",
        options: { input: "value" },
        positionals: { min: 0, max: 0 },
        run: (_args, ctx) => runApply(deps, ctx),
      },
    },
  };
}
