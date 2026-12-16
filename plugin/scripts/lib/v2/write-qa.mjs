// @ts-check
// Synchronous v2 transactional `.qa/` writer (Wave 3a/3b/4).
// Validates `.qa/`-relative paths (`features/<feature>/{rules,<scenario>}.md`, `project.md`, `project.local.md`, `access.md`,
// `access.local.md`, `auth.example`, `conventions.md`, `audits/<TASK-ID>.md`, `plans/<release-id>.md`,
// `audits/archive/<release-id>/plan.md`, `audits/archive/<release-id>/<TASK-ID>.md`,
// `executions/<run-id>.md`, `bugs/<bg_8>.md`, `tracker/<feature>.json`, `tracker/published/<kind>-<id>.json`), enforces
// archive/execution/published-bug immutability and centralized secret scanning, supports absent-`.qa/` bootstrap when writing `project.md`,
// checks `schema_version` (`9..10` read window, `10` for priority writes), refuses legacy `features/<feature>.md`, mis-cased `Rules.md` and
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
import { writeAll } from "../changeset.mjs";
import { parseConventions, validateConventions } from "../conventions-parse.mjs";
import { parseYaml } from "../dialect.mjs";
import { loadKnownSecrets } from "../header-credential.mjs";
import { normalizeText, splitFile } from "../markdown.mjs";
import { isContained, isSafeRelativePath, resolveRealPath, resolvesInside } from "../paths.mjs";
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
import { LINT_CODES, featurePathRefusal, inGraph, toPosix } from "./schema.mjs";
import { byCodeUnit } from "./graph.mjs";
import { checkAutomationKeys, overlaySourceRepos, overlayTargets, parseLocalProject, readProject, requireWriteSchemaVersion, validateAutomationFrontmatter } from "./schema-guard.mjs";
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
/** @import { Project } from "./schema-guard.mjs" */

export { ACCESS_VIA, checkAccessCoherence, scanTextForSecrets, validateAccessDocument };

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
 * Input options for `writeQaV2`.
 * @typedef {{
 *   root: string,
 *   writes: readonly WriteQaEntry[],
 *   deletes?: readonly string[],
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

/**
 * Synchronously validates and atomically writes/deletes `.qa/`-relative files.
 * @param {WriteQaInput} input
 * @returns {WriteQaResult}
 */
export function writeQaV2({ root, writes, deletes = [] }) {
  if (typeof root !== "string" || root.length === 0 || !Array.isArray(writes) || !Array.isArray(deletes)) {
    return fail("invalid_input", "`writeQaV2` requires `{ root, writes, deletes? }`.");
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
  /** @type {Array<{ path: string, content: string, absent?: boolean, kind: QaWriteKind, existsCode: QaExistsCode }>} */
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

  const existingProjectText = rootExists ? readOrNull(join(root, "project.md")) : null;
  if (existingProjectText !== null) {
    const existingRead = readProject(existingProjectText);
    if ("refusal" in existingRead) return { ok: false, refusal: existingRead.refusal };
  }

  const knownSecrets = safeLoadKnownSecrets(root);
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

  /** @type {ChangesetWrite[]} */
  const mappedWrites = normalizedWrites.map((w) => ({
    path: w.path,
    text: w.content,
    ...(w.absent !== undefined && { absent: w.absent }),
  }));
  const commit = writeAll(root, { writes: mappedWrites, deletes: normalizedDeletes });
  if (commit.error) {
    if (commit.code === "EEXIST") {
      const matched = normalizedWrites.find((w) => w.path === commit.path);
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
 * Returns `[]` if `.qa/` is absent or unreadable.
 * @param {string} root
 * @returns {readonly KnownSecretInput[]}
 */
function safeLoadKnownSecrets(root) {
  try {
    return loadKnownSecrets(root, undefined, { verifyIgnored: false }).entries;
  } catch {
    return [];
  }
}

/**
 * Validates staged `.qa/project.md` content for schema_version 9..10, targets, and secrets. Feature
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
  if (doc.frontmatter) {
    const fm = parseYaml(doc.frontmatter.text, doc.frontmatter.firstLine);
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

  return { project: read.project };
}

/**
 * Validates staged `.qa/project.local.md` content for secrets, allowed keys (`targets` and/or
 * `source_repos`), valid Target URLs, and shared Target / source_repos membership against `sharedProject`.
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

  const mergedTargets = overlayTargets(sharedProject, parsed.targets);
  if ("refusal" in mergedTargets) {
    return { ...mergedTargets.refusal, path: relPath };
  }
  const mergedRepos = overlaySourceRepos(mergedTargets.project, parsed.source_repos);
  if ("refusal" in mergedRepos) {
    return { ...mergedRepos.refusal, path: relPath };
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
    const diagnostics = [...fragment.diagnostics, ...checkAutomationKeys(fragment.nodes, project)];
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
 * @returns {WriteQaResult}
 */
function fail(code, hint, extra = {}) {
  return { ok: false, refusal: makeRefusal(code, hint, extra) };
}
