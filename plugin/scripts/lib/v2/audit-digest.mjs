// @ts-check
// Rebase-resilient input digests and code diff scope for Wave 3a/decoupled audits (Design Item 11b, ADR-0085).
// Reads git metadata exclusively through `../git.mjs` and `./source-repo.mjs` (never `../git-tree.mjs`).
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, posix, relative, resolve } from "node:path";
import { gitReason, inspectRepository, repositoryOf, runGit, runGitBuffer, scrubGitStderr } from "../git.mjs";
import { isContained, isSafeRelativePath, resolvesInside } from "../paths.mjs";
import { isSourceCommitSlug } from "./audit-schema.mjs";
import { byCodeUnit, inbound, lookup, outbound } from "./graph.mjs";
import { loadWorkingGraph } from "./graph-index.mjs";
import { isValidFeatureSlug } from "./id-rules.mjs";
import { normalizeText } from "./parse.mjs";
import { toPosix } from "./schema.mjs";
import {
  hasConfiguredSourceRepos,
  isSameGitCommonDir,
  isValidSourceRepoSlug,
  parseSourceOverrides,
  resolveDefaultBase,
  resolveSourceRepos,
} from "./source-repo.mjs";
import { isQaSkillsOutboundComment } from "./tracker-publish-schema.mjs";

/** @import { AuditCodeStatus, AuditSourceStatus, AuditTier } from "./audit-schema.mjs" */
/** @import { Graph } from "./graph.mjs" */
/** @import { Project } from "./schema-guard.mjs" */
/** @import { RemoteMismatchWarning, ResolvedSourceRepo } from "./source-repo.mjs" */

/**
 * Options for resolving the code diff scope of an audit.
 * @typedef {{
 *   base?: string,
 *   head?: string,
 *   committedOnly?: boolean,
 * }} CodeScopeOptions
 */

/**
 * Structured refusal produced by `resolveCodeScope` or `computeAuditDigests`.
 * @typedef {{
 *   code: string,
 *   hint: string,
 *   [fact: string]: unknown,
 * }} DigestRefusal
 */

/**
 * Failure wrapper returned on fail-closed scope or digest errors.
 * @typedef {{
 *   ok: false,
 *   refusal: DigestRefusal,
 * }} DigestFailure
 */

/**
 * Resolved code diff scope and metadata.
 * @typedef {{
 *   ok: true,
 *   repoDir: string,
 *   qaRoot: string,
 *   relQa: string,
 *   mode: "working-tree" | "two-ref",
 *   committedOnly: boolean,
 *   baseRef: string,
 *   baseLabel: string,
 *   baseCommit: string,
 *   headRef: string,
 *   headCommit: string,
 *   mergeBase: string,
 *   scopeKey: string,
 *   scopeBanner: string,
 * }} ResolvedCodeScope
 */

/**
 * External PR/patch diff input passed via `--input` (`external_diffs[]`) when no local checkout exists.
 * @typedef {{
 *   slug: string,
 *   head_sha?: string | null,
 *   diff: string,
 *   base_ref?: string,
 *   files?: readonly string[],
 * }} ExternalDiffInput
 */

/**
 * Per-repository Tier 3 digest status and scope metadata.
 * @typedef {{
 *   status: AuditSourceStatus,
 *   head_sha: string | null,
 *   merge_base?: string | null,
 *   scope_key?: string | null,
 *   scope_banner?: string | null,
 *   mode?: "working-tree" | "two-ref" | null,
 *   reason?: string | null,
 * }} RepoDigestStatus
 */

/**
 * Inputs for computing audit input digests (supports both legacy single-repo and decoupled multi-repo/Shift-Left modes).
 * @typedef {{
 *   base?: string,
 *   head?: string,
 *   committedOnly?: boolean,
 *   prompt?: string,
 *   tracker?: { id: string, payload: unknown },
 *   trackers?: readonly { id: string, payload: unknown }[],
 *   specs?: readonly string[],
 *   inspected_files?: readonly string[],
 *   stored_digests?: readonly string[] | Readonly<Record<string, string>>,
 *   project?: Project | null,
 *   cwd?: string,
 *   source_overrides?: readonly string[],
 *   repos?: readonly string[],
 *   bases?: readonly string[],
 *   heads?: readonly string[],
 *   code_less?: boolean,
 *   external_diffs?: readonly ExternalDiffInput[],
 *   features_touched?: readonly string[],
 *   rules_touched?: readonly string[],
 *   stored_tiers?: readonly (AuditTier | string)[],
 *   stored_code_status?: AuditCodeStatus | null,
 *   stored_code_touched?: readonly string[],
 *   graph?: Graph | null,
 * }} AuditDigestInputs
 */

/**
 * Computed audit digests and diff summary against stored digests.
 * @typedef {{
 *   ok: true,
 *   digests: Record<string, string>,
 *   entries: string[],
 *   changed_keys: string[],
 *   unchanged_keys: string[],
 *   source_commits: Record<string, string>,
 *   head_sha: string | null,
 *   code_status: AuditCodeStatus,
 *   source_statuses: Record<string, AuditSourceStatus>,
 *   repo_statuses: Record<string, RepoDigestStatus>,
 *   stale_lenses: Array<"spec" | "code">,
 *   notices: string[],
 *   warnings: RemoteMismatchWarning[],
 *   merge_base: string | null,
 *   scope_key: string | null,
 *   scope_banner: string | null,
 *   scope_mode: "working-tree" | "two-ref" | null,
 *   mode: "working-tree" | "two-ref" | null,
 * }} AuditDigestResult
 */

/**
 * Parsed git diff `--name-status` entry.
 * @typedef {{ status: string, path: string }} NameStatusEntry
 */

/**
 * Internal bundle holding collected git diff state for a repository.
 * @typedef {{
 *   mode: "working-tree" | "two-ref",
 *   committedOnly: boolean,
 *   baseRef: string,
 *   baseLabel: string,
 *   baseCommit: string,
 *   headRef: string,
 *   headCommit: string,
 *   mergeBase: string,
 *   scopeKey: string,
 *   scopeBanner: string,
 *   patchDiff: Buffer,
 *   nameStatus: NameStatusEntry[],
 *   untracked: string[],
 * }} CollectedGitDiff
 */

const canonicalPath = realpathSync.native ?? realpathSync;
const CONTROL_CHARS = /[\u0000-\u001f\u007f\u2028\u2029]/;
const GIT_SHA40_CI = /^[0-9a-f]{40}$/i;
export const LEGACY_CODE_KEY_RE = /^code:(?:repo|committed|range:.+)$/;

/** @param {DigestRefusal} refusal @returns {DigestFailure} */
const fail = (refusal) => ({ ok: false, refusal });

/**
 * @param {string} value
 * @returns {boolean}
 */
function hasInvalidKeyChar(value) {
  return value.includes("=") || CONTROL_CHARS.test(value);
}

/**
 * @param {Buffer | string} content
 * @returns {string}
 */
function sha256Hex(content) {
  return createHash("sha256").update(content).digest("hex");
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Resolves a git ref to its full 40-char commit SHA, or `null` if invalid/unresolvable.
 * @param {string} repoDir
 * @param {string} ref
 * @returns {string | null}
 */
function resolveCommitRef(repoDir, ref) {
  if (!ref || ref.startsWith("-") || CONTROL_CHARS.test(ref)) return null;
  const r = runGit(repoDir, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]);
  return r.status === 0 ? r.stdout.trim() : null;
}

/**
 * Builds git pathspec arguments (`["--", ".", ":(exclude)<relQa>"]` or `["--", "."]`) to exclude
 * `.qa/` when `repoTop` contains `qaRoot` or shares `--git-common-dir` with `.qa/`'s git repo.
 * @param {string | null | undefined} repoTop
 * @param {string | null | undefined} qaRoot
 * @returns {string[]}
 */
export function qaExcludeArgs(repoTop, qaRoot) {
  if (typeof repoTop !== "string" || repoTop.trim() === "" || typeof qaRoot !== "string" || qaRoot.trim() === "") {
    return ["--", "."];
  }
  let realTop = resolve(repoTop);
  try {
    realTop = canonicalPath(realTop);
  } catch {
    // Keep resolved repoTop when realpath fails.
  }
  let realQa = resolve(qaRoot);
  try {
    realQa = canonicalPath(realQa);
  } catch {
    try {
      realQa = join(canonicalPath(dirname(realQa)), basename(realQa));
    } catch {
      // Keep resolved qaRoot when parent realpath fails.
    }
  }
  if (isContained(realTop, realQa)) {
    const relQa = toPosix(relative(realTop, realQa)).replace(/\/+$/, "");
    return relQa && relQa !== "." ? ["--", ".", `:(exclude)${relQa}`] : ["--", "."];
  }
  const qaRepo = existsSync(realQa) ? repositoryOf(realQa) : null;
  if (qaRepo && isSameGitCommonDir(realTop, qaRepo.top)) {
    const relQa = toPosix(qaRepo.prefix).replace(/\/+$/, "");
    return relQa && relQa !== "." ? ["--", ".", `:(exclude)${relQa}`] : ["--", "."];
  }
  if (!existsSync(realQa) && existsSync(dirname(realQa))) {
    const parentRepo = repositoryOf(dirname(realQa));
    if (parentRepo && isSameGitCommonDir(realTop, parentRepo.top)) {
      let realParentTop = resolve(parentRepo.top);
      try {
        realParentTop = canonicalPath(realParentTop);
      } catch {
        // Keep resolved parentRepo.top when realpath fails.
      }
      if (isContained(realParentTop, realQa)) {
        const relQa = toPosix(relative(realParentTop, realQa)).replace(/\/+$/, "");
        return relQa && relQa !== "." ? ["--", ".", `:(exclude)${relQa}`] : ["--", "."];
      }
    }
  }
  return ["--", "."];
}

/**
 * Computes surgical `rules:<feature-slug>=sha256:...` digests for `featuresTouched`, Rule-owning
 * features in `rulesTouched`, and their 1-hop `depends_on` neighbor features. Uses normalized
 * bytes of `.qa/features/<slug>/rules.md`, optional in-memory `ruleContentByFeature` overrides,
 * or the `"missing"` sentinel when absent.
 * @param {string | null | undefined} qaRoot
 * @param {Graph | null | undefined} graph
 * @param {readonly string[]} [featuresTouched]
 * @param {readonly string[]} [rulesTouched]
 * @param {{ ruleContentByFeature?: ReadonlyMap<string, string> }} [options]
 * @returns {Record<string, string>}
 */
