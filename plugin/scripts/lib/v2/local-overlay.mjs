// @ts-check
// Local overlay loader and provenance helpers for `.qa/project.local.md` and `.qa/access.local.md`
// (ADR-0083). Enforces lstatSync symlink containment and Git standing before reading local files.
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { readAccessSet } from "../access-read.mjs";
import { authKeysNeeded } from "../auth-template.mjs";
import { checkoutRoots, fileStanding } from "../credential-source.mjs";
import { repositoryOf } from "../git.mjs";
import { isContained } from "../paths.mjs";
import { overlaySourceRepos, overlayTargets, parseLocalProject } from "./schema-guard.mjs";

/** @import { AccessSetResult } from "../access-read.mjs" */
/** @import { OriginAlias } from "../credentials.mjs" */
/** @import { Project, SchemaRefusal } from "./schema-guard.mjs" */

/**
 * Runtime overlay state attached to v2 command contexts by `qa.mjs`.
 * @typedef {{
 *   project_local: boolean,
 *   access_local: boolean,
 *   target_sources: Record<string, "shared" | "local">,
 *   source_repo_sources: Record<string, "shared-same-repo" | "local" | "unmapped">,
 *   project_local_refusal: SchemaRefusal | null,
 *   access_local_refusal: { code: string, hint: string, [fact: string]: unknown } | null,
 *   notices: string[],
 * }} LocalOverlayState
 */

/**
 * User-facing `local` provenance block reported by `init state`, `execute plan`, `probe open`,
 * and `access check`.
 * @typedef {{
 *   project_local: boolean,
 *   access_local: boolean,
 *   targets: Record<string, "shared" | "local">,
 *   source_repos: Record<string, "shared-same-repo" | "local" | "unmapped">,
 *   notes: Record<string, "shared" | "local" | "local-replaces-shared">,
 *   auth_keys_local_only: string[],
 *   notices: string[],
 * }} LocalStateSummary
 */

const canonicalPath = realpathSync.native ?? realpathSync;

/**
 * @param {Project | null} sharedProject
 * @returns {Record<string, "shared" | "local">}
 */
function sharedTargetSources(sharedProject) {
  if (!sharedProject) return {};
  /** @type {Record<string, "shared" | "local">} */
  const out = {};
  for (const slug of Object.keys(sharedProject.targets)) {
    out[slug] = "shared";
  }
  return out;
}

/**
 * @param {Project | null} sharedProject
 * @returns {Record<string, "shared-same-repo" | "local" | "unmapped">}
 */
function sharedSourceRepoSources(sharedProject) {
  if (!sharedProject) return {};
  /** @type {Record<string, "shared-same-repo" | "local" | "unmapped">} */
  const out = {};
  for (const decl of sharedProject.sourceRepos) {
    out[decl.slug] = decl.same_repo ? "shared-same-repo" : "unmapped";
  }
  return out;
}

/**
 * Builds a clean default `LocalOverlayState` for `"skip"` mode or fallback callers.
 * @param {Project | null} sharedProject
 * @returns {LocalOverlayState}
 */
export function emptyOverlayState(sharedProject) {
  return {
    project_local: false,
    access_local: false,
    target_sources: sharedTargetSources(sharedProject),
    source_repo_sources: sharedSourceRepoSources(sharedProject),
    project_local_refusal: null,
    access_local_refusal: null,
    notices: [],
  };
}

/**
 * Gates `.qa/access.local.md` (standing + validation) for `qa.mjs` entry enforcement.
 * @param {string} root
 * @returns {AccessSetResult}
 */
export function gateAccessOverlay(root) {
  return readAccessSet(root, { checkStanding: true, validate: true });
}

/**
 * Loads and validates `.qa/project.local.md` (when present) and merges its `targets` on top of
 * `sharedProject`. Enforces symlink containment and Git standing (`skipOutsideRepo: true`).
 * @param {string | null} root
 * @param {Project | null} sharedProject
 * @returns {{ project: Project | null, sharedProject: Project | null, overlay: LocalOverlayState, refusal: SchemaRefusal | null }}
 */
