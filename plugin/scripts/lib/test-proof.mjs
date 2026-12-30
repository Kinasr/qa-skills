// @ts-check
// Proof differs from execute aggregation: every instance, in every repetition, must pass once.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { loadKnownSecrets } from './header-credential.mjs';
import { runSelection } from './runners/index.mjs';
import { automationResult } from './test-runner.mjs';
/** @import { KnownSecretInput } from './credentials.mjs' */
/** @import { RunnerOptions } from './runners/index.mjs' */
// `result` is the last repetition's Automation result, for a caller that also links a failing test.
// `runs` holds each repetition's parsed report when `options.namesRows` asks for the row names.
/** @param {RunnerOptions & { knownSecrets?: readonly KnownSecretInput[] }} options @param {number} repeats @returns {{ passed: boolean, diagnostics: string[], result?: import('./test-runner.mjs').AutomationResult['result'], runs?: import('./test-runner.mjs').RunnerResult[] }} */
export function proveSelection(options, repeats) {
  const knownSecrets = options.knownSecrets ?? (options.root ? loadKnownSecrets(options.root, undefined, { verifyIgnored: true }).entries : []);
  const playwright = options.runner.tool === 'playwright';
  /** @type {string[]} */
  const diagnostics = [];
  /** @type {import('./test-runner.mjs').AutomationResult['result'] | undefined} */
  let result;
  /** @type {import('./test-runner.mjs').RunnerResult[]} */
  const runs = [];
  /** @param {boolean} passed */
  const verdict = passed => ({ passed, diagnostics, result, ...(options.namesRows && { runs }) });
  for (let n = 0; n < (playwright ? 1 : repeats); n++) {
    const dir = join(options.dir, String(n + 1));
    mkdirSync(dir, { recursive: true });
    const { parsed, selector } = runSelection({ ...options, dir, retries: 0, ...(playwright && repeats > 1 ? { repeats } : {}) });
    runs.push(parsed);
    const outcome = automationResult(options.selection, parsed, selector, false, knownSecrets);
    diagnostics.push(...outcome.diagnostics);
    result = outcome.result;
    const entries = Object.entries(parsed.instances);
    if (parsed.reason || !entries.length || entries.some(([, list]) => list.length !== 1 || list[0].result !== 'passed')) return verdict(false);
    if (playwright && repeats > 1) {
      const counts = new Map();
      for (const [id] of entries) {
        const base = id.replace(/:\d+$/, '');
        counts.set(base, (counts.get(base) ?? 0) + 1);
      }
      if ([...counts.values()].some(count => count !== repeats)) return verdict(false);
    }
  }
  return verdict(true);
}