export function computeFeatureRuleDigests(qaRoot, graph, featuresTouched = [], rulesTouched = [], options = {}) {
  /** @type {Set<string>} */
  const featureSet = new Set();
  /** @type {Set<string>} */
  const seedFeatures = new Set();

  for (const slug of featuresTouched) {
    if (isValidFeatureSlug(slug) && !hasInvalidKeyChar(slug)) {
      featureSet.add(slug);
      seedFeatures.add(slug);
    }
  }

  /** @type {string[]} */
  const validRulesTouched = [];
  for (const ruleId of rulesTouched) {
    if (typeof ruleId === "string" && ruleId.trim() !== "" && !hasInvalidKeyChar(ruleId)) {
      validRulesTouched.push(ruleId);
    }
  }

  if (graph) {
    for (const ruleId of validRulesTouched) {
      const node = lookup(graph, ruleId);
      if (node && node.kind === "rule" && isValidFeatureSlug(node.feature) && !hasInvalidKeyChar(node.feature)) {
        featureSet.add(node.feature);
      }
    }

    /** @param {string} ruleId */
    const addNeighborFeatures = (ruleId) => {
      for (const edge of inbound(graph, ruleId, "dependency")) {
        const other = lookup(graph, edge.from);
        if (other && other.kind === "rule" && isValidFeatureSlug(other.feature) && !hasInvalidKeyChar(other.feature)) {
          featureSet.add(other.feature);
        }
      }
      for (const edge of outbound(graph, ruleId, "dependency")) {
        const other = lookup(graph, edge.to);
        if (other && other.kind === "rule" && isValidFeatureSlug(other.feature) && !hasInvalidKeyChar(other.feature)) {
          featureSet.add(other.feature);
        }
      }
    };

    if (validRulesTouched.length > 0) {
      for (const ruleId of validRulesTouched) {
        addNeighborFeatures(ruleId);
      }
    } else if (seedFeatures.size > 0) {
      for (const node of graph.nodes) {
        if (node.kind === "rule" && seedFeatures.has(node.feature)) {
          addNeighborFeatures(node.id);
        }
      }
    }
  }

  const cleanQa = typeof qaRoot === "string" && qaRoot.trim() !== "" ? resolve(qaRoot) : null;
  const qaExists = cleanQa !== null && existsSync(cleanQa);
  /** @type {Record<string, string>} */
  const result = {};

  for (const slug of [...featureSet].sort(byCodeUnit)) {
    let payload = "missing";
    if (options.ruleContentByFeature?.has(slug)) {
      payload = normalizeText(/** @type {string} */ (options.ruleContentByFeature.get(slug)));
    } else if (qaExists && cleanQa !== null) {
      const rel = `features/${slug}/rules.md`;
      if (resolvesInside(cleanQa, rel)) {
        const abs = join(cleanQa, rel);
        try {
          if (statSync(abs).isFile()) {
            payload = normalizeText(readFileSync(abs, "utf8"));
          }
        } catch {
          // Missing or unreadable rules file falls back to the `"missing"` sentinel.
        }
      }
    }
    result[`rules:${slug}`] = `sha256:${sha256Hex(Buffer.from(payload, "utf8"))}`;
  }

  return result;
}

/**
 * Resolves `repoDir` and `.qa/` relative path (`relQa`) for legacy single-repo mode, failing closed outside git.
 * @param {string | null | undefined} repoDir
 * @param {string | null | undefined} qaRoot
 * @returns {{ repoDir: string, qaRoot: string, relQa: string } | DigestFailure}
 */
function resolveRepoAndQa(repoDir, qaRoot) {
  const cleanQa = typeof qaRoot === "string" && qaRoot.trim() !== "" ? qaRoot : null;
  const cleanRepo = typeof repoDir === "string" && repoDir.trim() !== "" ? repoDir : null;

  if (cleanQa && existsSync(cleanQa)) {
    const qaCheck = inspectRepository(cleanQa);
    if (!qaCheck.ok) {
      const scrubbedReason = qaCheck.reason ? scrubGitStderr(qaCheck.reason) : "";
      return fail({
        code: "not_a_git_repo",
        ...(scrubbedReason && { git_error: scrubbedReason }),
        hint: scrubbedReason
          ? `Audit digesting requires a git repository containing \`.qa/\` (${scrubbedReason}).`
          : "Audit digesting requires a git repository containing `.qa/`.",
      });
    }
    const qaRepo = qaCheck.repo;
    if (cleanRepo) {
      const dirCheck = inspectRepository(cleanRepo);
      if (!dirCheck.ok) {
        const scrubbedReason = dirCheck.reason ? scrubGitStderr(dirCheck.reason) : "";
        return fail({
          code: "not_a_git_repo",
          ...(scrubbedReason && { git_error: scrubbedReason }),
          hint: scrubbedReason
            ? `The provided repository directory is not a valid git repository (${scrubbedReason}).`
            : "The provided repository directory is not a valid git repository.",
        });
      }
      if (canonicalPath(dirCheck.repo.top) !== canonicalPath(qaRepo.top)) {
        return fail({
          code: "not_a_git_repo",
          hint: "The provided repository directory does not match the git repository of `.qa/`.",
        });
      }
    }
    return {
      repoDir: qaRepo.top,
      qaRoot: resolve(cleanQa),
      relQa: toPosix(qaRepo.prefix).replace(/\/+$/, ""),
    };
  }

  if (!cleanRepo) {
    return fail({
      code: "not_a_git_repo",
      hint: "Audit digesting requires a git repository containing `.qa/`.",
    });
  }

  const dirCheck = inspectRepository(cleanRepo);
  if (!dirCheck.ok) {
    const scrubbedReason = dirCheck.reason ? scrubGitStderr(dirCheck.reason) : "";
    return fail({
      code: "not_a_git_repo",
      ...(scrubbedReason && { git_error: scrubbedReason }),
      hint: scrubbedReason
        ? `Audit digesting requires a git repository containing \`.qa/\` (${scrubbedReason}).`
        : "Audit digesting requires a git repository containing `.qa/`.",
    });
  }
  const dirRepo = dirCheck.repo;

  if (!cleanQa) {
    return {
      repoDir: dirRepo.top,
      qaRoot: resolve(dirRepo.top, ".qa"),
      relQa: toPosix(dirRepo.prefix).replace(/\/+$/, ""),
    };
  }

  // `qaRoot` does not exist on disk yet: verify it stays contained inside `dirRepo.top`.
  const realTop = canonicalPath(dirRepo.top);
  const absQa = resolve(dirRepo.top, cleanQa);
  /** @type {string} */
  let realQaCandidate;
  try {
    realQaCandidate = join(canonicalPath(dirname(absQa)), basename(absQa));
  } catch {
    realQaCandidate = absQa;
  }
  const relFromTop = toPosix(relative(realTop, realQaCandidate)).replace(/\/+$/, "");
  if (!isSafeRelativePath(relFromTop) || !resolvesInside(realTop, relFromTop)) {
    return fail({
      code: "not_a_git_repo",
      hint: "`.qa/` path resolves outside the git repository.",
    });
  }
  return {
    repoDir: dirRepo.top,
    qaRoot: absQa,
    relQa: relFromTop,
  };
}

/**
 * Parses `git diff --name-status --no-renames -z` stdout into sorted entries.
 * @param {Buffer} buf
 * @returns {NameStatusEntry[]}
 */
function parseNameStatus(buf) {
  const tokens = buf.toString("utf8").split("\0");
  /** @type {NameStatusEntry[]} */
  const entries = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const status = tokens[i];
    const path = tokens[i + 1];
    if (!status || !path) continue;
    entries.push({ status: status[0], path: toPosix(path) });
  }
  return entries.sort((a, b) => byCodeUnit(a.path, b.path) || byCodeUnit(a.status, b.status));
}

/**
 * Parses `git ls-files --others --exclude-standard -z` stdout into sorted POSIX paths.
 * @param {Buffer} buf
 * @returns {string[]}
 */
function parseNullPaths(buf) {
  return buf
    .toString("utf8")
    .split("\0")
    .filter(Boolean)
    .map((p) => toPosix(p))
    .sort(byCodeUnit);
}

/**
 * Resolves base/head commits and collects git diff, `--name-status`, and untracked entries for one repo.
 * @param {string} repoDir
 * @param {readonly string[]} excludeArgs
 * @param {{ base?: string, head?: string, committedOnly?: boolean, preferredBranch?: string | null, qaDisplay?: string | null, slug?: string }} [options]
 * @returns {{ ok: true, diff: CollectedGitDiff } | { ok: false, empty: true, mergeBase: string, headCommit: string, scopeBanner: string } | DigestFailure}
 */
