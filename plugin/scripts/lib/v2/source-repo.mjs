// @ts-check
// Lazy SUT source repository checkout/worktree resolver and path alias builder (ADR-0085).
// Consumes in-memory `ctx.project` + `ctx.overlay` (never reads `.qa/project*.md` from disk)
// and resolves checkouts lazily only in source-inspecting commands (`audit`, `plan`, `bug`).
import { realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { aliasSourcePaths } from "../credentials.mjs";
import { defaultBranch, inspectRepository, repositoryOf, resolveCommit, runGit, scrubGitStderr, uncommittedUnder } from "../git.mjs";
import { byCodeUnit } from "./graph.mjs";
import {
  RESERVED_SOURCE_REPO_SLUGS,
  SOURCE_REPO_REFUSAL_CODES,
  SOURCE_REPO_SLUG_RE,
} from "./schema-guard.mjs";

export { SOURCE_REPO_REFUSAL_CODES };

/** @import { SourcePathAlias } from "../credentials.mjs" */
/** @import { TestedCheckout } from "./execution-instance.mjs" */
/** @import { LocalOverlayState } from "./local-overlay.mjs" */
/** @import { InvalidSourceRepo, Project, SourceRepoDecl } from "./schema-guard.mjs" */

const canonicalPath = realpathSync.native ?? realpathSync;

/**
 * Structured refusal returned by `source-repo.mjs` helpers.
 * @typedef {{
 *   code: string,
 *   hint: string,
 *   key?: string,
 *   slug?: string,
 *   path?: string,
 *   invalid_source_repos?: InvalidSourceRepo[],
 *   [fact: string]: unknown,
 * }} SourceRepoRefusal
 */

/**
 * Parsed runtime `--source <slug>=<path>` override.
 * @typedef {{
 *   slug: string,
 *   rawPath: string,
 *   resolvedPath: string,
 *   adhoc: boolean,
 * }} RuntimeSourceOverride
 */

/**
 * Non-blocking warning emitted when a resolved local checkout's `origin` remote URL does not
 * match the shared `remote` configured in `.qa/project.md`.
 * @typedef {{
 *   code: "source_repo_remote_mismatch",
 *   slug: string,
 *   expected: string,
 *   actual: string,
 * }} RemoteMismatchWarning
 */

/**
 * Result of validating a local directory as a git checkout with a resolved `HEAD` commit.
 * @typedef {{
 *   ok: true,
 *   path: string,
 *   realPath: string,
 *   top: string,
 *   headSha: string,
 * } | {
 *   ok: false,
 *   code: "source_repo_unavailable",
 *   reason: string,
 * }} ResolvedLocalCheckout
 */

/**
 * Resolved disposition for one source repository slug.
 * @typedef {{
 *   slug: string,
 *   status: "resolved" | "unavailable",
 *   source: "cli" | "local" | "shared-same-repo" | "unmapped",
 *   same_repo: boolean,
 *   shares_qa_git_common_dir: boolean,
 *   remote: string | null,
 *   default_branch: string | null,
 *   path: string | null,
 *   realPath: string | null,
 *   top: string | null,
 *   headSha: string | null,
 *   reason: string | null,
 *   remote_mismatch: RemoteMismatchWarning | null,
 * }} ResolvedSourceRepo
 */

/**
 * Options for `resolveSourceRepos`.
 * @typedef {{
 *   project?: Project | null,
 *   overlay?: LocalOverlayState | null,
 *   qaRoot?: string | null,
 *   cwd?: string,
 *   sourceOverrides?: readonly string[],
 *   repos?: readonly string[],
 * }} ResolveSourceReposOptions
 */

/**
 * Result of `resolveSourceRepos`.
 * @typedef {{
 *   ok: true,
 *   repos: ResolvedSourceRepo[],
 *   bySlug: Record<string, ResolvedSourceRepo>,
 *   notices: string[],
 *   warnings: RemoteMismatchWarning[],
 * } | {
 *   ok: false,
 *   refusal: SourceRepoRefusal,
 * }} ResolveSourceReposResult
 */

/**
 * Whether `project` declares at least one `source_repos` entry in `.qa/project.md`.
 * @param {Project | null | undefined} project
 * @returns {boolean}
 */
export function hasConfiguredSourceRepos(project) {
  return Boolean(project && project.sourceRepos.length > 0);
}

/**
 * Whether `project` declares an explicit `same_repo: true` monorepo entry under `source_repos`.
 * @param {Project | null | undefined} project
 * @returns {boolean}
 */
export function hasSharedQaRepo(project) {
  return Boolean(project && project.sourceRepos.some((r) => r.same_repo));
}

/**
 * Returns the slug declared with `same_repo: true`, or `null` when decoupled.
 * @param {Project | null | undefined} project
 * @returns {string | null}
 */
export function sameRepoSlug(project) {
  return project?.sourceRepos.find((r) => r.same_repo)?.slug ?? null;
}

/**
 * Parses stored `"<slug>=<value>"` frontmatter entries into a slug-keyed Map.
 * @param {readonly string[]} entries
 * @returns {Map<string, string>}
 */
export function parseKeyedRepoMap(entries) {
  /** @type {Map<string, string>} */
  const map = new Map();
  for (const entry of entries) {
    const eq = entry.indexOf("=");
    if (eq > 0 && eq < entry.length - 1) {
      map.set(entry.slice(0, eq), entry.slice(eq + 1));
    }
  }
  return map;
}

/**
 * Resolves the `.qa/` repository root (`repositoryOf(qaRoot)?.top ?? dirname(qaRoot)`) used as
 * the base for relative `.qa/project.local.md` `source_repos` paths.
 * @param {string | null | undefined} qaRoot
 * @param {string} fallbackCwd
 * @returns {string}
 */
function resolveQaRepoRoot(qaRoot, fallbackCwd) {
  if (typeof qaRoot !== "string" || qaRoot.trim() === "") return fallbackCwd;
  const absQa = resolve(fallbackCwd, qaRoot);
  const qaRepo = repositoryOf(absQa);
  if (qaRepo) return qaRepo.top;
  const parent = dirname(absQa);
  const parentRepo = repositoryOf(parent);
  return parentRepo ? parentRepo.top : parent;
}

/**
 * Builds `<source:<slug>>` alias entries from a candidate path and optional absolute display path.
 * @param {string} slug
 * @param {string | null} candidatePath
 * @param {string | null} [displayPath]
 * @returns {SourcePathAlias[]}
 */
function buildCheckoutAliases(slug, candidatePath, displayPath = null) {
  /** @type {SourcePathAlias[]} */
  const aliases = [];
  for (const raw of [candidatePath, displayPath && isAbsolute(displayPath) ? displayPath : null]) {
    if (typeof raw !== "string" || raw.trim() === "") continue;
    const absPath = resolve(raw);
    /** @type {string | undefined} */
    let realPath;
    try {
      realPath = canonicalPath(absPath);
    } catch {
      realPath = undefined;
    }
    aliases.push({ slug, path: absPath, ...(realPath !== undefined && { realPath }) });
  }
  return aliases;
}

/**
 * Scrubs local checkout paths via `aliases` and any remaining external absolute paths in raw git
 * stderr so `source_repo_unavailable` messages never expose raw filesystem paths.
 * @param {string} reason
 * @param {readonly SourcePathAlias[]} aliases
 * @returns {string}
 */
function scrubGitReason(reason, aliases) {
  const aliased = aliases.length > 0 ? aliasSourcePaths(reason, aliases) : reason;
  return scrubGitStderr(aliased);
}

/**
 * Scrubs local checkout/worktree paths in a refusal (`hint`, `path`, `reason`, `git_error`) into `<source:<slug>>`.
 * @param {SourceRepoRefusal} refusal
 * @param {readonly SourcePathAlias[]} aliases
 * @returns {SourceRepoRefusal}
 */
export function scrubSourceRepoRefusal(refusal, aliases) {
  if (aliases.length === 0) return refusal;
  return {
    ...refusal,
    hint: aliasSourcePaths(refusal.hint, aliases),
    ...(typeof refusal.path === "string" && { path: aliasSourcePaths(refusal.path, aliases) }),
    ...(typeof refusal.reason === "string" && { reason: aliasSourcePaths(refusal.reason, aliases) }),
    ...(typeof refusal.git_error === "string" && { git_error: aliasSourcePaths(refusal.git_error, aliases) }),
  };
}

/**
 * Whether `slug` matches the colon-free source-repo slug grammar and is not a reserved keyword.
 * @param {unknown} slug
 * @returns {slug is string}
 */
export function isValidSourceRepoSlug(slug) {
  return typeof slug === "string" && SOURCE_REPO_SLUG_RE.test(slug) && !RESERVED_SOURCE_REPO_SLUGS.has(slug);
}

/**
 * Parses repeatable `--source <slug>=<path>` CLI overrides and detects runtime ad-hoc slugs.
 * @param {readonly string[]} [rawOverrides]
 * @param {Project | null | undefined} [project]
 * @param {string} [cwd]
 * @returns {{ ok: true, overrides: RuntimeSourceOverride[], bySlug: Map<string, RuntimeSourceOverride>, notices: string[] } | { ok: false, refusal: SourceRepoRefusal }}
 */
export function parseSourceOverrides(rawOverrides = [], project = null, cwd = process.cwd()) {
  /** @type {RuntimeSourceOverride[]} */
  const overrides = [];
  /** @type {Map<string, RuntimeSourceOverride>} */
  const bySlug = new Map();
  const declaredSlugs = new Set((project?.sourceRepos ?? []).map((r) => r.slug));
  let hasAdhoc = false;

  for (const raw of rawOverrides) {
    if (typeof raw !== "string") {
      return {
        ok: false,
        refusal: {
          code: "invalid_input",
          hint: "`--source` entries must be `<slug>=<path>` strings.",
        },
      };
    }
    const eqIdx = raw.indexOf("=");
    if (eqIdx <= 0) {
      const displayRaw = /[\\/]/.test(raw) ? "" : ` \`${raw}\``;
      return {
        ok: false,
        refusal: {
          code: "invalid_input",
          hint: `Invalid \`--source\` value${displayRaw}: expected \`<slug>=<path>\`.`,
        },
      };
    }
    const slug = raw.slice(0, eqIdx);
    const rawPath = raw.slice(eqIdx + 1);
    if (!isValidSourceRepoSlug(slug)) {
      return {
        ok: false,
        refusal: {
          code: "invalid_input",
          slug,
          hint: `Invalid \`--source\` slug \`${slug}\`: must match \`/^[a-z0-9][a-z0-9-]{0,39}$/\` and cannot be reserved (\`qa\`, \`default\`, \`repo\`, \`committed\`, \`range\`, \`external\`).`,
        },
      };
    }
    if (rawPath.trim() === "" || /[\u0000-\u001f\u007f\u2028\u2029]/.test(rawPath)) {
      return {
        ok: false,
        refusal: {
          code: "invalid_input",
          slug,
          hint: `Invalid path in \`--source ${slug}=...\`: path must be a non-empty single-line string without control characters.`,
        },
      };
    }
    if (bySlug.has(slug)) {
      return {
        ok: false,
        refusal: {
          code: "invalid_input",
          slug,
          hint: `Duplicate \`--source\` override for slug \`${slug}\`.`,
        },
      };
    }
    const resolvedPath = isAbsolute(rawPath) ? rawPath : resolve(cwd, rawPath);
    const adhoc = !declaredSlugs.has(slug);
    if (adhoc) hasAdhoc = true;
    /** @type {RuntimeSourceOverride} */
    const entry = { slug, rawPath, resolvedPath, adhoc };
    overrides.push(entry);
    bySlug.set(slug, entry);
  }

  return {
    ok: true,
    overrides,
    bySlug,
    notices: hasAdhoc ? ["runtime_adhoc_source_used"] : [],
  };
}

/**
 * Verifies a local checkout directory exists on disk, resolves via realpath, sits inside a git
 * repository, and has a non-null `HEAD` commit without exposing raw local filesystem paths.
 * @param {string} dirPath
 * @param {string | null} [slug]
 * @returns {ResolvedLocalCheckout}
 */
export function resolveLocalCheckout(dirPath, slug = null) {
  const target = typeof slug === "string" && slug.trim() !== "" ? `\`<source:${slug}>\`` : "configured path";
  if (typeof dirPath !== "string" || dirPath.trim() === "") {
    return {
      ok: false,
      code: "source_repo_unavailable",
      reason: "Source repository path is empty.",
    };
  }
  let stat;
  try {
    stat = statSync(dirPath);
  } catch {
    return {
      ok: false,
      code: "source_repo_unavailable",
      reason: `Source repository directory (${target}) does not exist.`,
    };
  }
  if (!stat.isDirectory()) {
    return {
      ok: false,
      code: "source_repo_unavailable",
      reason: `Source repository path (${target}) is not a directory.`,
    };
  }

  /** @type {string} */
  let realPath;
  try {
    realPath = canonicalPath(dirPath);
  } catch {
    return {
      ok: false,
      code: "source_repo_unavailable",
      reason: `Cannot resolve real path for ${target}.`,
    };
  }

  const repoCheck = inspectRepository(realPath);
  if (!repoCheck.ok) {
    const localAliases = buildCheckoutAliases(slug ?? "local", dirPath, realPath);
    const scrubbedReason = scrubGitReason(repoCheck.reason, localAliases);
    return {
      ok: false,
      code: "source_repo_unavailable",
      reason: scrubbedReason
        ? `Directory (${target}) is not inside a git repository (${scrubbedReason}).`
        : `Directory (${target}) is not inside a git repository.`,
    };
  }
  const repo = repoCheck.repo;

  let top = repo.top;
  try {
    top = canonicalPath(repo.top);
  } catch {
    // Keep repositoryOf top if realpath cannot be re-resolved.
  }

  const headSha = resolveCommit(top, "HEAD");
  if (!headSha) {
    return {
      ok: false,
      code: "source_repo_unavailable",
      reason: `Git repository (${target}) has an unborn or unresolvable HEAD.`,
    };
  }

  return { ok: true, path: dirPath, realPath, top, headSha };
}

/**
 * Reads what the checkouts named with `--source <slug>=<path>` have on disk: the branch (none when
 * detached), the commit, and whether anything outside `.qa/` is uncommitted. No local path is returned.
 * @param {readonly string[]} rawSources
 * @param {Project} project
 * @param {string} cwd
 * @returns {{ ok: true, checkouts: TestedCheckout[] } | { ok: false, refusal: SourceRepoRefusal }}
 */
export function readTestedCheckouts(rawSources, project, cwd) {
  const parsed = parseSourceOverrides(rawSources, project, cwd);
  if (!parsed.ok) return parsed;
  /** @type {TestedCheckout[]} */
  const checkouts = [];
  for (const { slug, resolvedPath } of parsed.overrides) {
    const checkout = resolveLocalCheckout(resolvedPath, slug);
    if (!checkout.ok) return { ok: false, refusal: { code: checkout.code, slug, hint: checkout.reason } };
    const changes = uncommittedUnder(checkout.top);
    if ("error" in changes) {
      return { ok: false, refusal: { code: "source_repo_unavailable", slug, hint: `Cannot read the uncommitted changes of \`<source:${slug}>\`.` } };
    }
    const head = runGit(checkout.top, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    checkouts.push({
      slug,
      commit: checkout.headSha.toLowerCase(),
      branch: head.status === 0 && head.stdout.trim() !== "" ? head.stdout.trim() : null,
      uncommitted: changes.paths.some((path) => !/(?:^|\/)\.qa\//.test(path)),
    });
  }
  return { ok: true, checkouts };
}

/**
 * Returns the canonical `--git-common-dir` path for a repository directory, or `null` outside git.
 * @param {string | null | undefined} repoDir
 * @returns {string | null}
 */
export function gitCommonDir(repoDir) {
  if (typeof repoDir !== "string" || repoDir.trim() === "") return null;
  const r = runGit(repoDir, ["rev-parse", "--git-common-dir"]);
  if (r.status !== 0) return null;
  const raw = r.stdout.trim();
  if (!raw) return null;
  const abs = resolve(repoDir, raw);
  try {
    return canonicalPath(abs);
  } catch {
    return abs;
  }
}

/**
 * Whether two git repository tops share the same `--git-common-dir` (for example, a main
 * monorepo checkout and one of its linked worktrees).
 * @param {string | null | undefined} repoTopA
 * @param {string | null | undefined} repoTopB
 * @returns {boolean}
 */
export function isSameGitCommonDir(repoTopA, repoTopB) {
  const a = gitCommonDir(repoTopA);
  const b = gitCommonDir(repoTopB);
  return a !== null && b !== null && a === b;
}

/**
 * Normalizes a git remote URL, SCP ref, or `owner/repo` string into `{ host, path }` for
 * protocol-agnostic comparison.
 * @param {string} raw
 * @returns {{ host: string | null, path: string } | null}
 */
function normalizeGitRemote(raw) {
  const trimmed = raw.trim().replace(/\/+$/, "").replace(/\.git$/i, "");
  if (!trimmed) return null;
  if (trimmed.includes("://")) {
    try {
      const parsed = new URL(trimmed);
      const path = parsed.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "").toLowerCase();
      const host = parsed.hostname.toLowerCase();
      return host && path ? { host, path } : null;
    } catch {
      return null;
    }
  }
  const scpMatch = trimmed.match(/^(?:[A-Za-z0-9._-]+@)?([A-Za-z0-9._-]+):(.+)$/);
  if (scpMatch) {
    const host = scpMatch[1].toLowerCase();
    const path = scpMatch[2].replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "").toLowerCase();
    return host && path ? { host, path } : null;
  }
  const pathOnly = trimmed.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "").toLowerCase();
  return pathOnly.includes("/") ? { host: null, path: pathOnly } : null;
}

