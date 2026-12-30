// @ts-check
// Synchronous v2 transactional `.qa/` writer (Wave 3a/3b/4).
// Validates `.qa/`-relative paths (`features/<feature>/{rules,<scenario>}.md`, `project.md`, `project.local.md`, `access.md`,
// `access.local.md`, `auth.example`, `conventions.md`, `audits/<TASK-ID>.md`, `plans/<release-id>.md`,
// `audits/archive/<release-id>/plan.md`, `audits/archive/<release-id>/<TASK-ID>.md`,
// `executions/<run-id>.md`, `bugs/<bg_8>.md`, `tracker/<feature>.json`, `tracker/published/<kind>-<id>.json`), enforces
// archive/execution/published-bug immutability and centralized secret scanning, supports absent-`.qa/` bootstrap when writing `project.md`,
// checks `schema_version` (`9..11` read window; a write needs the version of the field it writes), refuses legacy `features/<feature>.md`, mis-cased `Rules.md` and
// case-colliding feature folders or files, and commits atomically via `changeset.mjs:writeAll`. Zero dependency
// on v1 `qa-write.mjs`.
import { lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import {
  ACCESS_VIA,
  checkAccessCoherence,
  scanTextForSecrets,
  validateAccessDocument,
} from "../access-validate.mjs";
import { findLeftovers, JOURNAL_FILE, leftoverInTheWay, recoverWrite, WRITE_WAIT_MS, writeAll } from "../changeset.mjs";
import { parseConventions, validateConventions } from "../conventions-parse.mjs";
import { parseYaml } from "../dialect.mjs";
import { withTrimmedSecrets } from "../execution-guard.mjs";
import { loadKnownSecrets } from "../header-credential.mjs";
import { normalizeText, splitFile } from "../markdown.mjs";
import { isContained, isSafeRelativePath, resolveRealPath, resolvesInside } from "../paths.mjs";
import { addedCredentialLine, PLACEHOLDER_HINT } from "../secret-scan.mjs";
import { parseAudit } from "./audit-parse.mjs";
import { isArchivedAuditPath, isAuditPath } from "./audit-schema.mjs";
import { parseBug } from "./bug-parse.mjs";
import { isBugPath } from "./bug-schema.mjs";
import { parseExecution } from "./execution-parse.mjs";
import { isExecutionPath } from "./execution-schema.mjs";
import { hasCaseInsensitiveMatch } from "./id-rules.mjs";
import { isImpactVerdictsPath, parseImpactVerdicts, renderImpactVerdicts } from "./impact-verdicts.mjs";
import { parseFile } from "./parse.mjs";
import { parsePlan } from "./plan-parse.mjs";
import { isArchivePath, isArchivedPlanPath, isOpenPlanPath } from "./plan-schema.mjs";
import { LINT_CODES, computeContentHash, featurePathRefusal, inGraph, toPosix } from "./schema.mjs";
import { byCodeUnit } from "./graph.mjs";
import { checkAutomationKeys, checkCaseFields, overlayLocalProject, parseLocalProject, readProject, requireWriteSchemaVersion, validateAutomationFrontmatter, validateExecutionSettings } from "./schema-guard.mjs";
import {
  isPublishedLedgerPath,
  parsePublishedLedger,
  parseTrackerCapabilities,
  publishedLedgerPartsFromPath,
  renderPublishedLedger,
} from "./tracker-publish-schema.mjs";
import {
  isTrackerPath,
  parseTrackerSidecar,
  renderTrackerSidecar,
  trackerFeatureFromPath,
} from "./tracker-schema.mjs";

/** @import { AccessCoherenceNote, AccessValidationResult, ValidatedAccessNote } from "../access-validate.mjs" */
/** @import { ChangesetWrite } from "../changeset.mjs" */
/** @import { KnownSecretInput } from "../credentials.mjs" */
/** @import { KnownSecretsBundle } from "../header-credential.mjs" */
/** @import { Project } from "./schema-guard.mjs" */

export { ACCESS_VIA, checkAccessCoherence, computeContentHash, scanTextForSecrets, validateAccessDocument };

/**
 * @typedef {"graph" | "active_audit" | "active_plan" | "archived_plan" | "archived_audit" | "project" | "project_local" | "access" | "access_local" | "auth_example" | "conventions" | "execution" | "bug" | "tracker" | "tracker_published" | "impact_verdicts"} QaWriteKind
 */
/** @typedef {"graph" | "active_audit" | "active_plan" | "bug"} QaDeleteKind */
/** @typedef {"archive_exists" | "execution_exists"} QaExistsCode */

/**
 * One file write passed to `writeQaV2`.
 * @typedef {{ path: string, content: string, absent?: boolean }} WriteQaEntry
 */

/**
 * One optimistic-concurrency mismatch reported by `verifyExpectHashes` or `writeQaV2`.
 * @typedef {{ path: string, expected: string | null, actual: string | null }} ExpectHashMismatch
 */

/**
 * Result of `verifyExpectHashes`.
 * @typedef {{ ok: true, expected: Map<string, string | null> } | { ok: false, refusal: WriteQaRefusal }} VerifyExpectHashesResult
 */

/**
 * Input options for `writeQaV2`. With `check_only` it refuses what it would refuse before writing,
 * and writes nothing.
 * @typedef {{
 *   root: string,
 *   writes: readonly WriteQaEntry[],
 *   deletes?: readonly string[],
 *   expect_hashes?: Readonly<Record<string, string | null>>,
 *   check_only?: boolean,
 * }} WriteQaInput
 */

/**
 * A refusal returned by `writeQaV2`.
 * @typedef {{ code: string, hint: string, [fact: string]: unknown }} WriteQaRefusal
 */

/**
 * Result returned by `writeQaV2`.
 * @typedef {{ ok: true, written: string[], deleted: string[] } | { ok: false, refusal: WriteQaRefusal }} WriteQaResult
 */

// The folders `writeQaV2` writes in: the only ones searched for an interrupted write's leftovers.
const WRITTEN_DIRS = ["features", "audits", "plans", "executions", "bugs", "tracker"];
const LEFTOVERS_SHOWN = 20;

/**
 * What a command reports about interrupted `.qa/` writes: `recovery` when it repaired one, and
 * `leftover_files` when it found files it can't explain. Both are absent when there is nothing to say.
 * @typedef {{
 *   recovery?: { outcome: "put_back" | "cleaned_up", files: string[], message: string },
 *   leftover_files?: { files: { path: string, missing: boolean }[], total: number, message: string },
 * }} QaRecoveryNotes
 */

/**
 * Repairs an interrupted `.qa/` write before a command reads anything (ADR-0094). With no journal it
 * costs one file check, and with `listLeftovers` a listing of the folders this module writes in.
 * @param {string} root
 * @param {{ listLeftovers?: boolean }} [options]
 * @returns {{ ok: true, notes: QaRecoveryNotes } | { ok: false, refusal: WriteQaRefusal }}
 */
export function recoverQaV2(root, { listLeftovers = true } = {}) {
  const result = recoverWrite(root);
  if (result.status === "busy") {
    return fail(
      "qa_write_in_progress",
      `Another command is writing this \`.qa/\` folder${result.pid === null ? "" : ` (process ${result.pid})`}, and it did not finish within ${WRITE_WAIT_MS / 1000} seconds. Run this command again when it has.`,
      { ...(result.pid !== null && { pid: result.pid }) },
    );
  }
  if (result.status === "edited") {
    return fail(
      "qa_write_interrupted_edited",
      "An earlier `.qa/` write was interrupted, and these files were edited since, so nothing was changed. Move your version of each one somewhere else, run this command again to repair the write, then put your changes back.",
      { path: result.files[0], files: result.files },
    );
  }
  if (result.status === "invalid" || result.status === "failed") {
    const why = result.status === "invalid" ? `Its journal can't be used: ${result.reason}.` : `The repair failed: ${result.reason}.`;
    return fail("qa_write_repair_failed", `An earlier \`.qa/\` write was interrupted. ${why} Fix that and run this command again.`, {
      path: JOURNAL_FILE,
      reason: result.reason,
    });
  }

  /** @type {QaRecoveryNotes} */
  const notes = {};
  if (result.status === "recovered") {
    notes.recovery = {
      outcome: result.outcome,
      files: result.files,
      message: result.outcome === "put_back"
        ? "An earlier command was interrupted while it wrote these files. They are back as they were before it: run that command again."
        : "An earlier command was interrupted just after it wrote these files. They are complete, and its temporary files were removed.",
    };
  }
  const leftovers = listLeftovers ? findLeftovers(root, WRITTEN_DIRS) : [];
  if (leftovers.length > 0) {
    notes.leftover_files = {
      files: leftovers.slice(0, LEFTOVERS_SHOWN),
      total: leftovers.length,
      message: "An older version may have left these files when a write was interrupted. Nothing was changed. A `.qa-init-aside` file is the earlier version of the file it is named after: when that file is missing, rename it back. Delete the others once you have checked them.",
    };
  }
  return { ok: true, notes };
}

/**
 * Synchronously validates and atomically writes/deletes `.qa/`-relative files.
 * @param {WriteQaInput} input
 * @param {{ writeAllImpl?: typeof writeAll }} [deps]
 * @returns {WriteQaResult}
 */
export function writeQaV2({ root, writes, deletes = [], expect_hashes, check_only = false }, deps = {}) {
  if (typeof root !== "string" || root.length === 0 || !Array.isArray(writes) || !Array.isArray(deletes)) {
    return fail("invalid_input", "`writeQaV2` requires `{ root, writes, deletes?, expect_hashes? }`.");
  }
  if (
    expect_hashes !== undefined &&
    (typeof expect_hashes !== "object" || expect_hashes === null || Array.isArray(expect_hashes))
  ) {
    return fail(
      "invalid_input",
      "`expect_hashes` must be a plain object mapping `.qa/`-relative paths to 64-char hex SHA-256 hashes or `null`.",
    );
  }

  for (const entry of writes) {
    if (
      !entry ||
      typeof entry !== "object" ||
      Array.isArray(entry) ||
      typeof entry.path !== "string" ||
      typeof entry.content !== "string" ||
      (entry.absent !== undefined && typeof entry.absent !== "boolean")
    ) {
      return fail("invalid_input", "Each write entry must have string `path` and `content` and optional boolean `absent`.");
    }
  }
  for (const rawPath of deletes) {
    if (typeof rawPath !== "string") {
      return fail("invalid_input", "Each delete entry must be a string path.");
    }
  }

  const rootStat = statNoFollow(root);
  if (rootStat !== null) {
    if (rootStat.isSymbolicLink()) {
      return fail("path_traversal", "Root `.qa/` path cannot be a symbolic link.", { path: root });
    }
    if (!rootStat.isDirectory()) {
      return fail("write_failed", "Root `.qa/` path exists and is not a directory.", { path: root });
    }
  }
  const rootExists = rootStat !== null;

  /** @type {{ ancestor: string, ancestorReal: string, rootReal: string } | null} */
  let pendingRoot = null;
  if (!rootExists) {
    const checkedRoot = checkAbsentRootAncestor(root);
    if ("refusal" in checkedRoot) return { ok: false, refusal: checkedRoot.refusal };
    pendingRoot = checkedRoot;
  }

  /** @type {Set<string>} */
  const seenWrites = new Set();
  /** @type {Set<string>} */
  const seenDeletes = new Set();
  /** @type {Map<string, string>} */
  const seenArchiveReleases = new Map();
  /** @type {Array<{ path: string, content: string, absent?: boolean, absentFromExpectHash?: boolean, kind: QaWriteKind, existsCode: QaExistsCode }>} */
  const normalizedWrites = [];
  /** @type {string[]} */
  const normalizedDeletes = [];

  for (const entry of writes) {
    const checked = validateWritePath(root, entry.path, seenWrites, seenDeletes, seenArchiveReleases, pendingRoot);
    if ("refusal" in checked) return { ok: false, refusal: checked.refusal };
    normalizedWrites.push({
      path: checked.relPath,
      content: entry.content,
      ...(entry.absent !== undefined && { absent: entry.absent }),
      kind: checked.kind,
      existsCode: existsCodeForKind(checked.kind),
    });
  }

  for (const rawPath of deletes) {
    const checked = validateDeletePath(root, rawPath, seenWrites, seenDeletes, pendingRoot);
    if ("refusal" in checked) return { ok: false, refusal: checked.refusal };
    normalizedDeletes.push(checked.relPath);
  }

  const layoutRefusal = checkFeatureLayout(root, rootExists, normalizedWrites, normalizedDeletes);
  if (layoutRefusal !== null) return { ok: false, refusal: layoutRefusal };

  for (const w of normalizedWrites) {
    if (isArchivePath(w.path) && w.absent !== true) {
      return fail("archive_immutable", `Archive path \`${w.path}\` requires \`absent: true\` and cannot overwrite existing files.`, {
        path: w.path,
      });
    }
    if (w.kind === "execution" && w.absent !== true) {
      return fail("execution_immutable", `Execution path \`${w.path}\` requires \`absent: true\` and cannot overwrite existing files.`, {
        path: w.path,
      });
    }
  }

  if (seenArchiveReleases.size > 0 && rootExists) {
    const existingArchiveEntries = listSubdirDirents(root, ["audits", "archive"]).map((entry) => entry.name);
    for (const [lowerRelease, releaseId] of seenArchiveReleases.entries()) {
      if (hasCaseInsensitiveMatch(existingArchiveEntries, releaseId)) {
        const sample = normalizedWrites.find(
          (w) => isArchivePath(w.path) && w.path.split("/")[2].toLowerCase() === lowerRelease,
        );
        return fail("archive_exists", `Archive folder for release \`${releaseId}\` already exists under \`.qa/audits/archive/\`.`, {
          ...(sample !== undefined && { path: sample.path }),
          release_id: releaseId,
        });
      }
    }
  }

  if (rootExists) {
    const executionWrites = normalizedWrites.filter((w) => w.kind === "execution");
    if (executionWrites.length > 0) {
      const existingExecutionEntries = listSubdirDirents(root, ["executions"]).map((entry) => entry.name);
      for (const w of executionWrites) {
        const fileName = w.path.slice("executions/".length);
        if (hasCaseInsensitiveMatch(existingExecutionEntries, fileName)) {
          return fail("execution_exists", `Execution record \`${w.path}\` already exists under \`.qa/executions/\`.`, {
            path: w.path,
          });
        }
      }
    }
    for (const w of normalizedWrites) {
      if (w.kind === "bug" && isPublishedBugOnDisk(root, w.path)) {
        return fail("bug_published_immutable", `Published bug \`${w.path}\` is immutable and cannot be modified.`, {
          path: w.path,
        });
      }
    }
    for (const d of normalizedDeletes) {
      if (isBugPath(d) && isPublishedBugOnDisk(root, d)) {
        return fail("bug_published_immutable", `Published bug \`${d}\` is immutable and cannot be deleted.`, {
          path: d,
        });
      }
    }
  }

  /** @type {Map<string, string | null>} */
  let verifiedExpectHashes = new Map();
  if (expect_hashes !== undefined) {
    const expectCheck = verifyExpectHashes(root, expect_hashes);
    if (!expectCheck.ok) return { ok: false, refusal: expectCheck.refusal };
    verifiedExpectHashes = expectCheck.expected;
  }

  const existingProjectText = rootExists ? readOrNull(join(root, "project.md")) : null;
  if (existingProjectText !== null) {
    const existingRead = readProject(existingProjectText);
    if ("refusal" in existingRead) return { ok: false, refusal: existingRead.refusal };
  }

  const { entries: knownSecrets, headerNames } = safeLoadKnownSecrets(root);
  const addedSecret = addedGraphCredential(root, normalizedWrites, normalizedDeletes, knownSecrets, headerNames);
  if (addedSecret !== null) return { ok: false, refusal: addedSecret };
  const stagedProjectWrite = normalizedWrites.find((w) => w.kind === "project") ?? null;

  /** @type {Project} */
  let effectiveProject;
  if (stagedProjectWrite !== null) {
    const validatedProject = validateProjectWrite(stagedProjectWrite.path, stagedProjectWrite.content, knownSecrets);
    if ("refusal" in validatedProject) return { ok: false, refusal: validatedProject.refusal };
    effectiveProject = validatedProject.project;
  } else {
    const read = readProject(existingProjectText);
    if ("refusal" in read) return { ok: false, refusal: read.refusal };
    effectiveProject = read.project;
  }

  const stagedAccessWrite = normalizedWrites.find((w) => w.kind === "access") ?? null;
  const stagedAccessLocalWrite = normalizedWrites.find((w) => w.kind === "access_local") ?? null;
  if (stagedAccessWrite !== null || stagedAccessLocalWrite !== null) {
    const accessRefusal = validateStagedAccessWrites(
      root,
      rootExists,
      stagedAccessWrite,
      stagedAccessLocalWrite,
      knownSecrets,
    );
    if (accessRefusal !== null) return { ok: false, refusal: accessRefusal };
  }

  for (const w of normalizedWrites) {
    if (w.kind === "project" || w.kind === "access" || w.kind === "access_local") continue;
    const contentRefusal = validateWriteContent(w.path, w.content, w.kind, effectiveProject, knownSecrets);
    if (contentRefusal !== null) return { ok: false, refusal: contentRefusal };
    if (w.kind === "tracker") {
      const parsedTracker = parseTrackerSidecar(w.content);
      if (parsedTracker.ok) {
        const renderedTracker = renderTrackerSidecar(parsedTracker.doc);
        if (renderedTracker.ok) w.content = renderedTracker.text;
      }
    } else if (w.kind === "tracker_published") {
      const parsedLedger = parsePublishedLedger(w.content);
      if (parsedLedger.ok) {
        const renderedLedger = renderPublishedLedger(parsedLedger.doc);
        if (renderedLedger.ok) w.content = renderedLedger.text;
      }
    } else if (w.kind === "impact_verdicts") {
      const parsedVerdicts = parseImpactVerdicts(w.content);
      if (parsedVerdicts.ok) {
        const renderedVerdicts = renderImpactVerdicts(parsedVerdicts.doc);
        if (renderedVerdicts.ok) w.content = renderedVerdicts.text;
      }
    }
  }

  for (const w of normalizedWrites) {
    if (w.absent !== true && statNoFollow(join(root, w.path))?.isDirectory()) {
      return fail("write_failed", `Path \`${w.path}\` exists and is not a regular file.`, { path: w.path });
    }
  }

  if (check_only) {
    const blocked = leftoverInTheWay(root, [...normalizedWrites.map((w) => w.path), ...normalizedDeletes]);
    if (blocked === null) return { ok: true, written: [], deleted: [] };
    const reason = `${blocked.leftover} is in the way`;
    return fail("write_failed", `nothing was written: ${reason}`, { reason, path: blocked.path });
  }

  if (!rootExists) {
    try {
      mkdirSync(root, { recursive: true });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return fail("write_failed", `Could not create \`.qa/\` directory: ${message}`, { path: root, reason: message });
    }
    for (const w of normalizedWrites) {
      const postCheck = checkSafetyAndConfinement(root, w.path, null);
      if ("refusal" in postCheck) return { ok: false, refusal: postCheck.refusal };
    }
    for (const d of normalizedDeletes) {
      const postCheck = checkSafetyAndConfinement(root, d, null);
      if ("refusal" in postCheck) return { ok: false, refusal: postCheck.refusal };
    }
  }

  /** @type {Map<string, string | null>} */
  const lowerExpect = new Map([...verifiedExpectHashes.entries()].map(([p, h]) => [p.toLowerCase(), h]));
  /** @type {Map<string, string | null>} */
  const writeAllExpectHashes = new Map();
  for (const w of normalizedWrites) {
    const lower = w.path.toLowerCase();
    if (!lowerExpect.has(lower)) continue;
    const expectedHash = lowerExpect.get(lower) ?? null;
    writeAllExpectHashes.set(w.path, expectedHash);
    if (expectedHash === null && w.absent !== true) {
      w.absent = true;
      w.absentFromExpectHash = true;
    }
  }
  for (const d of normalizedDeletes) {
    const lower = d.toLowerCase();
    if (!lowerExpect.has(lower)) continue;
    writeAllExpectHashes.set(d, lowerExpect.get(lower) ?? null);
  }

  /** @type {ChangesetWrite[]} */
  const mappedWrites = normalizedWrites.map((w) => ({
    path: w.path,
    text: w.content,
    ...(w.absent !== undefined && { absent: w.absent }),
  }));
  const writeAllImpl = deps.writeAllImpl ?? writeAll;
  const commit = writeAllImpl(root, {
    writes: mappedWrites,
    deletes: normalizedDeletes,
    ...(writeAllExpectHashes.size > 0 && { expectHashes: writeAllExpectHashes }),
  });
  if (commit.error) {
    if (commit.code === "ESYMLINK") {
      return fail("path_traversal", commit.error, {
        reason: commit.reason ?? commit.error,
        ...(commit.path !== undefined && { path: commit.path }),
      });
    }
    if (commit.code === "ENOTFILE") {
      return fail("write_failed", commit.error, {
        reason: commit.reason ?? commit.error,
        ...(commit.path !== undefined && { path: commit.path }),
      });
    }
    if (commit.code === "ECONCURRENT") {
      const relPath = commit.path ?? "";
      const expected = commit.expected ?? null;
      const actual = commit.actual ?? null;
      return fail(
        "concurrent_modification",
        `On-disk \`.qa/\` file(s) changed since they were read (${relPath}); re-read current state and retry.`,
        {
          path: relPath,
          expected,
          actual,
          mismatches: [{ path: relPath, expected, actual }],
        },
      );
    }
    if (commit.code === "EEXIST") {
      const matched = normalizedWrites.find((w) => w.path === commit.path);
      if (matched?.absentFromExpectHash) {
        const abs = join(root, ...matched.path.split("/"));
        const st = statNoFollow(abs);
        if (st?.isSymbolicLink()) {
          return fail("path_traversal", `Path \`${matched.path}\` traverses a symbolic link.`, { path: matched.path });
        }
        if (st !== null && !st.isFile()) {
          return fail("write_failed", `Path \`${matched.path}\` exists and is not a regular file.`, { path: matched.path });
        }
        const actual = st !== null ? computeContentHash(readFileSync(abs)) : null;
        return fail(
          "concurrent_modification",
          `On-disk \`.qa/\` file(s) changed since they were read (${matched.path}); re-read current state and retry.`,
          {
            path: matched.path,
            expected: null,
            actual,
            mismatches: [{ path: matched.path, expected: null, actual }],
          },
        );
      }
      const existsCode = matched?.existsCode ?? existsCodeForPath(commit.path);
      return fail(existsCode, commit.error, {
        reason: commit.reason ?? commit.error,
        ...(commit.path !== undefined && { path: commit.path }),
      });
    }
    return fail("write_failed", commit.error, {
      reason: commit.reason ?? commit.error,
      ...(commit.path !== undefined && { path: commit.path }),
    });
  }

  return {
    ok: true,
    written: mappedWrites.map((w) => w.path),
    deleted: normalizedDeletes,
  };
}

/**
 * Validates `expect_hashes` keys and values (canonical `.qa/`-relative POSIX paths, no `.qa/` or `./`
 * prefixes, no backslashes or empty/`.`/`..` segments, allowlist & feature-layout enforcement,
 * symlink/non-file guards, case-insensitive uniqueness) and verifies each expected raw-byte SHA-256
 * hash (or `null` for absent files) against on-disk state under `root`.
 * @param {string} root
 * @param {Readonly<Record<string, string | null>> | undefined} expectHashes
 * @returns {VerifyExpectHashesResult}
 */
export function verifyExpectHashes(root, expectHashes) {
  if (typeof root !== "string" || root.length === 0) {
    return { ok: false, refusal: makeRefusal("invalid_input", "`verifyExpectHashes` requires a non-empty `root` path.") };
  }
  if (expectHashes === undefined) {
    return { ok: true, expected: new Map() };
  }
  if (typeof expectHashes !== "object" || expectHashes === null || Array.isArray(expectHashes)) {
    return {
      ok: false,
      refusal: makeRefusal(
        "invalid_input",
        "`expect_hashes` must be a plain object mapping `.qa/`-relative paths to 64-char hex SHA-256 hashes or `null`.",
      ),
    };
  }

  const rootStat = statNoFollow(root);
  if (rootStat !== null) {
    if (rootStat.isSymbolicLink()) {
      return { ok: false, refusal: makeRefusal("path_traversal", "Root `.qa/` path cannot be a symbolic link.", { path: root }) };
    }
    if (!rootStat.isDirectory()) {
      return { ok: false, refusal: makeRefusal("write_failed", "Root `.qa/` path exists and is not a directory.", { path: root }) };
    }
  }
  const rootExists = rootStat !== null;

  /** @type {{ ancestor: string, ancestorReal: string, rootReal: string } | null} */
  let pendingRoot = null;
  if (!rootExists) {
    const checkedRoot = checkAbsentRootAncestor(root);
    if ("refusal" in checkedRoot) return { ok: false, refusal: checkedRoot.refusal };
    pendingRoot = checkedRoot;
  }

  const entries = Object.entries(expectHashes).sort(([a], [b]) => byCodeUnit(a, b));
  /** @type {Set<string>} */
  const seenKeys = new Set();
  /** @type {Map<string, string | null>} */
  const expectedMap = new Map();

  for (const [rawKey, expectedValue] of entries) {
    if (!isSafeRelativePath(rawKey)) {
      return { ok: false, refusal: makeRefusal("path_traversal", `Unsafe path \`${rawKey}\` in \`expect_hashes\`.`, { path: rawKey }) };
    }
    if (rawKey.includes("\\")) {
      return {
        ok: false,
        refusal: makeRefusal("invalid_input", `Path \`${rawKey}\` in \`expect_hashes\` must use POSIX \`/\` separators.`, {
          path: rawKey,
        }),
      };
    }
    if (
      rawKey === ".qa" ||
      rawKey.startsWith(".qa/") ||
      rawKey === "." ||
      rawKey.startsWith("./") ||
      rawKey.split("/").some((seg) => seg === "" || seg === "." || seg === "..")
    ) {
      return {
        ok: false,
        refusal: makeRefusal(
          "invalid_input",
          `Path \`${rawKey}\` in \`expect_hashes\` must be a canonical \`.qa/\`-relative path without \`.qa/\`, \`./\`, or empty/\`.\`/\`..\` segments.`,
          { path: rawKey },
        ),
      };
    }

    const safe = checkSafetyAndConfinement(root, rawKey, pendingRoot);
    if ("refusal" in safe) return { ok: false, refusal: safe.refusal };
    const relPath = safe.relPath;

    if (classifyWritePath(relPath) === null) {
      return {
        ok: false,
        refusal: makeRefusal("path_not_allowed", `Path \`${relPath}\` is not allowed in \`expect_hashes\`.`, { path: relPath }),
      };
    }

    const layout = featurePathRefusal(relPath);
    if (layout !== null) {
      return { ok: false, refusal: layout };
    }

    const lower = relPath.toLowerCase();
    if (seenKeys.has(lower)) {
      return {
        ok: false,
        refusal: makeRefusal("duplicate_path", `Duplicate path \`${relPath}\` in \`expect_hashes\`.`, { path: relPath }),
      };
    }
    seenKeys.add(lower);

    if (expectedValue !== null && (typeof expectedValue !== "string" || !/^[0-9a-f]{64}$/.test(expectedValue))) {
      return {
        ok: false,
        refusal: makeRefusal(
          "invalid_input",
          `Expected hash for \`${relPath}\` must be a 64-character lowercase hex SHA-256 string or \`null\`.`,
          { path: relPath },
        ),
      };
    }
    expectedMap.set(relPath, expectedValue);
  }

  /** @type {ExpectHashMismatch[]} */
  const mismatches = [];
  for (const [relPath, expected] of expectedMap.entries()) {
    if (!rootExists) {
      if (expected !== null) {
        mismatches.push({ path: relPath, expected, actual: null });
      }
      continue;
    }
    const abs = join(root, ...relPath.split("/"));
    const st = statNoFollow(abs);
    if (st === null) {
      if (expected !== null) {
        mismatches.push({ path: relPath, expected, actual: null });
      }
      continue;
    }
    if (st.isSymbolicLink()) {
      return {
        ok: false,
        refusal: makeRefusal("path_traversal", `Path \`${relPath}\` traverses a symbolic link.`, { path: relPath }),
      };
    }
    if (!st.isFile()) {
      return {
        ok: false,
        refusal: makeRefusal("write_failed", `Path \`${relPath}\` exists and is not a regular file.`, { path: relPath }),
      };
    }
    const actual = computeContentHash(readFileSync(abs));
    if (actual !== expected) {
      mismatches.push({ path: relPath, expected, actual });
    }
  }

  if (mismatches.length > 0) {
    mismatches.sort((a, b) => byCodeUnit(a.path, b.path));
    return {
      ok: false,
      refusal: makeRefusal(
        "concurrent_modification",
        `On-disk \`.qa/\` file(s) changed since they were read (${mismatches.map((m) => m.path).join(", ")}); re-read current state and retry.`,
        {
          path: mismatches[0].path,
          expected: mismatches[0].expected,
          actual: mismatches[0].actual,
          mismatches,
        },
      ),
    };
  }

  return { ok: true, expected: expectedMap };
}

/**
 * Validates ancestor symlink confinement via `resolveRealPath` when `root` does not yet exist.
 * @param {string} root
 * @returns {{ ancestor: string, ancestorReal: string, rootReal: string } | { refusal: WriteQaRefusal }}
 */
function checkAbsentRootAncestor(root) {
  const absRoot = resolve(root);
  const resolvedRoot = resolveRealPath(absRoot, ".");
  if ("error" in resolvedRoot) {
    return {
      refusal: makeRefusal("path_traversal", `Path \`${root}\` traverses a symlink or cannot be resolved.`, {
        path: root,
        reason: resolvedRoot.error,
      }),
    };
  }
  let ancestor = absRoot;
  while (statNoFollow(ancestor) === null) {
    const parent = dirname(ancestor);
    if (parent === ancestor) {
      return {
        refusal: makeRefusal("path_traversal", `No existing ancestor found for \`${root}\`.`, { path: root }),
      };
    }
    ancestor = parent;
  }
  const ancestorStat = statNoFollow(ancestor);
  if (ancestorStat?.isSymbolicLink()) {
    return {
      refusal: makeRefusal("path_traversal", `Ancestor \`${ancestor}\` of \`.qa/\` cannot be a symbolic link.`, {
        path: root,
      }),
    };
  }
  if (!ancestorStat?.isDirectory()) {
    return {
      refusal: makeRefusal("write_failed", `Ancestor \`${ancestor}\` of \`.qa/\` is not a directory.`, {
        path: root,
      }),
    };
  }
  const ancestorResolved = resolveRealPath(ancestor, ".");
  if ("error" in ancestorResolved || !isContained(ancestorResolved.real, resolvedRoot.real)) {
    return {
      refusal: makeRefusal("path_traversal", `Path \`${root}\` escapes its nearest existing ancestor.`, {
        path: root,
      }),
    };
  }
  return { ancestor, ancestorReal: ancestorResolved.real, rootReal: resolvedRoot.real };
}

/**
 * Validates one write path against traversal, allowlist, case-insensitive duplicates, and
 * intra-batch archive release-ID casing consistency.
 * @param {string} root
 * @param {string} rawPath
 * @param {Set<string>} seenWrites
 * @param {Set<string>} seenDeletes
 * @param {Map<string, string>} seenArchiveReleases
 * @param {{ ancestor: string, ancestorReal: string, rootReal: string } | null} pendingRoot
 * @returns {{ relPath: string, kind: QaWriteKind } | { refusal: WriteQaRefusal }}
 */
function validateWritePath(root, rawPath, seenWrites, seenDeletes, seenArchiveReleases, pendingRoot) {
  const safe = checkSafetyAndConfinement(root, rawPath, pendingRoot);
  if ("refusal" in safe) return safe;
  const relPath = safe.relPath;

  const kind = classifyWritePath(relPath);
  if (kind === null) {
    return {
      refusal: makeRefusal(
        "path_not_allowed",
        `Path \`${relPath}\` is not allowed; only \`.qa/\`-relative \`project.md\`, \`project.local.md\`, \`access.md\`, \`access.local.md\`, \`auth.example\`, \`conventions.md\`, \`features/\`, \`audits/<TASK-ID>.md\`, \`plans/<release-id>.md\`, \`audits/archive/<release-id>/{plan,<TASK-ID>}.md\`, \`executions/<run-id>.md\`, \`bugs/<bg_8>.md\`, \`tracker/<feature>.json\`, and \`tracker/published/<kind>-<id>.json\` paths are permitted.`,
        { path: relPath },
      ),
    };
  }

  const lowerPath = relPath.toLowerCase();
  if (seenWrites.has(lowerPath) || seenDeletes.has(lowerPath)) {
    return { refusal: makeRefusal("duplicate_path", `Duplicate path \`${relPath}\` in changeset.`, { path: relPath }) };
  }
  seenWrites.add(lowerPath);

  if (kind === "archived_plan" || kind === "archived_audit") {
    const releaseId = relPath.split("/")[2];
    const lowerRelease = releaseId.toLowerCase();
    const prev = seenArchiveReleases.get(lowerRelease);
    if (prev !== undefined && prev !== releaseId) {
      return {
        refusal: makeRefusal(
          "invalid_input",
          `Mixed casing for archive release folder \`${releaseId}\` vs \`${prev}\` in one batch.`,
          { path: relPath, release_id: releaseId, previous: prev },
        ),
      };
    }
    seenArchiveReleases.set(lowerRelease, releaseId);
  }

  return { relPath, kind };
}

/**
 * Validates one delete path against traversal, archive immutability, allowlist, and
 * case-insensitive duplicates.
 * @param {string} root
 * @param {string} rawPath
 * @param {Set<string>} seenWrites
 * @param {Set<string>} seenDeletes
 * @param {{ ancestor: string, ancestorReal: string, rootReal: string } | null} pendingRoot
 * @returns {{ relPath: string } | { refusal: WriteQaRefusal }}
 */
function validateDeletePath(root, rawPath, seenWrites, seenDeletes, pendingRoot) {
  const safe = checkSafetyAndConfinement(root, rawPath, pendingRoot);
  if ("refusal" in safe) return safe;
  const relPath = safe.relPath;

  if (isArchivePath(relPath)) {
    return {
      refusal: makeRefusal("archive_immutable", `Cannot delete immutable archive path \`${relPath}\`.`, {
        path: relPath,
      }),
    };
  }

  if (classifyDeletePath(relPath) === null) {
    return {
      refusal: makeRefusal(
        "path_not_allowed",
        `Delete path \`${relPath}\` is not allowed; only \`.qa/\`-relative \`features/\`, \`audits/<TASK-ID>.md\`, \`plans/<release-id>.md\`, and \`bugs/<bg_8>.md\` paths may be deleted.`,
        { path: relPath },
      ),
    };
  }

  const lowerPath = relPath.toLowerCase();
  if (seenWrites.has(lowerPath) || seenDeletes.has(lowerPath)) {
    return { refusal: makeRefusal("duplicate_path", `Duplicate path \`${relPath}\` in changeset.`, { path: relPath }) };
  }
  seenDeletes.add(lowerPath);

  return { relPath };
}

/**
 * Checks relative-path syntax, `.qa/` confinement, and symlink segments (or nearest-ancestor
 * confinement before `.qa/` is materialized).
 * @param {string} root
 * @param {string} rawPath
 * @param {{ ancestor: string, ancestorReal: string, rootReal: string } | null} pendingRoot
 * @returns {{ relPath: string } | { refusal: WriteQaRefusal }}
 */
function checkSafetyAndConfinement(root, rawPath, pendingRoot) {
  if (!isSafeRelativePath(rawPath)) {
    return { refusal: makeRefusal("path_traversal", `Unsafe path \`${rawPath}\`.`, { path: rawPath }) };
  }
  const relPath = toPosix(rawPath);
  if (pendingRoot !== null) {
    const relFromAncestor = relative(pendingRoot.ancestor, resolve(root, relPath));
    const resolvedTarget = resolveRealPath(pendingRoot.ancestor, relFromAncestor);
    if ("error" in resolvedTarget || !isContained(pendingRoot.rootReal, resolvedTarget.real)) {
      return {
        refusal: makeRefusal("path_traversal", `Path \`${relPath}\` traverses a symlink or escapes \`.qa/\`.`, { path: relPath }),
      };
    }
    return { relPath };
  }
  if (!resolvesInside(root, relPath) || hasSymlinkSegment(root, relPath)) {
    return {
      refusal: makeRefusal("path_traversal", `Path \`${relPath}\` traverses a symlink or escapes \`.qa/\`.`, { path: relPath }),
    };
  }
  return { relPath };
}

/**
 * Whether `relPath` targets `.qa/features/`: a graph file, or a legacy or mis-cased path that
 * `checkFeatureLayout` refuses. A leading `./` is never a `.qa/`-relative path.
 * @param {string} relPath
 * @returns {boolean}
 */
function isFeatureWritePath(relPath) {
  return !relPath.startsWith("./") && (inGraph(relPath) || featurePathRefusal(relPath) !== null);
}

/**
 * @param {string} relPath
 * @returns {QaWriteKind | null}
 */
function classifyWritePath(relPath) {
  if (relPath === "project.md") return "project";
  if (relPath === "project.local.md") return "project_local";
  if (relPath === "access.md") return "access";
  if (relPath === "access.local.md") return "access_local";
  if (relPath === "auth.example") return "auth_example";
  if (relPath === "conventions.md") return "conventions";
  if (isFeatureWritePath(relPath)) return "graph";
  if (isAuditPath(relPath)) return "active_audit";
  if (isOpenPlanPath(relPath)) return "active_plan";
  if (isArchivedPlanPath(relPath)) return "archived_plan";
  if (isArchivedAuditPath(relPath)) return "archived_audit";
  if (isExecutionPath(relPath)) return "execution";
  if (isBugPath(relPath)) return "bug";
  if (isTrackerPath(relPath)) return "tracker";
  if (isPublishedLedgerPath(relPath)) return "tracker_published";
  if (isImpactVerdictsPath(relPath)) return "impact_verdicts";
  return null;
}

/**
 * @param {string} relPath
 * @returns {QaDeleteKind | null}
 */
function classifyDeletePath(relPath) {
  if (isFeatureWritePath(relPath)) return "graph";
  if (isAuditPath(relPath)) return "active_audit";
  if (isOpenPlanPath(relPath)) return "active_plan";
  if (isBugPath(relPath)) return "bug";
  return null;
}

/**
 * Maps a `QaWriteKind` to the refusal code emitted when `absent: true` collides on disk.
 * @param {QaWriteKind} kind
 * @returns {QaExistsCode}
 */
function existsCodeForKind(kind) {
  return kind === "execution" ? "execution_exists" : "archive_exists";
}

/**
 * Fallback `EEXIST` mapping by path when `writeAll` reports an existing target.
 * @param {string | undefined} relPath
 * @returns {QaExistsCode}
 */
function existsCodeForPath(relPath) {
  return typeof relPath === "string" && relPath.startsWith("executions/")
    ? "execution_exists"
    : "archive_exists";
}

/**
 * Safely loads known secrets from `.qa/auth` and Access notes (`verifyIgnored: false`).
 * Returns empty lists if `.qa/` is absent or unreadable.
 * @param {string} root
 * @returns {KnownSecretsBundle}
 */
function safeLoadKnownSecrets(root) {
  try {
    return loadKnownSecrets(root, undefined, { verifyIgnored: false });
  } catch {
    return { entries: [], headerNames: [] };
  }
}

/**
 * Refuses a changeset that adds a credential to a Rule or Test Case file. Every form of a write (a whole
 * file, a block patch, a bind) comes through here as the files it makes, and only the lines it adds
 * count, so a file that already held a credential can still be edited, or moved within one changeset.
 * @param {string} root
 * @param {ReadonlyArray<{ path: string, content: string, kind: QaWriteKind }>} writes
 * @param {readonly string[]} deletes
 * @param {readonly KnownSecretInput[]} knownSecrets
 * @param {readonly string[]} headerNames
 * @returns {WriteQaRefusal | null}
 */
function addedGraphCredential(root, writes, deletes, knownSecrets, headerNames) {
  const staged = writes.filter((w) => w.kind === "graph");
  if (staged.length === 0) return null;
  const before = (/** @type {string} */ path) => readOrNull(join(root, ...path.split("/")));
  const hit = addedCredentialLine(
    [
      ...staged.map((w) => ({ path: w.path, before: before(w.path), after: w.content })),
      ...deletes.filter((path) => classifyDeletePath(path) === "graph").map((path) => ({ path, before: before(path), after: null })),
    ],
    withTrimmedSecrets(knownSecrets),
    headerNames,
  );
  if (hit === null) return null;
  return makeRefusal("secret_detected", `Line ${hit.line} of \`${hit.path}\` adds a credential. ${PLACEHOLDER_HINT}`, {
    path: hit.path,
    line: hit.line,
    detector: hit.detector,
  });
}

/**
 * Validates staged `.qa/project.md` content for schema_version 9..11, targets, execution settings, and secrets. Feature
 * files live at `.qa/features/<feature>/rules.md` and `.qa/features/<feature>/<scenario>.md`.
 * @param {string} relPath
 * @param {string} content
 * @param {readonly KnownSecretInput[]} knownSecrets
 * @returns {{ project: Project } | { refusal: WriteQaRefusal }}
 */
function validateProjectWrite(relPath, content, knownSecrets) {
  const textSecret = scanTextForSecrets(relPath, content, knownSecrets);
  if (textSecret !== null) return { refusal: textSecret };

  const read = readProject(content);
  if ("refusal" in read) {
    return { refusal: { ...read.refusal, path: relPath } };
  }

  const normalized = normalizeText(content);
  const doc = splitFile(normalized);
  const fm = doc.frontmatter ? parseYaml(doc.frontmatter.text, doc.frontmatter.firstLine) : null;
  if (fm !== null) {
    const yamlSecret = scanTextForSecrets(relPath, "", knownSecrets, fm.data);
    if (yamlSecret !== null) return { refusal: yamlSecret };
    if (fm.data.tracker !== undefined) {
      const capRes = parseTrackerCapabilities(fm.data.tracker);
      if (!capRes.ok) {
        return { refusal: { ...capRes.refusal, path: relPath } };
      }
    }
    const automationRefusal = validateAutomationFrontmatter(fm.data);
    if (automationRefusal !== null) {
      return { refusal: { ...automationRefusal, path: relPath } };
    }
  }

  if (read.project.invalidTargets.length > 0) {
    return {
      refusal: makeRefusal(
        "schema_malformed",
        `File \`${relPath}\` has invalid \`targets\`: ${read.project.invalidTargets.map((t) => `${t.key} (${t.reason})`).join("; ")}.`,
        { path: relPath, invalid_targets: read.project.invalidTargets },
      ),
    };
  }

  if (read.project.invalidSourceRepos.length > 0) {
    const first = read.project.invalidSourceRepos[0];
    return {
      refusal: makeRefusal(
        first.code,
        first.reason,
        {
          path: relPath,
          key: first.key,
          invalid_source_repos: read.project.invalidSourceRepos,
        },
      ),
    };
  }

  if (fm !== null) {
    const executionRefusal = validateExecutionSettings(fm.data);
    if (executionRefusal !== null) {
      return { refusal: { ...executionRefusal, path: relPath } };
    }
  }

  return { project: read.project };
}

/**
 * Validates staged `.qa/project.local.md` content for secrets, allowed keys, valid Target URLs and
 * ports, and shared Target / source_repos membership against `sharedProject`.
 * @param {string} relPath
 * @param {string} content
 * @param {Project} sharedProject
 * @param {readonly KnownSecretInput[]} knownSecrets
 * @returns {WriteQaRefusal | null}
 */
function validateProjectLocalWrite(relPath, content, sharedProject, knownSecrets) {
  const textSecret = scanTextForSecrets(relPath, content, knownSecrets);
  if (textSecret !== null) return textSecret;

  const parsed = parseLocalProject(content);
  if ("refusal" in parsed) {
    return { ...parsed.refusal, path: relPath };
  }

  const normalized = normalizeText(content);
  const doc = splitFile(normalized);
  if (doc.frontmatter) {
    const fm = parseYaml(doc.frontmatter.text, doc.frontmatter.firstLine);
    const yamlSecret = scanTextForSecrets(relPath, "", knownSecrets, fm.data);
    if (yamlSecret !== null) return yamlSecret;
  }

  const merged = overlayLocalProject(sharedProject, parsed);
  if ("refusal" in merged) {
    return { ...merged.refusal, path: relPath };
  }
  return null;
}

/**
 * Validates staged `.qa/access.md` and/or `.qa/access.local.md` writes, enforcing combined
 * cross-note coherence when `access.local.md` is staged (against staged or on-disk `access.md`).
 * @param {string} root
 * @param {boolean} rootExists
 * @param {{ path: string, content: string } | null} stagedAccessWrite
 * @param {{ path: string, content: string } | null} stagedAccessLocalWrite
 * @param {readonly KnownSecretInput[]} knownSecrets
 * @returns {WriteQaRefusal | null}
 */
function validateStagedAccessWrites(root, rootExists, stagedAccessWrite, stagedAccessLocalWrite, knownSecrets) {
  /** @type {ValidatedAccessNote[]} */
  let sharedNotes = [];
  if (stagedAccessWrite !== null) {
    const sharedVal = validateAccessDocument(stagedAccessWrite.path, stagedAccessWrite.content, knownSecrets);
    if (!sharedVal.ok) return sharedVal.refusal;
    sharedNotes = sharedVal.notes;
  }

  if (stagedAccessLocalWrite === null) return null;

  if (stagedAccessWrite === null) {
    const existingAccessText = rootExists ? readOrNull(join(root, "access.md")) : null;
    if (existingAccessText === null && rootExists && readOrNull(join(root, "train", "access.md")) !== null) {
      return makeRefusal(
        "access_local_requires_access_md",
        "Cannot combine `.qa/access.local.md` with legacy `.qa/train/access.md`; migrate `.qa/train/access.md` to `.qa/access.md` first.",
        { path: stagedAccessLocalWrite.path },
      );
    }
    if (existingAccessText !== null) {
      const existingVal = validateAccessDocument("access.md", existingAccessText, knownSecrets);
      if (!existingVal.ok) return existingVal.refusal;
      sharedNotes = existingVal.notes;
    }
  }

  const localVal = validateAccessDocument(stagedAccessLocalWrite.path, stagedAccessLocalWrite.content, knownSecrets);
  if (!localVal.ok) return localVal.refusal;

  const localKeySet = new Set(localVal.notes.map((n) => n.key));
  /** @type {AccessCoherenceNote[]} */
  const combinedCoherence = [
    ...sharedNotes
      .filter((n) => !localKeySet.has(n.key))
      .map((n) => ({ key: n.key, rel: "access.md", line: n.line, data: n.data })),
    ...localVal.notes.map((n) => ({ key: n.key, rel: "access.local.md", line: n.line, data: n.data })),
  ];
  const coherence = checkAccessCoherence(combinedCoherence);
  if (coherence !== null) {
    return coherence.code === "access_invalid" ? { ...coherence, code: "access_local_invalid" } : coherence;
  }
  return null;
}

/**
 * Validates one write's content according to its `QaWriteKind`.
 * @param {string} relPath
 * @param {string} content
 * @param {QaWriteKind} kind
 * @param {Project} project
 * @param {readonly KnownSecretInput[]} knownSecrets
 * @returns {WriteQaRefusal | null}
 */
function validateWriteContent(relPath, content, kind, project, knownSecrets) {
  if (kind === "project_local") {
    return validateProjectLocalWrite(relPath, content, project, knownSecrets);
  }

  if (kind === "auth_example") {
    if (content.includes("\0")) {
      return makeRefusal("invalid_input", `Template \`${relPath}\` must be valid UTF-8 text without NUL bytes.`, { path: relPath });
    }
    return scanTextForSecrets(relPath, content, knownSecrets);
  }

  if (kind === "conventions") {
    const textSecret = scanTextForSecrets(relPath, content, knownSecrets);
    if (textSecret !== null) return textSecret;
    const parsed = parseConventions(content);
    const validated = validateConventions(parsed, { knownSecrets });
    if (validated.secrets.length > 0 || validated.errors.length > 0) {
      const firstErr = validated.errors[0];
      return makeRefusal(
        "secret_detected",
        firstErr?.message ?? `Conventions file \`${relPath}\` contains a credential.`,
        {
          path: relPath,
          ...(firstErr?.line !== undefined && { line: firstErr.line }),
          detector: validated.secrets[0]?.detector ?? "validateConventions",
        },
      );
    }
    return null;
  }

  if (kind === "execution") {
    const textSecret = scanTextForSecrets(relPath, content, knownSecrets);
    if (textSecret !== null) return textSecret;
    const normalized = normalizeText(content);
    const doc = splitFile(normalized);
    if (doc.frontmatter) {
      const fm = parseYaml(doc.frontmatter.text, doc.frontmatter.firstLine);
      const fmSecret = scanTextForSecrets(relPath, "", knownSecrets, fm.data);
      if (fmSecret !== null) return fmSecret;
    }
    const parsed = parseExecution(normalized);
    if (!parsed.ok) {
      return { ...parsed.refusal, path: relPath };
    }
    if (
      [...parsed.doc.automations, ...parsed.doc.cases].some((entry) => entry.rows !== undefined)
      || parsed.doc.automations.some((entry) => entry.rows_not_reported)
    ) {
      const verCheck = requireWriteSchemaVersion(project, "row_results");
      if (!verCheck.ok) {
        return { ...verCheck.refusal, path: relPath };
      }
    }
    const expectedRunId = relPath.slice("executions/".length, -".md".length);
    if (parsed.doc.run_id !== expectedRunId) {
      return makeRefusal(
        "execution_invalid_frontmatter",
        `Execution \`run_id\` (\`${parsed.doc.run_id}\`) must match filename \`${expectedRunId}\`.`,
        {
          path: relPath,
          field: "run_id",
          expected: expectedRunId,
          actual: parsed.doc.run_id,
        },
      );
    }
    return null;
  }

  if (kind === "bug") {
    const textSecret = scanTextForSecrets(relPath, content, knownSecrets);
    if (textSecret !== null) return textSecret;
    const normalized = normalizeText(content);
    const doc = splitFile(normalized);
    if (doc.frontmatter) {
      const fm = parseYaml(doc.frontmatter.text, doc.frontmatter.firstLine);
      const fmSecret = scanTextForSecrets(relPath, "", knownSecrets, fm.data);
      if (fmSecret !== null) return fmSecret;
    }
    const parsed = parseBug(normalized);
    if (!parsed.ok) {
      return { ...parsed.refusal, path: relPath };
    }
    const expectedBugId = relPath.slice("bugs/".length, -".md".length);
    if (parsed.doc.id !== expectedBugId) {
      return makeRefusal(
        "bug_invalid_payload",
        `Bug \`id\` (\`${parsed.doc.id}\`) must match filename \`${expectedBugId}\`.`,
        {
          path: relPath,
          field: "id",
          expected: expectedBugId,
          actual: parsed.doc.id,
        },
      );
    }
    return null;
  }

  if (kind === "tracker") {
    const textSecret = scanTextForSecrets(relPath, content, knownSecrets);
    if (textSecret !== null) return textSecret;
    const parsed = parseTrackerSidecar(content);
    if (!parsed.ok) {
      return { ...parsed.refusal, path: relPath };
    }
    const expectedFeature = trackerFeatureFromPath(relPath);
    if (expectedFeature === null || parsed.doc.feature !== expectedFeature) {
      return makeRefusal(
        "tracker_invalid",
        `Tracker \`feature\` (\`${parsed.doc.feature}\`) must match filename \`${expectedFeature ?? relPath}\`.`,
        {
          path: relPath,
          field: "feature",
          expected: expectedFeature,
          actual: parsed.doc.feature,
        },
      );
    }
    const rendered = renderTrackerSidecar(parsed.doc);
    if (!rendered.ok) {
      return { ...rendered.refusal, path: relPath };
    }
    return null;
  }

  if (kind === "tracker_published") {
    const textSecret = scanTextForSecrets(relPath, content, knownSecrets);
    if (textSecret !== null) return textSecret;
    const parsed = parsePublishedLedger(content);
    if (!parsed.ok) {
      return { ...parsed.refusal, path: relPath };
    }
    const expected = publishedLedgerPartsFromPath(relPath);
    if (expected === null || parsed.doc.artifact_kind !== expected.kind || parsed.doc.artifact_id !== expected.id) {
      return makeRefusal(
        "tracker_invalid",
        `Published ledger \`artifact_kind\`/\`artifact_id\` (\`${parsed.doc.artifact_kind}\`/\`${parsed.doc.artifact_id}\`) must match filename \`${relPath}\`.`,
        {
          path: relPath,
          field: parsed.doc.artifact_kind !== expected?.kind ? "artifact_kind" : "artifact_id",
          expected: expected ? `${expected.kind}-${expected.id}` : relPath,
          actual: `${parsed.doc.artifact_kind}-${parsed.doc.artifact_id}`,
        },
      );
    }
    const rendered = renderPublishedLedger(parsed.doc);
    if (!rendered.ok) {
      return { ...rendered.refusal, path: relPath };
    }
    return null;
  }

  if (kind === "impact_verdicts") {
    const textSecret = scanTextForSecrets(relPath, content, knownSecrets);
    if (textSecret !== null) return textSecret;
    const parsed = parseImpactVerdicts(content);
    if (!parsed.ok) {
      return { ...parsed.refusal, path: relPath };
    }
    const rendered = renderImpactVerdicts(parsed.doc);
    if (!rendered.ok) {
      return { ...rendered.refusal, path: relPath };
    }
    return null;
  }

  if (kind === "graph") {
    const fragment = parseFile(relPath, content);
    const diagnostics = [...fragment.diagnostics, ...checkAutomationKeys(fragment.nodes, project), ...checkCaseFields(fragment.nodes, project)];
    const errors = diagnostics.filter((d) => d.severity === "error");
    if (errors.length > 0) {
      const first = errors[0];
      return makeRefusal(first.code, LINT_CODES[first.code]?.hint ?? "Fix v2 graph errors before writing.", {
        path: relPath,
        line: first.line,
        ids: first.ids,
        diagnostics: errors,
      });
    }
    if (fragment.nodes.some((n) => n.kind === "case" && n.priority !== null)) {
      const verCheck = requireWriteSchemaVersion(project);
      if (!verCheck.ok) {
        return { ...verCheck.refusal, path: relPath };
      }
    }
    return null;
  }

  if (kind === "active_audit" || kind === "archived_audit") {
    const allowArchived = kind === "archived_audit";
    const parsed = parseAudit(content, { allowArchived });
    if (!parsed.ok) {
      return { ...parsed.refusal, path: relPath };
    }
    if (kind === "archived_audit" && parsed.doc.status !== "archived") {
      return makeRefusal(
        "audit_invalid_frontmatter",
        `Archived audit at \`${relPath}\` must have \`status: "archived"\`, got \`${parsed.doc.status}\`.`,
        {
          path: relPath,
          field: "status",
          expected: "archived",
          actual: parsed.doc.status,
        },
      );
    }
    const expectedTaskId =
      kind === "active_audit"
        ? relPath.slice("audits/".length, -".md".length)
        : relPath.split("/")[3].slice(0, -".md".length);
    if (parsed.doc.task_id !== expectedTaskId) {
      return makeRefusal(
        "audit_invalid_frontmatter",
        `Audit \`task_id\` (\`${parsed.doc.task_id}\`) must match filename \`${expectedTaskId}\`.`,
        {
          path: relPath,
          field: "task_id",
          expected: expectedTaskId,
          actual: parsed.doc.task_id,
        },
      );
    }
    return null;
  }

  const expectedStatus = kind === "active_plan" ? "open" : "archived";
  const parsed = parsePlan(content, { expectedStatus });
  if (!parsed.ok) {
    return { ...parsed.refusal, path: relPath };
  }
  const expectedReleaseId =
    kind === "active_plan" ? relPath.slice("plans/".length, -".md".length) : relPath.split("/")[2];
  if (parsed.doc.release_id !== expectedReleaseId) {
    return makeRefusal(
      "plan_invalid_frontmatter",
      `Plan \`release_id\` (\`${parsed.doc.release_id}\`) must match path \`${expectedReleaseId}\`.`,
      {
        path: relPath,
        field: "release_id",
        expected: expectedReleaseId,
        actual: parsed.doc.release_id,
      },
    );
  }
  return null;
}

/**
 * Lists the existing entries (with their types) under a `.qa/` subdirectory, returning `[]` when
 * absent.
 * @param {string} root
 * @param {readonly string[]} segments
 * @returns {import("node:fs").Dirent[]}
 */
function listSubdirDirents(root, segments) {
  try {
    return readdirSync(join(root, ...segments), { withFileTypes: true });
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException} */ (err).code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw err;
  }
}