function collectGitDiff(repoDir, excludeArgs, options = {}) {
  const headCommit = resolveCommitRef(repoDir, "HEAD");
  if (!headCommit) {
    return fail({
      code: "unborn_head",
      ...(options.slug !== undefined && { slug: options.slug }),
      hint: "This git repository has no commits yet (unborn HEAD). Create an initial commit first.",
    });
  }

  const committedOnly = Boolean(options.committedOnly);
  if (options.base !== undefined && typeof options.base !== "string") {
    return fail({ code: "invalid_input", hint: "`--base` must be a string git ref." });
  }
  if (options.head !== undefined && typeof options.head !== "string") {
    return fail({ code: "invalid_input", hint: "`--head` must be a string git ref." });
  }

  let rawBase = typeof options.base === "string" ? options.base.trim() : "";
  let rawHead = typeof options.head === "string" ? options.head.trim() : "";

  if ((rawBase && hasInvalidKeyChar(rawBase)) || (rawHead && hasInvalidKeyChar(rawHead))) {
    return fail({
      code: "invalid_input",
      ...(options.slug !== undefined && { slug: options.slug }),
      hint: "Git `--base` and `--head` refs must not contain `=` or control characters.",
    });
  }

  if (rawBase.includes("...")) {
    return fail({
      code: "invalid_input",
      base: rawBase,
      ...(options.slug !== undefined && { slug: options.slug }),
      hint: "Use `<base>..<head>` two-dot range syntax rather than `...`.",
    });
  }
  if (rawBase.includes("..")) {
    const parts = rawBase.split("..");
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      return fail({
        code: "base_ref_required",
        base: rawBase,
        ...(options.slug !== undefined && { slug: options.slug }),
        hint: "Both `<base>` and `<head>` are required in `<base>..<head>` syntax.",
      });
    }
    if (rawHead && rawHead !== parts[1]) {
      return fail({
        code: "invalid_input",
        base: rawBase,
        head: rawHead,
        ...(options.slug !== undefined && { slug: options.slug }),
        hint: "Conflicting `--head` and `<base>..<head>` range.",
      });
    }
    rawBase = parts[0];
    rawHead = parts[1];
  }

  const explicitBase = rawBase !== "";
  const explicitHead = rawHead !== "";
  const twoRef = committedOnly || explicitHead;

  /** @type {string} */
  let baseRef;
  /** @type {string} */
  let baseLabel;
  /** @type {string} */
  let baseCommit;
  if (explicitBase) {
    const resolvedBase = resolveCommitRef(repoDir, rawBase);
    if (!resolvedBase) {
      return fail({
        code: "base_ref_required",
        base: rawBase,
        ...(options.slug !== undefined && { slug: options.slug }),
        hint: `Cannot resolve base ref \`${rawBase}\`. Pass a valid \`--base <ref>\`.`,
      });
    }
    baseRef = rawBase;
    baseLabel = rawBase;
    baseCommit = resolvedBase;
  } else {
    const def = resolveDefaultBase(repoDir, options.preferredBranch ?? null);
    if (!def.ok) {
      return fail({
        ...def.refusal,
        ...(options.slug !== undefined && { slug: options.slug }),
      });
    }
    baseRef = def.ref;
    baseLabel = def.label;
    baseCommit = def.commit;
  }

  /** @type {string} */
  let headRef;
  /** @type {string} */
  let targetHeadCommit;
  if (explicitHead) {
    const resolvedHead = resolveCommitRef(repoDir, rawHead);
    if (!resolvedHead) {
      return fail({
        code: "base_ref_required",
        head: rawHead,
        ...(options.slug !== undefined && { slug: options.slug }),
        hint: `Cannot resolve head ref \`${rawHead}\`.`,
      });
    }
    headRef = rawHead;
    targetHeadCommit = resolvedHead;
  } else {
    headRef = "HEAD";
    targetHeadCommit = headCommit;
  }

  const mb = runGit(repoDir, ["merge-base", baseCommit, targetHeadCommit]);
  if (mb.status !== 0 || mb.error) {
    return fail({
      code: "base_ref_required",
      base: baseLabel,
      head: headRef,
      ...(options.slug !== undefined && { slug: options.slug }),
      hint: `Cannot find merge-base between \`${baseLabel}\` and \`${headRef}\` (${gitReason(mb, "merge-base")}).`,
    });
  }
  const mergeBase = mb.stdout.trim();

  const diffArgs = twoRef ? [mergeBase, targetHeadCommit] : [mergeBase];
  const diffRes = runGitBuffer(repoDir, [
    "-c",
    "core.quotePath=false",
    "diff",
    "--no-ext-diff",
    "--no-color",
    "--no-renames",
    ...diffArgs,
    ...excludeArgs,
  ]);
  if (diffRes.status !== 0 || diffRes.error) {
    return fail({
      code: "invalid_input",
      ...(options.slug !== undefined && { slug: options.slug }),
      hint: `git diff failed: ${gitReason(diffRes, "diff")}`,
    });
  }

  const nsRes = runGitBuffer(repoDir, [
    "diff",
    "--no-ext-diff",
    "--no-color",
    "--name-status",
    "--no-renames",
    "-z",
    ...diffArgs,
    ...excludeArgs,
  ]);
  if (nsRes.status !== 0 || nsRes.error) {
    return fail({
      code: "invalid_input",
      ...(options.slug !== undefined && { slug: options.slug }),
      hint: `git diff --name-status failed: ${gitReason(nsRes, "diff")}`,
    });
  }
  const nameStatus = parseNameStatus(nsRes.stdout);

  /** @type {string[]} */
  let untracked = [];
  if (!twoRef) {
    const utRes = runGitBuffer(repoDir, [
      "ls-files",
      "--others",
      "--exclude-standard",
      "-z",
      ...excludeArgs,
    ]);
    if (utRes.status !== 0 || utRes.error) {
      return fail({
        code: "invalid_input",
        ...(options.slug !== undefined && { slug: options.slug }),
        hint: `git ls-files failed: ${gitReason(utRes, "ls-files")}`,
      });
    }
    untracked = parseNullPaths(utRes.stdout);
  }

  /** @type {"working-tree" | "two-ref"} */
  const mode = twoRef ? "two-ref" : "working-tree";
  const scopeKey = explicitBase || explicitHead
    ? `range:${baseLabel}..${twoRef ? headRef : "working-tree"}`
    : committedOnly
      ? "committed"
      : "repo";
  if (hasInvalidKeyChar(scopeKey)) {
    return fail({
      code: "invalid_input",
      ...(options.slug !== undefined && { slug: options.slug }),
      hint: "Digest scope key must not contain `=` or control characters.",
    });
  }

  const outsideLabel = options.qaDisplay ? ` outside ${options.qaDisplay}` : "";
  const scopeBanner = mode === "working-tree"
    ? `Scope: merge-base(${baseLabel}, HEAD)=${mergeBase}..working-tree (includes branch commits, staged, unstaged, and untracked non-ignored files${outsideLabel}; pass --committed-only to exclude local edits)`
    : `Scope: merge-base(${baseLabel}, ${headRef})=${mergeBase}..${headRef} (committed changes only${outsideLabel}; local uncommitted and untracked files excluded)`;

  if (nameStatus.length === 0 && untracked.length === 0) {
    return {
      ok: false,
      empty: true,
      mergeBase,
      headCommit: targetHeadCommit,
      scopeBanner,
    };
  }

  return {
    ok: true,
    diff: {
      mode,
      committedOnly,
      baseRef,
      baseLabel,
      baseCommit,
      headRef,
      headCommit: targetHeadCommit,
      mergeBase,
      scopeKey,
      scopeBanner,
      patchDiff: diffRes.stdout,
      nameStatus,
      untracked,
    },
  };
}

/**
 * Legacy helper: resolves and inspects the code scope on a single repo containing `.qa/`.
 * @param {string | null | undefined} repoDir
 * @param {string | null | undefined} qaRoot
 * @param {CodeScopeOptions} [options]
 * @returns {{ scope: ResolvedCodeScope, diff: CollectedGitDiff } | DigestFailure}
 */
function inspectCodeScope(repoDir, qaRoot, options = {}) {
  const located = resolveRepoAndQa(repoDir, qaRoot);
  if ("refusal" in located) return located;

  const excludeArgs = qaExcludeArgs(located.repoDir, located.qaRoot);
  const qaDisplay = located.relQa ? `${located.relQa}/` : ".qa/";
  const collected = collectGitDiff(located.repoDir, excludeArgs, {
    base: options.base,
    head: options.head,
    committedOnly: options.committedOnly,
    qaDisplay,
  });

  if (!collected.ok) {
    if ("refusal" in collected) return collected;
    return fail({
      code: "empty_diff",
      base: typeof options.base === "string" && options.base.trim() ? options.base.trim() : "default",
      head: options.committedOnly || options.head ? (options.head ?? "HEAD") : "working-tree",
      merge_base: collected.mergeBase,
      hint: "No code changes outside `.qa/` in the selected scope. Specify `--base <ref>` or `--head <ref>` to audit a specific range.",
    });
  }

  const d = collected.diff;
  return {
    scope: {
      ok: true,
      repoDir: located.repoDir,
      qaRoot: located.qaRoot,
      relQa: located.relQa,
      mode: d.mode,
      committedOnly: d.committedOnly,
      baseRef: d.baseRef,
      baseLabel: d.baseLabel,
      baseCommit: d.baseCommit,
      headRef: d.headRef,
      headCommit: d.headCommit,
      mergeBase: d.mergeBase,
      scopeKey: d.scopeKey,
      scopeBanner: d.scopeBanner,
    },
    diff: d,
  };
}

/**
 * Resolves the code diff scope for an audit without computing full file/prompt digests.
 * @param {string | null | undefined} repoDir
 * @param {string | null | undefined} qaRoot
 * @param {CodeScopeOptions} [options]
 * @returns {ResolvedCodeScope | DigestFailure}
 */
export function resolveCodeScope(repoDir, qaRoot, options = {}) {
  const inspected = inspectCodeScope(repoDir, qaRoot, options);
  if ("refusal" in inspected) return inspected;
  return inspected.scope;
}

/**
 * Unquotes a git C-style quoted path literal (`"..."`), returning its UTF-8 string.
 * @param {string} quoted
 * @returns {string}
 */
function unquoteGitPath(quoted) {
  const inner = quoted.slice(1, -1);
  /** @type {number[]} */
  const bytes = [];
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch !== "\\") {
      bytes.push(...Buffer.from(ch, "utf8"));
      continue;
    }
    const next = inner[++i];
    if (next === undefined) break;
    if (next >= "0" && next <= "7") {
      const oct = inner.slice(i, i + 3);
      if (/^[0-7]{3}$/.test(oct)) {
        bytes.push(Number.parseInt(oct, 8));
        i += 2;
        continue;
      }
    }
    /** @type {Record<string, number>} */
    const escapes = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, "\\": 92, "\"": 34 };
    const mapped = escapes[next];
    if (mapped !== undefined) {
      bytes.push(mapped);
    } else {
      bytes.push(...Buffer.from(next, "utf8"));
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

/**
 * Extracts repository-relative path(s) from a `diff --git a/<p1> b/<p2>` header line.
 * @param {string} line
 * @returns {string[]}
 */
function parseDiffGitPaths(line) {
  const rest = line.slice("diff --git ".length);
  if (rest.startsWith("\"")) {
    const endQuoted = rest.indexOf("\" \"b/");
    const endUnquoted = rest.indexOf("\" b/");
    const endLeft = endQuoted > 0 ? endQuoted : endUnquoted;
    if (endLeft > 0) {
      const left = unquoteGitPath(rest.slice(0, endLeft + 1));
      const rightRaw = rest.slice(endLeft + 2);
      const right = rightRaw.startsWith("\"") && rightRaw.endsWith("\"") ? unquoteGitPath(rightRaw) : rightRaw;
      /** @type {string[]} */
      const out = [];
      if (left.startsWith("a/")) out.push(toPosix(left.slice(2)));
      if (right.startsWith("b/") && right.slice(2) !== left.slice(2)) out.push(toPosix(right.slice(2)));
      return out;
    }
  }
  if (rest.length >= 5 && rest.length % 2 === 1) {
    const mid = (rest.length - 1) / 2;
    const left = rest.slice(0, mid);
    const right = rest.slice(mid + 1);
    if (rest[mid] === " " && left.startsWith("a/") && right.startsWith("b/") && left.slice(2) === right.slice(2)) {
      return [toPosix(left.slice(2))];
    }
  }
  const renameSplit = rest.match(/^a\/(\S+)\s+b\/(\S+)$/);
  if (renameSplit) {
    return renameSplit[1] === renameSplit[2]
      ? [toPosix(renameSplit[1])]
      : [toPosix(renameSplit[1]), toPosix(renameSplit[2])];
  }
  return [];
}

/**
 * Finds all paths in a `git diff --no-renames` patch marked binary or mode-changed.
 * @param {string} diffText
 * @returns {Set<string>}
 */
function findBinaryOrModePaths(diffText) {
  /** @type {Set<string>} */
  const flagged = new Set();
  /** @type {string | null} */
  let currentPath = null;
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      currentPath = parseDiffGitPaths(line)[0] ?? null;
      continue;
    }
    if (!currentPath) continue;
    if (
      /^Binary files .* differ$/.test(line) ||
      line === "GIT binary patch" ||
      /^(?:old mode|new mode|new file mode|deleted file mode) /.test(line)
    ) {
      flagged.add(currentPath);
    }
  }
  return flagged;
}

/**
 * Hashes one working-tree entry (regular file bytes or symlink target) with its POSIX mode.
 * @param {string} repoDir
 * @param {string} relPath
 * @returns {string}
 */
function workingTreeEntryManifest(repoDir, relPath) {
  const absPath = join(repoDir, relPath);
  const st = lstatSync(absPath);
  if (st.isSymbolicLink()) {
    const target = readlinkSync(absPath, "utf8");
    return `${relPath}\u0000120000\u0000${sha256Hex(Buffer.from(target, "utf8"))}`;
  }
  if (st.isFile()) {
    const modeOctal = (st.mode & 0o777).toString(8);
    return `${relPath}\0${modeOctal}\0${sha256Hex(readFileSync(absPath))}`;
  }
  return `${relPath}\0${(st.mode & 0o170777).toString(8)}\0nonfile`;
}

