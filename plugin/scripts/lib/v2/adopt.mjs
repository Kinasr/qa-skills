// @ts-check
// Adoption of existing automated tests, the `adopt` mode for `qa.mjs`:
// `adopt brief <feature> [<test-file>...]` lists the tests that carry no Automation key, a page at a
// time, beside what a Feature already holds; it writes nothing and never guesses which tests belong
// to the Feature. `adopt write --input <file>` takes one confirmed batch for one Feature: new Rules,
// new cases, and tests to link. It adds each test's key itself, through the stack adapter, and
// writes test files and `.qa/` together or not at all. It never commits.
//
// On an agent-assisted stack (ADR-0089) no adapter reads a test. The brief lists the text files under
// the module paths with the keys in each, and the write takes the agent's exact edits, which may only
// add text. Each new key's test runs once through the project's own command before anything is linked.
//
// Existing manual cases (from an export file or a tracker the agent reads) need no stack and no test
// code: `adopt brief <feature> --manual` lists the source IDs already recorded in `.qa/`, and a batch
// with no `tests` writes Rules, cases and the Tracker sidecar together. A source ID is either the
// case's tracker key or on a source line in its text; this mode never reads a source or a tracker.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { markFences } from "../case-sections.mjs";
import { indexSource, keyPatterns } from "../code-index.mjs";
import { filesUnder } from "../code-source.mjs";
import { scrubText } from "../credentials.mjs";
import { checkEdits } from "../edit-guard.mjs";
import { repositoryOf } from "../git.mjs";
import { loadKnownSecrets } from "../header-credential.mjs";
import { eachTextFile, keyReader } from "../key-search.mjs";
import { prefixFits, prefixRule, resolveAutomationKeyMode } from "../keys.mjs";
import { isSafeRelativePath, within } from "../paths.mjs";
import { isPort } from "../port-range.mjs";
import { isAgentAssisted, resolveAdapter, unavailableText } from "../stack.mjs";
import { selectionAt } from "../test-runner.mjs";
import { addedText } from "./added-text.mjs";
import { isUsageError, parseNonNegativeIntOption, parsePositiveIntOption, usageError } from "./args.mjs";
import { compileCasePatches, compilePatchSafely, compileRulePatches, normalizeExpectHashes, normalizeUpsertRules } from "./block-patch.mjs";
import {
  CODEGEN_DEFAULT_DEPS,
  applySourceEdits,
  guardSourceEdits,
  isPlainObject,
  parseSourceEditsPayload,
  readAutomationProjectConfig,
  readProjectRawText,
  readTextKeys,
  codegenTargetRequest,
  resolveConfiguredStack,
  resolveRepoTop,
  resolveSourceEdits,
  rollbackSourceEdits,
  snapshotSourceEdits,
} from "./codegen.mjs";
import { createConventionsScrubber, readConventionsTopics, readPriorityRubric } from "./conventions.mjs";
import {
  blockingWriteDiagnostics,
  buildBriefRules,
  buildSiblingCases,
  collectNewCaseDiagnostics,
  mapDesignPatchError,
  normalizeDesignPayload,
} from "./design.mjs";
import { collectUntouchedFragments, makeReadQaText, mapRulePatchError } from "./feature.mjs";
import { byCodeUnit, lookup } from "./graph.mjs";
import { classifyFeatureStatus, loadWorkingGraph } from "./graph-index.mjs";
import { isValidFeatureSlug } from "./id-rules.mjs";
import { failedProofText, proveKeys, testCommand } from "./key-proof.mjs";
import { parseFile } from "./parse.mjs";
import { collectWorkingCaseDigests, loadTrackerSidecars } from "./publish.mjs";
import { PASSTHROUGH_WRITE_CODES, computeContentHash } from "./schema.mjs";
import { requireWriteSchemaVersion } from "./schema-guard.mjs";
import { codeAnnotation } from "./sync.mjs";
import { PORT_FIELD_HINT, readPortOption, resolveTarget } from "./target-instance.mjs";
import { hasPublishTracker } from "./tracker-publish-schema.mjs";
import { renderTrackerSidecar } from "./tracker-schema.mjs";
import { verifyExpectHashes, writeQaV2 } from "./write-qa.mjs";

/** @import { IndexedFunction, IndexedHeader, KeyPatterns } from "../code-index.mjs" */
/** @import { ConventionsTopic } from "../conventions-parse.mjs" */
/** @import { KnownSecretInput } from "../credentials.mjs" */
/** @import { FirstKey, GuardInput, GuardRefusal, TextKeys } from "../edit-guard.mjs" */
/** @import { AutomationKeyMode, MintRecipe } from "../keys.mjs" */
/** @import { StackAdapter } from "../stack.mjs" */
/** @import { SyncCodeAnnotation } from "../sync-code.mjs" */
/** @import { NormalizedCasePatch, NormalizedRulePatch } from "./block-patch.mjs" */
/** @import { AutomationProjectConfig, CodegenDeps, ConfiguredStack, ProjectStackConfig, ShallowResolvedStack, SourceEditEntry } from "./codegen.mjs" */
/** @import { KeyProof, KeyProofDeps } from "./key-proof.mjs" */
/** @import { IndexDeps, WorkingGraph } from "./graph-index.mjs" */
/** @import { V2Context, V2Mode, V2Result } from "./modes.mjs" */
/** @import { CaseNode } from "./parse.mjs" */
/** @import { TrackerSidecarDoc } from "./tracker-schema.mjs" */

/**
 * Refusal codes owned by `adopt` mode.
 * @type {readonly string[]}
 */
export const ADOPT_REFUSAL_CODES = Object.freeze([...new Set([
  "invalid_input",
  "feature_unknown",
  "stack_unconfigured",
  "parser_unavailable",
  "target_required",
  "target_unknown",
  "target_port_undeclared",
  "annotation_undeclared",
  "file_outside_module_paths",
  "file_not_found",
  "too_many_tests",
  "rule_exists",
  "case_exists",
  "case_unknown",
  "zero_rules",
  "test_not_found",
  "test_ambiguous",
  "test_already_keyed",
  "automation_key_invalid",
  "automation_key_duplicate",
  "automation_key_prefix_missing",
  "key_not_writable",
  "edit_guard_blocked",
  "secret_detected",
  "automation_key_not_added",
  "automation_key_unclaimed",
  "proof_failed",
  "source_missing",
  "source_line_invalid",
  "tracker_unconfigured",
  "tracker_invalid",
  "tracker_key_held",
  "tracker_key_retired",
  "case_already_linked",
  "adopt_lint_failed",
  "write_failed",
  ...PASSTHROUGH_WRITE_CODES,
])]);

/**
 * Structured refusal returned by `adopt` operations.
 * @typedef {{ code: string, hint: string, [fact: string]: unknown }} AdoptRefusal
 */

/**
 * Shallow `.qa/` write result at the `adopt` dependency seam.
 * @typedef {{ ok: true, written: string[], deleted: string[] } | { ok: false, refusal: AdoptRefusal }} AdoptWriteResult
 */

/**
 * File-system and transactional writer dependencies for `adoptMode`.
 * @typedef {IndexDeps & {
 *   exists: (path: string) => boolean,
 *   readBytes: (path: string) => Buffer,
 *   mkdir: (path: string, options: { recursive: boolean }) => string | undefined,
 *   writeFile: (path: string, content: string) => void,
 *   rm: (path: string, options?: { force?: boolean, recursive?: boolean }) => void,
 *   writeQa: (input: {
 *     root: string,
 *     writes: readonly { path: string, content: string }[],
 *     expect_hashes?: Readonly<Record<string, string | null>>,
 *   }) => AdoptWriteResult,
 * }} AdoptFsDeps
 */

/**
 * Injectable dependencies for `adoptMode`.
 * @typedef {{
 *   fs: AdoptFsDeps,
 *   repositoryOf: (dir: string) => { top: string, prefix: string } | null,
 *   loadWorkingGraph: typeof loadWorkingGraph,
 *   resolveAdapter: (stack: ProjectStackConfig | null, repo: string) => ShallowResolvedStack,
 *   scrub: {
 *     loadKnownSecrets: (root: string) => { entries: KnownSecretInput[], headerNames: string[] },
 *     scrubText: (text: unknown, entries?: readonly KnownSecretInput[], headerNames?: readonly string[]) => string,
 *   },
 *   searchKeys: CodegenDeps["searchKeys"],
 *   checkEdits: CodegenDeps["checkEdits"],
 *   addedCredential: CodegenDeps["addedCredential"],
 *   tmpdir: KeyProofDeps["tmpdir"],
 *   newRunId: KeyProofDeps["newRunId"],
 *   proveSelection: KeyProofDeps["proveSelection"],
 *   platformContext?: KeyProofDeps["platformContext"],
 * }} AdoptDeps
 */

/**
 * The configured stack, ready to read test code with.
 * @typedef {{
 *   repoTop: string,
 *   config: AutomationProjectConfig,
 *   adapter: StackAdapter,
 *   patterns: KeyPatterns,
 *   keyMode: AutomationKeyMode,
 * }} AdoptStack
 */

/**
 * One test file as read once: its text, the hash of its bytes, whether the text is exactly those
 * bytes, its tests, and its header's Key prefixes.
 * @typedef {{
 *   text: string,
 *   hash: string,
 *   utf8: boolean,
 *   functions: IndexedFunction[],
 *   header: IndexedHeader | null,
 * }} TestSource
 */

/**
 * The configured stack of an agent-assisted project (ADR-0089), ready to run its tests.
 * @typedef {{
 *   repoTop: string,
 *   config: AutomationProjectConfig,
 *   configured: ConfiguredStack,
 *   keyMode: AutomationKeyMode,
 * }} AssistedStack
 */

/**
 * One test to link, as `adopt write` takes it. An agent-assisted stack takes no `line`.
 * @typedef {{ file: string, line?: number, name: string, class?: string, key: string, case: string }} AdoptTest
 */

/**
 * The normalized `adopt write` payload.
 * @typedef {{
 *   feature: string,
 *   rules: NormalizedRulePatch[],
 *   cases: NormalizedCasePatch[],
 *   tests: AdoptTest[],
 *   expectHashes: Record<string, string | null>,
 *   sourceHashes: Record<string, string>,
 *   sourceEdits: SourceEditEntry[],
 *   target: string | undefined,
 *   port: number | undefined,
 *   trackerKeys: Map<string, string>,
 * }} AdoptPayload
 */

/**
 * One source ID already recorded in `.qa/`: a tracker key from a sidecar, which names no system, or
 * one from a case's source line.
 * @typedef {{ id: string, system?: string, feature: string, case_id: string | null, as: "tracker_key" | "former_key" | "retired_key" | "source_line" }} RecordedId
 */

