// @ts-check
// How much a test runner may print, shared by every adapter. A test's result comes from its report,
// so its output only has to be bounded, never small. Also what a runner that was stopped results in.
/** @import { RunnerResult } from "../test-runner.mjs" */
/** @import { RunnerProcessResult } from "./process.mjs" */

/** @type {number} */
const MIB = 1024 * 1024;

/**
 * The most one runner process may print on stdout, and again on stderr, in MiB. Node stops a child
 * that prints more, and its own default is 1 MiB, which a noisy test passes easily.
 * @type {number}
 */
const RUNNER_OUTPUT_MIB = 256;

/**
 * `RUNNER_OUTPUT_MIB` in bytes: the `maxBuffer` of every runner process.
 * @type {number}
 */
export const RUNNER_MAX_BUFFER = RUNNER_OUTPUT_MIB * MIB;

/** How much of each stream becomes a diagnostic, in characters. The record shows far less of it. */
const DIAGNOSTIC_OUTPUT_MAX = MIB;

/**
 * The runner's own output as bounded diagnostics, before lib/test-runner.mjs redacts them. A longer
 * stream keeps its start, cut at a line end so that no value is cut in two.
 * @param {string | null | undefined} stdout
 * @param {string | null | undefined} stderr
 * @returns {string[]}
 */
export function runnerOutput(stdout, stderr) {
  return [stdout ?? "", stderr ?? ""].map((text) => {
    if (text.length <= DIAGNOSTIC_OUTPUT_MAX) return text.trim();
    const kept = text.slice(0, DIAGNOSTIC_OUTPUT_MAX);
    return kept.slice(0, kept.lastIndexOf("\n") + 1 || undefined).trim();
  }).filter(Boolean);
}

/**
 * Why a runner process gave no usable result: it ran past its time limit, printed too much, did not
 * start, or was stopped. `null` when it ended on its own.
 * @param {RunnerProcessResult} child
 * @returns {string | null}
 */
export function runnerStopped({ error, signal, timedOutAfter }) {
  if (timedOutAfter !== undefined) {
    const minutes = timedOutAfter / 60_000;
    return `The test runner was stopped after ${minutes} ${minutes === 1 ? "minute" : "minutes"}, the time limit for one test process. Find out why the test did not end, or raise \`test_runner.timeout_minutes\`.`;
  }
  if (error && "code" in error && error.code === "ENOBUFS") return `The test runner printed more than ${RUNNER_OUTPUT_MIB} MiB, so it was stopped. Print less in the tests, then run them again.`;
  if (error) return `The test runner did not run: ${error.message}`;
  return signal ? `The test runner was stopped by ${signal}.` : null;
}

/**
 * Makes `parsed` the result of a runner that was stopped: blocked, whatever it had reported, with
 * `why` as its first diagnostic. A blocked run is never tried again.
 * @param {RunnerResult} parsed
 * @param {string} why
 * @returns {void}
 */
export function blockStopped(parsed, why) {
  parsed.reason = "runner-error";
  // An instance would be named before `why`, and its attempts are no result.
  parsed.instances = {};
  parsed.diagnostics.unshift(why);
}