/**
 * Refuses a changeset that touches `.qa/features/` and would leave a legacy `features/<f>.md`, a
 * `Rules.md` casing variant, or a case-colliding feature folder or file. Staged paths are always
 * checked; the disk is read only when a write or delete targets a feature file, so unrelated
 * writes do no `.qa/features/` I/O. Every offender is reported at once under the first violated
 * class (`legacy_feature_layout`, `invalid_rules_filename`, `path_case_collision`), sorted.
 * Cross-file rules (such as a missing `rules.md`) are the graph linter's, not checked here.
 * @param {string} root
 * @param {boolean} rootExists
 * @param {ReadonlyArray<{ path: string, kind: QaWriteKind }>} writes
 * @param {readonly string[]} deletes
 * @returns {WriteQaRefusal | null}
 */
function checkFeatureLayout(root, rootExists, writes, deletes) {
  const targets = [...writes.filter((w) => w.kind === "graph").map((w) => w.path), ...deletes.filter((d) => classifyDeletePath(d) === "graph")];
  if (targets.length === 0) return null;
  /** @type {Record<string, Set<string>>} */
  const found = { legacy_feature_layout: new Set(), invalid_rules_filename: new Set(), path_case_collision: new Set() };
  for (const path of targets) {
    const staged = featurePathRefusal(path);
    if (staged !== null) found[staged.code].add(path);
  }
  /** @type {Map<string, Map<string, string[]>>} lower-cased folder -> spelling -> staged paths */
  const stagedFolders = new Map();
  for (const { path } of writes.filter((w) => w.kind === "graph")) {
    const parts = path.split("/");
    if (parts.length !== 3 || parts[0] !== "features") continue;
    const spellings = stagedFolders.get(parts[1].toLowerCase()) ?? new Map();
    spellings.set(parts[1], [...(spellings.get(parts[1]) ?? []), path]);
    stagedFolders.set(parts[1].toLowerCase(), spellings);
  }
  for (const spellings of stagedFolders.values()) {
    if (spellings.size < 2) continue;
    for (const paths of spellings.values()) for (const path of paths) found.path_case_collision.add(path);
  }
  if (rootExists) {
    const slugs = new Set(targets.map((p) => p.split("/")).filter((parts) => parts.length === 3).map((parts) => parts[1]));
    const features = listSubdirDirents(root, ["features"]);
    for (const entry of features) {
      if (/\.md$/i.test(entry.name) && (entry.isFile() || entry.isSymbolicLink())) found.legacy_feature_layout.add(`features/${entry.name}`);
    }
    for (const slug of slugs) {
      for (const entry of features) {
        if (entry.name !== slug && entry.name.toLowerCase() === slug.toLowerCase() && !/\.md$/i.test(entry.name)) {
          found.path_case_collision.add(`features/${entry.name}`);
        }
      }
      if (!features.some((entry) => entry.name === slug && entry.isDirectory())) continue;
      const files = listSubdirDirents(root, ["features", slug]).map((entry) => entry.name);
      for (const name of files) {
        if (name !== "rules.md" && name.toLowerCase() === "rules.md") found.invalid_rules_filename.add(`features/${slug}/${name}`);
      }
      for (const [, folder, leaf] of targets.map((p) => p.split("/"))) {
        if (folder !== slug || files.includes(leaf)) continue;
        for (const name of files) {
          if (name.toLowerCase() === leaf.toLowerCase()) found.path_case_collision.add(`features/${slug}/${name}`);
        }
      }
    }
  }
  for (const code of ["legacy_feature_layout", "invalid_rules_filename", "path_case_collision"]) {
    if (found[code].size === 0) continue;
    const paths = [...found[code]].sort(byCodeUnit);
    const hint = code === "path_case_collision"
      ? "A feature folder or file with a different casing already exists or is staged under `.qa/features/`; reuse one exact name."
      : (featurePathRefusal(paths[0])?.hint ?? "Fix the listed paths under `.qa/features/`.");
    return makeRefusal(code, hint, { path: paths[0], paths });
  }
  return null;
}