/**
 * Checks `git remote get-url origin` on `repoTop` against `expectedRemote` and returns a
 * non-blocking `source_repo_remote_mismatch` warning on mismatch (or `null` when matched or absent).
 * @param {string} repoTop
 * @param {string | null | undefined} expectedRemote
 * @param {string} [slug]
 * @returns {RemoteMismatchWarning | null}
 */
export function checkSourceRepoRemote(repoTop, expectedRemote, slug = "") {
  if (!expectedRemote || typeof expectedRemote !== "string") return null;
  const r = runGit(repoTop, ["remote", "get-url", "origin"]);
  if (r.status !== 0) return null;
  const actual = r.stdout.trim();
  if (!actual) return null;
  const expNorm = normalizeGitRemote(expectedRemote);
  const actNorm = normalizeGitRemote(actual);
  if (expNorm && actNorm && expNorm.path === actNorm.path) {
    if (expNorm.host === null || actNorm.host === null || expNorm.host === actNorm.host) {
      return null;
    }
  }
  return {
    code: "source_repo_remote_mismatch",
    slug,
    expected: expectedRemote,
    actual,
  };
}

/**
 * Resolves the default base branch ref for `repoDir`, prioritizing `preferredBranch`
 * (`origin/<branch>` then `<branch>`) before falling back to `defaultBranch(repoDir)`
 * (`origin/HEAD`, `origin/main`, `origin/master`, `main`, `master`).
 * @param {string} repoDir
 * @param {string | null} [preferredBranch]
 * @returns {{ ok: true, ref: string, label: string, commit: string } | { ok: false, refusal: SourceRepoRefusal }}
 */