/** @type {AdoptDeps} */
export const ADOPT_DEFAULT_DEPS = {
  fs: {
    exists: existsSync,
    readFile: readFileSync,
    readBytes: (path) => readFileSync(path),
    readdir: readdirSync,
    mkdir: mkdirSync,
    writeFile: writeFileSync,
    rm: rmSync,
    writeQa: writeQaV2,
  },
  repositoryOf,
  loadWorkingGraph,
  resolveAdapter,
  scrub: {
    loadKnownSecrets: (root) => loadKnownSecrets(root, undefined, { verifyIgnored: false }),
    scrubText,
  },
  searchKeys: CODEGEN_DEFAULT_DEPS.searchKeys,
  checkEdits: CODEGEN_DEFAULT_DEPS.checkEdits,
  addedCredential: CODEGEN_DEFAULT_DEPS.addedCredential,
  tmpdir: CODEGEN_DEFAULT_DEPS.tmpdir,
  newRunId: CODEGEN_DEFAULT_DEPS.newRunId,
  proveSelection: CODEGEN_DEFAULT_DEPS.proveSelection,
};

const MAX_TESTS = 25;
const MAX_FILES = 100;
const ADOPT_CONVENTIONS_TOPICS = /** @type {readonly ConventionsTopic[]} */ (["general", "requirements", "test-design"]);
const WRITE_KEYS = new Set(["feature", "rules", "cases", "tests", "expect_hashes", "source_hashes"]);
const TEST_KEYS = new Set(["file", "line", "name", "class", "key", "case"]);
// What only an agent-assisted stack's payload takes, and its tests' fields.
const ASSISTED_WRITE_KEYS = new Set([...WRITE_KEYS, "source_edits", "target", "port"]);
const ASSISTED_TEST_KEYS = new Set(["file", "name", "class", "key", "case"]);
// The results of a run that lets its test be linked: it ran and said something about the test.
const LINKABLE = new Set(["passed", "failed", "flaky"]);
const MANUAL_WRITE_KEYS = new Set(["feature", "rules", "cases", "tracker_keys", "expect_hashes"]);
// The one form of a source line, `**Source.** <system>: <ID>`, and what looks like an attempt at one.
const SOURCE_LINE = /^\*\*Source\.\*\*[ \t]+([^:\s][^:]*):[ \t]+(\S.*)$/;
const SOURCE_LABEL = /^\s*\*\*\s*source(?:\s+(?:id|line))?\s*[.:]?\s*\*\*/i;
const CONTROL_CHARS = /[\u0000-\u001f\u007f\u2028\u2029]/;
const NOT_CHECKED = "The tool can't tell what a test is, so it can't check that every test was found, that an added line doesn't disable a test, or that a test really checks its case. Review the diff for these.";
// What a key may hold: nothing that could end the string literal it is written in.
const KEY_TEXT = /^[0-9A-Za-z._-]+$/;
const BRIEF_AGAIN = "Run `adopt brief` again and confirm the batch against what it returns.";
const ADOPT_REFUSAL_CODE_SET = new Set(ADOPT_REFUSAL_CODES);

/**
 * Builds an exit-1 JSON refusal for `adopt` mode.
 * @param {string} action
 * @param {...AdoptRefusal} refusals
 * @returns {V2Result}
 */
function refuse(action, ...refusals) {
  return { exit: 1, json: { mode: "adopt", action, ok: false, refusals } };
}

/**
 * Keeps a refusal from a shared check under a code this mode owns.
 * @param {AdoptRefusal} refusal
 * @param {string} fallback
 * @returns {AdoptRefusal}
 */
function owned(refusal, fallback) {
  return ADOPT_REFUSAL_CODE_SET.has(refusal.code) ? refusal : { ...refusal, code: fallback };
}

/**
 * The stack `.qa/project.md` configures, or why test code cannot be read and what to do about it.
 * @param {AdoptDeps} deps
 * @param {V2Context} ctx
 * @returns {{ ok: true, stack: AdoptStack } | { ok: false, refusal: AdoptRefusal }}
 */
function resolveStack(deps, ctx) {
  const config = readAutomationProjectConfig(readProjectRawText(deps.fs.readFile, ctx.root));
  /** @param {string} code @param {string} hint @param {Record<string, unknown>} [facts] */
  const no = (code, hint, facts = {}) => ({ ok: /** @type {const} */ (false), refusal: { code, ...facts, hint } });
  if (!config.stack || config.module_paths.length === 0) {
    return no("stack_unconfigured", "Configure `stack` and `module_paths` in `.qa/project.md` with `/qa-init`.");
  }
  if (!config.annotation_map.automation_key?.length) {
    return no("stack_unconfigured", "Name where tests carry their Automation key, `annotation_map.automation_key` in `.qa/project.md`, with `/qa-init`.", { field: "annotation_map" });
  }
  const label = `${config.stack.language}/${config.stack.framework}`;
  const repoTop = resolveRepoTop(deps.repositoryOf, ctx.root);
  const { adapter, unavailable } = deps.resolveAdapter(config.stack, repoTop);
  if (!adapter) {
    // A stack that no adapter reads is agent-assisted, so only one that can't be loaded ends up here.
    return no("parser_unavailable", `Test code cannot be read: ${unavailableText(unavailable)}`, { stack: label, unavailable });
  }
  const keyMode = resolveAutomationKeyMode(config.aut_pattern_raw, config.aut_mint_raw);
  if (!keyMode.pattern) return no("automation_key_invalid", `${keyMode.error} Fix it with \`/qa-init\`.`);
  const patterns = keyPatterns({ autPattern: keyMode.pattern, autRecipe: keyMode.recipe });
  return { ok: true, stack: { repoTop, config, adapter: /** @type {StackAdapter} */ (adapter), patterns, keyMode } };
}

/**
 * Whether the project's stack is agent-assisted (ADR-0089), so the command reads its tests as text.
 * @param {AdoptDeps} deps
 * @param {V2Context} ctx
 * @returns {boolean}
 */
function isAssisted(deps, ctx) {
  const config = readAutomationProjectConfig(readProjectRawText(deps.fs.readFile, ctx.root));
  if (!config.stack) return false;
  return isAgentAssisted(config, deps.resolveAdapter(config.stack, resolveRepoTop(deps.repositoryOf, ctx.root)));
}

/**
 * The agent-assisted stack, or why its tests cannot be run: without the project's own test command
 * nothing can be adopted.
 * @param {AdoptDeps} deps
 * @param {V2Context} ctx
 * @returns {{ ok: true, stack: AssistedStack } | { ok: false, refusal: AdoptRefusal }}
 */
function resolveAssistedStack(deps, ctx) {
  const config = readAutomationProjectConfig(readProjectRawText(deps.fs.readFile, ctx.root));
  const repoTop = resolveRepoTop(deps.repositoryOf, ctx.root);
  const configured = resolveConfiguredStack(deps, config, repoTop);
  if (!configured.ok) return { ok: false, refusal: configured.refusal };
  const keyMode = resolveAutomationKeyMode(config.aut_pattern_raw, config.aut_mint_raw);
  if (!keyMode.pattern) return { ok: false, refusal: { code: "automation_key_invalid", hint: `${keyMode.error} Fix it with \`/qa-init\`.` } };
  return { ok: true, stack: { repoTop, config, configured, keyMode } };
}

/**
 * Every test file under the module paths, each read once. A file that cannot be read is skipped, as
 * the code index skips it.
 * @param {AdoptDeps} deps
 * @param {AdoptStack} stack
 * @returns {Map<string, TestSource>}
 */
function readTestSources(deps, { repoTop, config, adapter, patterns }) {
  /** @type {Map<string, TestSource>} */
  const sources = new Map();
  for (const file of filesUnder(repoTop, config.module_paths, (name) => adapter.extensions.some((x) => name.endsWith(x)))) {
    /** @type {Buffer} */
    let bytes;
    try {
      bytes = deps.fs.readBytes(join(repoTop, ...file.split("/")));
    } catch {
      continue;
    }
    const text = bytes.toString("utf8");
    const { functions, header } = indexSource(text, file, config.annotation_map, adapter, patterns);
    sources.set(file, { text, hash: computeContentHash(bytes), utf8: Buffer.from(text, "utf8").equals(bytes), functions, header });
  }
  return sources;
}

/**
 * Why `file` is not one of the test files read, or `null` when it is.
 * @param {ReadonlyMap<string, unknown>} sources
 * @param {readonly string[]} modulePaths
 * @param {string} file
 * @param {string} [unread] what a file under the module paths that was not read is
 * @returns {AdoptRefusal | null}
 */
function testFileRefusal(sources, modulePaths, file, unread = "is not a test file this stack reads.") {
  if (sources.has(file)) return null;
  if (!isSafeRelativePath(file) || !modulePaths.some((root) => within(file, posix.normalize(root)))) {
    return { code: "file_outside_module_paths", file, hint: `\`${file}\` is not under the configured \`module_paths\` (${modulePaths.map((p) => `\`${p}\``).join(", ")}). Give a path relative to the repository.` };
  }
  return { code: "file_not_found", file, hint: `\`${file}\` ${unread}` };
}

/**
 * The Key prefix a test's key starts with: its nearest enclosing class's, else its file header's.
 * @param {TestSource} source
 * @param {IndexedFunction} fn
 * @returns {string | null}
 */
function keyPrefixOf(source, fn) {
  const cls = fn.classes.findLast((c) => c.keyPrefixes.length > 0);
  return (cls?.keyPrefixes ?? source.header?.keyPrefixes ?? [])[0]?.key ?? null;
}

/**
 * The hash of one `.qa/` file's bytes, or `null` when there is no such file.
 * @param {AdoptDeps} deps
 * @param {string} root
 * @param {string} relPath
 * @returns {string | null}
 */
function qaHash(deps, root, relPath) {
  const path = join(root, ...relPath.split("/"));
  return deps.fs.exists(path) ? computeContentHash(deps.fs.readBytes(path)) : null;
}

/**
 * The first line of a test, counting the annotations above it, and its last.
 * @param {StackAdapter} adapter
 * @param {string} file
 * @param {TestSource} source
 * @returns {(fn: IndexedFunction) => [number, number]}
 */
function testLines(adapter, file, source) {
  const spans = adapter.codegen?.shape(source.text, file).tests ?? [];
  return (fn) => {
    const end = fn.end ?? fn.line;
    const span = spans.findLast((s) => s.line <= fn.line && s.end === end);
    return [span?.line ?? fn.line, end];
  };
}

/**
 * @param {string} feature
 * @returns {AdoptRefusal}
 */
function badSlug(feature) {
  return { code: "feature_unknown", feature, hint: `\`${feature}\` cannot name a Feature: use lowercase words joined by hyphens.` };
}

/**
 * The source lines of one case block, outside fenced blocks: those in the fixed form, and whether any
 * line only looks like one.
 * @param {string} text
 * @returns {{ sources: Array<{ system: string, id: string }>, malformed: boolean }}
 */
