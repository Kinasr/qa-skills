// @ts-check
// Rebase-resilient input digests and code diff scope for Wave 3a audits (Design Item 11b).
// Reads git metadata exclusively through `../git.mjs` (never `../git-tree.mjs`).
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, posix, relative, resolve } from "node:path";
import { defaultBranch, gitReason, repositoryOf, runGit, runGitBuffer } from "../git.mjs";
import { isSafeRelativePath, resolvesInside } from "../paths.mjs";
import { normalizeText } from "./parse.mjs";
import { toPosix } from "./schema.mjs";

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
 *   code: "not_a_git_repo" | "unborn_head" | "base_ref_required" | "empty_diff" | "file_outside_repo" | "path_traversal" | "invalid_input",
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
 * Inputs for computing audit input digests.
 * @typedef {{
 *   base?: string,
 *   head?: string,
 *   committedOnly?: boolean,
 *   prompt?: string,
 *   tracker?: { id: string, payload: unknown },
 *   inspected_files?: readonly string[],
 *   stored_digests?: readonly string[] | Readonly<Record<string, string>>,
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
 *   merge_base: string,
 *   scope_key: string,
 *   scope_banner: string,
 *   head_sha: string,
 *   mode: "working-tree" | "two-ref",
 * }} AuditDigestResult
 */

/**
 * Parsed git diff `--name-status` entry.
 * @typedef {{ status: string, path: string }} NameStatusEntry
 */

/**
 * Internal bundle holding the resolved scope and collected git diff state.
 * @typedef {{
 *   scope: ResolvedCodeScope,
 *   patchDiff: Buffer,
 *   nameStatus: NameStatusEntry[],
 *   untracked: string[],
 * }} InspectedScope
 */

/** @param {string} a @param {string} b @returns {number} */
const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** @param {DigestRefusal} refusal @returns {DigestFailure} */
const fail = (refusal) => ({ ok: false, refusal });

/**
 * @param {Buffer | string} content
 * @returns {string}
 */
function sha256Hex(content) {
  return createHash("sha256").update(content).digest("hex");
}

/**
 * Resolves a git ref to its full 40-char commit SHA, or `null` if invalid/unresolvable.
 * @param {string} repoDir
 * @param {string} ref
 * @returns {string | null}
 */
function resolveCommitRef(repoDir, ref) {
  if (!ref || ref.startsWith("-") || /[\0\r\n]/.test(ref)) return null;
  const r = runGit(repoDir, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]);
  return r.status === 0 ? r.stdout.trim() : null;
}

/**
 * Resolves `repoDir` and `.qa/` relative path (`relQa`), failing closed if outside git.
 * @param {string | null | undefined} repoDir
 * @param {string | null | undefined} qaRoot
 * @returns {{ repoDir: string, qaRoot: string, relQa: string } | DigestFailure}
 */