export function resolveDefaultBase(repoDir, preferredBranch = null) {
  /** @type {Array<{ ref: string, label: string }>} */
  const candidates = [];
  /** @type {Set<string>} */
  const seenRefs = new Set();

  /** @param {string} ref @param {string} label */
  const addCandidate = (ref, label) => {
    if (seenRefs.has(ref)) return;
    seenRefs.add(ref);
    candidates.push({ ref, label });
  };

  if (typeof preferredBranch === "string" && preferredBranch.trim() !== "") {
    const branch = preferredBranch.trim();
    addCandidate(`refs/remotes/origin/${branch}`, `origin/${branch}`);
    addCandidate(`refs/heads/${branch}`, branch);
  }

  const info = defaultBranch(repoDir);
  if (info.default) {
    addCandidate(`refs/remotes/origin/${info.default}`, `origin/${info.default}`);
    addCandidate(`refs/heads/${info.default}`, info.default);
  }

  for (const name of ["main", "master"]) {
    addCandidate(`refs/remotes/origin/${name}`, `origin/${name}`);
  }
  for (const name of ["main", "master"]) {
    addCandidate(`refs/heads/${name}`, name);
  }

  for (const candidate of candidates) {
    const commit = resolveCommit(repoDir, candidate.ref);
    if (commit) {
      return { ok: true, ref: candidate.ref, label: candidate.label, commit };
    }
  }

  return {
    ok: false,
    refusal: {
      code: "base_ref_required",
      hint: "Cannot determine a default base branch (no preferred branch, origin/HEAD, origin/main, origin/master, main, or master). Pass `--base <ref>`.",
    },
  };
}