function sourceLines(text) {
  /** @type {Array<{ system: string, id: string }>} */
  const sources = [];
  let malformed = false;
  for (const { text: line, labelEligible } of markFences(text.split(/\r?\n/))) {
    if (!labelEligible) continue;
    const found = SOURCE_LINE.exec(line);
    if (found) sources.push({ system: found[1].trim(), id: found[2].trim() });
    else if (SOURCE_LABEL.test(line)) malformed = true;
  }
  return { sources, malformed };
}

/**
 * A source ID as two of them are compared: case and surrounding spaces don't tell them apart.
 * @param {string} id
 * @returns {string}
 */
function foldId(id) {
  return id.trim().toLowerCase();
}

/**
 * Every source ID `.qa/` records, across Features: the keys of each Tracker sidecar, and the source
 * lines of each case.
 * @param {AdoptDeps} deps
 * @param {string} root
 * @returns {{ ok: true, sidecars: Map<string, { path: string, doc: TrackerSidecarDoc }>, recorded: RecordedId[] } | { ok: false, refusal: AdoptRefusal }}
 */
function recordedIds(deps, root) {
  const loaded = loadTrackerSidecars(deps.fs, root, null, "tracker_invalid");
  if (!loaded.ok) return loaded;
  const cases = collectWorkingCaseDigests(deps.fs, root);
  if (!cases.ok) return { ok: false, refusal: owned(cases.refusal, "write_failed") };
  /** @type {RecordedId[]} */
  const recorded = [];
  for (const [feature, { doc }] of loaded.sidecars) {
    for (const [case_id, entry] of Object.entries(doc.cases)) {
      recorded.push({ id: entry.tracker_key, feature, case_id, as: "tracker_key" });
      recorded.push(...entry.former_keys.map((id) => ({ id, feature, case_id, as: /** @type {const} */ ("former_key") })));
    }
    recorded.push(...doc.retired_keys.map((id) => ({ id, feature, case_id: null, as: /** @type {const} */ ("retired_key") })));
  }
  for (const [case_id, { feature, rawBlock }] of cases.digests) {
    recorded.push(...sourceLines(rawBlock).sources.map(({ system, id }) => ({ id, system, feature, case_id, as: /** @type {const} */ ("source_line") })));
  }
  return { ok: true, sidecars: loaded.sidecars, recorded };
}

/**
 * Executes `qa.mjs adopt brief <feature> --manual`: what a batch of manual cases is judged against.
 * It reads no stack, no test code and no source.
 * @param {AdoptDeps} deps
 * @param {readonly string[]} args
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function manualBrief(deps, args, ctx) {
  const extra = args.length > 1 ? "<test-file>" : ["target", "port", "limit", "offset"].find((name) => ctx.options[name] !== undefined);
  if (extra !== undefined) {
    return refuse("brief", { code: "invalid_input", field: extra, hint: "`adopt brief <feature> --manual` takes only the Feature: the source of the manual cases is yours to read." });
  }
  const feature = args[0].trim();
  if (!isValidFeatureSlug(feature)) return refuse("brief", badSlug(feature));
  const working = deps.loadWorkingGraph(ctx.root, deps.fs);
  if ("refusal" in working) return refuse("brief", working.refusal);
  const found = recordedIds(deps, ctx.root);
  if (!found.ok) return refuse("brief", found.refusal);
  const { scrub, scrubConventions } = createConventionsScrubber(deps, ctx.root);
  const context = featureContext(deps, ctx, working, feature, scrubConventions);
  const sidecar = `tracker/${feature}.json`;

  return {
    exit: 0,
    json: {
      mode: "adopt",
      action: "brief",
      ok: true,
      feature,
      new_feature: classifyFeatureStatus(working.graph, feature) === "absent",
      manual: true,
      tracker_configured: hasPublishTracker(readProjectRawText(deps.fs.readFile, ctx.root)),
      recorded_ids: found.recorded.map((r) => ({ ...r, id: scrub(r.id), ...(r.system !== undefined && { system: scrub(r.system) }) })),
      ...context,
      expect_hashes: { ...context.expect_hashes, [sidecar]: qaHash(deps, ctx.root, sidecar) },
    },
  };
}

/**
 * Executes `qa.mjs adopt brief <feature> [<test-file>...] [--target <name>] [--port <n>] [--limit <n>] [--offset <m>]`.
 * @param {AdoptDeps} deps
 * @param {readonly string[]} args
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runBrief(deps, args, ctx) {
  const at = { mode: "adopt", action: "brief" };
  if (ctx.options.manual === true) return manualBrief(deps, args, ctx);
  const assisted = isAssisted(deps, ctx);
  const max = assisted ? MAX_FILES : MAX_TESTS;
  const limit = parsePositiveIntOption(ctx.options.limit, { ...at, option: "limit", defaultValue: max, max });
  const offset = parseNonNegativeIntOption(ctx.options.offset, { ...at, option: "offset" });
  const [feature, ...files] = args.map((a) => a.trim());
  if (!isValidFeatureSlug(feature)) return refuse("brief", badSlug(feature));

  const working = deps.loadWorkingGraph(ctx.root, deps.fs);
  if ("refusal" in working) return refuse("brief", working.refusal);
  if (assisted) return assistedBrief(deps, ctx, { working, feature, files, limit, offset });
  if (ctx.options.target !== undefined || ctx.options.port !== undefined) {
    return refuse("brief", { code: "invalid_input", field: ctx.options.target !== undefined ? "target" : "port", hint: "`--target` and `--port` are only for an agent-assisted stack, where each adopted test is run." });
  }
  const resolved = resolveStack(deps, ctx);
  if (!resolved.ok) return refuse("brief", resolved.refusal);
  const { stack } = resolved;

  const sources = readTestSources(deps, stack);
  const wanted = new Set(files.map((f) => posix.normalize(f)));
  const badFiles = [...wanted].flatMap((f) => testFileRefusal(sources, stack.config.module_paths, f) ?? []);
  if (badFiles.length > 0) return refuse("brief", ...badFiles);

  const unkeyed = [...sources]
    .filter(([file]) => wanted.size === 0 || wanted.has(file))
    .flatMap(([, source]) => source.functions.filter((fn) => fn.automationKeys.length === 0))
    .sort((a, b) => byCodeUnit(a.file, b.file) || a.line - b.line || byCodeUnit(a.class, b.class) || byCodeUnit(a.name, b.name));
  const page = unkeyed.slice(offset, offset + limit);

  const { scrub, scrubConventions } = createConventionsScrubber(deps, ctx.root);
  const pageFiles = [...new Set(page.map((fn) => fn.file))];
  const linesOf = new Map(pageFiles.map((file) => [file, testLines(stack.adapter, file, /** @type {TestSource} */ (sources.get(file)))]));
  const tests = page.map((fn) => {
    const prefix = keyPrefixOf(/** @type {TestSource} */ (sources.get(fn.file)), fn);
    const source = /** @type {TestSource} */ (sources.get(fn.file));
    const [first, last] = /** @type {(fn: IndexedFunction) => [number, number]} */ (linesOf.get(fn.file))(fn);
    return {
      file: fn.file,
      line: fn.line,
      name: scrub(fn.name),
      class: scrub(fn.class),
      source: scrub(source.text.split(/\r?\n/).slice(first - 1, last).join("\n")),
      parameterised: fn.parameterised,
      skipped: fn.disabled,
      ...(stack.keyMode.kind === "recipe" && { key_prefix: prefix === null ? null : scrub(prefix) }),
    };
  });

  const context = featureContext(deps, ctx, working, feature, scrubConventions);

  return {
    exit: 0,
    json: {
      mode: "adopt",
      action: "brief",
      ok: true,
      feature,
      new_feature: classifyFeatureStatus(working.graph, feature) === "absent",
      tests,
      total: unkeyed.length,
      offset,
      limit,
      has_more: offset + page.length < unkeyed.length,
      ...context,
      source_hashes: Object.fromEntries(pageFiles.map((file) => [file, /** @type {TestSource} */ (sources.get(file)).hash])),
    },
  };
}

/**
 * What a brief says about the Feature beside its tests: its Rules and cases, the Conventions, the
 * priority rubric, and the hashes the write is checked against.
 * @param {AdoptDeps} deps
 * @param {V2Context} ctx
 * @param {WorkingGraph} working
 * @param {string} feature
 * @param {(text: unknown) => string} scrubConventions
 */
function featureContext(deps, ctx, working, feature, scrubConventions) {
  const caseNodes = working.graph.nodes
    .filter(/** @returns {n is CaseNode} */ (n) => n.kind === "case" && n.feature === feature)
    .sort((a, b) => byCodeUnit(a.id, b.id));
  const nodeById = new Map(caseNodes.map((c) => [c.id, c]));
  const cases = buildSiblingCases(deps, ctx.root, working.graph, caseNodes).map((c) => {
    const node = /** @type {CaseNode} */ (nodeById.get(c.id));
    return { ...c, path: node.path, automates: [...node.automates] };
  });
  const qaFiles = [...new Set(["project.md", "conventions.md", `features/${feature}/rules.md`, ...caseNodes.map((c) => c.path)])];
  return {
    rules: buildBriefRules(working, feature),
    cases,
    conventions: readConventionsTopics(deps, ctx.root, ADOPT_CONVENTIONS_TOPICS, scrubConventions),
    rubric: readPriorityRubric(deps, ctx.root, scrubConventions),
    expect_hashes: Object.fromEntries(qaFiles.map((path) => [path, qaHash(deps, ctx.root, path)])),
  };
}

/**
 * The brief on an agent-assisted stack: every text file under the module paths that the key search
 * reads, a page at a time, with the keys in each.
 * @param {AdoptDeps} deps
 * @param {V2Context} ctx
 * @param {{ working: WorkingGraph, feature: string, files: readonly string[], limit: number, offset: number }} input
 * @returns {V2Result}
 */