/**
 * Reads `<headCommit>:<path>` tree mode and blob OID for a list of paths via `git ls-tree -z`.
 * @param {string} repoDir
 * @param {string} headCommit
 * @param {readonly string[]} paths
 * @returns {string[]}
 */
function twoRefTreeManifest(repoDir, headCommit, paths) {
  if (paths.length === 0) return [];
  const ls = runGitBuffer(repoDir, ["ls-tree", "-z", headCommit, "--", ...paths]);
  if (ls.status !== 0 || ls.error) {
    throw new Error(`git ls-tree failed: ${gitReason(ls, "ls-tree")}`);
  }
  /** @type {Map<string, string>} */
  const byPath = new Map();
  for (const record of ls.stdout.toString("utf8").split("\0")) {
    if (!record) continue;
    const match = record.match(/^(\d+) \S+ ([0-9a-f]+)\t(.*)$/s);
    if (!match) continue;
    const [, mode, oid, rawPath] = match;
    const path = toPosix(rawPath);
    byPath.set(path, `${path}\0${mode}\0${oid}`);
  }
  return [...paths]
    .sort(byCodeUnit)
    .map((path) => byPath.get(path) ?? `${path}\0missing\0missing`);
}

/**
 * Computes the canonical `code` SHA-256 digest from git diff, name-status, binary/mode
 * manifest, and (in working-tree mode) untracked non-ignored files.
 * @param {string} repoDir
 * @param {CollectedGitDiff} diff
 * @returns {string}
 */
function computeCodeDigest(repoDir, diff) {
  const { mode, headCommit, patchDiff, nameStatus, untracked } = diff;
  const pidRes = runGitBuffer(repoDir, ["patch-id", "--stable"], { input: patchDiff });
  if (pidRes.status !== 0 || pidRes.error) {
    throw new Error(`git patch-id failed: ${gitReason(pidRes, "patch-id")}`);
  }
  const patchIds = pidRes.stdout
    .toString("utf8")
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/)[0] ?? "")
    .filter(Boolean)
    .join("\n");

  const flagged = findBinaryOrModePaths(patchDiff.toString("utf8"));
  const binaryOrModePaths = nameStatus
    .filter((entry) => entry.status !== "D" && (entry.status === "T" || flagged.has(entry.path)))
    .map((entry) => entry.path);

  const binaryModeManifest = mode === "working-tree"
    ? binaryOrModePaths.map((p) => workingTreeEntryManifest(repoDir, p))
    : twoRefTreeManifest(repoDir, headCommit, binaryOrModePaths);

  const untrackedManifest = mode === "working-tree"
    ? untracked.map((p) => workingTreeEntryManifest(repoDir, p))
    : [];

  const hash = createHash("sha256");
  hash.update("patch-ids\0");
  hash.update(patchIds);
  hash.update("\0name-status\0");
  for (const entry of nameStatus) {
    hash.update(`${entry.status}\0${entry.path}\0`);
  }
  hash.update("\0binary-mode\0");
  for (const item of binaryModeManifest) {
    hash.update(`${item}\0`);
  }
  hash.update("\0untracked\0");
  for (const item of untrackedManifest) {
    hash.update(`${item}\0`);
  }
  return `sha256:${hash.digest("hex")}`;
}

/**
 * Normalizes and validates a relative path (rejecting traversal, drive prefixes, `=`, and control chars).
 * @param {unknown} rawPath
 * @param {string} field
 * @returns {{ ok: true, rel: string } | DigestFailure}
 */
function normalizeSafeRelPath(rawPath, field) {
  if (typeof rawPath !== "string" || rawPath.trim() === "") {
    return fail({
      code: "invalid_input",
      path: rawPath,
      field,
      hint: `Each \`${field}\` entry must be a non-empty relative path.`,
    });
  }
  if (hasInvalidKeyChar(rawPath)) {
    return fail({
      code: "invalid_input",
      path: rawPath,
      field,
      hint: `Path \`${rawPath}\` in \`${field}\` must not contain \`=\` or control characters.`,
    });
  }
  if (!isSafeRelativePath(rawPath)) {
    return fail({
      code: "path_traversal",
      path: rawPath,
      field,
      hint: `Path \`${rawPath}\` in \`${field}\` must be a safe relative path without traversal or drive prefixes.`,
    });
  }
  const rel = posix.normalize(toPosix(rawPath)).replace(/^\.\//, "");
  if (!isSafeRelativePath(rel) || rel === "." || rel === "" || hasInvalidKeyChar(rel)) {
    return fail({
      code: "path_traversal",
      path: rawPath,
      field,
      hint: `Path \`${rawPath}\` in \`${field}\` is not a valid relative file path.`,
    });
  }
  return { ok: true, rel };
}

/**
 * Computes an offline, rebase-resilient `code:<slug>:external` digest over `external_diffs`
 * using `git patch-id --stable`, sorted safe `files`, and binary/mode diff headers (never `head_sha`).
 * @param {ExternalDiffInput} entry
 * @returns {{ ok: true, empty: boolean, digest?: string, headSha: string | null } | DigestFailure}
 */
function computeExternalDiffDigest(entry) {
  const normalizedDiff = normalizeText(entry.diff);
  /** @type {string | null} */
  let headSha = null;
  if (entry.head_sha !== undefined && entry.head_sha !== null) {
    if (typeof entry.head_sha !== "string" || !GIT_SHA40_CI.test(entry.head_sha)) {
      return fail({
        code: "invalid_input",
        slug: entry.slug,
        hint: `Invalid \`head_sha\` in \`external_diffs\` for \`${entry.slug}\`: expected a 40-char hex commit SHA.`,
      });
    }
    headSha = entry.head_sha.toLowerCase();
  }

  if (entry.base_ref !== undefined && (typeof entry.base_ref !== "string" || CONTROL_CHARS.test(entry.base_ref))) {
    return fail({
      code: "invalid_input",
      slug: entry.slug,
      hint: `Invalid \`base_ref\` in \`external_diffs\` for \`${entry.slug}\`.`,
    });
  }

  /** @type {Set<string>} */
  const fileSet = new Set();
  if (entry.files !== undefined) {
    if (!Array.isArray(entry.files)) {
      return fail({
        code: "invalid_input",
        slug: entry.slug,
        hint: `\`external_diffs[${entry.slug}].files\` must be an array of safe relative paths.`,
      });
    }
    for (const raw of entry.files) {
      const checked = normalizeSafeRelPath(raw, "external_diffs.files");
      if (!checked.ok) return checked;
      fileSet.add(checked.rel);
    }
  } else {
    for (const line of normalizedDiff.split("\n")) {
      if (line.startsWith("diff --git ")) {
        for (const raw of parseDiffGitPaths(line)) {
          const checked = normalizeSafeRelPath(raw, "external_diffs.diff");
          if (!checked.ok) return checked;
          fileSet.add(checked.rel);
        }
      } else if (line.startsWith("rename from ") || line.startsWith("rename to ") || line.startsWith("copy from ") || line.startsWith("copy to ")) {
        const raw = line.replace(/^(?:rename|copy) (?:from|to) /, "");
        const checked = normalizeSafeRelPath(raw, "external_diffs.diff");
        if (!checked.ok) return checked;
        fileSet.add(checked.rel);
      }
    }
  }
  const files = [...fileSet].sort(byCodeUnit);

  if (normalizedDiff.trim() === "" && files.length === 0) {
    return { ok: true, empty: true, headSha };
  }

  const pidRes = runGitBuffer(tmpdir(), ["patch-id", "--stable"], { input: normalizedDiff });
  if (pidRes.status !== 0 || pidRes.error) {
    return fail({
      code: "invalid_input",
      slug: entry.slug,
      hint: `git patch-id failed for external diff \`${entry.slug}\`: ${gitReason(pidRes, "patch-id")}`,
    });
  }
  const patchIds = pidRes.stdout
    .toString("utf8")
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/)[0] ?? "")
    .filter(Boolean)
    .join("\n");

  // Capture binary and mode diff headers (and binary patch payloads) while keeping text rebases invariant.
  /** @type {string[]} */
  const binaryModeHeaders = [];
  /** @type {string | null} */
  let currentHeaderPath = null;
  /** @type {string | null} */
  let pendingIndexLine = null;
  let inBinaryPatch = false;
  for (const line of normalizedDiff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      currentHeaderPath = parseDiffGitPaths(line)[0] ?? line;
      pendingIndexLine = null;
      inBinaryPatch = false;
      continue;
    }
    if (inBinaryPatch) {
      if (line === "") {
        inBinaryPatch = false;
      } else {
        binaryModeHeaders.push(`${currentHeaderPath ?? ""}\0${line}`);
      }
      continue;
    }
    if (/^index [0-9a-f]+\.\.[0-9a-f]+(?: \d+)?$/.test(line)) {
      pendingIndexLine = line;
      continue;
    }
    if (line === "GIT binary patch") {
      inBinaryPatch = true;
      if (pendingIndexLine) {
        binaryModeHeaders.push(`${currentHeaderPath ?? ""}\0${pendingIndexLine}`);
        pendingIndexLine = null;
      }
      binaryModeHeaders.push(`${currentHeaderPath ?? ""}\0${line}`);
      continue;
    }
    if (/^Binary files .* differ$/.test(line)) {
      if (pendingIndexLine) {
        binaryModeHeaders.push(`${currentHeaderPath ?? ""}\0${pendingIndexLine}`);
        pendingIndexLine = null;
      }
      binaryModeHeaders.push(`${currentHeaderPath ?? ""}\0${line}`);
      continue;
    }
    if (/^(?:old mode|new mode|new file mode|deleted file mode|similarity index|rename from|rename to|copy from|copy to) /.test(line)) {
      binaryModeHeaders.push(`${currentHeaderPath ?? ""}\0${line}`);
    }
  }

  const hash = createHash("sha256");
  hash.update("external-patch-ids\0");
  hash.update(patchIds);
  hash.update("\0files\0");
  for (const file of files) {
    hash.update(`${file}\0`);
  }
  hash.update("\0binary-mode\0");
  for (const header of binaryModeHeaders) {
    hash.update(`${header}\0`);
  }

  return {
    ok: true,
    empty: false,
    digest: `sha256:${hash.digest("hex")}`,
    headSha,
  };
}

/**
 * Serializes a JSON value with lexicographically sorted object keys for deterministic hashing.
 * @param {unknown} value
 * @returns {string}
 */
function canonicalJson(value) {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? JSON.stringify(value) : "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  if (typeof value === "object") {
    const record = /** @type {Record<string, unknown>} */ (value);
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort(byCodeUnit);
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  return "null";
}

/**
 * Normalizes stored `input_digests` (array of `"<key>=<digest>"` or map) into a lookup Map.
 * Matches `/^(.*)=(sha256:[0-9a-f]{64})$/` first, with an `indexOf("=")` fallback for
 * legacy synthetic non-64-hex test entries.
 * @param {readonly string[] | Readonly<Record<string, string>> | undefined} stored
 * @returns {Map<string, string>}
 */
