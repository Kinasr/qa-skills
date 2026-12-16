// @ts-check
// Credential and Access note `access` mode engine for `qa.mjs` (Wave 4 PR 1):
// `access check [--target <name>] [--input <file>]` validates `.qa/access.md` (or staged draft)
// via `write-qa.mjs:validateAccessDocument`, checks `.qa/auth` / `.env` / `login_state` gitignore
// standing, and reports safe note metadata; `access apply --input <file>` writes `.qa/access.md` /
// `.qa/auth.example` via `writeQaV2` and appends `/.qa/auth` to repo `.gitignore`.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isHeaderOnly, isNoLogin, isRepoRelativePath } from "../access-note.mjs";
import { readAccessSet } from "../access-read.mjs";
import { authKeysNeeded, authTemplate, templateKeysWithValue } from "../auth-template.mjs";
import {
  AUTH_TEMPLATE,
  authFiles,
  authKeysHeld,
  credentialEnvRefusal,
  fileStanding,
  isGitRepoDir,
  resetFileStandingCache,
  resolveAuthKey,
} from "../credential-source.mjs";
import { shownKey } from "../credentials.mjs";
import { isMap } from "../dialect.mjs";
import { runGit } from "../git.mjs";
import { inspectRepository, repositoryOf, scrubGitStderr } from "../git-tree-raw.mjs";
import { appendIgnoreLine } from "../gitignore-line.mjs";
import { loadKnownSecrets } from "../header-credential.mjs";
import { resolvesInside } from "../paths.mjs";
import { isUsageError, usageError } from "./args.mjs";
import { resolveRepoQaPrefix } from "./init.mjs";
import { emptyOverlayState, summarizeLocalState } from "./local-overlay.mjs";
import { normalizeText } from "./parse.mjs";
import { PASSTHROUGH_WRITE_CODES } from "./schema.mjs";
import { checkAccessCoherence, scanTextForSecrets, validateAccessDocument, writeQaV2 } from "./write-qa.mjs";

/** @import { AccessCoherenceNote, ValidatedAccessNote } from "../access-validate.mjs" */
/** @import { AuthLocation, CredentialSourceRefusal } from "../credential-source.mjs" */
/** @import { KnownSecretInput } from "../credentials.mjs" */
/** @import { V2Context, V2Mode, V2Result } from "./modes.mjs" */

/**
 * Refusal codes owned by `access` mode.
 * @type {readonly string[]}
 */
export const ACCESS_REFUSAL_CODES = Object.freeze([
  "target_required",
  "target_unknown",
  "access_invalid",
  "access_local_invalid",
  "access_local_requires_access_md",
  "project_local_key_forbidden",
  "project_local_target_unknown",
  "project_local_invalid",
  "local_overlay_tracked",
  "local_overlay_not_ignored",
  "local_overlay_symlink_outside",
  "auth_tracked_or_unignored",
  "secret_detected",
  "write_failed",
]);

/**
 * Structured refusal returned by `access` operations.
 * @typedef {{ code: string, hint: string, [fact: string]: unknown }} AccessRefusal
 */

/**
 * Shallow write result at the `access` dependency seam.
 * @typedef {{ ok: true, written: string[], deleted: string[] } | { ok: false, refusal: AccessRefusal }} AccessWriteResult
 */

/**
 * Safe, redacted metadata summary of one Access note returned by `access check`.
 * @typedef {{
 *   key: unknown,
 *   title: string,
 *   line: number,
 *   role: string | null,
 *   match: string[],
 *   via: string | null,
 *   header_via: string | null,
 *   expired_via: string | null,
 *   is_header_only: boolean,
 *   is_no_login: boolean,
 *   matches_target: boolean | null,
 * }} AccessNoteSummary
 */

/**
 * File-system and transactional writer dependencies for `accessMode`.
 * @typedef {{
 *   exists: (path: string) => boolean,
 *   readFile: (path: string, encoding: "utf8") => string,
 *   realpath: (path: string) => string,
 *   writeQa: (input: { root: string, writes: readonly { path: string, content: string, absent?: boolean }[], deletes?: readonly string[] }) => AccessWriteResult,
 * }} AccessFsDeps
 */

/**
 * Git and `.gitignore` dependencies for `accessMode`.
 * @typedef {{
 *   repositoryOf: (dir: string) => { top: string, prefix: string } | null,
 *   inspectRepository?: typeof inspectRepository,
 *   isGitRepoDir: (dir: string) => boolean,
 *   runGit: (dir: string, args: readonly string[]) => { status: number | null, stdout: string, stderr: string },
 *   appendIgnoreLine: (top: string, line: string) => { added: boolean },
 * }} AccessGitDeps
 */

