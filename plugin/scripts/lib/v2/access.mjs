// @ts-check
// Credential and Access note `access` mode engine for `qa.mjs` (Wave 4 PR 1):
// `access check [--target <name>] [--input <file>]` validates `.qa/access.md` (or staged draft)
// via `write-qa.mjs:validateAccessDocument`, checks `.qa/auth` / `.env` / `login_state` gitignore
// standing, and reports safe note metadata; `access apply --input <file>` writes `.qa/access.md` /
// `.qa/auth.example` via `writeQaV2` and appends `/.qa/auth` to repo `.gitignore`.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isHeaderOnly, isNoLogin, isRepoRelativePath } from "../access-note.mjs";
import { authKeysNeeded, authTemplate, templateKeysWithValue } from "../auth-template.mjs";
import {
  AUTH_TEMPLATE,
  authFiles,
  authKeysHeld,
  credentialEnvRefusal,
  isGitRepoDir,
  resolveAuthKey,
} from "../credential-source.mjs";
import { shownKey } from "../credentials.mjs";
import { isMap } from "../dialect.mjs";
import { runGit } from "../git.mjs";
import { repositoryOf } from "../git-tree-raw.mjs";
import { appendIgnoreLine } from "../gitignore-line.mjs";
import { loadKnownSecrets } from "../header-credential.mjs";
import { isUsageError, usageError } from "./args.mjs";
import { resolveRepoQaPrefix } from "./init.mjs";
import { normalizeText } from "./parse.mjs";
import { validateAccessDocument, writeQaV2 } from "./write-qa.mjs";

/** @import { AuthLocation, CredentialSourceRefusal } from "../credential-source.mjs" */
/** @import { KnownSecretInput } from "../credentials.mjs" */
/** @import { V2Context, V2Mode, V2Result } from "./modes.mjs" */
/** @import { ValidatedAccessNote } from "./write-qa.mjs" */

/**
 * Refusal codes owned by `access` mode.
 * @type {readonly string[]}
 */