export function parseDigestEntries(stored) {
  /** @type {Map<string, string>} */
  const map = new Map();
  if (!stored) return map;
  if (Array.isArray(stored)) {
    const items = /** @type {readonly unknown[]} */ (stored);
    for (const entry of items) {
      if (typeof entry !== "string") continue;
      const match = entry.match(/^(.*)=(sha256:[0-9a-f]{64})$/);
      if (match && match[1].length > 0) {
        map.set(match[1], match[2]);
        continue;
      }
      const eq = entry.indexOf("=");
      if (eq > 0 && eq < entry.length - 1) {
        map.set(entry.slice(0, eq), entry.slice(eq + 1));
      }
    }
    return map;
  }
  const record = /** @type {Readonly<Record<string, string>>} */ (stored);
  for (const [key, value] of Object.entries(record)) {
    if (typeof value === "string") map.set(key, value);
  }
  return map;
}

/**
 * Validates containment and reads a file inside `baseDir`.
 * @param {string} baseDir
 * @param {string} rawPath
 * @param {string} field
 * @returns {{ ok: true, rel: string, absPath: string } | DigestFailure}
 */
function resolveContainedFile(baseDir, rawPath, field) {
  const checked = normalizeSafeRelPath(rawPath, field);
  if (!checked.ok) return checked;
  const { rel } = checked;

  if (!resolvesInside(baseDir, rel)) {
    return fail({
      code: "file_outside_repo",
      path: rawPath,
      hint: `File \`${rawPath}\` in \`${field}\` resolves outside its root directory.`,
    });
  }
  const absPath = join(baseDir, rel);
  /** @type {import("node:fs").Stats} */
  let st;
  try {
    st = statSync(absPath);
  } catch {
    return fail({
      code: "invalid_input",
      path: rawPath,
      hint: `File \`${rel}\` in \`${field}\` does not exist.`,
    });
  }
  if (!st.isFile()) {
    return fail({
      code: "invalid_input",
      path: rawPath,
      hint: `File \`${rel}\` in \`${field}\` is not a readable file.`,
    });
  }
  return { ok: true, rel, absPath };
}

/**
 * Validates and hashes legacy `inspected_files` contained inside `repoDir` into `file:<posix>=sha256:<hex>`.
 * @param {string} repoDir
 * @param {readonly string[]} files
 * @returns {{ ok: true, hashes: Map<string, string> } | DigestFailure}
 */
function hashInspectedFiles(repoDir, files) {
  /** @type {Map<string, string>} */
  const hashes = new Map();
  for (const rawPath of files) {
    const resolved = resolveContainedFile(repoDir, rawPath, "inspected_files");
    if (!resolved.ok) return resolved;
    hashes.set(`file:${resolved.rel}`, `sha256:${sha256Hex(readFileSync(resolved.absPath))}`);
  }
  return { ok: true, hashes };
}

/**
 * Adds a single `tracker:<id>` digest entry, rejecting invalid IDs, `=`/control chars, and duplicates.
 * @param {Map<string, string>} digestMap
 * @param {unknown} tracker
 * @param {string} field
 * @returns {DigestFailure | null}
 */
function addTrackerDigest(digestMap, tracker, field) {
  if (
    !isPlainObject(tracker) ||
    typeof tracker.id !== "string" ||
    tracker.id.trim() === "" ||
    hasInvalidKeyChar(tracker.id) ||
    !("payload" in tracker)
  ) {
    return fail({
      code: "invalid_input",
      field,
      hint: `\`${field}\` entries must be \`{ id: string, payload: unknown }\` with a non-empty \`id\` free of \`=\` and control characters.`,
    });
  }
  const key = `tracker:${tracker.id.trim()}`;
  if (digestMap.has(key)) {
    return fail({
      code: "invalid_input",
      field,
      id: tracker.id.trim(),
      hint: `Duplicate tracker ID \`${tracker.id.trim()}\`.`,
    });
  }
  let payload = tracker.payload;
  if (isPlainObject(payload) && Array.isArray(payload.comments)) {
    const filteredComments = payload.comments.filter(
      (comment) => !(isPlainObject(comment) && isQaSkillsOutboundComment(comment.body)),
    );
    if (filteredComments.length !== payload.comments.length) {
      payload = { ...payload, comments: filteredComments };
    }
  }
  const canonical = canonicalJson(payload);
  digestMap.set(key, `sha256:${sha256Hex(Buffer.from(canonical, "utf8"))}`);
  return null;
}

/**
 * Computes Tier 1-2 (`prompt:user`, `tracker:<id>`, `spec:<path>`) and `.qa/` Rule digests
 * (`rules:<feature>`) independently of any git/code work.
 * @param {string | null | undefined} qaRoot
 * @param {ReturnType<typeof repositoryOf>} qaRepo
 * @param {AuditDigestInputs} inputs
 * @returns {{ ok: true, digestMap: Map<string, string>, hasTier12Inputs: boolean } | DigestFailure}
 */
function computeTier12AndRuleDigests(qaRoot, qaRepo, inputs) {
  /** @type {Map<string, string>} */
  const digestMap = new Map();
  let hasTier12Inputs = false;

  if (inputs.prompt !== undefined) {
    if (typeof inputs.prompt !== "string") {
      return fail({ code: "invalid_input", hint: "`prompt` must be a string." });
    }
    const normalizedPrompt = normalizeText(inputs.prompt).trim();
    digestMap.set("prompt:user", `sha256:${sha256Hex(Buffer.from(normalizedPrompt, "utf8"))}`);
    hasTier12Inputs = true;
  }

  if (inputs.tracker !== undefined) {
    const err = addTrackerDigest(digestMap, inputs.tracker, "tracker");
    if (err) return err;
    hasTier12Inputs = true;
  }

  if (inputs.trackers !== undefined) {
    if (!Array.isArray(inputs.trackers)) {
      return fail({ code: "invalid_input", hint: "`trackers` must be an array of `{ id, payload }` objects." });
    }
    for (const item of inputs.trackers) {
      const err = addTrackerDigest(digestMap, item, "trackers");
      if (err) return err;
      hasTier12Inputs = true;
    }
  }

  if (inputs.specs !== undefined) {
    if (!Array.isArray(inputs.specs)) {
      return fail({ code: "invalid_input", hint: "`specs` must be an array of relative file paths." });
    }
    const cleanQa = typeof qaRoot === "string" && qaRoot.trim() !== "" ? resolve(qaRoot) : null;
    const specBaseDir = qaRepo !== null ? qaRepo.top : cleanQa;
    if (inputs.specs.length > 0 && !specBaseDir) {
      return fail({
        code: "invalid_input",
        hint: "Cannot resolve `specs` without a `.qa/` root or repository root.",
      });
    }
    for (const rawSpec of inputs.specs) {
      const resolved = resolveContainedFile(/** @type {string} */ (specBaseDir), rawSpec, "specs");
      if (!resolved.ok) return resolved;
      const normalizedSpec = normalizeText(readFileSync(resolved.absPath, "utf8"));
      digestMap.set(`spec:${resolved.rel}`, `sha256:${sha256Hex(Buffer.from(normalizedSpec, "utf8"))}`);
      hasTier12Inputs = true;
    }
  }

  /** @type {string[]} */
  const featuresTouched = [];
  if (inputs.features_touched !== undefined) {
    if (!Array.isArray(inputs.features_touched)) {
      return fail({ code: "invalid_input", hint: "`features_touched` must be an array of feature slugs." });
    }
    for (const slug of inputs.features_touched) {
      if (!isValidFeatureSlug(slug) || hasInvalidKeyChar(slug)) {
        return fail({
          code: "invalid_input",
          slug,
          hint: `Invalid feature slug \`${String(slug)}\` in \`features_touched\`.`,
        });
      }
      featuresTouched.push(slug);
    }
  }

  /** @type {string[]} */
  const rulesTouched = [];
  if (inputs.rules_touched !== undefined) {
    if (!Array.isArray(inputs.rules_touched)) {
      return fail({ code: "invalid_input", hint: "`rules_touched` must be an array of Rule IDs." });
    }
    for (const ruleId of inputs.rules_touched) {
      if (typeof ruleId !== "string" || ruleId.trim() === "" || hasInvalidKeyChar(ruleId)) {
        return fail({
          code: "invalid_input",
          hint: `Invalid Rule ID \`${String(ruleId)}\` in \`rules_touched\`.`,
        });
      }
      rulesTouched.push(ruleId.trim());
    }
  }

  if (featuresTouched.length > 0 || rulesTouched.length > 0) {
    const cleanQa = typeof qaRoot === "string" && qaRoot.trim() !== "" ? resolve(qaRoot) : null;
    let graph = inputs.graph ?? null;
    if (graph === null && inputs.graph === undefined && cleanQa !== null && existsSync(cleanQa)) {
      const loaded = loadWorkingGraph(cleanQa);
      if ("graph" in loaded) graph = loaded.graph;
    }
    const ruleDigests = computeFeatureRuleDigests(cleanQa, graph, featuresTouched, rulesTouched);
    for (const [key, val] of Object.entries(ruleDigests)) {
      digestMap.set(key, val);
    }
  }

  return { ok: true, digestMap, hasTier12Inputs };
}

/**
 * Parses `--base <ref-or-slug=ref>` / `--head <ref-or-slug=ref>` into per-slug overrides,
 * refusing bare refs when more than 1 active local repo is resolved.
 * @param {string | undefined} single
 * @param {readonly string[] | undefined} list
 * @param {string} flagName
 * @param {ReadonlySet<string>} knownSlugs
 * @param {readonly ResolvedSourceRepo[]} activeLocalRepos
 * @returns {{ ok: true, bySlug: Map<string, string> } | DigestFailure}
 */
