// @ts-check
// What a run on another Target instance records (ADR-0093): the port, and what the engineer said is
// running there. Owns its Execution record fields and the one sentence that tells a reader which
// build was tested. Pure: no I/O.
import { isMap } from "../dialect.mjs";
import { isPort } from "../port-range.mjs";
import { byCodeUnit } from "./graph.mjs";

/**
 * The state of one checkout the engineer named with `--source`. `branch` is null when it is detached.
 * @typedef {{ slug: string, commit: string, branch: string | null, uncommitted: boolean }} TestedCheckout
 */

/**
 * The instance a run used, set only when it is not at the Targets' normal origins. `run_name` is a
 * label the engineer gave because the branch isn't known, so it never comes with `checkouts`.
 * @typedef {{ port: number, checkouts: TestedCheckout[], run_name: string | null }} ExecutionInstance
 */

/**
 * The longest `--run-name`.
 * @type {number}
 */
export const RUN_NAME_MAX = 80;

/**
 * The Execution record fields this module reads and writes.
 * @type {readonly string[]}
 */
export const INSTANCE_FRONTMATTER_KEYS = Object.freeze(["target_port", "source_commits", "source_branches", "source_uncommitted", "run_name"]);

const CONTROL_CHARS = /[\u0000-\u001f\u007f\u0085\u2028\u2029]/;
const CHECKOUT_SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/;
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * @param {unknown} value
 * @returns {value is string}
 */
const isOneLine = (value) => typeof value === "string" && value.trim() === value && value !== "" && !CONTROL_CHARS.test(value);

/**
 * Why `name` can't label a run, or null when it can.
 * @param {unknown} name
 * @returns {string | null}
 */
export function runNameProblem(name) {
  if (!isOneLine(name)) return "The name of a run must be one line of text.";
  return [...name].length > RUN_NAME_MAX ? `The name of a run can have at most ${RUN_NAME_MAX} characters.` : null;
}

/**
 * The Execution record fields of an instance, in order.
 * @param {ExecutionInstance | null | undefined} instance
 * @returns {Record<string, number | string | string[]>}
 */
export function instanceFrontmatter(instance) {
  if (!instance) return {};
  const checkouts = [...instance.checkouts].sort((a, b) => byCodeUnit(a.slug, b.slug));
  const branches = checkouts.flatMap(({ slug, branch }) => (branch === null ? [] : [`${slug}=${branch}`]));
  const uncommitted = checkouts.filter((c) => c.uncommitted).map((c) => c.slug);
  return {
    target_port: instance.port,
    ...(checkouts.length > 0 && { source_commits: checkouts.map((c) => `${c.slug}=${c.commit}`) }),
    ...(branches.length > 0 && { source_branches: branches }),
    ...(uncommitted.length > 0 && { source_uncommitted: uncommitted }),
    ...(instance.run_name !== null && { run_name: instance.run_name }),
  };
}

/**
 * Reads the `<slug>=<value>` entries of one field, each slug once.
 * @param {unknown} raw
 * @param {(value: string) => boolean} valid
 * @returns {Map<string, string> | null} null when the field is malformed
 */
function keyed(raw, valid) {
  /** @type {Map<string, string>} */
  const out = new Map();
  if (raw === undefined) return out;
  if (!Array.isArray(raw)) return null;
  for (const entry of raw) {
    const at = typeof entry === "string" ? entry.indexOf("=") : -1;
    if (at < 0) return null;
    const [slug, value] = [entry.slice(0, at), entry.slice(at + 1)];
    if (!CHECKOUT_SLUG.test(slug) || out.has(slug) || !valid(value)) return null;
    out.set(slug, value);
  }
  return out;
}

/**
 * Reads the instance from Execution record fields; null when the record has none of them.
 * @param {Record<string, unknown>} data
 * @returns {{ ok: true, instance: ExecutionInstance | null } | { ok: false, field: string, hint: string }}
 */