/**
 * Credential-standing and secret-loading dependencies for `accessMode`.
 * @typedef {{
 *   loadKnownSecrets: (root: string) => { entries: KnownSecretInput[], headerNames: string[] },
 *   authFiles: (root: string) => AuthLocation[],
 *   resolveAuthKey: (root: string, key: string, options?: { verifyIgnored?: boolean }) => { value?: string | null, refusal?: CredentialSourceRefusal },
 *   credentialEnvRefusal: (root: string) => CredentialSourceRefusal | null,
 *   authKeysHeld: (root: string) => Set<string>,
 * }} AccessCredentialDeps
 */

/**
 * Injectable dependencies for `accessMode`.
 * @typedef {{
 *   fs: AccessFsDeps,
 *   git: AccessGitDeps,
 *   credentials: AccessCredentialDeps,
 * }} AccessDeps
 */

const URL_HOST_ONLY = /^url:https?:\/\/[^/?#]+$/;
const STANDING_CODES = new Set([
  "credential_auth_tracked",
  "credential_auth_not_ignored",
  "credential_env_tracked",
  "credential_env_not_ignored",
]);

const canonicalPath = realpathSync.native ?? realpathSync;

/** @type {AccessDeps} */
export const ACCESS_DEFAULT_DEPS = {
  fs: {
    exists: existsSync,
    readFile: readFileSync,
    realpath: canonicalPath,
    writeQa: writeQaV2,
  },
  git: {
    repositoryOf,
    inspectRepository,
    isGitRepoDir,
    runGit,
    appendIgnoreLine,
  },
  credentials: {
    loadKnownSecrets: (root) => loadKnownSecrets(root, undefined, { verifyIgnored: false }),
    authFiles: (root) => authFiles(root),
    resolveAuthKey: (root, key, options) => resolveAuthKey(root, key, options),
    credentialEnvRefusal,
    authKeysHeld,
  },
};

/**
 * Builds an exit-1 JSON refusal for `access` mode.
 * @param {AccessRefusal} refusal
 * @returns {V2Result}
 */
function refuse(refusal) {
  return { exit: 1, json: { mode: "access", ok: false, refusals: [refusal] } };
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
 * Safely loads known secrets from `.qa/auth`, returning `[]` when absent.
 * @param {AccessDeps} deps
 * @param {string} root
 * @returns {readonly KnownSecretInput[]}
 */
function safeKnownSecrets(deps, root) {
  try {
    return deps.credentials.loadKnownSecrets(root).entries;
  } catch {
    return [];
  }
}

/**
 * Whether an Access note `match` prefix covers `url:<origin>`.
 * @param {string} prefix
 * @param {string} origin
 * @returns {boolean}
 */
function matchCoversOrigin(prefix, origin) {
  if (!prefix.startsWith("url:")) return false;
  try {
    return new URL(prefix.slice(4)).origin === origin;
  } catch {
    const uri = `url:${origin}`;
    return prefix.startsWith(uri) && (!URL_HOST_ONLY.test(uri) || prefix.length === uri.length || /[/:?#]/.test(prefix[uri.length]));
  }
}

/**
 * Projects a validated Access note into a safe, secret-free summary object.
 * @param {ValidatedAccessNote} note
 * @param {string | null} targetOrigin
 * @returns {AccessNoteSummary}
 */
function summarizeAccessNote(note, targetOrigin) {
  const { data } = note;
  const match = Array.isArray(data.match) ? data.match.filter((m) => typeof m === "string") : [];
  const matchesTarget = targetOrigin === null ? null : match.some((m) => matchCoversOrigin(m, targetOrigin));
  return {
    key: shownKey(note.key),
    title: note.title,
    line: note.line,
    role: typeof data.role === "string" ? data.role : null,
    match,
    via: typeof data.via === "string" ? data.via : null,
    header_via: typeof data.header_via === "string" ? data.header_via : null,
    expired_via: typeof data.expired_via === "string" ? data.expired_via : null,
    is_header_only: isHeaderOnly(data),
    is_no_login: isNoLogin(data),
    matches_target: matchesTarget,
  };
}

/**
 * Resolves optional `--target <name>` against `ctx.project.targets`.
 * Auto-selects the sole target when `targets` has 1 entry, returns `null` when `targets` is empty,
 * and refuses `target_required` when multiple targets exist and `--target` is omitted.
 * @param {V2Context} ctx
 * @returns {{ ok: true, target: string | null, origin: string | null } | { ok: false, refusal: AccessRefusal }}
 */
function resolveTarget(ctx) {
  const targetNames = Object.keys(ctx.project.targets);
  const rawTarget = ctx.options.target;
  if (rawTarget !== undefined) {
    if (typeof rawTarget !== "string" || rawTarget.trim() === "") {
      throw usageError("`--target <name>` requires a non-empty target name.", { mode: "access", action: "check" });
    }
    const name = rawTarget.trim();
    if (!Object.hasOwn(ctx.project.targets, name)) {
      return {
        ok: false,
        refusal: {
          code: "target_unknown",
          target: name,
          known_targets: targetNames,
          hint: `Unknown target \`${name}\`; configured targets: ${targetNames.length ? targetNames.join(", ") : "none"}.`,
        },
      };
    }
    return { ok: true, target: name, origin: new URL(ctx.project.targets[name]).origin };
  }
  if (targetNames.length === 1) {
    const only = targetNames[0];
    return { ok: true, target: only, origin: new URL(ctx.project.targets[only]).origin };
  }
  if (targetNames.length > 1) {
    return {
      ok: false,
      refusal: {
        code: "target_required",
        targets: targetNames,
        hint: `Multiple targets are configured (${targetNames.join(", ")}); pass \`--target <name>\`.`,
      },
    };
  }
  return { ok: true, target: null, origin: null };
}

/**
 * Inspects whether `repoDir` sits inside a git repository while preserving custom `isGitRepoDir`
 * test stubs and capturing git stderr when available.
 * @param {AccessDeps} deps
 * @param {string} repoDir
 * @returns {{ ok: true } | { ok: false, reason: string | null }}
 */
function checkGitRepoDir(deps, repoDir) {
  if (deps.git.inspectRepository && (deps.git.isGitRepoDir === isGitRepoDir || deps.git.inspectRepository !== inspectRepository)) {
    if (!deps.fs.exists(repoDir)) return { ok: false, reason: "repository directory does not exist" };
    const inspected = deps.git.inspectRepository(repoDir);
    return inspected.ok ? { ok: true } : { ok: false, reason: scrubGitStderr(inspected.reason) };
  }
  return deps.git.isGitRepoDir(repoDir) ? { ok: true } : { ok: false, reason: null };
}

/**
 * Walks `startDir` and its ancestors for a `.git` file or directory so package-scoped `.qa/`
 * checkouts detect enclosing linked worktrees or repositories without live `git`.
 * @param {(path: string) => boolean} existsFn
 * @param {string} startDir
 * @returns {boolean}
 */
function hasDotGitInAncestors(existsFn, startDir) {
  let cur = resolve(startDir);
  while (true) {
    if (existsFn(join(cur, ".git"))) return true;
    const parent = dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
}

/**
 * Verifies gitignore standing for existing `.qa/auth`, `.env`, `file:` secrets, and `login_state` files.
 * Keeps `.qa/auth.example` (`auth_example_*`) strictly bound to `sharedNotes` while inspecting
 * `combinedNotes` for `.qa/auth`, `.env`, `file:`, `login_state`, `git_standing_unverifiable`,
 * and `auth_keys_missing`.
 * @param {AccessDeps} deps
 * @param {string} root
 * @param {readonly ValidatedAccessNote[]} sharedNotes
 * @param {readonly ValidatedAccessNote[]} combinedNotes
 * @param {string[]} warnings
 * @returns {{ refusal: AccessRefusal | null, gitError: string | null }}
 */
function checkSecretFileStanding(deps, root, sharedNotes, combinedNotes, warnings) {
  const repoDir = dirname(resolve(root));
  const repoCheck = checkGitRepoDir(deps, repoDir);
  const inGit = repoCheck.ok;
  const sharedAuthKeys = authKeysNeeded(sharedNotes);
  const combinedAuthKeys = authKeysNeeded(combinedNotes);
  const usesEnv = combinedNotes.some((n) =>
    ["via", "header_via", "expired_via"].some((f) => typeof n.data[f] === "string" && /^env:[A-Z_][A-Z0-9_]*$/.test(/** @type {string} */ (n.data[f]))),
  );
  /** @type {string | null} */
  let unverifiableGitError = null;
  /** @type {readonly AuthLocation[]} */
  let authLocations = [];
  /** @type {readonly AuthLocation[]} */
  let existingAuthFiles = [];
  let hasDotGit = false;

  if (inGit) {
    for (const loc of deps.credentials.authFiles(root)) {
      const standing = fileStanding(
        loc.dir,
        loc.rel,
        { tracked: "credential_auth_tracked", notIgnored: "credential_auth_not_ignored" },
        { skipOutsideRepo: false, checkout: loc.checkout },
      );
      const exists = deps.fs.exists(loc.file);
      const tracked = standing?.code === "credential_auth_tracked";
      if (standing !== null && (exists || tracked)) {
        return {
          refusal: {
            code: "auth_tracked_or_unignored",
            file: loc.rel,
            tracked,
            gitignore_line: `/${loc.rel}`,
            hint: tracked
              ? `Git tracks \`${loc.rel}\`; run \`git rm --cached -- ${loc.rel}\` and add \`/${loc.rel}\` to \`.gitignore\`.`
              : `Git would track \`${loc.rel}\`; add \`/${loc.rel}\` to \`.gitignore\`.`,
          },
          gitError: null,
        };
      }
      if (!exists && combinedAuthKeys.length > 0 && loc.checkout === "worktree" && standing !== null) {
        warnings.push("auth_not_gitignored");
      }
    }

    if (usesEnv) {
      const envRefusal = deps.credentials.credentialEnvRefusal(root);
      if (envRefusal && STANDING_CODES.has(envRefusal.code)) {
        return {
          refusal: {
            code: "auth_tracked_or_unignored",
            file: envRefusal.file ?? ".env",
            gitignore_line: envRefusal.gitignore_line,
            hint: envRefusal.message,
          },
          gitError: null,
        };
      }
    }

    const repoInfo = resolveRepoQaPrefix(root, {
      exists: deps.fs.exists,
      realpath: deps.fs.realpath,
      repositoryOf: deps.git.repositoryOf,
    });
    if (repoInfo !== null) {
      for (const note of combinedNotes) {
        /** @type {string[]} */
        const paths = [];
        if (typeof note.data.via === "string" && note.data.via.startsWith("file:")) {
          paths.push(note.data.via.slice("file:".length));
        }
        if (isMap(note.data.identifiers) && typeof note.data.identifiers.login_state === "string") {
          paths.push(note.data.identifiers.login_state);
        }
        for (const rel of paths) {
          if (!isRepoRelativePath(rel)) continue;
          const abs = resolve(repoInfo.top, rel);
          if (!deps.fs.exists(abs)) continue;
          const standing = fileStanding(
            repoInfo.top,
            rel,
            { tracked: "credential_auth_tracked", notIgnored: "credential_auth_not_ignored" },
            { skipOutsideRepo: true },
          );
          if (standing !== null) {
            const tracked = standing.code === "credential_auth_tracked";
            return {
              refusal: {
                code: "auth_tracked_or_unignored",
                file: rel,
                tracked,
                gitignore_line: `/${rel}`,
                hint: tracked
                  ? `Git tracks \`${rel}\`; run \`git rm --cached -- ${rel}\` and add \`/${rel}\` to \`.gitignore\`.`
                  : `Git would track \`${rel}\`; add \`/${rel}\` to \`.gitignore\`.`,
              },
              gitError: null,
            };
          }
        }
      }
    }
  } else {
    authLocations = deps.credentials.authFiles(root);
    existingAuthFiles = authLocations.filter((loc) => deps.fs.exists(loc.file));
    hasDotGit = hasDotGitInAncestors(deps.fs.exists, repoDir);
    const hasEnvFile = usesEnv && deps.fs.exists(join(repoDir, ".env"));
    const hasLocalOverlay = deps.fs.exists(join(root, "project.local.md")) || deps.fs.exists(join(root, "access.local.md"));
    let hasReferencedSecretFile = false;
    for (const note of combinedNotes) {
      /** @type {string[]} */
      const paths = [];
      if (typeof note.data.via === "string" && note.data.via.startsWith("file:")) {
        paths.push(note.data.via.slice("file:".length));
      }
      if (isMap(note.data.identifiers) && typeof note.data.identifiers.login_state === "string") {
        paths.push(note.data.identifiers.login_state);
      }
      for (const rel of paths) {
        if (!isRepoRelativePath(rel) || !resolvesInside(repoDir, rel)) continue;
        if (deps.fs.exists(resolve(repoDir, rel))) {
          hasReferencedSecretFile = true;
          break;
        }
      }
      if (hasReferencedSecretFile) break;
    }
    if (existingAuthFiles.length > 0 || hasEnvFile || hasReferencedSecretFile || hasLocalOverlay || (combinedAuthKeys.length > 0 && hasDotGit)) {
      warnings.push("git_standing_unverifiable");
      unverifiableGitError = repoCheck.reason || null;
    }
  }

  if (sharedAuthKeys.length > 0) {
    const templatePath = join(root, AUTH_TEMPLATE);
    const expectedTemplate = authTemplate(sharedNotes, { accessPath: ".qa/access.md" });
    if (!deps.fs.exists(templatePath)) {
      warnings.push("auth_example_missing");
    } else {
      try {
        const currentTemplate = normalizeText(deps.fs.readFile(templatePath, "utf8"));
        if (templateKeysWithValue(currentTemplate).length > 0) {
          warnings.push("auth_example_has_value");
        }
        if (expectedTemplate !== null && currentTemplate !== expectedTemplate) {
          warnings.push("auth_example_stale");
        }
      } catch {
        warnings.push("auth_example_unreadable");
      }
    }
  }

  if (combinedAuthKeys.length > 0) {
    if (inGit) {
      const held = deps.credentials.authKeysHeld(root);
      const missing = combinedAuthKeys.filter((k) => !held.has(k));
      if (missing.length > 0) {
        warnings.push(`auth_keys_missing:${missing.join(",")}`);
      }
    } else if (existingAuthFiles.length === 0 && !hasDotGit) {
      warnings.push(`auth_keys_missing:${combinedAuthKeys.join(",")}`);
    }
  }

  return { refusal: null, gitError: unverifiableGitError };
}

/**
 * Executes `qa.mjs access check [--target <name>] [--input <file>]`.
 * @param {AccessDeps} deps
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runCheck(deps, ctx) {
  const overlay = ctx.overlay ?? emptyOverlayState(ctx.project);
  if (overlay.project_local_refusal !== null) return refuse(overlay.project_local_refusal);
  if (overlay.access_local_refusal !== null) return refuse(overlay.access_local_refusal);

  const targetRes = resolveTarget(ctx);
  if (!targetRes.ok) return refuse(targetRes.refusal);

  const knownSecrets = safeKnownSecrets(deps, ctx.root);
  /** @type {string | null} */
  let accessText = null;
  /** @type {string | null} */
  let stagedLocalText = null;

  if (ctx.options.input !== undefined) {
    if (typeof ctx.options.input !== "string" || ctx.options.input.trim() === "") {
      throw usageError("`--input <file>` must be a non-empty file path.", { mode: "access", action: "check" });
    }
    /** @type {unknown} */
    let parsedInput;
    try {
      parsedInput = JSON.parse(ctx.readInput());
    } catch (error) {
      if (isUsageError(error)) throw error;
      return refuse({ code: "access_invalid", hint: "`--input` file must contain valid JSON `{ access_md?, access_local_md? }`." });
    }
    if (!isPlainObject(parsedInput)) {
      return refuse({
        code: "access_invalid",
        field: "access_md",
        hint: "`--input` JSON must be an object `{ access_md?, access_local_md? }`.",
      });
    }
    if (parsedInput.access_md !== undefined && typeof parsedInput.access_md !== "string") {
      return refuse({
        code: "access_invalid",
        field: "access_md",
        hint: "`access_md` must be a string when provided.",
      });
    }
    if (parsedInput.access_local_md !== undefined && typeof parsedInput.access_local_md !== "string") {
      return refuse({
        code: "access_local_invalid",
        field: "access_local_md",
        hint: "`access_local_md` must be a string when provided.",
      });
    }
    if (parsedInput.access_md === undefined && parsedInput.access_local_md === undefined) {
      return refuse({
        code: "access_invalid",
        field: "access_md",
        hint: "`--input` JSON must include string `access_md` and/or `access_local_md`.",
      });
    }
    if (typeof parsedInput.access_md === "string") {
      accessText = parsedInput.access_md;
    } else {
      const accessPath = join(ctx.root, "access.md");
      if (deps.fs.exists(accessPath)) {
        try {
          accessText = deps.fs.readFile(accessPath, "utf8");
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return refuse({ code: "access_invalid", path: "access.md", hint: `Cannot read \`.qa/access.md\`: ${msg}` });
        }
      } else if (deps.fs.exists(join(ctx.root, "train", "access.md"))) {
        return refuse({
          code: "access_local_requires_access_md",
          path: "access.local.md",
          hint: "Cannot combine `.qa/access.local.md` with legacy `.qa/train/access.md`; migrate `.qa/train/access.md` to `.qa/access.md` first.",
        });
      }
    }
    if (typeof parsedInput.access_local_md === "string") {
      stagedLocalText = parsedInput.access_local_md;
    }
  } else {
    const accessPath = join(ctx.root, "access.md");
    if (deps.fs.exists(accessPath)) {
      try {
        accessText = deps.fs.readFile(accessPath, "utf8");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return refuse({ code: "access_invalid", path: "access.md", hint: `Cannot read \`.qa/access.md\`: ${msg}` });
      }
    }
  }

  /** @type {string[]} */
  const warnings = [];
  /** @type {ValidatedAccessNote[]} */
  let sharedNotes = [];

  if (accessText === null) {
    warnings.push("access_md_missing");
  } else {
    const validated = validateAccessDocument("access.md", accessText, knownSecrets);
    if (!validated.ok) return refuse(validated.refusal);
    sharedNotes = validated.notes;
  }

  const accessSet = readAccessSet(ctx.root, { checkStanding: false, validate: false });
  if (accessSet.refusal !== null) return refuse(accessSet.refusal);

  /** @type {ValidatedAccessNote[]} */
  let localNotes = [];
  if (stagedLocalText !== null) {
    const localValidated = validateAccessDocument("access.local.md", stagedLocalText, knownSecrets);
    if (!localValidated.ok) return refuse(localValidated.refusal);
    localNotes = localValidated.notes;
    const localKeySet = new Set(localNotes.map((n) => n.key));
    /** @type {AccessCoherenceNote[]} */
    const combinedCoherence = [
      ...sharedNotes
        .filter((n) => !localKeySet.has(n.key))
        .map((n) => ({ key: n.key, rel: "access.md", line: n.line, data: n.data })),
      ...localNotes.map((n) => ({ key: n.key, rel: "access.local.md", line: n.line, data: n.data })),
    ];
    const coherence = checkAccessCoherence(combinedCoherence);
    if (coherence !== null) {
      return refuse(coherence.code === "access_invalid" ? { ...coherence, code: "access_local_invalid" } : coherence);
    }
  } else {
    const localEntries = accessSet.local?.access_notes ?? [];
    localNotes = localEntries.map((e) => ({ key: e.key, title: e.statement ?? e.key, line: e.line, data: e.data }));
    if (ctx.options.input !== undefined && localNotes.length > 0) {
      const localKeySet = new Set(localNotes.map((n) => n.key));
      /** @type {AccessCoherenceNote[]} */
      const combinedCoherence = [
        ...sharedNotes
          .filter((n) => !localKeySet.has(n.key))
          .map((n) => ({ key: n.key, rel: "access.md", line: n.line, data: n.data })),
        ...localNotes.map((n) => ({ key: n.key, rel: "access.local.md", line: n.line, data: n.data })),
      ];
      const coherence = checkAccessCoherence(combinedCoherence);
      if (coherence !== null) {
        return refuse(coherence.code === "access_invalid" ? { ...coherence, code: "access_local_invalid" } : coherence);
      }
    }
  }

  const localByKey = new Map(localNotes.map((n) => [n.key, n]));
  /** @type {Set<string>} */
  const replaced = new Set();
  /** @type {ValidatedAccessNote[]} */
  const combinedNotes = [];
  for (const s of sharedNotes) {
    const rep = localByKey.get(s.key);
    if (rep) {
      combinedNotes.push(rep);
      replaced.add(s.key);
    } else {
      combinedNotes.push(s);
    }
  }
  for (const note of localNotes) {
    if (!replaced.has(note.key)) {
      combinedNotes.push(note);
    }
  }

  const summaries = combinedNotes.map((n) => summarizeAccessNote(n, targetRes.origin));
  if (targetRes.origin !== null && summaries.length > 0 && !summaries.some((s) => s.matches_target === true)) {
    warnings.push("no_notes_for_target");
  }

  const standingCheck = checkSecretFileStanding(deps, ctx.root, sharedNotes, combinedNotes, warnings);
  if (standingCheck.refusal !== null) return refuse(standingCheck.refusal);

  const local = summarizeLocalState(ctx.root, overlay, accessSet);

  return {
    exit: 0,
    json: {
      mode: "access",
      action: "check",
      ok: true,
      target: targetRes.target,
      notes: summaries,
      warnings,
      ...(standingCheck.gitError && { git_error: standingCheck.gitError }),
      local,
    },
  };
}

/**
 * Maps a `writeQaV2` refusal into `ACCESS_REFUSAL_CODES`.
 * @param {AccessRefusal} refusal
 * @returns {AccessRefusal}
 */
function mapWriteRefusal(refusal) {
  if (ACCESS_REFUSAL_CODES.includes(refusal.code) || PASSTHROUGH_WRITE_CODES.includes(refusal.code)) return refusal;
  if (refusal.code === "invalid_input") return { ...refusal, code: "access_invalid" };
  return { ...refusal, code: "write_failed" };
}

/**
 * Executes `qa.mjs access apply --input <file>`.
 * @param {AccessDeps} deps
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runApply(deps, ctx) {
  const rawInputOpt = ctx.options.input;
  if (typeof rawInputOpt !== "string" || rawInputOpt.trim() === "") {
    throw usageError("`--input <file>` is required and must be a non-empty file path.", {
      mode: "access",
      action: "apply",
    });
  }

  /** @type {unknown} */
  let payload;
  try {
    payload = JSON.parse(ctx.readInput());
  } catch (error) {
    if (isUsageError(error)) throw error;
    return refuse({
      code: "access_invalid",
      hint: "`--input` file must contain valid JSON `{ access_md?, access_local_md?, auth_example?, gitignore_auth?, gitignore_local? }`.",
    });
  }

  if (!isPlainObject(payload)) {
    return refuse({
      code: "access_invalid",
      hint: "`--input` JSON must be an object `{ access_md?, access_local_md?, auth_example?, gitignore_auth?, gitignore_local? }`.",
    });
  }
  if (payload.access_md !== undefined && typeof payload.access_md !== "string") {
    return refuse({ code: "access_invalid", field: "access_md", hint: "`access_md` must be a string." });
  }
  if (payload.access_local_md !== undefined && typeof payload.access_local_md !== "string") {
    return refuse({ code: "access_local_invalid", field: "access_local_md", hint: "`access_local_md` must be a string." });
  }
  if (payload.auth_example !== undefined && typeof payload.auth_example !== "string") {
    return refuse({ code: "access_invalid", field: "auth_example", hint: "`auth_example` must be a string." });
  }
  if (payload.gitignore_auth !== undefined && typeof payload.gitignore_auth !== "boolean") {
    return refuse({ code: "access_invalid", field: "gitignore_auth", hint: "`gitignore_auth` must be a boolean." });
  }
  if (payload.gitignore_local !== undefined && typeof payload.gitignore_local !== "boolean") {
    return refuse({ code: "access_local_invalid", field: "gitignore_local", hint: "`gitignore_local` must be a boolean." });
  }

  const hasAccessMd = typeof payload.access_md === "string";
  const hasAccessLocalMd = typeof payload.access_local_md === "string";
  const hasAuthExample = typeof payload.auth_example === "string";
  const wantsGitignoreAuth = payload.gitignore_auth === true;
  const wantsGitignoreLocal = payload.gitignore_local === true;

  if (!hasAccessMd && !hasAccessLocalMd && !hasAuthExample && !wantsGitignoreAuth && !wantsGitignoreLocal) {
    return refuse({
      code: "access_invalid",
      hint: "Specify at least one of `access_md`, `access_local_md`, `auth_example`, `gitignore_auth: true`, or `gitignore_local: true`.",
    });
  }

  const repoInfo = wantsGitignoreAuth || wantsGitignoreLocal || hasAccessLocalMd
    ? resolveRepoQaPrefix(ctx.root, {
      exists: deps.fs.exists,
      realpath: deps.fs.realpath,
      repositoryOf: deps.git.repositoryOf,
    })
    : null;

  if (repoInfo !== null) {
    if (wantsGitignoreAuth) {
      const authRel = `${repoInfo.relQa}/auth`;
      const standing = fileStanding(
        repoInfo.top,
        authRel,
        { tracked: "credential_auth_tracked", notIgnored: "credential_auth_not_ignored" },
        { skipOutsideRepo: true },
      );
      if (standing?.code === "credential_auth_tracked") {
        return refuse({
          code: "auth_tracked_or_unignored",
          file: authRel,
          tracked: true,
          gitignore_line: `/${authRel}`,
          hint: `Git tracks \`${authRel}\`; run \`git rm --cached -- ${authRel}\` before relying on \`.gitignore\`.`,
        });
      }
    }
    if (hasAccessLocalMd || wantsGitignoreLocal) {
      const localTargetsToCheck = hasAccessLocalMd
        ? ["access.local.md"]
        : ["project.local.md", "access.local.md"];
      for (const localName of localTargetsToCheck) {
        const localRel = `${repoInfo.relQa}/${localName}`;
        const standing = fileStanding(
          repoInfo.top,
          localRel,
          { tracked: "local_overlay_tracked", notIgnored: "local_overlay_not_ignored" },
          { skipOutsideRepo: true },
        );
        if (standing?.code === "local_overlay_tracked") {
          return refuse({ ...standing, path: localName, hint: standing.message });
        }
      }
    }
  }

  const knownSecrets = safeKnownSecrets(deps, ctx.root);
  /** @type {ValidatedAccessNote[]} */
  let sharedNotes = [];
  /** @type {Array<{ path: string, content: string }>} */
  const writes = [];

  if (hasAccessMd) {
    const accessMd = /** @type {string} */ (payload.access_md);
    const validated = validateAccessDocument("access.md", accessMd, knownSecrets);
    if (!validated.ok) return refuse(validated.refusal);
    sharedNotes = validated.notes;
    writes.push({ path: "access.md", content: accessMd });
    if (!hasAuthExample) {
      const generated = authTemplate(validated.notes, { accessPath: ".qa/access.md" });
      if (generated !== null) {
        writes.push({ path: "auth.example", content: generated });
      }
    }
  }

  if (hasAuthExample) {
    const authEx = /** @type {string} */ (payload.auth_example);
    if (authEx.includes("\0")) {
      return refuse({
        code: "access_invalid",
        path: "auth.example",
        hint: "Template `auth.example` must be valid UTF-8 text without NUL bytes.",
      });
    }
    const exSecret = scanTextForSecrets("auth.example", authEx, knownSecrets);
    if (exSecret !== null) return refuse(exSecret);
    writes.push({ path: "auth.example", content: authEx });
  }

  if (hasAccessLocalMd) {
    const accessLocalMd = /** @type {string} */ (payload.access_local_md);
    if (!hasAccessMd) {
      const sharedPath = join(ctx.root, "access.md");
      if (!deps.fs.exists(sharedPath)) {
        if (deps.fs.exists(join(ctx.root, "train", "access.md"))) {
          return refuse({
            code: "access_local_requires_access_md",
            path: "access.local.md",
            hint: "Cannot combine `.qa/access.local.md` with legacy `.qa/train/access.md`; migrate `.qa/train/access.md` to `.qa/access.md` first.",
          });
        }
      } else {
        /** @type {string} */
        let existingAccessText;
        try {
          existingAccessText = deps.fs.readFile(sharedPath, "utf8");
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return refuse({ code: "access_invalid", path: "access.md", hint: `Cannot read \`.qa/access.md\`: ${msg}` });
        }
        const sharedVal = validateAccessDocument("access.md", existingAccessText, knownSecrets);
        if (!sharedVal.ok) return refuse(sharedVal.refusal);
        sharedNotes = sharedVal.notes;
      }
    }

    const localVal = validateAccessDocument("access.local.md", accessLocalMd, knownSecrets);
    if (!localVal.ok) return refuse(localVal.refusal);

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
      return refuse(coherence.code === "access_invalid" ? { ...coherence, code: "access_local_invalid" } : coherence);
    }

    writes.push({ path: "access.local.md", content: accessLocalMd });
  }

  let gitignoreUpdated = false;
  if (repoInfo !== null) {
    /** @type {string[]} */
    const linesToAdd = [];
    if (wantsGitignoreAuth) {
      linesToAdd.push(`/${repoInfo.relQa}/auth`);
    }
    if (wantsGitignoreLocal) {
      linesToAdd.push(`/${repoInfo.relQa}/project.local.md`, `/${repoInfo.relQa}/access.local.md`);
    }
    for (const line of linesToAdd) {
      try {
        const res = deps.git.appendIgnoreLine(repoInfo.top, line);
        if (res.added) gitignoreUpdated = true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return refuse({ code: "write_failed", path: ".gitignore", hint: `Could not update \`.gitignore\`: ${msg}` });
      }
    }
    if (linesToAdd.length > 0) {
      resetFileStandingCache(repoInfo.top);
    }
  }

  if (repoInfo !== null && (hasAccessLocalMd || wantsGitignoreLocal)) {
    const localTargetsToCheck = hasAccessLocalMd
      ? ["access.local.md"]
      : ["project.local.md", "access.local.md"];
    for (const localName of localTargetsToCheck) {
      const localRel = `${repoInfo.relQa}/${localName}`;
      const standing = fileStanding(
        repoInfo.top,
        localRel,
        { tracked: "local_overlay_tracked", notIgnored: "local_overlay_not_ignored" },
        { skipOutsideRepo: true },
      );
      if (standing !== null) {
        return refuse({ ...standing, path: localName, hint: standing.message });
      }
    }
  }

  /** @type {string[]} */
  let written = [];
  if (writes.length > 0) {
    const writeRes = deps.fs.writeQa({ root: ctx.root, writes });
    if (!writeRes.ok) return refuse(mapWriteRefusal(writeRes.refusal));
    written = writeRes.written;
  }

  return {
    exit: 0,
    json: {
      mode: "access",
      action: "apply",
      ok: true,
      written,
      gitignore_updated: gitignoreUpdated,
    },
  };
}

/**
 * The `access` mode for `qa.mjs` (`check`, `apply`).
 * @param {AccessDeps} [deps]
 * @returns {V2Mode}
 */
export function accessMode(deps = ACCESS_DEFAULT_DEPS) {
  return {
    usage: "access <check [--target <name>] [--input <file>] | apply --input <file>>",
    localOverlayPolicy: "report",
    actions: {
      check: {
        usage: "access check [--target <name>] [--input <file>]",
        options: { target: "value", input: "value" },
        positionals: { min: 0, max: 0 },
        localOverlayPolicy: "report",
        run: (_args, ctx) => runCheck(deps, ctx),
      },
      apply: {
        usage: "access apply --input <file>",
        options: { input: "value" },
        positionals: { min: 0, max: 0 },
        localOverlayPolicy: "report",
        run: (_args, ctx) => runApply(deps, ctx),
      },
    },
  };
}