function assistedBrief(deps, ctx, { working, feature, files, limit, offset }) {
  const resolved = resolveAssistedStack(deps, ctx);
  if (!resolved.ok) return refuse("brief", resolved.refusal);
  const { repoTop, config, configured, keyMode } = resolved.stack;
  const wantedTarget = typeof ctx.options.target === "string" ? ctx.options.target.trim() : undefined;
  const port = readPortOption(ctx.options.port, { mode: "adopt", action: "brief" });
  const targetRes = resolveTarget(ctx, codegenTargetRequest(config, [feature], { target: wantedTarget, port }));
  if (!targetRes.ok) return refuse("brief", targetRes.refusal);
  const { target } = targetRes;

  /** @type {Map<string, Buffer>} */
  const all = new Map();
  eachTextFile(repoTop, config.module_paths, ctx.root, (file, bytes) => all.set(file, bytes));
  const wanted = new Set(files.map((f) => posix.normalize(f)));
  const badFiles = [...wanted].flatMap((f) => testFileRefusal(all, config.module_paths, f, "is not a text file the key search reads: it is missing, binary or ignored by git.") ?? []);
  if (badFiles.length > 0) return refuse("brief", ...badFiles);
  const listed = [...all.keys()].filter((file) => wanted.size === 0 || wanted.has(file));
  const page = listed.slice(offset, offset + limit);

  const { scrub, scrubConventions } = createConventionsScrubber(deps, ctx.root);
  const known = working.graph.nodes.flatMap((n) => (n.kind === "case" ? n.automates : []));
  const read = keyReader({ pattern: /** @type {RegExp} */ (keyMode.pattern), known });
  const { stack: { language, framework }, runner } = configured;

  return {
    exit: 0,
    json: {
      mode: "adopt",
      action: "brief",
      ok: true,
      feature,
      new_feature: classifyFeatureStatus(working.graph, feature) === "absent",
      agent_assisted: true,
      note: `No adapter reads the \`${language}\` and \`${framework}\` stack, so the tool can't tell what a test is: \`files\` is every text file under \`module_paths\`, and which tests each one holds is yours to read.`,
      not_checked: NOT_CHECKED,
      files: page.map((file) => ({ file, keys: read(/** @type {Buffer} */ (all.get(file)).toString("utf8")).map(({ key, line }) => ({ key: scrub(key), line })) })),
      total: listed.length,
      offset,
      limit,
      has_more: offset + page.length < listed.length,
      target: target.slug,
      ...(target.port !== null && { port: target.port }),
      test_command: testCommand(runner, target.origin),
      ...(keyMode.recipe && { key_prefix_rule: prefixRule(keyMode.recipe) }),
      ...featureContext(deps, ctx, working, feature, scrubConventions),
      source_hashes: Object.fromEntries(page.map((file) => [file, computeContentHash(/** @type {Buffer} */ (all.get(file)))])),
    },
  };
}

/**
 * Validates the shape of an `adopt write` payload.
 * @param {string} root
 * @param {unknown} raw
 * @param {boolean} assisted whether the stack is agent-assisted, so the batch brings its own edits
 * @returns {{ ok: true, payload: AdoptPayload } | { ok: false, refusal: AdoptRefusal }}
 */
function normalizePayload(root, raw, assisted) {
  /** @param {string} hint @param {Record<string, unknown>} [facts] */
  const bad = (hint, facts = {}) => ({ ok: /** @type {const} */ (false), refusal: { code: "invalid_input", ...facts, hint } });
  const writeKeys = assisted ? ASSISTED_WRITE_KEYS : WRITE_KEYS;
  const testShape = `\`{ file, ${assisted ? "" : "line, "}name, class?, key, case }\``;
  if (!isPlainObject(raw)) return bad(`\`--input\` JSON must be \`{ feature, rules?, cases?, tests, ${assisted ? "source_edits, target?, port?, " : ""}expect_hashes, source_hashes }\`.`);
  for (const key of Object.keys(raw)) {
    if (!writeKeys.has(key)) return bad(`Unknown key \`${key}\`; allowed keys are ${[...writeKeys].map((k) => `\`${k}\``).join(", ")}.`, { field: key });
  }
  const { feature } = raw;
  if (!isValidFeatureSlug(feature)) return bad("`feature` must be a Feature slug: lowercase words joined by hyphens.", { field: "feature" });

  const rawTests = raw.tests;
  if (!Array.isArray(rawTests) || rawTests.length === 0) return bad("`tests` must list at least one test to link. To add manual cases, leave `tests` out.", { field: "tests" });
  if (rawTests.length > MAX_TESTS) {
    return { ok: false, refusal: { code: "too_many_tests", tests: rawTests.length, limit: MAX_TESTS, hint: `A batch links at most ${MAX_TESTS} tests; this one has ${rawTests.length}. Split it.` } };
  }
  /** @type {AdoptTest[]} */
  const tests = [];
  for (const [i, t] of rawTests.entries()) {
    const field = `tests[${i}]`;
    if (!isPlainObject(t)) return bad(`\`${field}\` must be ${testShape}.`, { field });
    const unknown = Object.keys(t).find((k) => !(assisted ? ASSISTED_TEST_KEYS : TEST_KEYS).has(k));
    if (unknown !== undefined) {
      return bad(`\`${field}\` takes no \`${unknown}\`: ${assisted ? "name the test, and the line is where the edit puts its key" : "name the test, and the command adds the key"}.`, { field });
    }
    const { file, line, name, class: cls, key, case: caseId } = t;
    if (
      typeof file !== "string" || (!assisted && !Number.isInteger(line)) || typeof name !== "string" || typeof key !== "string" || typeof caseId !== "string" ||
      (cls !== undefined && typeof cls !== "string")
    ) {
      return bad(`\`${field}\` must be ${testShape}${assisted ? "." : ", as `adopt brief` lists the test."}`, { field });
    }
    tests.push({ file, ...(!assisted && { line: /** @type {number} */ (line) }), name, ...(cls !== undefined && { class: cls }), key, case: caseId });
  }
  const sourceEdits = parseSourceEditsPayload(raw.source_edits);
  if (!sourceEdits.ok) return { ok: false, refusal: sourceEdits.refusal };
  const { target, port } = raw;
  if (target !== undefined && (typeof target !== "string" || target.trim() === "")) return bad("`target` must be a non-empty string when given.", { field: "target" });
  if (port !== undefined && !isPort(port)) return bad(PORT_FIELD_HINT, { field: "port" });

  const patches = normalizePatches(root, raw, feature);
  if (!patches.ok) return patches;
  if (!isPlainObject(raw.expect_hashes) || !isPlainObject(raw.source_hashes)) {
    return bad("Pass `expect_hashes` and `source_hashes` as `adopt brief` returned them.", { field: isPlainObject(raw.expect_hashes) ? "source_hashes" : "expect_hashes" });
  }
  const hashes = normalizeHashes(raw.expect_hashes);
  if (!hashes.ok) return hashes;
  /** @type {Record<string, string>} */
  const sourceHashes = {};
  for (const [file, hash] of Object.entries(raw.source_hashes)) {
    if (typeof hash !== "string") return bad(`\`source_hashes\` must map each test file to the hash \`adopt brief\` gave it; \`${file}\` has none.`, { field: "source_hashes" });
    sourceHashes[file] = hash;
  }
  return {
    ok: true,
    payload: { feature, rules: patches.rules, cases: patches.cases, tests, expectHashes: hashes.expectHashes, sourceHashes, sourceEdits: sourceEdits.edits, target: target === undefined ? undefined : String(target).trim(), port, trackerKeys: new Map() },
  };
}

/**
 * The new Rules and cases of a batch on any path.
 * @param {string} root
 * @param {Record<string, unknown>} raw
 * @param {string} feature
 * @returns {{ ok: true, rules: NormalizedRulePatch[], cases: NormalizedCasePatch[] } | { ok: false, refusal: AdoptRefusal }}
 */
function normalizePatches(root, raw, feature) {
  /** @param {string} hint @param {Record<string, unknown>} [facts] */
  const bad = (hint, facts = {}) => ({ ok: /** @type {const} */ (false), refusal: { code: "invalid_input", ...facts, hint } });
  const rawRules = raw.rules ?? [];
  if (!Array.isArray(rawRules)) return bad("`rules` must be an array of new Rules.", { field: "rules" });
  if (rawRules.some((r) => isPlainObject(r) && ("feature" in r || "path" in r))) {
    return bad("A Rule takes no `feature` or `path`: every Rule in the batch goes in the batch's Feature.", { field: "rules" });
  }
  const rules = normalizeUpsertRules(rawRules.map((r) => (isPlainObject(r) ? { ...r, feature } : r)));
  if (!rules.ok) return { ok: false, refusal: named(owned(mapRulePatchError(rules.error), "invalid_input")) };

  const rawCases = raw.cases ?? [];
  if (!Array.isArray(rawCases)) return bad("`cases` must be an array of new Test Cases.", { field: "cases" });
  if (rawCases.some((c) => isPlainObject(c) && "automates" in c)) {
    return bad("A case takes no `automates`: the command links a case only to a test named in `tests`.", { field: "cases" });
  }
  /** @type {NormalizedCasePatch[]} */
  let cases = [];
  if (rawCases.length > 0) {
    const checked = normalizeDesignPayload(root, { upsert_cases: rawCases });
    if (!checked.ok) return { ok: false, refusal: named(owned(checked.refusal, "invalid_input")) };
    cases = checked.upsertCases;
    const elsewhere = cases.find((c) => c.feature !== feature);
    if (elsewhere) return bad(`Case \`${elsewhere.id}\` goes in \`${elsewhere.path}\`, outside Feature \`${feature}\`. A batch covers one Feature.`, { field: "cases", path: elsewhere.path });
  }

  return { ok: true, rules: rules.items, cases };
}

/**
 * @param {unknown} raw `expect_hashes` as given
 * @returns {{ ok: true, expectHashes: Record<string, string | null> } | { ok: false, refusal: AdoptRefusal }}
 */
function normalizeHashes(raw) {
  const hashes = normalizeExpectHashes(raw, { stripQaPrefix: true });
  if (!hashes.ok) return { ok: false, refusal: owned(mapRulePatchError(hashes.error), "invalid_input") };
  return { ok: true, expectHashes: hashes.expectHashes ?? {} };
}

/**
 * Validates the shape of an `adopt write` payload with no `tests`: a batch of manual cases.
 * @param {string} root
 * @param {Record<string, unknown>} raw
 * @returns {{ ok: true, payload: AdoptPayload } | { ok: false, refusal: AdoptRefusal }}
 */
function normalizeManualPayload(root, raw) {
  /** @param {string} hint @param {Record<string, unknown>} [facts] */
  const bad = (hint, facts = {}) => ({ ok: /** @type {const} */ (false), refusal: { code: "invalid_input", ...facts, hint } });
  const unknown = Object.keys(raw).find((key) => !MANUAL_WRITE_KEYS.has(key));
  if (unknown !== undefined) {
    return bad(`Unknown key \`${unknown}\`; a batch with no \`tests\` adds manual cases and takes ${[...MANUAL_WRITE_KEYS].map((k) => `\`${k}\``).join(", ")}.`, { field: unknown });
  }
  const { feature } = raw;
  if (!isValidFeatureSlug(feature)) return bad("`feature` must be a Feature slug: lowercase words joined by hyphens.", { field: "feature" });
  const patches = normalizePatches(root, raw, feature);
  if (!patches.ok) return patches;
  const rawKeys = raw.tracker_keys ?? {};
  if (!isPlainObject(rawKeys)) return bad("`tracker_keys` must map a `tc_<8>` to the case's ID in the tracker.", { field: "tracker_keys" });
  /** @type {Map<string, string>} */
  const trackerKeys = new Map();
  for (const [id, key] of Object.entries(rawKeys)) {
    if (typeof key !== "string" || key.trim() === "" || CONTROL_CHARS.test(key)) return bad(`\`tracker_keys.${id}\` must be the case's ID in the tracker, on one line.`, { field: `tracker_keys.${id}` });
    trackerKeys.set(id, key.trim());
  }
  if (patches.cases.length === 0 && trackerKeys.size === 0) return bad("A batch with no `tests` adds manual cases: give `cases`, or `tracker_keys` for cases the Feature has. To add Rules alone, use `feature write`.", { field: "cases" });
  if (!isPlainObject(raw.expect_hashes)) return bad("Pass `expect_hashes` as `adopt brief` returned them.", { field: "expect_hashes" });
  const hashes = normalizeHashes(raw.expect_hashes);
  if (!hashes.ok) return hashes;
  return {
    ok: true,
    payload: { feature, rules: patches.rules, cases: patches.cases, tests: [], expectHashes: hashes.expectHashes, sourceHashes: {}, sourceEdits: [], target: undefined, port: undefined, trackerKeys },
  };
}