export function readInstanceFrontmatter(data) {
  const present = INSTANCE_FRONTMATTER_KEYS.filter((key) => Object.hasOwn(data, key));
  if (present.length === 0) return { ok: true, instance: null };
  /** @param {string} field @param {string} hint */
  const bad = (field, hint) => ({ ok: /** @type {const} */ (false), field, hint });
  const { target_port: port, run_name: runName } = data;
  if (!isPort(port)) return bad("target_port", "`target_port` must be a port number from 1 to 65535, and the other fields of a Target instance need it.");
  if (data.local_override !== true) return bad("target_port", "`target_port` needs `local_override: true`.");
  const commits = keyed(data.source_commits, (value) => COMMIT.test(value));
  if (commits === null) return bad("source_commits", "`source_commits` must list `<slug>=<full commit SHA>` entries.");
  const branches = keyed(data.source_branches, isOneLine);
  if (branches === null || [...branches.keys()].some((slug) => !commits.has(slug))) {
    return bad("source_branches", "`source_branches` must list `<slug>=<branch>` entries for checkouts in `source_commits`.");
  }
  const uncommitted = data.source_uncommitted ?? [];
  if (!Array.isArray(uncommitted) || !uncommitted.every((slug) => commits.has(slug))) {
    return bad("source_uncommitted", "`source_uncommitted` must list slugs of checkouts in `source_commits`.");
  }
  if (runName !== undefined) {
    const problem = runNameProblem(runName);
    if (problem !== null) return bad("run_name", problem);
    if (commits.size > 0) return bad("run_name", "`run_name` is only for a run whose branch isn't known, so it can't come with `source_commits`.");
  }
  return {
    ok: true,
    instance: {
      port,
      checkouts: [...commits].map(([slug, commit]) => ({ slug, commit, branch: branches.get(slug) ?? null, uncommitted: uncommitted.includes(slug) })),
      run_name: typeof runName === "string" ? runName : null,
    },
  };
}

/**
 * Reads the instance `execute plan` wrote to `run.json`; null for a run at the normal origins.
 * @param {unknown} manifest
 * @returns {ExecutionInstance | null}
 */
export function runInstance(manifest) {
  const raw = isMap(manifest) ? manifest.instance : undefined;
  if (raw === undefined || raw === null) return null;
  if (!isMap(raw) || !Array.isArray(raw.checkouts)) throw new Error("`run.json` has an invalid `instance`; run `execute plan` again.");
  const read = readInstanceFrontmatter({ ...instanceFrontmatter(/** @type {ExecutionInstance} */ (/** @type {unknown} */ (raw))), local_override: true });
  if (!read.ok) throw new Error(`\`run.json\` has an invalid \`instance\`: ${read.hint} Run \`execute plan\` again.`);
  return read.instance;
}

/**
 * Applies `scrub` to the text an engineer's checkout or name brought in. A replacement can be longer
 * than what it replaces, so a name is cut back to its limit.
 * @param {ExecutionInstance} instance
 * @param {(text: string) => string} scrub
 * @returns {ExecutionInstance}
 */
export function scrubInstance(instance, scrub) {
  return {
    ...instance,
    checkouts: instance.checkouts.map((c) => ({ ...c, branch: c.branch === null ? null : scrub(c.branch) })),
    run_name: instance.run_name === null ? null : [...scrub(instance.run_name)].slice(0, RUN_NAME_MAX).join("").trim() || null,
  };
}

/**
 * What a run on another instance tested, for every reader of its results; null at the normal
 * origins. It names neither the port nor the host, which mean nothing on another machine.
 * @param {ExecutionInstance | null | undefined} instance
 * @param {string | null | undefined} taskId
 * @returns {string | null}
 */
export function testedBuild(instance, taskId) {
  if (!instance) return null;
  if (instance.checkouts.length > 0) {
    const builds = instance.checkouts.map(({ slug, commit, branch, uncommitted }) =>
      `${slug} ${branch === null ? "" : `branch ${branch}, `}commit ${commit}${uncommitted ? ", with uncommitted changes" : ""}`);
    return `Tested on a non-default local instance, from the engineer's checkout: ${builds.join("; ")}`;
  }
  const unknown = "branch and commit not recorded";
  if (instance.run_name !== null) return `Tested on a non-default local instance, named "${instance.run_name}" by the engineer; ${unknown}`;
  return `Tested on a non-default local instance; ${unknown}${taskId ? ` (task ${taskId})` : ""}`;
}
