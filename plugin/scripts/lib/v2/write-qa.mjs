// @ts-check
// Synchronous v2 transactional `.qa/` writer (Wave 3a/3b/4).
// Validates `.qa/`-relative paths (`inGraph`, `project.md`, `access.md`, `auth.example`,
// `conventions.md`, `audits/<TASK-ID>.md`, `plans/<release-id>.md`,
// `audits/archive/<release-id>/plan.md`, `audits/archive/<release-id>/<TASK-ID>.md`,
// `executions/<run-id>.md`, `bugs/<bg_8>.md`, `tracker/<feature>.json`), enforces
// archive/execution/published-bug immutability and centralized secret scanning, supports absent-`.qa/` bootstrap when writing `project.md`,
// checks `schema_version: 8`, and commits atomically via `changeset.mjs:writeAll`. Zero dependency
// on v1 `qa-write.mjs`.
import { lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import {
  ACCESS_TRAIN_KEY,
  NO_LOGIN_VIA,
  PASSWORD_VIA,
  cliLoginUser,
  headerCredential,
  isCredentialHeaderName,
  isHeaderCredentialScheme,
  isHeaderCredentialSource,
  isMatchPrefix,
  isNoLogin,
  isRepoRelativePath,
  signInUrl,
} from "../access-note.mjs";
import { writeAll } from "../changeset.mjs";
import { parseConventions, validateConventions } from "../conventions-parse.mjs";
import { credentialIn, secretsIn } from "../credentials.mjs";
import { isMap, parseYaml } from "../dialect.mjs";
import { loadKnownSecrets } from "../header-credential.mjs";
import { PATTERN } from "../keys.mjs";
import { keyedHeading, splitFile } from "../markdown.mjs";
import { isContained, isSafeRelativePath, resolveRealPath, resolvesInside } from "../paths.mjs";
import { parseAudit } from "./audit-parse.mjs";
import { isArchivedAuditPath, isAuditPath } from "./audit-schema.mjs";
import { parseBug } from "./bug-parse.mjs";
import { isBugPath } from "./bug-schema.mjs";
import { parseExecution } from "./execution-parse.mjs";
import { isExecutionPath } from "./execution-schema.mjs";
import { hasCaseInsensitiveMatch } from "./id-rules.mjs";
import { normalizeText, parseFile } from "./parse.mjs";
import { parsePlan } from "./plan-parse.mjs";
import { isArchivePath, isArchivedPlanPath, isOpenPlanPath } from "./plan-schema.mjs";
import { LINT_CODES, inGraph, toPosix } from "./schema.mjs";
import { checkAutomationKeys, readProject } from "./schema-guard.mjs";
import {
  isTrackerPath,
  parseTrackerSidecar,
  renderTrackerSidecar,
  trackerFeatureFromPath,
} from "./tracker-schema.mjs";

/** @import { ChangesetWrite } from "../changeset.mjs" */
/** @import { KnownSecretInput } from "../credentials.mjs" */
/** @import { Project } from "./schema-guard.mjs" */

/**
 * @typedef {"graph" | "active_audit" | "active_plan" | "archived_plan" | "archived_audit" | "project" | "access" | "auth_example" | "conventions" | "execution" | "bug" | "tracker"} QaWriteKind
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
 * Validated Access note entry extracted from `.qa/access.md`.
 * @typedef {{ key: string, title: string, line: number, data: Record<string, unknown> }} ValidatedAccessNote
 */

/**
 * Result returned by `validateAccessDocument`.
 * @typedef {{ ok: true, notes: ValidatedAccessNote[] } | { ok: false, refusal: WriteQaRefusal }} AccessValidationResult
 */

const ACCESS_VIA = new RegExp(`^(?:mcp:[a-z0-9_-]+|cli:[a-z0-9_-]+|${NO_LOGIN_VIA})$|${PASSWORD_VIA.source}`);
const URL_QUERY_CREDENTIAL =
  /[a-z][a-z0-9+.-]*:\/\/[^\s<>"'`]*[?#](?:[^\s<>"'`]*&)?(?:token|access_token|id_token|refresh_token|api_key|apikey|secret|client_secret|password|passwd|auth|authorization|session|session_id|sid|signature|credential|jwt|private_key|bearer)=[^\s&#<>"'`]/i;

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
    const existingArchiveEntries = listSubdirEntries(root, ["audits", "archive"]);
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
      const existingExecutionEntries = listSubdirEntries(root, ["executions"]);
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

  for (const w of normalizedWrites) {
    if (w.kind === "project") continue;
    const contentRefusal = validateWriteContent(w.path, w.content, w.kind, effectiveProject, knownSecrets);
    if (contentRefusal !== null) return { ok: false, refusal: contentRefusal };
    if (w.kind === "tracker") {
      const parsedTracker = parseTrackerSidecar(w.content);
      if (parsedTracker.ok) {
        const renderedTracker = renderTrackerSidecar(parsedTracker.doc);
        if (renderedTracker.ok) w.content = renderedTracker.text;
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
        `Path \`${relPath}\` is not allowed; only \`.qa/\`-relative \`project.md\`, \`access.md\`, \`auth.example\`, \`conventions.md\`, \`features/\`, \`audits/<TASK-ID>.md\`, \`plans/<release-id>.md\`, \`audits/archive/<release-id>/{plan,<TASK-ID>}.md\`, \`executions/<run-id>.md\`, \`bugs/<bg_8>.md\`, and \`tracker/<feature>.json\` paths are permitted.`,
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
 * @param {string} relPath
 * @returns {QaWriteKind | null}
 */
function classifyWritePath(relPath) {
  if (relPath === "project.md") return "project";
  if (relPath === "access.md") return "access";
  if (relPath === "auth.example") return "auth_example";
  if (relPath === "conventions.md") return "conventions";
  if (inGraph(relPath)) return "graph";
  if (isAuditPath(relPath)) return "active_audit";
  if (isOpenPlanPath(relPath)) return "active_plan";
  if (isArchivedPlanPath(relPath)) return "archived_plan";
  if (isArchivedAuditPath(relPath)) return "archived_audit";
  if (isExecutionPath(relPath)) return "execution";
  if (isBugPath(relPath)) return "bug";
  if (isTrackerPath(relPath)) return "tracker";
  return null;
}

/**
 * @param {string} relPath
 * @returns {QaDeleteKind | null}
 */
function classifyDeletePath(relPath) {
  if (inGraph(relPath)) return "graph";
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
 * Runs centralized secret scanning (`credentialIn`, URL-query credential checks, and optional
 * YAML `secretsIn`) and returns a `secret_detected` refusal if any credential is found.
 * @param {string} relPath
 * @param {string} content
 * @param {readonly KnownSecretInput[]} knownSecrets
 * @param {unknown} [yamlData]
 * @returns {WriteQaRefusal | null}
 */
export function scanTextForSecrets(relPath, content, knownSecrets, yamlData = undefined) {
  const cred = credentialIn(content, knownSecrets);
  if (cred !== null) {
    return makeRefusal("secret_detected", `File \`${relPath}\` appears to contain ${cred}; remove it before writing.`, {
      path: relPath,
      detector: "credentialIn",
    });
  }
  if (URL_QUERY_CREDENTIAL.test(content)) {
    return makeRefusal("secret_detected", `File \`${relPath}\` contains a URL with credential query/fragment parameters; remove them before writing.`, {
      path: relPath,
      detector: "url_query",
    });
  }
  if (yamlData !== undefined) {
    const yamlSecrets = secretsIn(yamlData, knownSecrets);
    if (yamlSecrets.length > 0) {
      return makeRefusal(
        "secret_detected",
        `File \`${relPath}\` contains a credential in YAML (${yamlSecrets[0].why}); reference \`env:NAME\` or \`auth:KEY\` instead.`,
        {
          path: relPath,
          detector: "secretsIn",
          field: yamlSecrets[0].path || yamlSecrets[0].key,
        },
      );
    }
  }
  return null;
}

/**
 * Validates staged `.qa/project.md` content for schema_version 8, targets, and secrets.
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

  return { project: read.project };
}

/**
 * Parses and validates `.qa/access.md` structure (via `access-note.mjs`) and secret gates,
 * returning parsed note entries on success or an `access_invalid` / `secret_detected` refusal.
 * @param {string} relPath
 * @param {string} content
 * @param {readonly KnownSecretInput[]} knownSecrets
 * @returns {AccessValidationResult}
 */
export function validateAccessDocument(relPath, content, knownSecrets) {
  const textSecret = scanTextForSecrets(relPath, content, knownSecrets);
  if (textSecret !== null) return { ok: false, refusal: textSecret };

  const normalized = normalizeText(content);
  const doc = splitFile(normalized);
  if (!doc.frontmatter) {
    return {
      ok: false,
      refusal: makeRefusal("access_invalid", `File \`${relPath}\` must start with YAML frontmatter (\`type: access\`, \`key: access\`).`, {
        path: relPath,
      }),
    };
  }
  const fm = parseYaml(doc.frontmatter.text, doc.frontmatter.firstLine);
  if (fm.errors.length > 0) {
    return {
      ok: false,
      refusal: makeRefusal("access_invalid", `File \`${relPath}\` has invalid YAML frontmatter.`, {
        path: relPath,
        line: fm.errors[0].line,
      }),
    };
  }
  const fmSecret = scanTextForSecrets(relPath, "", knownSecrets, fm.data);
  if (fmSecret !== null) return { ok: false, refusal: fmSecret };

  if (fm.data.type !== "access" || (fm.data.key !== undefined && fm.data.key !== ACCESS_TRAIN_KEY)) {
    return {
      ok: false,
      refusal: makeRefusal("access_invalid", `File \`${relPath}\` must declare \`type: access\` and \`key: access\`.`, {
        path: relPath,
      }),
    };
  }

  /** @type {Set<string>} */
  const seenKeys = new Set();
  /** @type {Set<string>} */
  const seenPrefixes = new Set();
  /** @type {Map<string, string>} */
  const claimedAccounts = new Map();
  /** @type {ValidatedAccessNote[]} */
  const notes = [];

  for (let i = 0; i < doc.elements.length; i++) {
    const el = doc.elements[i];
    if (el.kind !== "heading" || el.level !== 3) continue;
    const heading = keyedHeading(el.text);
    if (!heading || !PATTERN.acc.test(heading.key)) {
      return {
        ok: false,
        refusal: makeRefusal("access_invalid", `Heading at line ${el.line} in \`${relPath}\` must use \`### acc_<slug>: <what it reaches>\`.`, {
          path: relPath,
          line: el.line,
        }),
      };
    }
    if (seenKeys.has(heading.key)) {
      return {
        ok: false,
        refusal: makeRefusal("access_invalid", `Duplicate Access note key \`${heading.key}\` in \`${relPath}\`.`, {
          path: relPath,
          line: el.line,
          key: heading.key,
        }),
      };
    }
    seenKeys.add(heading.key);

    const nextEl = doc.elements[i + 1];
    if (!nextEl || nextEl.kind !== "fence" || nextEl.lang !== "yaml") {
      return {
        ok: false,
        refusal: makeRefusal("access_invalid", `Access note \`${heading.key}\` at line ${el.line} requires a fenced \`yaml\` block.`, {
          path: relPath,
          line: el.line,
          key: heading.key,
        }),
      };
    }
    const parsed = parseYaml(nextEl.text, nextEl.firstLine);
    if (parsed.errors.length > 0) {
      return {
        ok: false,
        refusal: makeRefusal("access_invalid", `Access note \`${heading.key}\` has invalid YAML at line ${parsed.errors[0].line}.`, {
          path: relPath,
          line: parsed.errors[0].line,
          key: heading.key,
        }),
      };
    }
    const data = parsed.data;
    const noteSecret = scanTextForSecrets(relPath, "", knownSecrets, data);
    if (noteSecret !== null) return { ok: false, refusal: noteSecret };

    const noteProblem = validateAccessNoteData(heading.key, data, el.line, seenPrefixes, claimedAccounts);
    if (noteProblem !== null) return { ok: false, refusal: { ...noteProblem, path: relPath } };

    notes.push({ key: heading.key, title: heading.text, line: el.line, data });
  }

  return { ok: true, notes };
}

/**
 * Validates `.qa/access.md` structure (via `access-note.mjs`) and secret gates.
 * @param {string} relPath
 * @param {string} content
 * @param {readonly KnownSecretInput[]} knownSecrets
 * @returns {WriteQaRefusal | null}
 */
function validateAccessWrite(relPath, content, knownSecrets) {
  const res = validateAccessDocument(relPath, content, knownSecrets);
  return res.ok ? null : res.refusal;
}

/**
 * Validates one Access note's YAML fields using `access-note.mjs` primitives.
 * @param {string} key
 * @param {Record<string, unknown>} data
 * @param {number} line
 * @param {Set<string>} seenPrefixes
 * @param {Map<string, string>} claimedAccounts
 * @returns {WriteQaRefusal | null}
 */
function validateAccessNoteData(key, data, line, seenPrefixes, claimedAccounts) {
  const noLogin = isNoLogin(data);
  if (!Array.isArray(data.match) || data.match.length === 0 || data.match.some((m) => !isMatchPrefix(m))) {
    return makeRefusal("access_invalid", `Access note \`${key}\` needs a non-empty \`match\` list of \`tracker:\` or \`url:\` prefixes.`, {
      key,
      line,
      field: "match",
    });
  }
  if (data.header_via === undefined && data.via === undefined) {
    return makeRefusal("access_invalid", `Access note \`${key}\` needs \`via\` (or \`header_via\` for a Header-only note).`, {
      key,
      line,
      field: "via",
    });
  }
  if (data.via !== undefined && (typeof data.via !== "string" || !ACCESS_VIA.test(data.via))) {
    return makeRefusal("access_invalid", `Access note \`${key}\` has invalid \`via\`.`, {
      key,
      line,
      field: "via",
    });
  }
  if (noLogin) {
    if (typeof data.role !== "string" || data.role.trim() === "" || data.role !== data.role.trim()) {
      return makeRefusal("access_invalid", `Signed-out Access note \`${key}\` (\`via: none\`) requires a non-empty \`role\`.`, {
        key,
        line,
        field: "role",
      });
    }
    if (data.header_via !== undefined || data.expired_via !== undefined) {
      return makeRefusal("access_invalid", `Signed-out Access note \`${key}\` cannot declare \`header_via\` or \`expired_via\`.`, {
        key,
        line,
        field: "via",
      });
    }
    if (isMap(data.identifiers) && (data.identifiers.user !== undefined || data.identifiers.login_state !== undefined)) {
      return makeRefusal("access_invalid", `Signed-out Access note \`${key}\` cannot declare \`identifiers.user\` or \`identifiers.login_state\`.`, {
        key,
        line,
        field: "identifiers",
      });
    }
  }
  if (typeof data.via === "string" && data.via.startsWith("file:")) {
    const fileRel = data.via.slice("file:".length);
    const urlsOnly = data.match.every((m) => typeof m === "string" && m.startsWith("url:"));
    if (!isRepoRelativePath(fileRel) || !cliLoginUser(data) || !urlsOnly) {
      return makeRefusal("access_invalid", `Access note \`${key}\` with \`file:\` needs a repo-relative path, \`identifiers.user\`, and \`url:\` prefixes.`, {
        key,
        line,
        field: "via",
      });
    }
  }
  if (data.header_via !== undefined) {
    const ids = isMap(data.identifiers) ? data.identifiers : {};
    const urlsOnly = data.match.every((m) => typeof m === "string" && m.startsWith("url:"));
    if (!isHeaderCredentialSource(data.header_via) || !isCredentialHeaderName(ids.header) || !isHeaderCredentialScheme(ids.scheme) || !urlsOnly || headerCredential(data) === null) {
      return makeRefusal("access_invalid", `Access note \`${key}\` has invalid \`header_via\` or \`identifiers.header\`/\`scheme\` configuration.`, {
        key,
        line,
        field: "header_via",
      });
    }
  }
  if (data.expired_via !== undefined && (!isHeaderCredentialSource(data.expired_via) || data.header_via === undefined)) {
    return makeRefusal("access_invalid", `Access note \`${key}\` \`expired_via\` requires \`header_via\` and \`auth:KEY\`/\`env:NAME\`.`, {
      key,
      line,
      field: "expired_via",
    });
  }
  if (isMap(data.identifiers)) {
    if (data.identifiers.login_state !== undefined && !isRepoRelativePath(data.identifiers.login_state)) {
      return makeRefusal("access_invalid", `Access note \`${key}\` \`identifiers.login_state\` must be a repo-relative path.`, {
        key,
        line,
        field: "identifiers.login_state",
      });
    }
    if (data.identifiers.sign_in_urls !== undefined) {
      const urls = data.identifiers.sign_in_urls;
      if (!Array.isArray(urls) || urls.length === 0 || urls.some((u) => signInUrl(u) === null)) {
        return makeRefusal("access_invalid", `Access note \`${key}\` \`identifiers.sign_in_urls\` must list valid HTTP(S) URLs without credentials.`, {
          key,
          line,
          field: "identifiers.sign_in_urls",
        });
      }
    }
    if (typeof data.identifiers.login_state === "string" && data.identifiers.login_state.trim() !== "") {
      const claim = `state\n${data.identifiers.login_state}`;
      const owner = claimedAccounts.get(claim);
      if (owner && owner !== key) {
        return makeRefusal("access_invalid", `Access note \`${key}\` shares \`identifiers.login_state\` with \`${owner}\`.`, {
          key,
          line,
          field: "identifiers.login_state",
        });
      }
      claimedAccounts.set(claim, key);
    }
    if (typeof data.identifiers.user === "string" && data.identifiers.user.trim() !== "") {
      for (const m of data.match) {
        if (typeof m !== "string" || !m.startsWith("url:")) continue;
        let origin = null;
        try {
          origin = new URL(m.slice(4)).origin;
        } catch {
          origin = null;
        }
        if (!origin) continue;
        const claim = `user\n${origin}\n${data.identifiers.user}`;
        const owner = claimedAccounts.get(claim);
        if (owner && owner !== key) {
          return makeRefusal("access_invalid", `Access note \`${key}\` shares \`identifiers.user\` on \`${origin}\` with \`${owner}\`.`, {
            key,
            line,
            field: "identifiers.user",
          });
        }
        claimedAccounts.set(claim, key);
      }
    }
  }
  if (data.role !== undefined && (typeof data.role !== "string" || data.role.trim() === "" || data.role !== data.role.trim())) {
    return makeRefusal("access_invalid", `Access note \`${key}\` \`role\` must be a trimmed non-empty string.`, {
      key,
      line,
      field: "role",
    });
  }
  const roleKey = typeof data.role === "string" ? data.role : "";
  for (const m of data.match) {
    const prefixKey = `${roleKey}\n${String(m)}`;
    if (seenPrefixes.has(prefixKey)) {
      return makeRefusal("access_invalid", `Access note \`${key}\` duplicates match prefix \`${String(m)}\` for the same role.`, {
        key,
        line,
        field: "match",
      });
    }
    seenPrefixes.add(prefixKey);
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
  if (kind === "access") {
    return validateAccessWrite(relPath, content, knownSecrets);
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
 * Lists existing entry names under a `.qa/` subdirectory, returning `[]` when absent.
 * @param {string} root
 * @param {readonly string[]} segments
 * @returns {string[]}
 */
function listSubdirEntries(root, segments) {
  try {
    return readdirSync(join(root, ...segments), { withFileTypes: true }).map((entry) => entry.name);
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException} */ (err).code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw err;
  }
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