/**
 * A refusal from the shared patch checks, naming this command's fields rather than theirs.
 * @param {AdoptRefusal} refusal
 * @returns {AdoptRefusal}
 */
function named(refusal) {
  /** @param {string} text */
  const own = (text) => text.replaceAll("upsert_rules", "rules").replaceAll("upsert_cases", "cases");
  return { ...refusal, ...(typeof refusal.field === "string" && { field: own(refusal.field) }), hint: own(refusal.hint) };
}

/**
 * Checks each test of the batch against the code and the graph, and finds the function it names.
 * @param {AdoptPayload} payload
 * @param {{ stack: AdoptStack, sources: ReadonlyMap<string, TestSource>, working: WorkingGraph, scrub: (text: unknown) => string }} at
 * @returns {{ refusals: AdoptRefusal[], targets: Array<{ test: AdoptTest, fn: IndexedFunction }> }}
 */
function matchTests(payload, { stack, sources, working, scrub }) {
  /** @type {AdoptRefusal[]} */
  const refusals = [];
  /** @type {Array<{ test: AdoptTest, fn: IndexedFunction }>} */
  const targets = [];
  const { recipe, pattern } = stack.keyMode;
  const checks = batchChecks(payload, working, (key) => [...sources.values()].some((s) => holdsKey(s.text, key)));
  /** @type {Set<IndexedFunction>} */
  const taken = new Set();

  for (const test of payload.tests) {
    const { file, name, key } = test;
    const line = /** @type {number} */ (test.line);
    const facts = { file, line, name };
    const where = `\`${file}:${line}\``;
    const badFile = testFileRefusal(sources, stack.config.module_paths, file);
    if (badFile) {
      refusals.push(badFile);
      continue;
    }
    const source = /** @type {TestSource} */ (sources.get(file));
    if (payload.sourceHashes[file] !== source.hash) {
      refusals.push({ code: "concurrent_modification", file, hint: `\`${file}\` is not as \`adopt brief\` read it. ${BRIEF_AGAIN}` });
      continue;
    }

    // The brief shows names scrubbed, so they are compared scrubbed.
    const found = source.functions.filter((f) => f.line === line && scrub(f.name) === name && (test.class === undefined || scrub(f.class) === test.class));
    if (found.length !== 1) {
      refusals.push(found.length === 0
        ? { code: "test_not_found", ...facts, hint: `No test named "${name}" starts at ${where}. Name it as \`adopt brief\` lists it.` }
        : { code: "test_ambiguous", ...facts, hint: `${found.length} tests named "${name}" start at ${where}: give its \`class\`.` });
      continue;
    }
    const [fn] = found;
    if (taken.has(fn)) refusals.push({ code: "invalid_input", ...facts, hint: `The test at ${where} is in the batch twice. It takes one key and one case.` });
    taken.add(fn);
    if (fn.automationKeys.length > 0) {
      const carried = scrub(fn.automationKeys[0].key);
      refusals.push({ code: "test_already_keyed", ...facts, key: carried, hint: `The test at ${where} already carries \`${carried}\`. Link that key with \`sync apply\`.` });
    }

    const bad = checks.key(key, facts, KEY_TEXT.test(key) && pattern?.test(key) === true);
    if (bad) refusals.push(bad);
    else if (recipe) {
      const missing = keyPrefixRefusal(stack, source, fn, key, recipe, scrub);
      if (missing) refusals.push({ ...missing, ...facts, key });
    }
    const unknownCase = checks.case(test.case, facts);
    if (unknownCase) refusals.push(unknownCase);
    targets.push({ test, fn });
  }
  return { refusals, targets };
}

/**
 * The checks each test of a batch gets on any stack, over the tests seen so far: its key is a new one
 * of the project's, and its case is one of the batch's or of the Feature's.
 * @param {AdoptPayload} payload
 * @param {WorkingGraph} working
 * @param {(key: string) => boolean} inCode whether the test files already hold `key`
 */
function batchChecks(payload, working, inCode) {
  const newCases = new Set(payload.cases.map((c) => c.id));
  const boundKeys = new Set(working.graph.nodes.flatMap((n) => (n.kind === "case" ? n.automates : [])));
  /** @type {Set<string>} */
  const keys = new Set();
  return {
    /** @param {string} key @param {Record<string, unknown>} facts @param {boolean} valid @returns {AdoptRefusal | null} */
    key(key, facts, valid) {
      /** @type {AdoptRefusal | null} */
      let refusal = null;
      if (!valid) {
        refusal = { code: "automation_key_invalid", ...facts, key, hint: `\`${key}\` is not an Automation key of this project. Draw one with \`mint automation\`.` };
      } else if (keys.has(key) || boundKeys.has(key) || inCode(key)) {
        refusal = { code: "automation_key_duplicate", ...facts, key, hint: `\`${key}\` is already in ${keys.has(key) ? "this batch" : boundKeys.has(key) ? "a Test Case" : "test code"}. Draw another with \`mint automation\`.` };
      }
      keys.add(key);
      return refusal;
    },
    /** @param {string} id @param {Record<string, unknown>} facts @returns {AdoptRefusal | null} */
    case(id, facts) {
      const existing = lookup(working.graph, id);
      if (newCases.has(id) || (existing?.kind === "case" && existing.feature === payload.feature)) return null;
      return { code: "case_unknown", ...facts, case_id: id, hint: `\`${id}\` is neither a new case in this batch nor a case of Feature \`${payload.feature}\`.` };
    },
  };
}

/**
 * Whether `text` holds `key` as a whole token.
 * @param {string} text
 * @param {string} key
 * @returns {boolean}
 */
function holdsKey(text, key) {
  for (let i = text.indexOf(key); i !== -1; i = text.indexOf(key, i + 1)) {
    if (!/[0-9A-Za-z_-]/.test(text[i - 1] ?? "") && !/[0-9A-Za-z_-]/.test(text[i + key.length] ?? "")) return true;
  }
  return false;
}

/**
 * The refusal for a key whose prefix its test's class or file does not carry, or `null`.
 * @param {AdoptStack} stack
 * @param {TestSource} source
 * @param {IndexedFunction} fn
 * @param {string} key
 * @param {MintRecipe} recipe
 * @param {(text: unknown) => string} scrub
 * @returns {AdoptRefusal | null}
 */
function keyPrefixRefusal({ adapter, config }, source, fn, key, recipe, scrub) {
  const wanted = key.slice(0, key.length - recipe.length - recipe.separator.length);
  const carried = keyPrefixOf(source, fn);
  if (carried === wanted) return null;
  if (carried !== null) {
    const prefix = scrub(carried);
    return {
      code: "automation_key_prefix_missing",
      prefix,
      hint: prefixFits(carried, recipe)
        ? `Keys here start with \`${prefix}\`, not \`${wanted}\`. Draw one with \`mint automation --prefix ${prefix}\`.`
        : `The test's class or file carries the Key prefix \`${prefix}\`, but a prefix is ${prefixRule(recipe)}. Correct it, then run \`adopt brief\` again.`,
    };
  }
  const [carrier] = config.annotation_map.automation_key_prefix ?? [];
  const line = adapter.fileKeyPrefix ? adapter.headerText(wanted) : carrier ? adapter.carrierText(carrier, wanted) : null;
  const how = line === null
    ? "Configure `annotation_map.automation_key_prefix` with `/qa-init`, then add the prefix to the test's class"
    : adapter.fileKeyPrefix
      ? `Add \`${line}\` to the comments at the top of \`${fn.file}\``
      : `Add \`${line}\` to the test's class`;
  return { code: "automation_key_prefix_missing", prefix: wanted, hint: `Neither the test's class nor its file carries a Key prefix. ${how}, then run \`adopt brief\` again: adding it here would change more than the key.` };
}

/**
 * The batch's test files with their keys added, or why a key cannot be added.
 * @param {AdoptStack} stack
 * @param {ReadonlyMap<string, TestSource>} sources
 * @param {readonly { test: AdoptTest, fn: IndexedFunction }[]} targets
 * @param {SyncCodeAnnotation} carrier
 * @param {(text: unknown) => string} scrub
 * @returns {{ ok: true, edits: Array<SourceEditEntry & { before: string, after: string }> } | { ok: false, refusals: AdoptRefusal[] }}
 */
function addKeys({ repoTop, config, adapter, patterns }, sources, targets, carrier, scrub) {
  /** @type {AdoptRefusal[]} */
  const refusals = [];
  /** @type {Array<SourceEditEntry & { before: string, after: string }>} */
  const edits = [];
  for (const file of [...new Set(targets.map((t) => t.test.file))].sort(byCodeUnit)) {
    const { text, utf8 } = /** @type {TestSource} */ (sources.get(file));
    if (!utf8) {
      refusals.push({ code: "key_not_writable", file, hint: `\`${file}\` is not valid UTF-8, so writing it would change more than the key. Save it as UTF-8 first.` });
      continue;
    }
    const annotate = targets.filter((t) => t.test.file === file)
      .map(({ test, fn }) => ({ fn: { line: fn.line, name: fn.name, class: fn.class }, handle: { key: test.key } }));
    const rendered = adapter.render(
      text,
      { annotate, rekey: [], prefix: [], header: [] },
      { name: /** @type {string} */ (carrier.name), names: carrier.names, home: carrier.home, prefix: { name: "", home: null }, keyOnly: true },
      file,
    );
    // An adapter's message quotes the test's own source.
    refusals.push(...rendered.errors.map(({ message }) => ({ code: "key_not_writable", file, hint: `No key can be added in \`${file}\`: ${scrub(message)}.` })));
    edits.push({ path: file, before: text, after: rendered.text });
  }
  if (refusals.length > 0) return { ok: false, refusals };

  /** @type {FirstKey[]} */
  const firstKeys = targets.map(({ test, fn }) => ({ path: test.file, class: fn.class, name: fn.name, key: test.key }));
  /** @type {GuardInput} */
  const guardInput = { repo: repoTop, modulePaths: config.module_paths, annotationMap: config.annotation_map, adapter, patterns, edits, firstKeys };
  const guard = checkEdits(guardInput);
  if (!guard.ok) return { ok: false, refusals: guard.refusals.map((r) => guardRefusal(r, scrub)) };
  return { ok: true, edits };
}