export function loadProjectOverlay(root, sharedProject) {
  const baseOverlay = emptyOverlayState(sharedProject);
  if (!root || typeof root !== "string") {
    return { project: sharedProject, sharedProject, overlay: baseOverlay, refusal: null };
  }

  const localPath = join(root, "project.local.md");
  /** @type {import("node:fs").Stats} */
  let localStat;
  try {
    localStat = lstatSync(localPath);
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException} */ (err)?.code;
    if (code === "ENOENT") {
      return { project: sharedProject, sharedProject, overlay: baseOverlay, refusal: null };
    }
    const msg = err instanceof Error ? err.message : String(err);
    /** @type {SchemaRefusal} */
    const refusal = {
      code: "project_local_invalid",
      path: "project.local.md",
      hint: `Cannot stat \`.qa/project.local.md\`: ${msg}`,
    };
    return {
      project: sharedProject,
      sharedProject,
      overlay: { ...baseOverlay, project_local: true, project_local_refusal: refusal },
      refusal,
    };
  }

  const repo = repositoryOf(resolve(root));
  const baseDir = repo ? repo.top : resolve(root);
  try {
    const baseReal = canonicalPath(baseDir);
    const targetReal = canonicalPath(localPath);
    if (!isContained(baseReal, targetReal)) {
      /** @type {SchemaRefusal} */
      const refusal = {
        code: "local_overlay_symlink_outside",
        path: "project.local.md",
        hint: "`.qa/project.local.md` cannot be a symlink resolving outside the repository.",
      };
      return {
        project: sharedProject,
        sharedProject,
        overlay: { ...baseOverlay, project_local: true, project_local_refusal: refusal },
        refusal,
      };
    }
  } catch {
    /** @type {SchemaRefusal} */
    const refusal = {
      code: "local_overlay_symlink_outside",
      path: "project.local.md",
      hint: "`.qa/project.local.md` is a dangling or unresolvable symlink.",
    };
    return {
      project: sharedProject,
      sharedProject,
      overlay: { ...baseOverlay, project_local: true, project_local_refusal: refusal },
      refusal,
    };
  }

  if (repo !== null) {
    let repoTopReal;
    let qaReal;
    try {
      repoTopReal = canonicalPath(repo.top);
      qaReal = canonicalPath(resolve(root));
    } catch {
      /** @type {SchemaRefusal} */
      const refusal = {
        code: "local_overlay_symlink_outside",
        path: "project.local.md",
        hint: "Cannot resolve `.qa/` inside repository.",
      };
      return {
        project: sharedProject,
        sharedProject,
        overlay: { ...baseOverlay, project_local: true, project_local_refusal: refusal },
        refusal,
      };
    }
    if (!isContained(repoTopReal, qaReal)) {
      /** @type {SchemaRefusal} */
      const refusal = {
        code: "local_overlay_symlink_outside",
        path: "project.local.md",
        hint: "`.qa/` resolves outside the repository.",
      };
      return {
        project: sharedProject,
        sharedProject,
        overlay: { ...baseOverlay, project_local: true, project_local_refusal: refusal },
        refusal,
      };
    }
    const relQa = relative(repoTopReal, qaReal).split(sep).join("/");
    const relPath = relQa ? `${relQa}/project.local.md` : "project.local.md";
    const standing = fileStanding(
      repoTopReal,
      relPath,
      { tracked: "local_overlay_tracked", notIgnored: "local_overlay_not_ignored" },
      { skipOutsideRepo: true },
    );
    if (standing !== null) {
      /** @type {SchemaRefusal} */
      const refusal = { ...standing, path: "project.local.md", hint: standing.message };
      return {
        project: sharedProject,
        sharedProject,
        overlay: { ...baseOverlay, project_local: true, project_local_refusal: refusal },
        refusal,
      };
    }
  }

  /** @type {string} */
  let text;
  try {
    if (localStat.isSymbolicLink() && !statSync(localPath).isFile()) {
      /** @type {SchemaRefusal} */
      const refusal = {
        code: "project_local_invalid",
        path: "project.local.md",
        hint: "`.qa/project.local.md` must be a regular file.",
      };
      return {
        project: sharedProject,
        sharedProject,
        overlay: { ...baseOverlay, project_local: true, project_local_refusal: refusal },
        refusal,
      };
    }
    text = readFileSync(localPath, "utf8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    /** @type {SchemaRefusal} */
    const refusal = {
      code: "project_local_invalid",
      path: "project.local.md",
      hint: `Cannot read \`.qa/project.local.md\`: ${msg}`,
    };
    return {
      project: sharedProject,
      sharedProject,
      overlay: { ...baseOverlay, project_local: true, project_local_refusal: refusal },
      refusal,
    };
  }

  const parsed = parseLocalProject(text);
  if ("refusal" in parsed) {
    return {
      project: sharedProject,
      sharedProject,
      overlay: { ...baseOverlay, project_local: true, project_local_refusal: parsed.refusal },
      refusal: parsed.refusal,
    };
  }

  if (sharedProject === null) {
    return {
      project: null,
      sharedProject: null,
      overlay: { ...baseOverlay, project_local: true },
      refusal: null,
    };
  }

  const mergedTargets = overlayTargets(sharedProject, parsed.targets);
  if ("refusal" in mergedTargets) {
    return {
      project: sharedProject,
      sharedProject,
      overlay: { ...baseOverlay, project_local: true, project_local_refusal: mergedTargets.refusal },
      refusal: mergedTargets.refusal,
    };
  }

  const mergedRepos = overlaySourceRepos(mergedTargets.project, parsed.source_repos);
  if ("refusal" in mergedRepos) {
    return {
      project: sharedProject,
      sharedProject,
      overlay: { ...baseOverlay, project_local: true, project_local_refusal: mergedRepos.refusal },
      refusal: mergedRepos.refusal,
    };
  }

  return {
    project: mergedRepos.project,
    sharedProject,
    overlay: {
      ...baseOverlay,
      project_local: true,
      target_sources: mergedTargets.sources,
      source_repo_sources: mergedRepos.sources,
    },
    refusal: null,
  };
}