export const ACCESS_REFUSAL_CODES = Object.freeze([
  "target_required",
  "target_unknown",
  "access_invalid",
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
 * Checks whether `rel` inside `repoTop` is tracked or unignored by git.
 * @param {AccessDeps} deps
 * @param {string} repoTop
 * @param {string} rel
 * @returns {{ tracked: boolean, ignored: boolean }}
 */
function gitStanding(deps, repoTop, rel) {
  const tracked = deps.git.runGit(repoTop, ["ls-files", "--error-unmatch", "--", rel]).status === 0;
  const ignored = deps.git.runGit(repoTop, ["check-ignore", "--quiet", "--", rel]).status === 0;
  return { tracked, ignored };
}

/**
 * Verifies gitignore standing for existing `.qa/auth`, `.env`, `file:` secrets, and `login_state` files.
 * @param {AccessDeps} deps
 * @param {string} root
 * @param {readonly ValidatedAccessNote[]} parsedNotes
 * @param {string[]} warnings
 * @returns {AccessRefusal | null}
 */
function checkSecretFileStanding(deps, root, parsedNotes, warnings) {
  const repoDir = dirname(resolve(root));
  const inGit = deps.git.isGitRepoDir(repoDir);
  const neededAuthKeys = authKeysNeeded(parsedNotes);

  if (inGit) {
    for (const loc of deps.credentials.authFiles(root)) {
      const standing = gitStanding(deps, loc.dir, loc.rel);
      const exists = deps.fs.exists(loc.file);
      if ((exists || standing.tracked) && (standing.tracked || !standing.ignored)) {
        return {
          code: "auth_tracked_or_unignored",
          file: loc.rel,
          tracked: standing.tracked,
          gitignore_line: `/${loc.rel}`,
          hint: standing.tracked
            ? `Git tracks \`${loc.rel}\`; run \`git rm --cached -- ${loc.rel}\` and add \`/${loc.rel}\` to \`.gitignore\`.`
            : `Git would track \`${loc.rel}\`; add \`/${loc.rel}\` to \`.gitignore\`.`,
        };
      }
      if (!exists && neededAuthKeys.length > 0 && loc.checkout === "worktree" && !standing.ignored) {
        warnings.push("auth_not_gitignored");
      }
    }

    const usesEnv = parsedNotes.some((n) =>
      ["via", "header_via", "expired_via"].some((f) => typeof n.data[f] === "string" && /^env:[A-Z_][A-Z0-9_]*$/.test(/** @type {string} */ (n.data[f]))),
    );
    if (usesEnv) {
      const envRefusal = deps.credentials.credentialEnvRefusal(root);
      if (envRefusal && STANDING_CODES.has(envRefusal.code)) {
        return {
          code: "auth_tracked_or_unignored",
          file: envRefusal.file ?? ".env",
          gitignore_line: envRefusal.gitignore_line,
          hint: envRefusal.message,
        };
      }
    }

    const repoInfo = resolveRepoQaPrefix(root, {
      exists: deps.fs.exists,
      realpath: deps.fs.realpath,
      repositoryOf: deps.git.repositoryOf,
    });
    if (repoInfo !== null) {
      for (const note of parsedNotes) {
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
          const standing = gitStanding(deps, repoInfo.top, rel);
          if (standing.tracked || !standing.ignored) {
            return {
              code: "auth_tracked_or_unignored",
              file: rel,
              tracked: standing.tracked,
              gitignore_line: `/${rel}`,
              hint: standing.tracked
                ? `Git tracks \`${rel}\`; run \`git rm --cached -- ${rel}\` and add \`/${rel}\` to \`.gitignore\`.`
                : `Git would track \`${rel}\`; add \`/${rel}\` to \`.gitignore\`.`,
            };
          }
        }
      }
    }
  }

  if (neededAuthKeys.length > 0) {
    const templatePath = join(root, AUTH_TEMPLATE);
    const expectedTemplate = authTemplate(parsedNotes, { accessPath: ".qa/access.md" });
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

    const held = deps.credentials.authKeysHeld(root);
    const missing = neededAuthKeys.filter((k) => !held.has(k));
    if (missing.length > 0) {
      warnings.push(`auth_keys_missing:${missing.join(",")}`);
    }
  }

  return null;
}

/**
 * Executes `qa.mjs access check [--target <name>] [--input <file>]`.
 * @param {AccessDeps} deps
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runCheck(deps, ctx) {
  const targetRes = resolveTarget(ctx);
  if (!targetRes.ok) return refuse(targetRes.refusal);

  const knownSecrets = safeKnownSecrets(deps, ctx.root);
  /** @type {string | null} */
  let accessText = null;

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
      return refuse({ code: "access_invalid", hint: "`--input` file must contain valid JSON `{ access_md }`." });
    }
    if (!isPlainObject(parsedInput) || typeof parsedInput.access_md !== "string") {
      return refuse({
        code: "access_invalid",
        field: "access_md",
        hint: "`--input` JSON must be an object with string `access_md`.",
      });
    }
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
    }
  }

  /** @type {string[]} */
  const warnings = [];
  /** @type {ValidatedAccessNote[]} */
  let parsedNotes = [];
  /** @type {AccessNoteSummary[]} */
  let summaries = [];

  if (accessText === null) {
    warnings.push("access_md_missing");
  } else {
    const validated = validateAccessDocument("access.md", accessText, knownSecrets);
    if (!validated.ok) return refuse(validated.refusal);
    parsedNotes = validated.notes;
    summaries = parsedNotes.map((n) => summarizeAccessNote(n, targetRes.origin));
    if (targetRes.origin !== null && summaries.length > 0 && !summaries.some((s) => s.matches_target === true)) {
      warnings.push("no_notes_for_target");
    }
  }

  const standingProblem = checkSecretFileStanding(deps, ctx.root, parsedNotes, warnings);
  if (standingProblem !== null) return refuse(standingProblem);

  return {
    exit: 0,
    json: {
      mode: "access",
      action: "check",
      ok: true,
      target: targetRes.target,
      notes: summaries,
      warnings,
    },
  };
}

