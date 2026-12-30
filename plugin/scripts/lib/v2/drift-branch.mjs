// @ts-check
// Which refs `drift` compares with, and which `.qa/` branch belongs to an application branch
// (ADR-0087). Reads branches only and never switches one. Remote-tracking branches count before
// local ones, so every lookup works on a detached CI checkout that has no local branch.
import { byCodeUnit } from "./graph.mjs";
import { resolveDefaultBase } from "./source-repo.mjs";

/** @import { Project } from "./schema-guard.mjs" */

/**
 * @typedef {(dir: string, args: readonly string[]) => { status: number | null, stdout: string, stderr: string }} RunGit
 */

/**
 * One branch of a repository. `name` has no remote prefix; `ref` is what git resolves; `time` is
 * the commit's date in seconds.
 * @typedef {{ name: string, ref: string, commit: string, time: number }} Branch
 */

/**
 * Why a base ref was chosen.
 * @typedef {"base_option" | "source_base_option" | "qa_default_branch_pattern" | "qa_default_branch" | "source_default_branch" | "remote_default" | "qa_base"} ChosenBy
 */

/**
 * The ref a repository is compared with. `name` is the branch without its remote prefix, or the ref
 * as given.
 * @typedef {{ name: string, ref: string, commit: string, chosen_by: ChosenBy, reason: string }} BaseChoice
 */

/**
 * @typedef {{ code: "base_ref_unavailable" | "base_ref_required", ref?: string, hint: string }} BaseRefusal
 */

/**
 * The `.qa/` branch that goes with an application branch. `chosen_by` is `ticket_key` for a
 * companion branch, or `default_branch`; `also` names the other branches carrying the same key.
 * @typedef {{
 *   name: string,
 *   commit: string,
 *   chosen_by: "ticket_key" | "default_branch",
 *   ticket_key: string | null,
 *   also: string[],
 *   message: string,
 * }} QaBranchChoice
 */

const FETCH_HINT = "Fetch it (`git fetch origin <branch>`, or `fetch-depth: 0` in GitHub Actions).";

// Jira-style: `ABC-123`. Uppercase only, so `node-18` or `fix-2` in a branch name is no ticket.
const TICKET_PATTERN = "[A-Z][A-Z0-9]+-[0-9]+";

/**
 * Every branch git knows in `repoTop`, one per name, sorted by name.
 * @param {RunGit} runGit
 * @param {string} repoTop
 * @returns {Branch[]}
 */
export function listBranches(runGit, repoTop) {
  const listed = runGit(repoTop, ["for-each-ref", "--format=%(refname)%09%(objectname)%09%(committerdate:unix)%09%(symref)", "refs/heads", "refs/remotes/origin"]);
  if (listed.status !== 0) return [];
  /** @type {Map<string, Branch>} */
  const byName = new Map();
  for (const line of listed.stdout.split("\n")) {
    const [ref, commit, time, symref] = line.split("\t");
    if (!ref || symref) continue;
    // `refs/heads` sorts before `refs/remotes`, so the remote-tracking copy of a name wins.
    const name = ref.replace(/^refs\/(?:heads|remotes\/origin)\//, "");
    byName.set(name, { name, ref, commit, time: Number(time) });
  }
  return [...byName.values()].sort((a, b) => byCodeUnit(a.name, b.name));
}

/**
 * @param {string} name
 * @returns {{ numbers: string[], preRelease: string | null }}
 */
function versionIn(name) {
  const pre = /(?<=[0-9])[-._]?((?:alpha|beta|rc|preview|pre|snapshot|dev)(?![a-z])[-._0-9]*)/i.exec(name);
  const core = pre ? name.slice(0, pre.index) : name;
  return { numbers: core.match(/[0-9]+/g) ?? [], preRelease: pre ? pre[1].toLowerCase() : null };
}

/**
 * Numeric order of two digit runs of any length.
 * @param {string} a
 * @param {string} b
 */
function byNumber(a, b) {
  const [x, y] = [a.replace(/^0+(?=.)/, ""), b.replace(/^0+(?=.)/, "")];
  return x.length - y.length || byCodeUnit(x, y);
}

/**
 * Orders two branch names by the version in them, lowest first: `release/1.9` before
 * `release/1.10`, and a pre-release (`1.10-rc.1`) before its release.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function compareVersions(a, b) {
  const [x, y] = [versionIn(a), versionIn(b)];
  for (let i = 0; i < Math.max(x.numbers.length, y.numbers.length); i++) {
    const order = byNumber(x.numbers[i] ?? "0", y.numbers[i] ?? "0");
    if (order) return order;
  }
  if (x.preRelease === null || y.preRelease === null) return Number(x.preRelease === null) - Number(y.preRelease === null);
  const label = (/** @type {string} */ s) => s.replace(/[^a-z]/g, "");
  const digits = (/** @type {string} */ s) => s.match(/[0-9]+/g)?.[0] ?? "0";
  return byCodeUnit(label(x.preRelease), label(y.preRelease)) || byNumber(digits(x.preRelease), digits(y.preRelease));
}

/**
 * The default branch of `repoTop`: `branch` when one is declared, which must then exist, or the
 * lookup source repositories already use.
 * @param {string} repoTop
 * @param {string | null} branch
 * @param {{ setting: string, option: string }} words where `branch` is declared, and the option that overrides it.
 * @returns {{ ok: true, name: string, ref: string, commit: string } | { ok: false, refusal: BaseRefusal }}
 */