/**
 * Returns `lstatSync(abs)` without following symlinks, or `null` when absent or under a non-directory.
 * @param {string} abs
 * @returns {import("node:fs").Stats | null}
 */
function statNoFollow(abs) {
  try {
    return lstatSync(abs);
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException} */ (err).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw err;
  }
}

/**
 * Checks every existing path segment beneath `root` for symbolic links without following them.
 * @param {string} root
 * @param {string} relPath
 * @returns {boolean}
 */
function hasSymlinkSegment(root, relPath) {
  let probe = root;
  for (const segment of relPath.split("/")) {
    probe = join(probe, segment);
    try {
      if (lstatSync(probe).isSymbolicLink()) return true;
    } catch (err) {
      const code = /** @type {NodeJS.ErrnoException} */ (err).code;
      if (code === "ENOENT" || code === "ENOTDIR") return false;
      return true;
    }
  }
  return false;
}

/**
 * Whether an existing `.qa/bugs/<bg_8>.md` file on disk has `status: "published"`.
 * @param {string} root
 * @param {string} relPath
 * @returns {boolean}
 */
function isPublishedBugOnDisk(root, relPath) {
  const existingText = readOrNull(join(root, ...relPath.split("/")));
  if (existingText === null) return false;
  const parsed = parseBug(existingText);
  if (parsed.ok) return parsed.doc.status === "published";
  const doc = splitFile(normalizeText(existingText));
  if (!doc.frontmatter) return false;
  const fm = parseYaml(doc.frontmatter.text, doc.frontmatter.firstLine);
  return fm.data.status === "published";
}

/**
 * @param {string} path
 * @returns {string | null}
 */
function readOrNull(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/**
 * @param {string} code
 * @param {string} hint
 * @param {Record<string, unknown>} [extra]
 * @returns {WriteQaRefusal}
 */
function makeRefusal(code, hint, extra = {}) {
  return { code, ...extra, hint };
}

/**
 * @param {string} code
 * @param {string} hint
 * @param {Record<string, unknown>} [extra]
 * @returns {{ ok: false, refusal: WriteQaRefusal }}
 */
function fail(code, hint, extra = {}) {
  return { ok: false, refusal: makeRefusal(code, hint, extra) };
}