function resolvePerRepoRefs(single, list, flagName, knownSlugs, activeLocalRepos) {
  /** @type {string[]} */
  const rawEntries = [];
  if (single !== undefined) {
    if (typeof single !== "string") {
      return fail({ code: "invalid_input", hint: `\`--${flagName}\` must be a string git ref.` });
    }
    rawEntries.push(single);
  }
  if (list !== undefined) {
    if (!Array.isArray(list)) {
      return fail({ code: "invalid_input", hint: `\`${flagName}s\` must be an array of strings.` });
    }
    for (const item of list) {
      if (typeof item !== "string") {
        return fail({ code: "invalid_input", hint: `Each \`--${flagName}\` entry must be a string.` });
      }
      rawEntries.push(item);
    }
  }

  /** @type {string | null} */
  let bareRef = null;
  /** @type {Map<string, string>} */
  const perSlug = new Map();

  for (const raw of rawEntries) {
    const trimmed = raw.trim();
    if (trimmed === "" || CONTROL_CHARS.test(trimmed)) {
      return fail({ code: "invalid_input", hint: `\`--${flagName}\` value must be non-empty without control characters.` });
    }
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === 0) {
      return fail({ code: "invalid_input", hint: `Invalid \`--${flagName}\` entry \`${raw}\`: missing repository slug before \`=\`.` });
    }
    if (eqIdx > 0) {
      const slug = trimmed.slice(0, eqIdx);
      const ref = trimmed.slice(eqIdx + 1).trim();
      if (!isValidSourceRepoSlug(slug) || !knownSlugs.has(slug)) {
        return fail({
          code: "invalid_input",
          slug,
          hint: `Unknown source repository slug \`${slug}\` in \`--${flagName}\`.`,
        });
      }
      if (ref === "" || hasInvalidKeyChar(ref)) {
        return fail({
          code: "invalid_input",
          slug,
          hint: `Invalid ref in \`--${flagName} ${slug}=...\`: ref must be non-empty without \`=\` or control characters.`,
        });
      }
      if (perSlug.has(slug)) {
        return fail({
          code: "invalid_input",
          slug,
          hint: `Duplicate \`--${flagName}\` specification for slug \`${slug}\`.`,
        });
      }
      perSlug.set(slug, ref);
    } else {
      if (hasInvalidKeyChar(trimmed)) {
        return fail({ code: "invalid_input", hint: `Invalid \`--${flagName}\` ref \`${trimmed}\`.` });
      }
      if (bareRef !== null) {
        return fail({
          code: "invalid_input",
          hint: `Multiple bare \`--${flagName}\` refs supplied; qualify per-repo refs with \`<slug>=<ref>\`.`,
        });
      }
      bareRef = trimmed;
    }
  }

  if (bareRef !== null) {
    if (activeLocalRepos.length > 1) {
      return fail({
        code: "invalid_input",
        hint: `Bare \`--${flagName} ${bareRef}\` is ambiguous across ${activeLocalRepos.length} active local source repos; qualify with \`<slug>=<ref>\`.`,
      });
    }
    if (activeLocalRepos.length === 1) {
      const targetSlug = activeLocalRepos[0].slug;
      if (perSlug.has(targetSlug)) {
        return fail({
          code: "invalid_input",
          slug: targetSlug,
          hint: `Conflicting bare and qualified \`--${flagName}\` for \`${targetSlug}\`.`,
        });
      }
      perSlug.set(targetSlug, bareRef);
    }
  }

  return { ok: true, bySlug: perSlug };
}

/**
 * Validates and hashes decoupled `inspected_files` (`<slug>:<posix-path>` or bare `<posix-path>` when
 * exactly 1 local repo resolved), skipping local `file:` hashing when no local checkout exists for
 * an `external_diff` / `unavailable` repo.
 * @param {readonly string[]} inspectedFiles
 * @param {ReadonlyMap<string, ResolvedSourceRepo>} localReposBySlug
 * @param {ReadonlySet<string>} externalSlugs
 * @param {ReadonlySet<string>} unavailableSlugs
 * @param {boolean} codeLess
 * @param {ReadonlySet<string>} [knownSlugSet]
 * @returns {{ ok: true, hashes: Map<string, string> } | DigestFailure}
 */
function hashDecoupledInspectedFiles(
  inspectedFiles,
  localReposBySlug,
  externalSlugs,
  unavailableSlugs,
  codeLess,
  knownSlugSet = new Set(),
) {
  /** @type {Map<string, string>} */
  const hashes = new Map();
  const localRepos = [...localReposBySlug.values()];
  const allKnownSlugs = new Set([...localReposBySlug.keys(), ...externalSlugs, ...unavailableSlugs]);

  for (const rawEntry of inspectedFiles) {
    if (typeof rawEntry !== "string" || rawEntry.trim() === "") {
      return fail({
        code: "invalid_input",
        path: rawEntry,
        hint: "Each `inspected_files` entry must be a non-empty path (`<slug>:<posix-path>` or `<posix-path>`).",
      });
    }

    const colonIdx = rawEntry.indexOf(":");
    /** @type {string | null} */
    let repoSlug = null;
    let relPart = rawEntry;

    if (colonIdx > 0) {
      const prefix = rawEntry.slice(0, colonIdx);
      const rest = rawEntry.slice(colonIdx + 1);
      const isWindowsDrive = /^[a-zA-Z]$/.test(prefix) && /^[\\/]/.test(rest);
      const isUrl = rest.startsWith("//");
      if (!isWindowsDrive && !isUrl) {
        if (allKnownSlugs.has(prefix)) {
          repoSlug = prefix;
          relPart = rest;
        } else if (knownSlugSet.has(prefix)) {
          return fail({
            code: "invalid_input",
            slug: prefix,
            path: rawEntry,
            hint: `Repository \`${prefix}\` is out of scope for \`--repos\` in \`inspected_files\`.`,
          });
        } else if (isValidSourceRepoSlug(prefix)) {
          return fail({
            code: "invalid_input",
            slug: prefix,
            path: rawEntry,
            hint: `Unknown source repository slug \`${prefix}\` in \`inspected_files\`.`,
          });
        }
      }
    }

    const checked = normalizeSafeRelPath(relPart, "inspected_files");
    if (!checked.ok) return checked;

    if (repoSlug !== null) {
      if (codeLess) continue;
      if (externalSlugs.has(repoSlug) || unavailableSlugs.has(repoSlug)) {
        // No local checkout exists for this repo; skip local `file:` hashing gracefully.
        continue;
      }
      const repo = /** @type {ResolvedSourceRepo} */ (localReposBySlug.get(repoSlug));
      const resolved = resolveContainedFile(/** @type {string} */ (repo.top), checked.rel, "inspected_files");
      if (!resolved.ok) return resolved;
      hashes.set(`file:${repoSlug}:${resolved.rel}`, `sha256:${sha256Hex(readFileSync(resolved.absPath))}`);
      continue;
    }

    // Bare `<posix-path>` without `<slug>:` prefix.
    if (localRepos.length === 1) {
      if (codeLess) continue;
      const single = localRepos[0];
      const resolved = resolveContainedFile(/** @type {string} */ (single.top), checked.rel, "inspected_files");
      if (!resolved.ok) return resolved;
      hashes.set(`file:${single.slug}:${resolved.rel}`, `sha256:${sha256Hex(readFileSync(resolved.absPath))}`);
      continue;
    }

    if (localRepos.length === 0 && (externalSlugs.size > 0 || codeLess)) {
      continue;
    }

    return fail({
      code: "ambiguous_repo_path",
      path: rawEntry,
      hint: `Bare \`inspected_files\` path \`${rawEntry}\` requires exactly 1 resolved local source repo; qualify with \`<slug>:<path>\`.`,
    });
  }

  return { ok: true, hashes };
}

/**
 * Whether `project` has zero `source_repos` configured and the stored audit carries legacy
 * single-repo `code:<scope>` digests (`code:repo`, `code:committed`, `code:range:...`) or bare
 * (unqualified) `code_touched` entries.
 * @param {Project | null | undefined} project
 * @param {ReadonlyMap<string, string>} storedDigests
 * @param {readonly string[] | undefined} storedCodeTouched
 * @returns {boolean}
 */