/**
 * Collects `<source:<slug>>` scrubbing aliases from `project.sourceRepoPaths` (resolved against
 * `qaRoot`'s repository root when provided, falling back to `cwd`) and runtime
 * `--source <slug>=<path>` overrides (resolved against `cwd`). Registers only resolved absolute
 * path and `realpath` forms (never bare relative strings like `"api"` or `"."`) so ordinary prose
 * is never over-scrubbed.
 * @param {Project | null | undefined} project
 * @param {readonly (string | { slug: string, path: string })[]} [runtimeOverrides]
 * @param {string} [cwd]
 * @param {string | null | undefined} [qaRoot]
 * @returns {SourcePathAlias[]}
 */
export function localSourcePathAliases(project, runtimeOverrides = [], cwd = process.cwd(), qaRoot = null) {
  /** @type {SourcePathAlias[]} */
  const aliases = [];
  /** @type {Set<string>} */
  const seen = new Set();
  const qaBaseDir = resolveQaRepoRoot(qaRoot, cwd);

  /**
   * @param {string} slug
   * @param {string} rawPath
   * @param {string} baseDir
   */
  const pushAlias = (slug, rawPath, baseDir) => {
    if (!slug || typeof rawPath !== "string" || rawPath.trim() === "") return;
    const absPath = isAbsolute(rawPath) ? resolve(rawPath) : resolve(baseDir, rawPath);
    /** @type {string | undefined} */
    let realPath;
    try {
      realPath = canonicalPath(absPath);
    } catch {
      realPath = undefined;
    }
    const absKey = `${slug}\0${absPath}\0${realPath ?? ""}`;
    if (!seen.has(absKey)) {
      seen.add(absKey);
      aliases.push({ slug, path: absPath, ...(realPath !== undefined && { realPath }) });
    }
  };

  for (const [slug, localPath] of Object.entries(project?.sourceRepoPaths ?? {})) {
    pushAlias(slug, localPath, qaBaseDir);
  }

  for (const entry of runtimeOverrides) {
    if (typeof entry === "string") {
      const eqIdx = entry.indexOf("=");
      if (eqIdx <= 0) continue;
      const slug = entry.slice(0, eqIdx);
      const rawPath = entry.slice(eqIdx + 1);
      if (isValidSourceRepoSlug(slug)) {
        pushAlias(slug, rawPath, cwd);
      }
    } else if (entry && typeof entry.slug === "string" && typeof entry.path === "string") {
      pushAlias(entry.slug, entry.path, cwd);
    }
  }

  return aliases;
}