export function resolveDeclaredBranch(repoTop, branch, { setting, option }) {
  const found = resolveDefaultBase(repoTop, branch);
  if (!found.ok) {
    return { ok: false, refusal: { code: "base_ref_required", hint: `The default branch cannot be found: git has no \`origin/HEAD\`, \`main\` or \`master\` here. Set ${setting}, or pass ${option}.` } };
  }
  const name = found.ref.replace(/^refs\/(?:heads|remotes\/origin)\//, "");
  if (branch !== null && name !== branch) {
    return { ok: false, refusal: { code: "base_ref_unavailable", ref: branch, hint: `${setting} names \`${branch}\`, which git does not have here. ${FETCH_HINT}` } };
  }
  return { ok: true, name, ref: found.ref, commit: found.commit };
}

/**
 * The `.qa/` default branch: the highest version matching `qa_default_branch_pattern`, then
 * `qa_default_branch`, then the remote's own default.
 * @param {RunGit} runGit
 * @param {string} repoTop
 * @param {Pick<Project, "qaDefaultBranch" | "qaDefaultBranchPattern">} project
 * @returns {{ ok: true, base: BaseChoice } | { ok: false, refusal: BaseRefusal }}
 */
export function selectQaDefaultBranch(runGit, repoTop, project) {
  const pattern = project.qaDefaultBranchPattern ?? null;
  const fixed = project.qaDefaultBranch ?? null;
  let noMatch = "";
  if (pattern !== null) {
    const whole = new RegExp(`^(?:${pattern})$`);
    const matches = listBranches(runGit, repoTop)
      .filter((b) => whole.test(b.name))
      .sort((a, b) => compareVersions(b.name, a.name) || b.time - a.time || byCodeUnit(a.name, b.name));
    if (matches.length > 0) {
      const [{ name, ref, commit }] = matches;
      const reason = matches.length === 1
        ? "the only branch matching `qa_default_branch_pattern`"
        : `the highest version of ${matches.length} branches matching \`qa_default_branch_pattern\``;
      return { ok: true, base: { name, ref, commit, chosen_by: "qa_default_branch_pattern", reason } };
    }
    noMatch = "; no branch matches `qa_default_branch_pattern`";
  }
  const found = resolveDeclaredBranch(repoTop, fixed, { setting: "`qa_default_branch` in `.qa/project.md`", option: "`--base <ref>`" });
  if (!found.ok) return found;
  const { name, ref, commit } = found;
  return {
    ok: true,
    base: fixed !== null
      ? { name, ref, commit, chosen_by: "qa_default_branch", reason: `\`qa_default_branch\` in \`.qa/project.md\`${noMatch}` }
      : { name, ref, commit, chosen_by: "remote_default", reason: `the repository's default branch${noMatch}` },
  };
}

/**
 * The ticket keys in a branch name, in order. A key is whole: no letter or digit may touch either
 * end, so `ABC-123` never yields `ABC-12`.
 * @param {string} name
 * @param {string | null} [pattern]
 * @returns {string[]}
 */
export function ticketKeysIn(name, pattern = null) {
  const key = new RegExp(`(?<![A-Za-z0-9])(?:${pattern ?? TICKET_PATTERN})(?![A-Za-z0-9])`, "g");
  return [...name.matchAll(key)].map((m) => m[0]).filter(Boolean);
}

/**
 * The `.qa/` branch for `sourceBranch`: the one carrying its ticket key (the latest commit when
 * several do), or the default branch.
 * @param {RunGit} runGit
 * @param {string} repoTop
 * @param {Pick<Project, "qaDefaultBranch" | "qaDefaultBranchPattern" | "ticketKeyPattern">} project
 * @param {string} sourceBranch
 * @returns {{ ok: true, choice: QaBranchChoice } | { ok: false, refusal: BaseRefusal }}
 */
export function selectQaBranch(runGit, repoTop, project, sourceBranch) {
  const pattern = project.ticketKeyPattern ?? null;
  const key = ticketKeysIn(sourceBranch, pattern)[0] ?? null;
  if (key !== null) {
    const [first, ...rest] = listBranches(runGit, repoTop)
      .filter((b) => ticketKeysIn(b.name, pattern).includes(key))
      .sort((a, b) => b.time - a.time || byCodeUnit(a.name, b.name));
    if (first) {
      const also = rest.map((b) => b.name);
      const others = also.length ? `, the latest of ${also.length + 1}; also found: ${also.map((n) => `\`${n}\``).join(", ")}` : "";
      return { ok: true, choice: { name: first.name, commit: first.commit, chosen_by: "ticket_key", ticket_key: key, also, message: `\`.qa/\` branch \`${first.name}\` carries ${key}${others}` } };
    }
  }
  const fallback = selectQaDefaultBranch(runGit, repoTop, project);
  if (!fallback.ok) return fallback;
  const { name, commit } = fallback.base;
  const message = key !== null
    ? `No \`.qa/\` branch for ${key}; checked against \`${name}\``
    : `No ticket key in branch name \`${sourceBranch}\`; checked against \`${name}\``;
  return { ok: true, choice: { name, commit, chosen_by: "default_branch", ticket_key: key, also: [], message } };
}