export function isLegacySameRepoAudit(project, storedDigests, storedCodeTouched) {
  if (hasConfiguredSourceRepos(project)) return false;
  for (const key of storedDigests.keys()) {
    if (LEGACY_CODE_KEY_RE.test(key)) return true;
  }
  if (Array.isArray(storedCodeTouched)) {
    for (const raw of storedCodeTouched) {
      if (typeof raw !== "string" || raw.length === 0) continue;
      const colonIdx = raw.indexOf(":");
      if (colonIdx <= 0 || !isSourceCommitSlug(raw.slice(0, colonIdx))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Checks whether `storedDigests` contains any repo-qualified `code:<slug>:*` or `file:<slug>:*` keys.
 * @param {ReadonlyMap<string, string>} storedDigests
 * @returns {boolean}
 */
function hasRepoQualifiedCodeOrFileKeys(storedDigests) {
  for (const key of storedDigests.keys()) {
    if (key.startsWith("code:") && !LEGACY_CODE_KEY_RE.test(key)) {
      const rest = key.slice("code:".length);
      const colonIdx = rest.indexOf(":");
      if (colonIdx > 0 && isSourceCommitSlug(rest.slice(0, colonIdx)) && colonIdx < rest.length - 1) {
        return true;
      }
    }
    if (key.startsWith("file:")) {
      const rest = key.slice("file:".length);
      const colonIdx = rest.indexOf(":");
      if (colonIdx > 0 && isSourceCommitSlug(rest.slice(0, colonIdx)) && colonIdx < rest.length - 1) {
        return true;
      }
    }
  }
  return false;
}

/**
 * When repo-qualified `code:<slug>:*` keys are present in `digestMap`, prunes stale legacy
 * `code:<scope>` (`code:repo`, `code:committed`, `code:range:...`) keys and bare `file:<path>`
 * keys whose corresponding `file:<slug>:<path>` entry is present.
 * @param {Map<string, string>} digestMap
 * @returns {void}
 */
export function pruneLegacyDigestKeys(digestMap) {
  let hasQualifiedCode = false;
  /** @type {Set<string>} */
  const qualifiedFilePaths = new Set();
  for (const key of digestMap.keys()) {
    if (key.startsWith("code:") && !LEGACY_CODE_KEY_RE.test(key)) {
      const rest = key.slice("code:".length);
      const colonIdx = rest.indexOf(":");
      if (colonIdx > 0 && isSourceCommitSlug(rest.slice(0, colonIdx)) && colonIdx < rest.length - 1) {
        hasQualifiedCode = true;
      }
    } else if (key.startsWith("file:")) {
      const rest = key.slice("file:".length);
      const colonIdx = rest.indexOf(":");
      if (colonIdx > 0 && isSourceCommitSlug(rest.slice(0, colonIdx)) && colonIdx < rest.length - 1) {
        qualifiedFilePaths.add(rest.slice(colonIdx + 1));
      }
    }
  }
  if (!hasQualifiedCode) return;
  for (const key of [...digestMap.keys()]) {
    if (LEGACY_CODE_KEY_RE.test(key)) {
      digestMap.delete(key);
    } else if (key.startsWith("file:")) {
      const rest = key.slice("file:".length);
      const colonIdx = rest.indexOf(":");
      const isQualified = colonIdx > 0 && isSourceCommitSlug(rest.slice(0, colonIdx));
      if (!isQualified && qualifiedFilePaths.has(rest)) {
        digestMap.delete(key);
      }
    }
  }
}

/**
 * Diffs computed digests against `storedDigests`, with one-time legacy fallback on `same_repo: true`
 * re-audit when no repo-qualified `code:` / `file:` keys existed yet.
 * @param {ReadonlyMap<string, string>} digestMap
 * @param {ReadonlyMap<string, string>} storedDigests
 * @param {string | null} activeSameRepoSlug
 * @returns {{ digests: Record<string, string>, entries: string[], changed_keys: string[], unchanged_keys: string[] }}
 */
function diffAgainstStoredDigests(digestMap, storedDigests, activeSameRepoSlug) {
  const sortedKeys = [...digestMap.keys()].sort(byCodeUnit);
  /** @type {Record<string, string>} */
  const digests = {};
  /** @type {string[]} */
  const entries = [];
  for (const key of sortedKeys) {
    const value = /** @type {string} */ (digestMap.get(key));
    digests[key] = value;
    entries.push(`${key}=${value}`);
  }

  const allowLegacyFallback = activeSameRepoSlug !== null && !hasRepoQualifiedCodeOrFileKeys(storedDigests);
  /** @type {string[]} */
  const changed_keys = [];
  /** @type {string[]} */
  const unchanged_keys = [];

  for (const key of sortedKeys) {
    let previous = storedDigests.get(key);
    if (previous === undefined && allowLegacyFallback && activeSameRepoSlug !== null) {
      const codePrefix = `code:${activeSameRepoSlug}:`;
      const filePrefix = `file:${activeSameRepoSlug}:`;
      if (key.startsWith(codePrefix)) {
        previous = storedDigests.get(`code:${key.slice(codePrefix.length)}`);
      } else if (key.startsWith(filePrefix)) {
        previous = storedDigests.get(`file:${key.slice(filePrefix.length)}`);
      }
    }
    if (previous === digests[key]) unchanged_keys.push(key);
    else changed_keys.push(key);
  }

  return { digests, entries, changed_keys, unchanged_keys };
}

/**
 * Computes deterministic `stale_lenses` (`"spec"` and/or `"code"`, never `"probe"`).
 * Pre-upgrade settled/reconciled audits (`storedTiers` empty, `storedCodeStatus` null, and
 * non-empty `storedDigests`) judge staleness by `changedKeys` alone so clean rebases stay fast.
 * @param {readonly string[]} changedKeys
 * @param {AuditCodeStatus} codeStatus
 * @param {readonly (AuditTier | string)[] | undefined} storedTiers
 * @param {AuditCodeStatus | null | undefined} storedCodeStatus
 * @param {boolean} [hasStoredDigests]
 * @returns {Array<"spec" | "code">}
 */
function deriveStaleLenses(changedKeys, codeStatus, storedTiers, storedCodeStatus, hasStoredDigests = false) {
  const tiers = new Set(storedTiers ?? []);
  // Assumes post-PR audits populate tiers_audited; empty tiers_audited with null code_status and existing digests is treated as pre-upgrade.
  const isPreUpgradeAudit =
    tiers.size === 0 && (storedCodeStatus === null || storedCodeStatus === undefined) && hasStoredDigests;
  /** @type {Array<"spec" | "code">} */
  const stale = [];

  const specChanged = changedKeys.some(
    (k) => k.startsWith("prompt:") || k.startsWith("tracker:") || k.startsWith("spec:") || k.startsWith("rules:"),
  );
  if (specChanged || (!isPreUpgradeAudit && !tiers.has("spec"))) {
    stale.push("spec");
  }

  if (codeStatus === "audited" || codeStatus === "partial") {
    const codeChanged = changedKeys.some(
      (k) => k.startsWith("code:") || k.startsWith("file:") || k.startsWith("rules:"),
    );
    if (codeChanged || (!isPreUpgradeAudit && (!tiers.has("code") || storedCodeStatus === "pending"))) {
      stale.push("code");
    }
  }

  return stale;
}

/**
 * Runs the legacy single-repo digest path when `repoDir !== null` and no decoupled inputs were passed.
 * @param {string} repoDir
 * @param {string | null | undefined} qaRoot
 * @param {AuditDigestInputs} inputs
 * @returns {AuditDigestResult | DigestFailure}
 */
function computeLegacySingleRepoDigests(repoDir, qaRoot, inputs) {
  const inspected = inspectCodeScope(repoDir, qaRoot, {
    base: inputs.base,
    head: inputs.head,
    committedOnly: inputs.committedOnly,
  });
  if ("refusal" in inspected) return inspected;

  /** @type {Map<string, string>} */
  const digestMap = new Map();
  digestMap.set(`code:${inspected.scope.scopeKey}`, computeCodeDigest(inspected.scope.repoDir, inspected.diff));

  if (inputs.inspected_files !== undefined) {
    if (!Array.isArray(inputs.inspected_files)) {
      return fail({ code: "invalid_input", hint: "`inspected_files` must be an array of repo-relative paths." });
    }
    const fileHashes = hashInspectedFiles(inspected.scope.repoDir, inputs.inspected_files);
    if ("refusal" in fileHashes) return fileHashes;
    for (const [key, value] of fileHashes.hashes) digestMap.set(key, value);
  }

  const tier12 = computeTier12AndRuleDigests(inspected.scope.qaRoot, null, {
    prompt: inputs.prompt,
    tracker: inputs.tracker,
  });
  if (!tier12.ok) return tier12;
  for (const [key, value] of tier12.digestMap) digestMap.set(key, value);

  const stored = parseDigestEntries(inputs.stored_digests);
  const diffed = diffAgainstStoredDigests(digestMap, stored, null);
  const stale_lenses = deriveStaleLenses(
    diffed.changed_keys,
    "audited",
    inputs.stored_tiers,
    inputs.stored_code_status,
    stored.size > 0,
  );

  return {
    ok: true,
    ...diffed,
    source_commits: {},
    head_sha: inspected.scope.headCommit,
    code_status: "audited",
    source_statuses: {},
    repo_statuses: {},
    stale_lenses,
    notices: [],
    warnings: [],
    merge_base: inspected.scope.mergeBase,
    scope_key: inspected.scope.scopeKey,
    scope_banner: inspected.scope.scopeBanner,
    scope_mode: inspected.scope.mode,
    mode: inspected.scope.mode,
  };
}

/**
 * Evaluates the decoupled `code_status` Roll-Up Truth Table (Spec Open Design Item 2).
 * @param {{
 *   codeLess: boolean,
 *   configuredCount: number,
 *   scopedSlugs: readonly string[],
 *   sourceStatuses: Readonly<Record<string, AuditSourceStatus>>,
 *   hasTier12Inputs: boolean,
 *   hasLegacySameRepoAudit: boolean,
 * }} params
 * @returns {{ ok: true, code_status: AuditCodeStatus, notices: string[] } | DigestFailure}
 */
function rollUpCodeStatus(params) {
  const { codeLess, configuredCount, scopedSlugs, sourceStatuses, hasTier12Inputs, hasLegacySameRepoAudit } = params;
  /** @type {string[]} */
  const notices = [];

  if (codeLess) {
    return {
      ok: true,
      code_status: configuredCount > 0 ? "pending" : "not_applicable",
      notices,
    };
  }

  if (scopedSlugs.length === 0) {
    notices.push("no_source_repos_configured");
    if (hasLegacySameRepoAudit) {
      notices.push("legacy_same_repo_audit_detected");
    }
    return {
      ok: true,
      code_status: "unconfigured",
      notices,
    };
  }

  let auditedOrExternal = 0;
  let pendingOrEmpty = 0;
  let unavailable = 0;

  for (const slug of scopedSlugs) {
    const st = sourceStatuses[slug];
    if (st === "audited" || st === "external_diff") {
      auditedOrExternal++;
    } else if (st === "unavailable") {
      unavailable++;
    } else {
      pendingOrEmpty++;
    }
  }

  if (auditedOrExternal >= 1 && unavailable === 0 && pendingOrEmpty === 0) {
    return { ok: true, code_status: "audited", notices };
  }

  if (auditedOrExternal >= 1) {
    if (unavailable > 0) notices.push("source_repo_unavailable");
    return { ok: true, code_status: "partial", notices };
  }

  if (hasTier12Inputs) {
    if (unavailable > 0) notices.push("source_repo_unavailable");
    return { ok: true, code_status: "pending", notices };
  }

  if (unavailable > 0) {
    return fail({
      code: "source_repo_unavailable",
      hint: "No Tier 1-2 inputs were provided and in-scope source repository checkouts are unavailable. Configure `.qa/project.local.md`, pass `--source <slug>=<path>`, or pass Tier 1-2 inputs.",
    });
  }

  return fail({
    code: "empty_diff",
    hint: "No code changes outside `.qa/` in the selected scope. Specify `--base <ref>`, `--head <ref>`, or pass Tier 1-2 inputs.",
  });
}

/**
 * Runs the decoupled multi-repo and Shift-Left digest computation path.
 * @param {string | null | undefined} qaRoot
 * @param {AuditDigestInputs} inputs
 * @returns {AuditDigestResult | DigestFailure}
 */
function computeDecoupledDigests(qaRoot, inputs) {
  if (inputs.code_less !== undefined && typeof inputs.code_less !== "boolean") {
    return fail({ code: "invalid_input", hint: "`code_less` must be a boolean." });
  }
  const codeLess = inputs.code_less === true;

  if (inputs.external_diffs !== undefined && !Array.isArray(inputs.external_diffs)) {
    return fail({ code: "invalid_input", hint: "`external_diffs` must be an array." });
  }
  const externalDiffList = inputs.external_diffs ?? [];
  if (codeLess && externalDiffList.length > 0) {
    return fail({
      code: "invalid_input",
      hint: "Cannot combine `--code-less` with `external_diffs`.",
    });
  }

  const project = inputs.project ?? null;
  if (project && project.invalidSourceRepos.length > 0) {
    const first = project.invalidSourceRepos[0];
    return fail({
      code: first.code,
      key: first.key,
      hint: first.reason,
      invalid_source_repos: project.invalidSourceRepos,
    });
  }

  const cwd = inputs.cwd ?? process.cwd();
  const parsedOverrides = parseSourceOverrides(inputs.source_overrides ?? [], project, cwd);
  if (!parsedOverrides.ok) return parsedOverrides;

  /** @type {Map<string, ExternalDiffInput>} */
  const externalBySlug = new Map();
  for (const entry of externalDiffList) {
    if (
      entry === null ||
      typeof entry !== "object" ||
      Array.isArray(entry) ||
      typeof entry.diff !== "string" ||
      !isValidSourceRepoSlug(entry.slug)
    ) {
      return fail({
        code: "invalid_input",
        hint: "Each `external_diffs` entry must be `{ slug, diff, head_sha?, base_ref?, files? }` with a valid non-reserved `slug` and string `diff`.",
      });
    }
    if (externalBySlug.has(entry.slug)) {
      return fail({
        code: "invalid_input",
        slug: entry.slug,
        hint: `Duplicate \`external_diffs\` entry for slug \`${entry.slug}\`.`,
      });
    }
    if (parsedOverrides.bySlug.has(entry.slug)) {
      return fail({
        code: "invalid_input",
        slug: entry.slug,
        hint: `Cannot combine \`--source ${entry.slug}=...\` and \`external_diffs\` for the same source repository \`${entry.slug}\`.`,
      });
    }
    externalBySlug.set(entry.slug, entry);
  }

  const cleanQa = typeof qaRoot === "string" && qaRoot.trim() !== "" ? resolve(qaRoot) : null;
  const qaRepo = cleanQa !== null && existsSync(cleanQa) ? repositoryOf(cleanQa) : null;

  // Step 1: Compute Tier 1-2 and `.qa/` Rule digests independently of git/code work.
  const tier12 = computeTier12AndRuleDigests(cleanQa, qaRepo, inputs);
  if (!tier12.ok) return tier12;
  const { digestMap, hasTier12Inputs } = tier12;

  // Determine known and scoped slugs across project config, `--source` overrides, and `external_diffs`.
  const declaredSlugs = (project?.sourceRepos ?? []).map((r) => r.slug);
  const declaredSet = new Set(declaredSlugs);
  const adhocSourceSlugs = parsedOverrides.overrides.filter((o) => o.adhoc).map((o) => o.slug).sort(byCodeUnit);
  const adhocExtSlugs = [...externalBySlug.keys()]
    .filter((s) => !declaredSet.has(s) && !parsedOverrides.bySlug.has(s))
    .sort(byCodeUnit);
  const allOrderedSlugs = [...declaredSlugs, ...adhocSourceSlugs, ...adhocExtSlugs];
  const knownSlugSet = new Set(allOrderedSlugs);

  /** @type {string[]} */
  let scopedSlugs = allOrderedSlugs;
  if (inputs.repos !== undefined) {
    if (!Array.isArray(inputs.repos)) {
      return fail({ code: "invalid_input", hint: "`repos` must be an array of source repository slugs." });
    }
    if (inputs.repos.length > 0) {
      /** @type {Set<string>} */
      const seenReq = new Set();
      /** @type {string[]} */
      const requested = [];
      for (const slug of inputs.repos) {
        if (!isValidSourceRepoSlug(slug) || !knownSlugSet.has(slug)) {
          return fail({
            code: "invalid_input",
            slug,
            hint: `Unknown source repository slug \`${String(slug)}\` in \`--repos\` (${allOrderedSlugs.length ? allOrderedSlugs.join(", ") : "none configured"}).`,
          });
        }
        if (!seenReq.has(slug)) {
          seenReq.add(slug);
          requested.push(slug);
        }
      }
      scopedSlugs = requested;
    }
  }

  /** @type {Record<string, AuditSourceStatus>} */
  const source_statuses = {};
  /** @type {Record<string, RepoDigestStatus>} */
  const repo_statuses = {};
  /** @type {Record<string, string>} */
  const source_commits = {};
  /** @type {string[]} */
  const notices = [...parsedOverrides.notices];
  /** @type {RemoteMismatchWarning[]} */
  let warnings = [];

  /** @type {Map<string, ResolvedSourceRepo>} */
  const localReposBySlug = new Map();
  /** @type {Set<string>} */
  const externalSlugs = new Set();
  /** @type {Set<string>} */
  const unavailableSlugs = new Set();
  /** @type {CollectedGitDiff[]} */
  const localInspectedDiffs = [];

  if (codeLess) {
    for (const slug of scopedSlugs) {
      source_statuses[slug] = "pending";
      repo_statuses[slug] = { status: "pending", head_sha: null };
    }
  } else {
    const localCandidateSlugs = scopedSlugs.filter((slug) => !externalBySlug.has(slug));
    if (localCandidateSlugs.length > 0) {
      const resolved = resolveSourceRepos({
        project,
        qaRoot: cleanQa,
        cwd,
        sourceOverrides: inputs.source_overrides,
        repos: localCandidateSlugs,
      });
      if (!resolved.ok) return resolved;
      warnings = resolved.warnings;
      for (const n of resolved.notices) {
        if (!notices.includes(n)) notices.push(n);
      }
      for (const repo of resolved.repos) {
        if (repo.status === "resolved") {
          localReposBySlug.set(repo.slug, repo);
        } else {
          unavailableSlugs.add(repo.slug);
          source_statuses[repo.slug] = "unavailable";
          repo_statuses[repo.slug] = {
            status: "unavailable",
            head_sha: null,
            reason: repo.reason,
          };
        }
      }
    }

    const activeLocalRepos = [...localReposBySlug.values()];
    const baseRefs = resolvePerRepoRefs(inputs.base, inputs.bases, "base", knownSlugSet, activeLocalRepos);
    if (!baseRefs.ok) return baseRefs;
    const headRefs = resolvePerRepoRefs(inputs.head, inputs.heads, "head", knownSlugSet, activeLocalRepos);
    if (!headRefs.ok) return headRefs;

    // Validate external_diffs (including `files` / `head_sha`) and compute `code:<slug>:external`.
    for (const slug of scopedSlugs) {
      const extEntry = externalBySlug.get(slug);
      if (extEntry) {
        externalSlugs.add(slug);
        const extRes = computeExternalDiffDigest(extEntry);
        if (!extRes.ok) return extRes;
        if (extRes.empty) {
          source_statuses[slug] = "empty_diff";
          repo_statuses[slug] = { status: "empty_diff", head_sha: extRes.headSha };
        } else {
          digestMap.set(`code:${slug}:external`, /** @type {string} */ (extRes.digest));
          source_statuses[slug] = "external_diff";
          repo_statuses[slug] = {
            status: "external_diff",
            head_sha: extRes.headSha,
            scope_key: "external",
          };
          if (extRes.headSha !== null) {
            source_commits[slug] = extRes.headSha;
          }
        }
        continue;
      }

      const repo = localReposBySlug.get(slug);
      if (!repo || repo.top === null) continue;

      const excludeArgs = repo.same_repo || repo.shares_qa_git_common_dir
        ? qaExcludeArgs(repo.top, cleanQa)
        : ["--", "."];
      const qaDisplay = excludeArgs.length > 2 ? `${excludeArgs[2].slice(":(exclude)".length)}/` : null;

      const explicitSlugBase = baseRefs.bySlug.get(slug);
      const collected = collectGitDiff(repo.top, excludeArgs, {
        base: explicitSlugBase,
        head: headRefs.bySlug.get(slug),
        committedOnly: inputs.committedOnly,
        preferredBranch: repo.default_branch,
        qaDisplay,
        slug,
      });
      if (!collected.ok) {
        if ("refusal" in collected) {
          if (collected.refusal.code === "base_ref_required" && explicitSlugBase === undefined) {
            unavailableSlugs.add(slug);
            localReposBySlug.delete(slug);
            source_statuses[slug] = "unavailable";
            repo_statuses[slug] = {
              status: "unavailable",
              head_sha: null,
              reason: collected.refusal.hint,
            };
            continue;
          }
          return collected;
        }
        source_statuses[slug] = "empty_diff";
        repo_statuses[slug] = {
          status: "empty_diff",
          head_sha: collected.headCommit,
          merge_base: collected.mergeBase,
          scope_key: null,
          scope_banner: collected.scopeBanner,
        };
        continue;
      }

      const d = collected.diff;
      localInspectedDiffs.push(d);
      digestMap.set(`code:${slug}:${d.scopeKey}`, computeCodeDigest(repo.top, d));
      source_statuses[slug] = "audited";
      source_commits[slug] = d.headCommit;
      repo_statuses[slug] = {
        status: "audited",
        head_sha: d.headCommit,
        merge_base: d.mergeBase,
        scope_key: d.scopeKey,
        scope_banner: d.scopeBanner,
        mode: d.mode,
      };
    }
  }

  // Hash 1-hop `inspected_files` per repo (`file:<slug>:<posix-path>`).
  if (inputs.inspected_files !== undefined) {
    if (!Array.isArray(inputs.inspected_files)) {
      return fail({ code: "invalid_input", hint: "`inspected_files` must be an array of file paths." });
    }
    const fileRes = hashDecoupledInspectedFiles(
      inputs.inspected_files,
      localReposBySlug,
      externalSlugs,
      unavailableSlugs,
      codeLess,
      knownSlugSet,
    );
    if (!fileRes.ok) return fileRes;
    for (const [key, val] of fileRes.hashes) {
      digestMap.set(key, val);
    }
  }

  const stored = parseDigestEntries(inputs.stored_digests);
  const hasLegacySameRepoAudit = isLegacySameRepoAudit(project, stored, inputs.stored_code_touched);
  const rollUp = rollUpCodeStatus({
    codeLess,
    configuredCount: project?.sourceRepos.length ?? 0,
    scopedSlugs,
    sourceStatuses: source_statuses,
    hasTier12Inputs,
    hasLegacySameRepoAudit,
  });
  if (!rollUp.ok) return rollUp;

  for (const n of rollUp.notices) {
    if (!notices.includes(n)) notices.push(n);
  }
  notices.sort(byCodeUnit);

  const activeSameRepo = project?.sourceRepos.find((r) => r.same_repo)?.slug ?? null;
  const diffed = diffAgainstStoredDigests(digestMap, stored, activeSameRepo);
  const stale_lenses = deriveStaleLenses(
    diffed.changed_keys,
    rollUp.code_status,
    inputs.stored_tiers,
    inputs.stored_code_status,
    stored.size > 0,
  );

  /** @type {Record<string, string>} */
  const sortedSourceCommits = {};
  for (const slug of Object.keys(source_commits).sort(byCodeUnit)) {
    sortedSourceCommits[slug] = source_commits[slug];
  }
  const commitShas = Object.values(sortedSourceCommits);
  const head_sha = commitShas.length === 1 ? commitShas[0] : null;

  const singleLocal = localInspectedDiffs.length === 1 ? localInspectedDiffs[0] : null;

  return {
    ok: true,
    ...diffed,
    source_commits: sortedSourceCommits,
    head_sha,
    code_status: rollUp.code_status,
    source_statuses,
    repo_statuses,
    stale_lenses,
    notices,
    warnings,
    merge_base: singleLocal ? singleLocal.mergeBase : null,
    scope_key: singleLocal ? singleLocal.scopeKey : null,
    scope_banner: singleLocal ? singleLocal.scopeBanner : null,
    scope_mode: singleLocal ? singleLocal.mode : null,
    mode: singleLocal ? singleLocal.mode : null,
  };
}

/**
 * Computes deterministic `prompt:user`, `tracker:<id>`, `spec:<path>`, `rules:<feature>`,
 * `code:<slug>:<scope>`, `code:<slug>:external`, and `file:<slug>:<path>` SHA-256 digests and diffs
 * them against `stored_digests`. Preserves the legacy single-repo path when `repoDir !== null` and
 * no decoupled/Shift-Left inputs are supplied.
 * @param {string | null | undefined} repoDir
 * @param {string | null | undefined} qaRoot
 * @param {AuditDigestInputs} [inputs]
 * @returns {AuditDigestResult | DigestFailure}
 */
export function computeAuditDigests(repoDir, qaRoot, inputs = {}) {
  const hasDecoupledInput =
    inputs.project !== undefined ||
    inputs.source_overrides !== undefined ||
    inputs.external_diffs !== undefined ||
    inputs.code_less !== undefined ||
    inputs.specs !== undefined ||
    inputs.trackers !== undefined ||
    inputs.repos !== undefined ||
    inputs.bases !== undefined ||
    inputs.heads !== undefined ||
    inputs.features_touched !== undefined ||
    inputs.rules_touched !== undefined ||
    inputs.stored_tiers !== undefined ||
    inputs.stored_code_status !== undefined ||
    inputs.stored_code_touched !== undefined;

  if (repoDir !== null && repoDir !== undefined && !hasDecoupledInput) {
    return computeLegacySingleRepoDigests(repoDir, qaRoot, inputs);
  }

  return computeDecoupledDigests(qaRoot, inputs);
}