/**
 * An edit-guard refusal in this mode's words.
 * @param {GuardRefusal} refusal
 * @param {(text: unknown) => string} scrub
 * @returns {AdoptRefusal}
 */
function guardRefusal(refusal, scrub) {
  const { path, what } = refusal;
  const fn = refusal.fn === undefined ? undefined : scrub(refusal.fn);
  const hint = what === "duplicate"
    ? `\`${path}\` has two tests named "${fn}" in one class, so a key cannot be told to belong to either. Rename one first.`
    : `The edit guard blocked \`${path}\` (${refusal.code}${what ? `: ${what}` : ""}).`;
  return { code: "edit_guard_blocked", guard: refusal.code, ...(path !== undefined && { file: path }), ...(fn !== undefined && { name: fn }), ...(what !== undefined && { what }), hint };
}

/**
 * The batch's `.qa/` files as they would become, checked as `design write` checks them.
 * @param {AdoptDeps} deps
 * @param {V2Context} ctx
 * @param {WorkingGraph} working
 * @param {AdoptPayload} payload
 * @returns {{ ok: true, writes: Array<{ path: string, content: string }> } | { ok: false, refusals: AdoptRefusal[] }}
 */
function compileQa(deps, ctx, working, payload) {
  /** @param {...AdoptRefusal} refusals */
  const no = (...refusals) => ({ ok: /** @type {const} */ (false), refusals });
  /** @type {Map<string, string[]>} */
  const keysByCase = new Map();
  for (const t of payload.tests) keysByCase.set(t.case, [...(keysByCase.get(t.case) ?? []), t.key]);
  const newIds = new Set(payload.cases.map((c) => c.id));
  const existingCases = new Map(working.graph.nodes.flatMap((n) => (n.kind === "case" ? [[n.id, n]] : [])));
  const linked = [...keysByCase].flatMap(([id, keys]) => {
    const node = newIds.has(id) ? undefined : existingCases.get(id);
    return node ? [{ path: node.path, feature: node.feature, id, automates: [...node.automates, ...keys] }] : [];
  });
  const upsertCases = [...payload.cases.map((c) => ({ ...c, ...(keysByCase.has(c.id) && { automates: keysByCase.get(c.id) }) })), ...linked];

  const readText = makeReadQaText(ctx.root, deps.fs);
  const compiled = compilePatchSafely(() => ({
    rules: compileRulePatches({ upsertRules: payload.rules, graph: working.graph, readText }),
    cases: compileCasePatches({ upsertCases, graph: working.graph, readText }),
  }), "Rules and cases");
  if (!compiled.ok) return no(owned(compiled.refusal, "write_failed"));
  const { rules, cases } = compiled.value;
  if (!rules.ok) return no(named(owned(mapRulePatchError(rules.error), "adopt_lint_failed")));
  if (!cases.ok) return no(named(owned(mapDesignPatchError(cases.error), "adopt_lint_failed")));

  const writes = [...rules.writes, ...cases.writes];
  const touchedPaths = new Set(writes.map((w) => w.path));
  const untouched = collectUntouchedFragments(ctx.root, deps.fs, touchedPaths);
  if (!untouched.ok) return no(owned(untouched.refusal, "write_failed"));
  const nextFragments = writes.map((w) => parseFile(w.path, w.content));
  if (![...untouched.fragments, ...nextFragments].some((f) => f.nodes.some((n) => n.kind === "rule" && n.feature === payload.feature))) {
    return no({ code: "zero_rules", feature: payload.feature, hint: `Feature \`${payload.feature}\` has no Rules. Add the Rules its cases verify to the batch.` });
  }
  const blocking = blockingWriteDiagnostics({
    nextFragments,
    untouchedFragments: untouched.fragments,
    project: working.project,
    existingCases,
    touchedPaths,
    extra: cases.writes.flatMap((w) => collectNewCaseDiagnostics(w.path, w.content, newIds)),
  });
  if (blocking.length > 0) return no({ code: "adopt_lint_failed", diagnostics: blocking, hint: blocking[0].hint });
  return { ok: true, writes };
}

/**
 * The hashes the `.qa/` write is checked against: the brief's, plus an absence check for each file
 * the batch creates. Refuses a file the batch writes or depends on that the brief did not show.
 * @param {AdoptDeps} deps
 * @param {string} root
 * @param {AdoptPayload} payload
 * @param {WorkingGraph} working
 * @returns {{ ok: true, expect: Record<string, string | null> } | { ok: false, refusal: AdoptRefusal }}
 */
function expectedQaState(deps, root, payload, working) {
  const expect = { ...payload.expectHashes };
  const casePaths = [...payload.tests.map((t) => t.case), ...payload.trackerKeys.keys()].flatMap((id) => {
    const node = lookup(working.graph, id);
    // Another Feature's case is refused by name, not for being unlisted.
    return node?.kind === "case" && node.feature === payload.feature ? [node.path] : [];
  });
  const sidecar = payload.trackerKeys.size > 0 ? [`tracker/${payload.feature}.json`] : [];
  for (const path of new Set(["project.md", `features/${payload.feature}/rules.md`, ...payload.cases.map((c) => c.path), ...casePaths, ...sidecar])) {
    if (Object.hasOwn(expect, path)) continue;
    if (qaHash(deps, root, path) !== null) {
      return { ok: false, refusal: { code: "concurrent_modification", path, hint: `\`.qa/${path}\` is not in \`expect_hashes\`, so it may be newer than the brief. ${BRIEF_AGAIN}` } };
    }
    expect[path] = null;
  }
  const verified = verifyExpectHashes(root, expect);
  if (!verified.ok) {
    const refusal = owned(verified.refusal, "invalid_input");
    return { ok: false, refusal: refusal.code === "concurrent_modification" ? { ...refusal, hint: `${refusal.hint} ${BRIEF_AGAIN}` } : refusal };
  }
  return { ok: true, expect };
}

/**
 * Writes the test files, then `.qa/` in one transaction, and puts every test file back when either
 * fails, or when `verify` refuses the edited files before `.qa/` is written.
 * @param {AdoptDeps} deps
 * @param {V2Context} ctx
 * @param {{
 *   repoTop: string,
 *   sources: ReadonlyMap<string, { hash: string }>,
 *   edits: readonly (SourceEditEntry & { before: string, after: string })[],
 *   writes: readonly { path: string, content: string }[],
 *   expect: Readonly<Record<string, string | null>>,
 *   verify?: () => AdoptRefusal | null,
 * }} batch
 * @returns {{ ok: true, written: string[] } | { ok: false, refusal: AdoptRefusal }}
 */
function commitBatch(deps, ctx, { repoTop, sources, edits, writes, expect, verify }) {
  /** @param {string} file */
  const isAsRead = (file) => {
    try {
      return computeContentHash(deps.fs.readBytes(join(repoTop, ...file.split("/")))) === sources.get(file)?.hash;
    } catch {
      return false;
    }
  };
  const changed = edits.find((e) => !isAsRead(e.path));
  if (changed) return { ok: false, refusal: { code: "concurrent_modification", file: changed.path, hint: `\`${changed.path}\` changed while the batch was being checked. ${BRIEF_AGAIN}` } };

  /** @type {ReturnType<typeof snapshotSourceEdits>} */
  let snapshots = [];
  /** @param {AdoptRefusal} refusal @returns {{ ok: false, refusal: AdoptRefusal }} */
  const undo = (refusal) => {
    rollbackSourceEdits(deps, snapshots);
    const unrestored = edits.map((e) => e.path).filter((file) => !isAsRead(file));
    return unrestored.length === 0
      ? { ok: false, refusal: { ...refusal, hint: `${refusal.hint} Nothing was changed.` } }
      : { ok: false, refusal: { ...refusal, unrestored, hint: `${refusal.hint} These test files could not be put back: ${unrestored.map((f) => `\`${f}\``).join(", ")}.` } };
  };
  try {
    snapshots = snapshotSourceEdits(deps, repoTop, edits);
    applySourceEdits(deps, repoTop, edits);
    const rejected = verify?.();
    if (rejected) return undo(rejected);
    const res = deps.fs.writeQa({ root: ctx.root, writes, expect_hashes: expect });
    return res.ok ? { ok: true, written: res.written } : undo(owned(res.refusal, "write_failed"));
  } catch (error) {
    // The system's own message can name an absolute path, so only its code is shown.
    const code = error instanceof Error && "code" in error ? ` (${String(error.code)})` : "";
    return undo({ code: "write_failed", hint: `The batch could not be written${code}.` });
  }
}

/**
 * The checks on an agent-assisted batch that need no run: each edit adds text to a listed file, and
 * each test gets exactly one new key, in one place in its own file.
 * @param {AdoptPayload} payload
 * @param {{
 *   edits: readonly (SourceEditEntry & { before: string, after: string })[],
 *   textKeys: TextKeys,
 *   scrub: (text: unknown) => string,
 * }} at
 * @returns {{
 *   refusals: AdoptRefusal[],
 *   places: Map<string, { file: string, line: number }>,
 *   review: Array<{ file: string, line: number, text: string }>,
 * }}
 */
function checkAdditions(payload, { edits, textKeys, scrub }) {
  /** @type {AdoptRefusal[]} */
  const refusals = [];
  /** @type {Array<{ file: string, line: number, text: string }>} */
  const review = [];
  /** @param {string} text */
  const keysIn = (text) => textKeys.read(text).map(({ key }) => key);
  const batchKeys = new Set(payload.tests.map((t) => t.key));
  const testFiles = new Set(payload.tests.map((t) => posix.normalize(t.file)));
  const editedFiles = new Set(edits.map((e) => e.path));
  // Where each key is once every edit is in: the other files as they are, the edited ones as they become.
  /** @type {Map<string, Array<{ file: string, line: number }>>} */
  const found = new Map();
  for (const { key, file, line } of [
    ...textKeys.found.filter((f) => !editedFiles.has(f.file)),
    ...edits.flatMap(({ path, after }) => textKeys.read(after).map((k) => ({ ...k, file: path }))),
  ]) found.set(key, [...(found.get(key) ?? []), { file, line }]);

  for (const { path, before, after } of edits) {
    const added = addedText(before, after, keysIn);
    if (!added.ok) {
      refusals.push({ code: "edit_guard_blocked", file: path, line: added.line, reason: "text_changed", hint: `The edit to \`${path}\` changes, removes or moves line ${added.line}. An edit may only add text: whole lines, or a key within a line.` });
    } else {
      review.push(...added.review.map(({ line, text }) => ({ file: path, line, text: scrub(text) })));
    }
    if (!testFiles.has(path)) {
      refusals.push({ code: "edit_guard_blocked", file: path, reason: "no_key", hint: `\`${path}\` is edited, but no test of the batch is in it, so the edit adds no key. Leave it out.` });
    }
    const had = keysIn(before);
    const unclaimed = new Set(keysIn(after).filter((key) => !batchKeys.has(key) && !had.includes(key)));
    for (const key of unclaimed) {
      refusals.push({ code: "automation_key_unclaimed", file: path, key: scrub(key), hint: `The edit to \`${path}\` adds \`${scrub(key)}\`, which no test of the batch takes. Each test gets exactly one new key. If \`${scrub(key)}\` is not a key, make \`automation_key_pattern\` narrower with \`/qa-init\`.` });
    }
  }

  /** @type {Map<string, { file: string, line: number }>} */
  const places = new Map();
  for (const { key, file: given, name } of payload.tests) {
    const file = posix.normalize(given);
    const at = found.get(key) ?? [];
    if (at.length === 1 && at[0].file === file) places.set(key, at[0]);
    else if (at.length > 1) {
      refusals.push({ code: "automation_key_duplicate", file, name, key, hint: `The edit puts \`${key}\` in ${at.length} places. A key belongs in one place, on its test.` });
    } else {
      refusals.push({ code: "automation_key_not_added", file, name, key, hint: at.length === 0 ? `The edit adds no key for the test "${name}": put \`${key}\` on it in \`${file}\`.` : `The edit puts \`${key}\` in \`${at[0].file}\`, not in \`${file}\`, where its test "${name}" is.` });
    }
  }
  return { refusals, places, review };
}