/**
 * Maps a `writeQaV2` refusal into `ACCESS_REFUSAL_CODES`.
 * @param {AccessRefusal} refusal
 * @returns {AccessRefusal}
 */
function mapWriteRefusal(refusal) {
  if (ACCESS_REFUSAL_CODES.includes(refusal.code)) return refusal;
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
      hint: "`--input` file must contain valid JSON `{ access_md?, auth_example?, gitignore_auth? }`.",
    });
  }

  if (!isPlainObject(payload)) {
    return refuse({
      code: "access_invalid",
      hint: "`--input` JSON must be an object `{ access_md?, auth_example?, gitignore_auth? }`.",
    });
  }
  if (payload.access_md !== undefined && typeof payload.access_md !== "string") {
    return refuse({ code: "access_invalid", field: "access_md", hint: "`access_md` must be a string." });
  }
  if (payload.auth_example !== undefined && typeof payload.auth_example !== "string") {
    return refuse({ code: "access_invalid", field: "auth_example", hint: "`auth_example` must be a string." });
  }
  if (payload.gitignore_auth !== undefined && typeof payload.gitignore_auth !== "boolean") {
    return refuse({ code: "access_invalid", field: "gitignore_auth", hint: "`gitignore_auth` must be a boolean." });
  }

  /** @type {Array<{ path: string, content: string }>} */
  const writes = [];
  if (typeof payload.access_md === "string") {
    writes.push({ path: "access.md", content: payload.access_md });
    if (payload.auth_example === undefined) {
      const knownSecrets = safeKnownSecrets(deps, ctx.root);
      const validated = validateAccessDocument("access.md", payload.access_md, knownSecrets);
      if (!validated.ok) return refuse(validated.refusal);
      const generated = authTemplate(validated.notes, { accessPath: ".qa/access.md" });
      if (generated !== null) {
        writes.push({ path: "auth.example", content: generated });
      }
    }
  }
  if (typeof payload.auth_example === "string") {
    writes.push({ path: "auth.example", content: payload.auth_example });
  }

  const wantsGitignore = payload.gitignore_auth === true;
  if (writes.length === 0 && !wantsGitignore) {
    return refuse({
      code: "access_invalid",
      hint: "Specify at least one of `access_md`, `auth_example`, or `gitignore_auth: true`.",
    });
  }

  const repoInfo = wantsGitignore
    ? resolveRepoQaPrefix(ctx.root, {
      exists: deps.fs.exists,
      realpath: deps.fs.realpath,
      repositoryOf: deps.git.repositoryOf,
    })
    : null;
  if (repoInfo !== null) {
    const authRel = `${repoInfo.relQa}/auth`;
    const standing = gitStanding(deps, repoInfo.top, authRel);
    if (standing.tracked) {
      return refuse({
        code: "auth_tracked_or_unignored",
        file: authRel,
        tracked: true,
        gitignore_line: `/${authRel}`,
        hint: `Git tracks \`${authRel}\`; run \`git rm --cached -- ${authRel}\` before relying on \`.gitignore\`.`,
      });
    }
  }

  /** @type {string[]} */
  let written = [];
  if (writes.length > 0) {
    const writeRes = deps.fs.writeQa({ root: ctx.root, writes });
    if (!writeRes.ok) return refuse(mapWriteRefusal(writeRes.refusal));
    written = writeRes.written;
  }

  let gitignoreUpdated = false;
  if (repoInfo !== null) {
    try {
      const res = deps.git.appendIgnoreLine(repoInfo.top, `/${repoInfo.relQa}/auth`);
      gitignoreUpdated = res.added;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return refuse({ code: "write_failed", path: ".gitignore", hint: `Could not update \`.gitignore\`: ${msg}` });
    }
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
    actions: {
      check: {
        usage: "access check [--target <name>] [--input <file>]",
        options: { target: "value", input: "value" },
        positionals: { min: 0, max: 0 },
        run: (_args, ctx) => runCheck(deps, ctx),
      },
      apply: {
        usage: "access apply --input <file>",
        options: { input: "value" },
        positionals: { min: 0, max: 0 },
        run: (_args, ctx) => runApply(deps, ctx),
      },
    },
  };
}