/**
 * Lazy informational notice emitted by provenance-reporting commands when running in a linked
 * worktree that lacks both local overlay files while the main checkout has either one. Never
 * reads file contents from the main checkout.
 * @param {string | null | undefined} root
 * @returns {string[]}
 */
export function worktreeLocalNotice(root) {
  if (!root || typeof root !== "string") return [];
  const roots = checkoutRoots(root);
  if (roots.length < 2) return [];
  const wt = roots[0];
  const main = roots[roots.length - 1];
  const wtHasLocal = existsSync(join(wt.root, "project.local.md")) || existsSync(join(wt.root, "access.local.md"));
  if (wtHasLocal) return [];
  const mainHasLocal = existsSync(join(main.root, "project.local.md")) || existsSync(join(main.root, "access.local.md"));
  return mainHasLocal ? ["local_overlay_in_main_checkout"] : [];
}

/**
 * Pure helper building origin/host alias descriptors for Targets whose in-use origin differs from
 * their shared origin.
 * @param {Project | null | undefined} sharedProject
 * @param {Project | null | undefined} project
 * @returns {OriginAlias[]}
 */
export function localOriginAliases(sharedProject, project) {
  if (!sharedProject || !project) return [];
  /** @type {OriginAlias[]} */
  const aliases = [];
  for (const [slug, localUrl] of Object.entries(project.targets)) {
    const sharedUrl = sharedProject.targets[slug];
    if (!sharedUrl) continue;
    try {
      const sharedParsed = new URL(sharedUrl);
      const localParsed = new URL(localUrl);
      if (localParsed.origin !== sharedParsed.origin) {
        aliases.push({
          slug,
          origin: localParsed.origin,
          host: localParsed.host,
        });
      }
    } catch {
      // Ignore unparseable URLs.
    }
  }
  return aliases;
}

/**
 * Builds the user-facing `local` provenance summary block for `init state`, `execute plan`,
 * `probe open`, and `access check`.
 * @param {string} root
 * @param {LocalOverlayState} overlay
 * @param {AccessSetResult | null | undefined} accessSet
 * @returns {LocalStateSummary}
 */
export function summarizeLocalState(root, overlay, accessSet) {
  const sharedEntries = accessSet?.shared?.access_notes ?? [];
  const sharedKeys = new Set(sharedEntries.map((e) => e.key));
  /** @type {Record<string, "shared" | "local" | "local-replaces-shared">} */
  const notes = {};
  for (const note of accessSet?.notes ?? []) {
    if (note.source === "local") {
      notes[note.key] = sharedKeys.has(note.key) ? "local-replaces-shared" : "local";
    } else {
      notes[note.key] = "shared";
    }
  }

  const sharedAuthKeys = new Set(authKeysNeeded(sharedEntries.map((e) => ({ key: e.key, data: e.data }))));
  const activeAuthKeys = authKeysNeeded((accessSet?.notes ?? []).map((n) => ({ key: n.key, data: n })));
  const authKeysLocalOnly = activeAuthKeys.filter((k) => !sharedAuthKeys.has(k));
  const notices = [...new Set([...(overlay.notices ?? []), ...worktreeLocalNotice(root)])];

  return {
    project_local: overlay.project_local,
    access_local: overlay.access_local || accessSet?.local !== null,
    targets: { ...overlay.target_sources },
    source_repos: { ...overlay.source_repo_sources },
    notes,
    auth_keys_local_only: authKeysLocalOnly,
    notices,
  };
}