/**
 * Lazily resolves in-scope SUT source repositories following precedence:
 * `--source <slug>=<path>` > `.qa/project.local.md` `sourceRepoPaths[slug]` > `qaRepo.top`
 * (only when `same_repo: true`) > `unavailable`. Fails closed on `project.invalidSourceRepos`,
 * invalid `--source`/`--repos`, or explicit `--source <slug>=<path>` directory/git/HEAD failure.
 * @param {ResolveSourceReposOptions} [options]
 * @returns {ResolveSourceReposResult}
 */
export function resolveSourceRepos(options = {}) {
  const project = options.project ?? null;
  if (project && project.invalidSourceRepos.length > 0) {
    const first = project.invalidSourceRepos[0];
    return {
      ok: false,
      refusal: {
        code: first.code,
        key: first.key,
        hint: first.reason,
        invalid_source_repos: project.invalidSourceRepos,
      },
    };
  }

  const cwd = options.cwd ?? process.cwd();
  const parsedOverrides = parseSourceOverrides(options.sourceOverrides ?? [], project, cwd);
  if (!parsedOverrides.ok) return parsedOverrides;

  const qaRepoCheck = options.qaRoot ? inspectRepository(resolve(cwd, options.qaRoot)) : null;
  const qaRepo = qaRepoCheck && qaRepoCheck.ok ? qaRepoCheck.repo : null;
  const qaRepoError = qaRepoCheck && !qaRepoCheck.ok
    ? scrubGitReason(
      qaRepoCheck.reason,
      options.qaRoot ? buildCheckoutAliases(sameRepoSlug(project) ?? "qa", resolve(cwd, options.qaRoot)) : [],
    )
    : null;
  const qaBaseDir = qaRepo?.top ?? (options.qaRoot ? resolveQaRepoRoot(options.qaRoot, cwd) : cwd);

  /** @type {Map<string, SourceRepoDecl>} */
  const declBySlug = new Map();
  for (const decl of project?.sourceRepos ?? []) {
    declBySlug.set(decl.slug, decl);
  }

  const adhocSlugs = parsedOverrides.overrides
    .filter((o) => o.adhoc)
    .map((o) => o.slug)
    .sort(byCodeUnit);
  const allOrderedSlugs = [...declBySlug.keys(), ...adhocSlugs];
  const knownSlugSet = new Set(allOrderedSlugs);

  /** @type {string[]} */
  let scopedSlugs = allOrderedSlugs;
  if (options.repos && options.repos.length > 0) {
    /** @type {Set<string>} */
    const seenRequested = new Set();
    /** @type {string[]} */
    const requested = [];
    for (const slug of options.repos) {
      if (!isValidSourceRepoSlug(slug) || !knownSlugSet.has(slug)) {
        return {
          ok: false,
          refusal: {
            code: "invalid_input",
            slug,
            hint: `Unknown source repository slug \`${slug}\` in \`--repos\` (${allOrderedSlugs.length ? allOrderedSlugs.join(", ") : "none configured"}).`,
          },
        };
      }
      if (!seenRequested.has(slug)) {
        seenRequested.add(slug);
        requested.push(slug);
      }
    }
    scopedSlugs = requested;
  }

  /** @type {ResolvedSourceRepo[]} */
  const repos = [];
  /** @type {Record<string, ResolvedSourceRepo>} */
  const bySlug = {};
  /** @type {RemoteMismatchWarning[]} */
  const warnings = [];
  const notices = [...parsedOverrides.notices];

  for (const slug of scopedSlugs) {
    const decl = declBySlug.get(slug) ?? null;
    const cliOverride = parsedOverrides.bySlug.get(slug) ?? null;
    const localConfiguredPath = project?.sourceRepoPaths?.[slug] ?? null;

    /** @type {"cli" | "local" | "shared-same-repo" | "unmapped"} */
    let source;
    /** @type {string | null} */
    let candidatePath;
    /** @type {string | null} */
    let displayPath;

    if (cliOverride !== null) {
      source = "cli";
      candidatePath = cliOverride.resolvedPath;
      displayPath = cliOverride.rawPath;
    } else if (localConfiguredPath !== null) {
      source = "local";
      candidatePath = isAbsolute(localConfiguredPath) ? resolve(localConfiguredPath) : resolve(qaBaseDir, localConfiguredPath);
      displayPath = localConfiguredPath;
    } else if (decl?.same_repo === true) {
      source = "shared-same-repo";
      candidatePath = qaRepo?.top ?? null;
      displayPath = qaRepo?.top ?? null;
    } else {
      source = "unmapped";
      candidatePath = null;
      displayPath = null;
    }

    if (candidatePath === null) {
      /** @type {ResolvedSourceRepo} */
      const unavailable = {
        slug,
        status: "unavailable",
        source,
        same_repo: decl?.same_repo === true,
        shares_qa_git_common_dir: false,
        remote: decl?.remote ?? null,
        default_branch: decl?.default_branch ?? null,
        path: null,
        realPath: null,
        top: null,
        headSha: null,
        reason:
          source === "shared-same-repo"
            ? (qaRepoError ? `\`.qa/\` is not inside a git repository (${qaRepoError}).` : "`.qa/` is not inside a git repository.")
            : `No local checkout mapped for source repo \`${slug}\`; configure it in \`.qa/project.local.md\` or pass \`--source ${slug}=<path>\`.`,
        remote_mismatch: null,
      };
      repos.push(unavailable);
      bySlug[slug] = unavailable;
      continue;
    }

    const checkout = resolveLocalCheckout(candidatePath, slug);
    if (!checkout.ok) {
      const checkoutAliases = buildCheckoutAliases(slug, candidatePath, displayPath);
      if (source === "cli") {
        return {
          ok: false,
          refusal: scrubSourceRepoRefusal(
            {
              code: "source_repo_unavailable",
              slug,
              path: `<source:${slug}>`,
              hint: checkout.reason,
            },
            checkoutAliases,
          ),
        };
      }
      /** @type {ResolvedSourceRepo} */
      const unavailable = {
        slug,
        status: "unavailable",
        source,
        same_repo: decl?.same_repo === true,
        shares_qa_git_common_dir: false,
        remote: decl?.remote ?? null,
        default_branch: decl?.default_branch ?? null,
        path: displayPath === null ? null : `<source:${slug}>`,
        realPath: null,
        top: null,
        headSha: null,
        reason: aliasSourcePaths(checkout.reason, checkoutAliases),
        remote_mismatch: null,
      };
      repos.push(unavailable);
      bySlug[slug] = unavailable;
      continue;
    }

    const sharesCommon = qaRepo !== null && isSameGitCommonDir(checkout.top, qaRepo.top);
    const remoteMismatch = decl?.remote ? checkSourceRepoRemote(checkout.top, decl.remote, slug) : null;
    if (remoteMismatch !== null) {
      warnings.push(remoteMismatch);
    }

    /** @type {ResolvedSourceRepo} */
    const resolved = {
      slug,
      status: "resolved",
      source,
      same_repo: decl?.same_repo === true,
      shares_qa_git_common_dir: sharesCommon,
      remote: decl?.remote ?? null,
      default_branch: decl?.default_branch ?? null,
      path: displayPath ?? checkout.top,
      realPath: checkout.realPath,
      top: checkout.top,
      headSha: checkout.headSha,
      reason: null,
      remote_mismatch: remoteMismatch,
    };
    repos.push(resolved);
    bySlug[slug] = resolved;
  }

  return {
    ok: true,
    repos,
    bySlug,
    notices,
    warnings,
  };
}