/**
 * Executes `qa.mjs adopt write --input <file>` on an agent-assisted stack, once the payload is read.
 * @param {AdoptDeps} deps
 * @param {V2Context} ctx
 * @param {AdoptPayload} payload
 * @param {WorkingGraph} working
 * @returns {V2Result}
 */
function assistedWrite(deps, ctx, payload, working) {
  const resolved = resolveAssistedStack(deps, ctx);
  if (!resolved.ok) return refuse("write", resolved.refusal);
  const { repoTop, config, configured, keyMode } = resolved.stack;
  const targetRes = resolveTarget(ctx, codegenTargetRequest(config, [payload.feature], payload, "`target` in the input"));
  if (!targetRes.ok) return refuse("write", targetRes.refusal);
  const { target } = targetRes;

  const checked = checkBatchState(deps, ctx, payload, working);
  if (!checked.ok) return refuse("write", ...checked.refusals);

  /** @type {Map<string, { hash: string }>} */
  const sources = new Map();
  eachTextFile(repoTop, config.module_paths, ctx.root, (file, bytes) => sources.set(file, { hash: computeContentHash(bytes) }));
  const unread = "is not a text file the brief lists, and an edit only adds to one that is there.";
  const editPaths = [...new Set(payload.sourceEdits.map((e) => posix.normalize(e.path)))];
  const testFiles = [...new Set(payload.tests.map((t) => posix.normalize(t.file)))];
  const badFiles = [...new Set([...testFiles, ...editPaths])].flatMap((f) => testFileRefusal(sources, config.module_paths, f, unread) ?? []);
  if (badFiles.length > 0) return refuse("write", ...badFiles);
  const stale = editPaths.filter((file) => payload.sourceHashes[file] !== sources.get(file)?.hash);
  if (stale.length > 0) {
    return refuse("write", ...stale.map((file) => ({ code: "concurrent_modification", file, hint: `\`${file}\` is not as \`adopt brief\` read it. ${BRIEF_AGAIN}` })));
  }

  const known = working.graph.nodes.flatMap((n) => (n.kind === "case" ? n.automates : []));
  const textKeys = readTextKeys(deps, { repoTop, qaRoot: ctx.root, config, project: working.project, known: [...known, ...payload.tests.map((t) => t.key)] });
  const inCode = new Set(textKeys.found.map((f) => f.key));
  const checks = batchChecks(payload, working, (key) => inCode.has(key));
  /** @type {Set<string>} */
  const seen = new Set();
  const refusals = payload.tests.flatMap((test) => {
    const facts = { file: test.file, name: test.name };
    const id = JSON.stringify([posix.normalize(test.file), test.class ?? "", test.name]);
    const twice = seen.has(id) ? { code: "invalid_input", ...facts, hint: `The test "${test.name}" in \`${test.file}\` is in the batch twice. It takes one key and one case.` } : null;
    seen.add(id);
    return [twice, checks.key(test.key, facts, keyMode.pattern?.test(test.key) === true), checks.case(test.case, facts)].filter((r) => r !== null);
  });
  if (refusals.length > 0) return refuse("write", ...refusals);

  const compiled = compileQa(deps, ctx, working, payload);
  if (!compiled.ok) return refuse("write", ...compiled.refusals);

  const resolvedEdits = resolveSourceEdits(deps, repoTop, payload.sourceEdits);
  if (!resolvedEdits.ok) return refuse("write", resolvedEdits.refusal);
  const { entries: knownSecrets, scrub } = createConventionsScrubber(deps, ctx.root);
  const guarded = guardSourceEdits(deps, { repoTop, config, adapter: null, textKeys, project: working.project, edits: resolvedEdits.edits, knownSecrets });
  if (guarded !== null) return refuse("write", guarded);
  const deleted = resolvedEdits.edits.find((e) => e.after === null);
  if (deleted) {
    return refuse("write", { code: "edit_guard_blocked", file: deleted.path, reason: "text_changed", hint: `The edit deletes \`${deleted.path}\`. An edit may only add text: whole lines, or a key within a line.` });
  }
  // Every file is listed, so it was there before, and none is deleted.
  const edits = /** @type {Array<SourceEditEntry & { before: string, after: string }>} */ (resolvedEdits.edits);
  const additions = checkAdditions(payload, { edits, textKeys, scrub });
  if (additions.refusals.length > 0) return refuse("write", ...additions.refusals);

  const { stack, runner } = configured;
  /** @type {Array<KeyProof & { result: string }>} */
  let proofs = [];
  const runTests = () => {
    try {
      /** @type {string[]} */
      const results = [];
      // With no refusal, every key of the batch has its place.
      const selections = payload.tests.map(({ key }) => selectionAt(key, stack.root, /** @type {{ file: string, line: number }} */ (additions.places.get(key))));
      proofs = proveKeys({
        ...deps,
        proveSelection: (options, repeats) => {
          const proof = deps.proveSelection(options, repeats);
          results.push(proof.result ?? "blocked");
          return proof;
        },
      }, { selections, runner, root: ctx.root, repo: repoTop, origin: target.origin, env: ctx.env, repeats: 1, knownSecrets, scrub })
        .map((proof, i) => ({ ...proof, result: results[i] ?? "blocked" }));
    } catch (error) {
      const code = error instanceof Error && "code" in error ? ` (${String(error.code)})` : "";
      return { code: "proof_failed", hint: `The tests could not be run${code}.` };
    }
    const blocked = proofs.filter((p) => !LINKABLE.has(p.result));
    if (blocked.length > 0) {
      return {
        code: "proof_failed",
        tests: blocked.map(({ key }) => {
          const { file, name } = /** @type {AdoptTest} */ (payload.tests.find((t) => t.key === key));
          return { file, name, key };
        }),
        proof_results: proofs,
        hint: `Nothing was linked, because a test is linked only after it ran and passed or failed. ${failedProofText(blocked)} Leave these tests out, with any Rule or case only they needed, and send the rest.`,
      };
    }
    const moved = edits.find((e) => deps.fs.readFile(join(repoTop, ...e.path.split("/")), "utf8") !== e.after);
    return moved ? { code: "concurrent_modification", file: moved.path, hint: `\`${moved.path}\` changed while the tests ran. ${BRIEF_AGAIN}` } : null;
  };

  const done = commitBatch(deps, ctx, { repoTop, sources, edits, writes: compiled.writes, expect: checked.expect, verify: runTests });
  if (!done.ok) return refuse("write", done.refusal);
  const resultOf = new Map(proofs.map((p) => [p.key, p.result]));
  const linked = payload.tests.map((test) => ({
    key: test.key,
    case_id: test.case,
    file: posix.normalize(test.file),
    line: additions.places.get(test.key)?.line,
    name: test.name,
    result: resultOf.get(test.key),
  }));
  // The tests that did not pass come first, so the report names them first.
  linked.sort((a, b) => Number(a.result === "passed") - Number(b.result === "passed"));
  return {
    exit: 0,
    json: {
      mode: "adopt",
      action: "write",
      ok: true,
      feature: payload.feature,
      written: done.written,
      edited_tests: edits.map((e) => e.path),
      rule_ids: payload.rules.map((r) => r.id).sort(byCodeUnit),
      case_ids: payload.cases.map((c) => c.id).sort(byCodeUnit),
      linked,
      added_for_review: additions.review,
      proof_results: proofs,
      target: target.slug,
      ...(target.port !== null && { port: target.port }),
      agent_assisted: true,
      not_checked: NOT_CHECKED,
    },
  };
}

/**
 * The checks of a batch against `.qa/` that every batch shares: it is not stale, and it adds no
 * Rule or case that is already there.
 * @param {AdoptDeps} deps
 * @param {V2Context} ctx
 * @param {AdoptPayload} payload
 * @param {WorkingGraph} working
 * @returns {{ ok: true, expect: Record<string, string | null> } | { ok: false, refusals: AdoptRefusal[] }}
 */
function checkBatchState(deps, ctx, payload, working) {
  const expected = expectedQaState(deps, ctx.root, payload, working);
  if (!expected.ok) return { ok: false, refusals: [expected.refusal] };
  const reuse = payload.tests.length > 0 ? "name it in `tests` to link a test to it" : "name it in `tracker_keys` when it has no key and takes the source ID as one";
  const existingIds = [
    ...payload.rules.flatMap(({ id }) => (lookup(working.graph, id) ? [{ code: "rule_exists", rule_id: id, hint: `Rule \`${id}\` already exists, and \`adopt write\` never changes one. Draw a new ID with \`mint rule\`, or use the Rule as it is.` }] : [])),
    ...payload.cases.flatMap(({ id }) => (lookup(working.graph, id) ? [{ code: "case_exists", case_id: id, hint: `Case \`${id}\` already exists. Leave it out of \`cases\`, and ${reuse}.` }] : [])),
  ];
  return existingIds.length > 0 ? { ok: false, refusals: existingIds } : { ok: true, expect: expected.expect };
}

/**
 * The checks on a batch of manual cases that no other batch needs: each new case records its source,
 * and each tracker key is free and belongs to a case that can take it.
 * @param {AdoptDeps} deps
 * @param {V2Context} ctx
 * @param {AdoptPayload} payload
 * @param {WorkingGraph} working
 * @returns {{ ok: true, sidecar: TrackerSidecarDoc | null } | { ok: false, refusals: AdoptRefusal[] }}
 */
