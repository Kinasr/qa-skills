// @ts-check
// What `codegen` and `codefix` share beyond the edit itself: running the tests behind Automation keys
// as proof, and what an agent-assisted stack (ADR-0089) does and doesn't let the tool check.
import { join } from "node:path";
import { rowResults, selectionAt } from "../test-runner.mjs";
import { aloneInCheckout, isBuildInProgressError } from "../runners/build-lock.mjs";
import { displaySelector } from "../runners/index.mjs";

/** @import { KnownSecretInput } from "../credentials.mjs" */
/** @import { FoundKey } from "../key-search.mjs" */
/** @import { TestRunner } from "../runners/descriptors.mjs" */
/** @import { AutomationSelection } from "../test-runner.mjs" */

/**
 * One Automation's proof: whether every one of its `repeats` runs passed. `rows_not_reported` marks a
 * test of a "Repeat for" table that named no row, so nothing shows that it still covers each one.
 * @typedef {{
 *   key: string,
 *   selector: string,
 *   passed: boolean,
 *   repeats: number,
 *   diagnostics: string[],
 *   rows_not_reported?: true,
 * }} KeyProof
 */

/**
 * Shallow options passed to `proveSelection` at the dependency seam (within type-depth budget).
 * @typedef {{
 *   selection: AutomationSelection,
 *   runner: TestRunner,
 *   root: string,
 *   repo: string,
 *   dir: string,
 *   origin: string,
 *   env: Record<string, string | undefined>,
 *   retries: number,
 *   repeats?: number,
 *   knownSecrets?: readonly KnownSecretInput[],
 *   context?: unknown,
 *   namesRows?: boolean,
 * }} ShallowProofOptions
 */

/**
 * What `proveKeys` needs from a mode's dependencies.
 * @typedef {{
 *   fs: {
 *     mkdir: (path: string, options: { recursive: boolean }) => string | undefined,
 *     rm: (path: string, options?: { force?: boolean, recursive?: boolean }) => void,
 *   },
 *   tmpdir: () => string,
 *   newRunId: () => string,
 *   proveSelection: (options: ShallowProofOptions, repeats: number) => { passed: boolean, diagnostics: string[], result?: "passed" | "failed" | "flaky" | "blocked", runs?: import("../test-runner.mjs").RunnerResult[] },
 *   platformContext?: Record<string, unknown>,
 * }} KeyProofDeps
 */

/**
 * One line per "Repeat for" row that a run of a test names rows leaves out or does not pass.
 * @param {readonly import("../test-runner.mjs").RunnerResult[]} runs
 * @param {readonly string[]} names
 * @returns {string[]}
 */
const rowsNotPassed = (runs, names) => [...new Set(runs.flatMap((run) => (rowResults(run, names).rows ?? [])
  .filter((row) => row.status !== "passed")
  .map((row) => `Row "${row.name}" was not passed by the test run: the test keeps every row of its table.`)))];

/**
 * Runs each selected test, one at a time, in a temporary folder that is removed afterwards. A test
 * of a "Repeat for" table that names its rows passes only when it passes every one of them. While another
 * Gradle or Maven test run works in the checkout none is started, and each proof says so.
 * @param {KeyProofDeps} deps
 * @param {{
 *   selections: readonly AutomationSelection[],
 *   runner: TestRunner,
 *   root: string,
 *   repo: string,
 *   origin: string,
 *   env: Record<string, string | undefined>,
 *   repeats: number,
 *   knownSecrets: readonly KnownSecretInput[],
 *   scrub: (text: unknown) => string,
 *   rowNames?: ReadonlyMap<string, readonly string[]>,
 * }} input
 * @returns {KeyProof[]}
 */
export function proveKeys(deps, { selections, runner, root, repo, origin, env, repeats, knownSecrets, scrub, rowNames }) {
  const proofRoot = join(deps.tmpdir(), "qa-skills", "key-proof", deps.newRunId());
  deps.fs.mkdir(proofRoot, { recursive: true });
  const context = deps.platformContext ? { env, ...deps.platformContext } : undefined;
  try {
    return aloneInCheckout({ tool: runner.tool, repoTop: repo }, () => selections.map((selection, i) => {
      const dir = join(proofRoot, String(i + 1));
      deps.fs.mkdir(dir, { recursive: true });
      const names = rowNames?.get(selection.id) ?? [];
      const proof = deps.proveSelection(
        { selection, runner, root, repo, dir, origin, env, retries: 0, knownSecrets, ...(context && { context }), ...(names.length > 0 && { namesRows: true }) },
        repeats,
      );
      const short = names.length > 0 ? rowsNotPassed(proof.runs ?? [], names) : [];
      // A run that reported no test says nothing about rows.
      const unnamed = names.length > 0 && (proof.runs ?? [])
        .some((run) => !run.reason && Object.keys(run.instances).length > 0 && rowResults(run, names).rows === null);
      return {
        key: selection.id,
        selector: displaySelector(selection),
        passed: proof.passed && short.length === 0,
        repeats,
        diagnostics: [...short, ...proof.diagnostics].map((d) => scrub(d)),
        ...(unnamed && { rows_not_reported: /** @type {const} */ (true) }),
      };
    }));
  } catch (err) {
    if (!isBuildInProgressError(err)) throw err;
    return selections.map((selection) => ({ key: selection.id, selector: displaySelector(selection), passed: false, repeats, diagnostics: [scrub(err.message)] }));
  } finally {
    deps.fs.rm(proofRoot, { recursive: true, force: true });
  }
}

/**
 * One sentence per test that didn't pass, with the first thing its run said.
 * @param {readonly KeyProof[]} failed
 * @returns {string}
 */
export const failedProofText = (failed) =>
  failed.map(({ key, diagnostics }) => `\`${key}\` did not pass${diagnostics.length ? `: ${diagnostics[0].replace(/\.$/, "")}` : ""}.`).join(" ");

/**
 * The selection of each key's test by its first place in the test files, and the keys in none.
 * @param {readonly string[]} keys
 * @param {readonly FoundKey[]} found
 * @param {string} stackRoot
 * @returns {{ selections: AutomationSelection[], missing: string[] }}
 */
export function selectFoundKeys(keys, found, stackRoot) {
  /** @type {AutomationSelection[]} */
  const selections = [];
  /** @type {string[]} */
  const missing = [];
  for (const key of keys) {
    const place = found.find((f) => f.key === key);
    if (place) selections.push(selectionAt(key, stackRoot, place));
    else missing.push(key);
  }
  return { selections, missing };
}

/**
 * What a brief says about running one test by hand: the command, its folder, and the variables that
 * carry the target.
 * @param {TestRunner} runner
 * @param {string} origin
 * @returns {{ command: readonly string[] | null | undefined, dir: string, env: Record<string, string> }}
 */
export const testCommand = (runner, origin) => ({
  command: runner.command,
  dir: runner.dir,
  env: Object.fromEntries(runner.target_env.map((name) => [name, origin])),
});

/**
 * What a result on an agent-assisted stack says about itself, so a report can pass on what the tool
 * did not check.
 * @param {{ language: string, framework: string }} stack
 * @returns {{ agent_assisted: true, not_checked: string }}
 */
export const agentAssistedFacts = ({ language, framework }) => ({
  agent_assisted: true,
  not_checked: `No adapter reads the \`${language}\` and \`${framework}\` stack, so the tool can't tell whether an edit weakened an assertion, skipped or disabled a test, or changed a test's name or structure. It runs only the tests whose keys it is given, not the others in an edited file. Review the diff for these.`,
});