function resolveRepoAndQa(repoDir, qaRoot) {
  const cleanQa = typeof qaRoot === "string" && qaRoot.trim() !== "" ? qaRoot : null;
  const cleanRepo = typeof repoDir === "string" && repoDir.trim() !== "" ? repoDir : null;

  if (cleanQa && existsSync(cleanQa)) {
    const qaRepo = repositoryOf(cleanQa);
    if (!qaRepo) {
      return fail({
        code: "not_a_git_repo",
        hint: "Audit digesting requires a git repository containing `.qa/`.",
      });
    }
    if (cleanRepo) {
      const dirRepo = repositoryOf(cleanRepo);
      if (!dirRepo || realpathSync(dirRepo.top) !== realpathSync(qaRepo.top)) {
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

  const dirRepo = repositoryOf(cleanRepo);
  if (!dirRepo) {
    return fail({
      code: "not_a_git_repo",
      hint: "Audit digesting requires a git repository containing `.qa/`.",
    });
  }

  if (!cleanQa) {
    return {
      repoDir: dirRepo.top,
      qaRoot: resolve(dirRepo.top, ".qa"),
      relQa: toPosix(dirRepo.prefix).replace(/\/+$/, ""),
    };
  }

  // `qaRoot` does not exist on disk yet: verify it stays contained inside `dirRepo.top`.
  const realTop = realpathSync(dirRepo.top);
  const absQa = resolve(dirRepo.top, cleanQa);
  /** @type {string} */
  let realQaCandidate;
  try {
    realQaCandidate = join(realpathSync(dirname(absQa)), basename(absQa));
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
 * Resolves the default base ref when `--base` is omitted, using `defaultBranch(repoDir)` and
 * remote/local `main`/`master` fallbacks.
 * @param {string} repoDir
 * @returns {{ ref: string, label: string, commit: string } | DigestFailure}
 */
function resolveDefaultBase(repoDir) {
  const info = defaultBranch(repoDir);
  /** @type {Array<{ ref: string, label: string }>} */
  const candidates = [];
  if (info.default) {
    candidates.push(
      { ref: `refs/remotes/origin/${info.default}`, label: `origin/${info.default}` },
      { ref: `refs/heads/${info.default}`, label: info.default },
    );
  }
  for (const name of ["main", "master"]) {
    candidates.push({ ref: `refs/remotes/origin/${name}`, label: `origin/${name}` });
  }
  for (const name of ["main", "master"]) {
    candidates.push({ ref: `refs/heads/${name}`, label: name });
  }

  for (const candidate of candidates) {
    const commit = resolveCommitRef(repoDir, candidate.ref);
    if (commit) return { ref: candidate.ref, label: candidate.label, commit };
  }

  return fail({
    code: "base_ref_required",
    hint: "Cannot determine a default base branch (no origin/HEAD, origin/main, origin/master, main, or master). Pass `--base <ref>`.",
  });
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
 * Resolves and inspects the code scope, failing closed on `not_a_git_repo`, `unborn_head`,
 * `base_ref_required`, and `empty_diff`.
 * @param {string | null | undefined} repoDir
 * @param {string | null | undefined} qaRoot
 * @param {CodeScopeOptions} [options]
 * @returns {InspectedScope | DigestFailure}
 */
function inspectCodeScope(repoDir, qaRoot, options = {}) {
  const located = resolveRepoAndQa(repoDir, qaRoot);
  if ("refusal" in located) return located;

  const headCommit = resolveCommitRef(located.repoDir, "HEAD");
  if (!headCommit) {
    return fail({
      code: "unborn_head",
      hint: "This git repository has no commits yet (unborn HEAD). Create an initial commit first.",
    });
  }

  const committedOnly = Boolean(options.committedOnly);
  let rawBase = typeof options.base === "string" ? options.base.trim() : "";
  let rawHead = typeof options.head === "string" ? options.head.trim() : "";

  if (options.base !== undefined && typeof options.base !== "string") {
    return fail({ code: "invalid_input", hint: "`--base` must be a string git ref." });
  }
  if (options.head !== undefined && typeof options.head !== "string") {
    return fail({ code: "invalid_input", hint: "`--head` must be a string git ref." });
  }

  if (rawBase.includes("...")) {
    return fail({
      code: "invalid_input",
      base: rawBase,
      hint: "Use `<base>..<head>` two-dot range syntax rather than `...`.",
    });
  }
  if (rawBase.includes("..")) {
    const parts = rawBase.split("..");
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      return fail({
        code: "base_ref_required",
        base: rawBase,
        hint: "Both `<base>` and `<head>` are required in `<base>..<head>` syntax.",
      });
    }
    if (rawHead && rawHead !== parts[1]) {
      return fail({
        code: "invalid_input",
        base: rawBase,
        head: rawHead,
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
    const resolvedBase = resolveCommitRef(located.repoDir, rawBase);
    if (!resolvedBase) {
      return fail({
        code: "base_ref_required",
        base: rawBase,
        hint: `Cannot resolve base ref \`${rawBase}\`. Pass a valid \`--base <ref>\`.`,
      });
    }
    baseRef = rawBase;
    baseLabel = rawBase;
    baseCommit = resolvedBase;
  } else {
    const def = resolveDefaultBase(located.repoDir);
    if ("refusal" in def) return def;
    baseRef = def.ref;
    baseLabel = def.label;
    baseCommit = def.commit;
  }

  /** @type {string} */
  let headRef;
  /** @type {string} */
  let targetHeadCommit;
  if (explicitHead) {
    const resolvedHead = resolveCommitRef(located.repoDir, rawHead);
    if (!resolvedHead) {
      return fail({
        code: "base_ref_required",
        head: rawHead,
        hint: `Cannot resolve head ref \`${rawHead}\`.`,
      });
    }
    headRef = rawHead;
    targetHeadCommit = resolvedHead;
  } else {
    headRef = "HEAD";
    targetHeadCommit = headCommit;
  }

  const mb = runGit(located.repoDir, ["merge-base", baseCommit, targetHeadCommit]);
  if (mb.status !== 0 || mb.error) {
    return fail({
      code: "base_ref_required",
      base: baseLabel,
      head: headRef,
      hint: `Cannot find merge-base between \`${baseLabel}\` and \`${headRef}\` (${gitReason(mb, "merge-base")}).`,
    });
  }
  const mergeBase = mb.stdout.trim();

  const excludeArgs = located.relQa && located.relQa !== "." ? ["--", ".", `:(exclude)${located.relQa}`] : ["--", "."];
  const diffArgs = twoRef ? [mergeBase, targetHeadCommit] : [mergeBase];

  const diffRes = runGitBuffer(located.repoDir, [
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
      hint: `git diff failed: ${gitReason(diffRes, "diff")}`,
    });
  }

  const nsRes = runGitBuffer(located.repoDir, [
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
      hint: `git diff --name-status failed: ${gitReason(nsRes, "diff")}`,
    });
  }
  const nameStatus = parseNameStatus(nsRes.stdout);

  /** @type {string[]} */
  let untracked = [];
  if (!twoRef) {
    const utRes = runGitBuffer(located.repoDir, [
      "ls-files",
      "--others",
      "--exclude-standard",
      "-z",
      ...excludeArgs,
    ]);
    if (utRes.status !== 0 || utRes.error) {
      return fail({
        code: "invalid_input",
        hint: `git ls-files failed: ${gitReason(utRes, "ls-files")}`,
      });
    }
    untracked = parseNullPaths(utRes.stdout);
  }

  if (nameStatus.length === 0 && untracked.length === 0) {
    return fail({
      code: "empty_diff",
      base: baseLabel,
      head: twoRef ? headRef : "working-tree",
      merge_base: mergeBase,
      hint: "No code changes outside `.qa/` in the selected scope. Specify `--base <ref>` or `--head <ref>` to audit a specific range.",
    });
  }

  /** @type {"working-tree" | "two-ref"} */
  const mode = twoRef ? "two-ref" : "working-tree";
  const scopeKey = explicitBase || explicitHead
    ? `range:${baseLabel}..${twoRef ? headRef : "working-tree"}`
    : committedOnly
      ? "committed"
      : "repo";
  const qaDisplay = located.relQa ? `${located.relQa}/` : ".qa/";
  const scopeBanner = mode === "working-tree"
    ? `Scope: merge-base(${baseLabel}, HEAD)=${mergeBase}..working-tree (includes branch commits, staged, unstaged, and untracked non-ignored files outside ${qaDisplay}; pass --committed-only to exclude local edits)`
    : `Scope: merge-base(${baseLabel}, ${headRef})=${mergeBase}..${headRef} (committed changes only outside ${qaDisplay}; local uncommitted and untracked files excluded)`;

  return {
    scope: {
      ok: true,
      repoDir: located.repoDir,
      qaRoot: located.qaRoot,
      relQa: located.relQa,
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
    },
    patchDiff: diffRes.stdout,
    nameStatus,
    untracked,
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
 * Extracts the repository-relative path from a `diff --git a/<p> b/<p>` header line.
 * @param {string} line
 * @returns {string | null}
 */
function parseDiffGitPath(line) {
  const rest = line.slice("diff --git ".length);
  if (rest.startsWith("\"")) {
    const endLeft = rest.indexOf("\" \"b/");
    if (endLeft > 0) {
      const left = unquoteGitPath(rest.slice(0, endLeft + 1));
      return left.startsWith("a/") ? toPosix(left.slice(2)) : null;
    }
  }
  if (rest.length >= 5 && rest.length % 2 === 1) {
    const mid = (rest.length - 1) / 2;
    const left = rest.slice(0, mid);
    const right = rest.slice(mid + 1);
    if (rest[mid] === " " && left.startsWith("a/") && right.startsWith("b/") && left.slice(2) === right.slice(2)) {
      return toPosix(left.slice(2));
    }
  }
  return null;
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
      currentPath = parseDiffGitPath(line);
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
 * Computes the canonical `code:<scope>` SHA-256 hex digest from git diff, name-status, binary/mode
 * manifest, and (in working-tree mode) untracked non-ignored files.
 * @param {InspectedScope} inspected
 * @returns {string}
 */
function computeCodeDigest(inspected) {
  const { scope, patchDiff, nameStatus, untracked } = inspected;
  const pidRes = runGitBuffer(scope.repoDir, ["patch-id", "--stable"], { input: patchDiff });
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

  const binaryModeManifest = scope.mode === "working-tree"
    ? binaryOrModePaths.map((p) => workingTreeEntryManifest(scope.repoDir, p))
    : twoRefTreeManifest(scope.repoDir, scope.headCommit, binaryOrModePaths);

  const untrackedManifest = scope.mode === "working-tree"
    ? untracked.map((p) => workingTreeEntryManifest(scope.repoDir, p))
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
 * Normalizes stored `input_digests` (array of `"<key>=sha256:<hex>"` or map) into a lookup map.
 * @param {readonly string[] | Readonly<Record<string, string>> | undefined} stored
 * @returns {Map<string, string>}
 */
function parseStoredDigests(stored) {
  /** @type {Map<string, string>} */
  const map = new Map();
  if (!stored) return map;
  if (Array.isArray(stored)) {
    const items = /** @type {readonly unknown[]} */ (stored);
    for (const entry of items) {
      if (typeof entry !== "string") continue;
      const match = entry.match(/^(.*)=(sha256:[0-9a-f]{64})$/);
      if (match) map.set(match[1], match[2]);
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
 * Validates and hashes `inspected_files` contained inside `repoDir` into `file:<posix>=sha256:<hex>`.
 * @param {string} repoDir
 * @param {readonly string[]} files
 * @returns {{ ok: true, hashes: Map<string, string> } | DigestFailure}
 */
function hashInspectedFiles(repoDir, files) {
  /** @type {Map<string, string>} */
  const hashes = new Map();
  for (const rawPath of files) {
    if (typeof rawPath !== "string" || rawPath.trim() === "") {
      return fail({
        code: "invalid_input",
        path: rawPath,
        hint: "Each `inspected_files` entry must be a non-empty repo-relative path.",
      });
    }
    if (!isSafeRelativePath(rawPath)) {
      return fail({
        code: "path_traversal",
        path: rawPath,
        hint: `Inspected file \`${rawPath}\` must be a safe repo-relative path without traversal or drive prefixes.`,
      });
    }
    const rel = posix.normalize(toPosix(rawPath)).replace(/^\.\//, "");
    if (!isSafeRelativePath(rel) || rel === "." || rel === "") {
      return fail({
        code: "path_traversal",
        path: rawPath,
        hint: `Inspected file \`${rawPath}\` is not a valid repo-relative file path.`,
      });
    }
    if (!resolvesInside(repoDir, rel)) {
      return fail({
        code: "file_outside_repo",
        path: rawPath,
        hint: `Inspected file \`${rawPath}\` resolves outside the repository root.`,
      });
    }
    const absPath = join(repoDir, rel);
    /** @type {import("node:fs").Stats} */
    let st;
    try {
      lstatSync(absPath);
      st = statSync(absPath);
    } catch {
      return fail({
        code: "invalid_input",
        path: rawPath,
        hint: `Inspected file \`${rel}\` does not exist.`,
      });
    }
    if (!st.isFile()) {
      return fail({
        code: "invalid_input",
        path: rawPath,
        hint: `Inspected file \`${rel}\` is not a readable file.`,
      });
    }
    hashes.set(`file:${rel}`, `sha256:${sha256Hex(readFileSync(absPath))}`);
  }
  return { ok: true, hashes };
}

/**
 * Computes deterministic `code:<scope>`, `file:<path>`, `prompt:user`, and `tracker:<id>` SHA-256
 * digests and diffs them against any `stored_digests`.
 * @param {string | null | undefined} repoDir
 * @param {string | null | undefined} qaRoot
 * @param {AuditDigestInputs} [inputs]
 * @returns {AuditDigestResult | DigestFailure}
 */
export function computeAuditDigests(repoDir, qaRoot, inputs = {}) {
  const inspected = inspectCodeScope(repoDir, qaRoot, {
    base: inputs.base,
    head: inputs.head,
    committedOnly: inputs.committedOnly,
  });
  if ("refusal" in inspected) return inspected;

  /** @type {Map<string, string>} */
  const digestMap = new Map();
  digestMap.set(`code:${inspected.scope.scopeKey}`, computeCodeDigest(inspected));

  if (inputs.inspected_files !== undefined) {
    if (!Array.isArray(inputs.inspected_files)) {
      return fail({ code: "invalid_input", hint: "`inspected_files` must be an array of repo-relative paths." });
    }
    const fileHashes = hashInspectedFiles(inspected.scope.repoDir, inputs.inspected_files);
    if ("refusal" in fileHashes) return fileHashes;
    for (const [key, value] of fileHashes.hashes) digestMap.set(key, value);
  }

  if (inputs.prompt !== undefined) {
    if (typeof inputs.prompt !== "string") {
      return fail({ code: "invalid_input", hint: "`prompt` must be a string." });
    }
    const normalizedPrompt = normalizeText(inputs.prompt).trim();
    digestMap.set("prompt:user", `sha256:${sha256Hex(Buffer.from(normalizedPrompt, "utf8"))}`);
  }

  if (inputs.tracker !== undefined) {
    const tracker = inputs.tracker;
    if (
      tracker === null ||
      typeof tracker !== "object" ||
      Array.isArray(tracker) ||
      typeof tracker.id !== "string" ||
      tracker.id.trim() === "" ||
      /[\0\r\n=]/.test(tracker.id) ||
      !("payload" in tracker)
    ) {
      return fail({
        code: "invalid_input",
        hint: "`tracker` must be `{ id: string, payload: unknown }` with a non-empty `id`.",
      });
    }
    const canonical = canonicalJson(tracker.payload);
    digestMap.set(`tracker:${tracker.id.trim()}`, `sha256:${sha256Hex(Buffer.from(canonical, "utf8"))}`);
  }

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

  const stored = parseStoredDigests(inputs.stored_digests);
  /** @type {string[]} */
  const changed_keys = [];
  /** @type {string[]} */
  const unchanged_keys = [];
  for (const key of sortedKeys) {
    if (stored.get(key) === digests[key]) unchanged_keys.push(key);
    else changed_keys.push(key);
  }

  return {
    ok: true,
    digests,
    entries,
    changed_keys,
    unchanged_keys,
    merge_base: inspected.scope.mergeBase,
    scope_key: inspected.scope.scopeKey,
    scope_banner: inspected.scope.scopeBanner,
    head_sha: inspected.scope.headCommit,
    mode: inspected.scope.mode,
  };
}