function checkSources(deps, ctx, payload, working) {
  /** @type {AdoptRefusal[]} */
  const refusals = [];
  for (const { id, body } of payload.cases) {
    const { sources, malformed } = sourceLines(body ?? "");
    if (malformed) {
      refusals.push({ code: "source_line_invalid", case_id: id, hint: `A source line in \`${id}\` is not in the form \`**Source.** <system>: <ID>\`, so \`adopt brief\` would not find it. Start it at the beginning of its line, with no colon in the system's name.` });
    } else if (sources.length === 0 && !payload.trackerKeys.has(id)) {
      refusals.push({ code: "source_missing", case_id: id, hint: `\`${id}\` records no source ID, so a later batch would adopt it again. Name its ID in \`tracker_keys\` when it is in the tracker this project publishes to, or else end its text with \`**Source.** <system>: <ID>\`.` });
    }
  }
  if (payload.trackerKeys.size === 0) return refusals.length > 0 ? { ok: false, refusals } : { ok: true, sidecar: null };

  if (!hasPublishTracker(readProjectRawText(deps.fs.readFile, ctx.root))) {
    return { ok: false, refusals: [...refusals, { code: "tracker_unconfigured", hint: "No tracker is configured in `.qa/project.md`, so no case takes a tracker key. Leave `tracker_keys` out and give each case a source line, `**Source.** <system>: <ID>`, or configure the tracker with `/qa-init`." }] };
  }
  const found = recordedIds(deps, ctx.root);
  if (!found.ok) return { ok: false, refusals: [found.refusal] };
  const { scrub } = createConventionsScrubber(deps, ctx.root);
  const checks = batchChecks(payload, working, () => false);
  const linked = found.recorded.filter((r) => r.as === "tracker_key");
  /** @type {Map<string, string>} */
  const taken = new Map();
  for (const [id, key] of payload.trackerKeys) {
    const facts = { case_id: id, tracker_key: scrub(key) };
    const unknown = checks.case(id, {});
    if (unknown) refusals.push(unknown);
    const has = linked.find((r) => r.case_id === id);
    if (has) refusals.push({ code: "case_already_linked", case_id: id, tracker_key: scrub(has.id), hint: `\`${id}\` already has the tracker key \`${scrub(has.id)}\` in \`.qa/tracker/${has.feature}.json\`, and \`adopt write\` never changes one. Use \`/qa-sync\` for that.` });
    const same = found.recorded.filter((r) => r.as !== "source_line" && foldId(r.id) === foldId(key));
    const holder = same.find((r) => r.as === "tracker_key" && r.case_id !== id)?.case_id ?? taken.get(foldId(key));
    const old = same.find((r) => r.as !== "tracker_key");
    if (holder) refusals.push({ code: "tracker_key_held", ...facts, held_by: holder, hint: `\`${facts.tracker_key}\` is the tracker key of \`${holder}\`. A key belongs to one case: give the others a source line that names the ID.` });
    else if (old) refusals.push({ code: "tracker_key_retired", ...facts, hint: `\`${facts.tracker_key}\` is a retired or former key in \`.qa/tracker/${old.feature}.json\`, so no case takes it again. Leave that source case out.` });
    taken.set(foldId(key), id);
  }
  return refusals.length > 0 ? { ok: false, refusals } : { ok: true, sidecar: found.sidecars.get(payload.feature)?.doc ?? null };
}

/**
 * The Feature's Tracker sidecar with the batch's keys added: each case counts as published in the form
 * the batch leaves it, and every other entry stays.
 * @param {AdoptDeps} deps
 * @param {string} root
 * @param {AdoptPayload} payload
 * @param {TrackerSidecarDoc | null} sidecar
 * @param {readonly { path: string, content: string }[]} writes
 * @returns {{ ok: true, write: { path: string, content: string } } | { ok: false, refusal: AdoptRefusal }}
 */
function compileSidecar(deps, root, payload, sidecar, writes) {
  const found = collectWorkingCaseDigests(deps.fs, root, new Map(writes.map((w) => [w.path, w.content])));
  if (!found.ok) return { ok: false, refusal: owned(found.refusal, "write_failed") };
  const added = [...payload.trackerKeys].map(([id, key]) => {
    // Every linked case is in the Feature or in the batch, so it has a block.
    const { digest } = /** @type {{ digest: string }} */ (found.digests.get(id));
    return [id, { tracker_key: key, former_keys: [], published_digest: digest }];
  });
  const rendered = renderTrackerSidecar({ ...(sidecar ?? { feature: payload.feature }), cases: { ...sidecar?.cases, ...Object.fromEntries(added) } });
  if (!rendered.ok) return { ok: false, refusal: owned(rendered.refusal, "tracker_invalid") };
  return { ok: true, write: { path: `tracker/${payload.feature}.json`, content: rendered.text } };
}

/**
 * Executes `qa.mjs adopt write --input <file>` for a batch of manual cases: Rules, cases and the
 * Tracker sidecar, together or not at all.
 * @param {AdoptDeps} deps
 * @param {V2Context} ctx
 * @param {AdoptPayload} payload
 * @param {WorkingGraph} working
 * @returns {V2Result}
 */
function manualWrite(deps, ctx, payload, working) {
  const checked = checkBatchState(deps, ctx, payload, working);
  if (!checked.ok) return refuse("write", ...checked.refusals);
  const sources = checkSources(deps, ctx, payload, working);
  if (!sources.ok) return refuse("write", ...sources.refusals);
  const compiled = compileQa(deps, ctx, working, payload);
  if (!compiled.ok) return refuse("write", ...compiled.refusals);
  const writes = [...compiled.writes];
  if (payload.trackerKeys.size > 0) {
    const sidecar = compileSidecar(deps, ctx.root, payload, sources.sidecar, writes);
    if (!sidecar.ok) return refuse("write", sidecar.refusal);
    writes.push(sidecar.write);
  }
  // No test file is read or edited, so there is none to put back.
  const done = commitBatch(deps, ctx, { repoTop: ctx.root, sources: new Map(), edits: [], writes, expect: checked.expect });
  if (!done.ok) return refuse("write", done.refusal);
  const { scrub } = createConventionsScrubber(deps, ctx.root);
  return {
    exit: 0,
    json: {
      mode: "adopt",
      action: "write",
      ok: true,
      manual: true,
      feature: payload.feature,
      written: done.written,
      rule_ids: payload.rules.map((r) => r.id).sort(byCodeUnit),
      case_ids: payload.cases.map((c) => c.id).sort(byCodeUnit),
      linked: [...payload.trackerKeys].map(([case_id, key]) => ({ case_id, tracker_key: scrub(key) })),
    },
  };
}

/**
 * Executes `qa.mjs adopt write --input <file>`.
 * @param {AdoptDeps} deps
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runWrite(deps, ctx) {
  const inputOption = ctx.options.input;
  if (typeof inputOption !== "string" || inputOption.trim() === "") {
    throw usageError("`--input <file>` is required and must be a non-empty file path.", { mode: "adopt", action: "write" });
  }
  /** @type {unknown} */
  let raw;
  try {
    raw = JSON.parse(ctx.readInput());
  } catch (error) {
    if (isUsageError(error)) throw error;
    return refuse("write", { code: "invalid_input", hint: "`--input` file must contain valid JSON." });
  }
  // A batch with no `tests` is of manual cases, on any stack or none.
  const manual = isPlainObject(raw) && raw.tests === undefined ? raw : null;
  const assisted = !manual && isAssisted(deps, ctx);
  const normalized = manual ? normalizeManualPayload(ctx.root, manual) : normalizePayload(ctx.root, raw, assisted);
  if (!normalized.ok) return refuse("write", normalized.refusal);
  const { payload } = normalized;

  const working = deps.loadWorkingGraph(ctx.root, deps.fs);
  if ("refusal" in working) return refuse("write", working.refusal);
  const version = requireWriteSchemaVersion(working.project);
  if (!version.ok) return refuse("write", version.refusal);
  if (manual) return manualWrite(deps, ctx, payload, working);
  if (assisted) return assistedWrite(deps, ctx, payload, working);
  const resolved = resolveStack(deps, ctx);
  if (!resolved.ok) return refuse("write", resolved.refusal);
  const { stack } = resolved;

  const checked = checkBatchState(deps, ctx, payload, working);
  if (!checked.ok) return refuse("write", ...checked.refusals);

  const carrier = codeAnnotation(stack.repoTop, stack.config, working, stack.adapter);
  if (stack.adapter.needsDeclaration && carrier.home === null) {
    return refuse("write", { code: "annotation_undeclared", annotation: carrier.name, hint: `No code declares or imports \`@${carrier.name}\`, so a test carrying it would not compile. Declare it first.` });
  }

  const sources = readTestSources(deps, stack);
  const { scrub } = createConventionsScrubber(deps, ctx.root);
  const { refusals, targets } = matchTests(payload, { stack, sources, working, scrub });
  if (refusals.length > 0) return refuse("write", ...refusals);

  const compiled = compileQa(deps, ctx, working, payload);
  if (!compiled.ok) return refuse("write", ...compiled.refusals);
  const keyed = addKeys(stack, sources, targets, carrier, scrub);
  if (!keyed.ok) return refuse("write", ...keyed.refusals);

  const done = commitBatch(deps, ctx, { repoTop: stack.repoTop, sources, edits: keyed.edits, writes: compiled.writes, expect: checked.expect });
  if (!done.ok) return refuse("write", done.refusal);
  return {
    exit: 0,
    json: {
      mode: "adopt",
      action: "write",
      ok: true,
      feature: payload.feature,
      written: done.written,
      edited_tests: keyed.edits.map((e) => e.path),
      rule_ids: payload.rules.map((r) => r.id).sort(byCodeUnit),
      case_ids: payload.cases.map((c) => c.id).sort(byCodeUnit),
      linked: targets.map(({ test }) => ({ key: test.key, case_id: test.case, file: test.file, name: test.name })),
    },
  };
}

/**
 * The `adopt` mode for `qa.mjs` (`brief`, `write`).
 * @param {AdoptDeps} [deps]
 * @returns {V2Mode}
 */
export function adoptMode(deps = ADOPT_DEFAULT_DEPS) {
  return {
    usage: "adopt <brief <feature> [<test-file>...] [--manual] [--target <name>] [--port <n>] [--limit <n>] [--offset <m>] | write --input <file>>",
    actions: {
      brief: {
        usage: "adopt brief <feature> [<test-file>...] [--manual] [--target <name>] [--port <n>] [--limit <n>] [--offset <m>]",
        options: { manual: "flag", target: "value", port: "value", limit: "value", offset: "value" },
        positionals: { min: 1, max: Infinity },
        run: (args, ctx) => runBrief(deps, args, ctx),
      },
      write: {
        usage: "adopt write --input <file>",
        options: { input: "value" },
        positionals: { min: 0, max: 0 },
        run: (_args, ctx) => runWrite(deps, ctx),
      },
    },
  };
}
