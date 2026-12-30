// @ts-check
// Pure runner capability descriptors: built-in tool ids, default task configuration, and protected
// build/wrapper files. Zero imports and zero I/O so parsing modules never pull runtime adapters.

/**
 * Built-in test runner tool identifier.
 * @typedef {"playwright" | "gradle" | "maven" | "command"} RunnerTool
 */

/**
 * Protected build and wrapper paths owned by a built-in test runner.
 * @typedef {{ readonly names: readonly string[], readonly basenames: readonly RegExp[] }} RunnerProtectedFiles
 */

/**
 * Capability descriptor for a built-in test runner.
 * @typedef {{ readonly tool: RunnerTool, readonly defaultTask?: string, readonly protectedFiles: RunnerProtectedFiles }} RunnerDescriptor
 */

/**
 * Built-in runner parameters. Launcher defaults depend on wrappers on disk and are resolved by
 * the runner, not the text parser. Optional arrays remain absent when not declared. `command` belongs
 * to the `command` tool, which takes no `launcher`, `task` or `args`. `timeout_minutes` belongs to every tool.
 * @typedef {{ tool: RunnerTool, dir: string, launcher?: string[], task?: string, args?: string[], command?: string[], target_env: string[], timeout_minutes?: number }} TestRunner
 */

/**
 * The most characters one Automation diagnostic keeps, after redaction.
 * @type {number}
 */
export const AUTOMATION_DIAGNOSTIC_CAP = 600;

/**
 * The most diagnostics one Automation entry keeps.
 * @type {number}
 */
export const AUTOMATION_DIAGNOSTICS_MAX = 5;

/**
 * The Gradle task run when `test_runner.task` is absent.
 * @type {string}
 */
export const GRADLE_DEFAULT_TASK = "test";

/**
 * Where a project's own test command takes the Automation key.
 * @type {string}
 */
export const KEY_PLACEHOLDER = "{key}";

/**
 * How long one test process may run when `test_runner.timeout_minutes` is absent, in minutes.
 * @type {number}
 */
export const DEFAULT_TIMEOUT_MINUTES = 10;

/**
 * The most `test_runner.timeout_minutes` may be: a day. It has to stay under 24 days, because a Node
 * timer set to more ends at once.
 * @type {number}
 */
export const MAX_TIMEOUT_MINUTES = 1440;

/**
 * How long one `execute run` goes on starting Automations, in minutes. Some hosts cut a long command
 * off, so it answers instead and is called again. A test that is running is never stopped for it.
 * @type {number}
 */
export const RUN_BUDGET_MINUTES = 5;

/**
 * What is wrong with a `test_runner`'s `timeout_minutes`, or null. Left out or `null`, it has its default.
 * @param {{ readonly timeout_minutes?: unknown }} runner
 * @returns {string | null}
 */
export function timeoutProblem({ timeout_minutes: minutes }) {
  if (minutes === undefined || minutes === null) return null;
  return typeof minutes === "number" && Number.isInteger(minutes) && minutes >= 1 && minutes <= MAX_TIMEOUT_MINUTES
    ? null
    : `\`test_runner.timeout_minutes\` must be a whole number from 1 to ${MAX_TIMEOUT_MINUTES}.`;
}

/**
 * How long one process of `runner` may run, in milliseconds.
 * @param {{ readonly timeout_minutes?: number }} runner
 * @returns {number}
 */
export const runnerTimeout = (runner) => (runner.timeout_minutes ?? DEFAULT_TIMEOUT_MINUTES) * 60_000;

/** The settings of the other tools, which the `command` tool would otherwise ignore unnoticed. */
const LAUNCHER_SETTINGS = ["launcher", "task", "args"];

/**
 * What is wrong with a `test_runner` whose tool is `command`, or null when it can run. Any other
 * tool has no `command` to check.
 * @param {{ readonly tool?: unknown, readonly command?: unknown }} runner
 * @returns {string | null}
 */
export function commandProblem(runner) {
  if (runner.tool !== "command") return null;
  const example = `for example \`["mvn", "-q", "test", "-Dgroups=${KEY_PLACEHOLDER}"]\``;
  const { command } = runner;
  if (!Array.isArray(command) || !command.length || !command.every((part) => typeof part === "string" && part.trim() !== "")) {
    return `\`test_runner.command\` must list the program and its arguments, ${example}.`;
  }
  if (command[0].includes(KEY_PLACEHOLDER)) return `\`test_runner.command\` can't use \`${KEY_PLACEHOLDER}\` as the program to run, only in its arguments.`;
  if (!command.some((part) => part.includes(KEY_PLACEHOLDER))) {
    return `\`test_runner.command\` needs \`${KEY_PLACEHOLDER}\` in an argument, so that one test can be run, ${example}.`;
  }
  const extra = LAUNCHER_SETTINGS.filter((name) => Object.hasOwn(runner, name));
  return extra.length ? `\`test_runner\` with \`tool: command\` doesn't use \`${extra.join("\`, \`")}\`: put the whole command in \`command\`.` : null;
}

/**
 * What stops an agent-assisted stack's tests from running (ADR-0089), or null: only a `command` that
 * can run one test does, because no other tool can select a test no adapter reads.
 * @param {{ readonly tool?: unknown, readonly command?: unknown } | null} runner
 * @returns {string | null}
 */
export function agentAssistedRunnerProblem(runner) {
  if (runner?.tool !== "command") {
    const cause = runner ? `\`${String(runner.tool)}\` can't select one of its tests` : "its tests need a command of the project's own";
    return `No adapter reads this test stack, so ${cause}. Set \`test_runner\` to \`tool: command\` with \`/qa-init\`.`;
  }
  const problem = commandProblem(runner);
  return problem && `${problem} Correct it with \`/qa-init\`.`;
}

/**
 * Capability descriptors keyed by built-in runner tool.
 * @type {Readonly<Record<RunnerTool, RunnerDescriptor>>}
 */
export const RUNNER_DESCRIPTORS = Object.freeze({
  playwright: Object.freeze({
    tool: /** @type {const} */ ("playwright"),
    protectedFiles: Object.freeze({
      names: Object.freeze([]),
      basenames: Object.freeze([/^playwright\.config\.[^.]+$/]),
    }),
  }),
  gradle: Object.freeze({
    tool: /** @type {const} */ ("gradle"),
    defaultTask: GRADLE_DEFAULT_TASK,
    protectedFiles: Object.freeze({
      names: Object.freeze([
        "build.gradle",
        "build.gradle.kts",
        "settings.gradle",
        "settings.gradle.kts",
        "gradle.properties",
        "gradle.lockfile",
        "gradlew",
        "gradlew.bat",
      ]),
      basenames: Object.freeze([]),
    }),
  }),
  maven: Object.freeze({
    tool: /** @type {const} */ ("maven"),
    protectedFiles: Object.freeze({
      names: Object.freeze(["pom.xml", "mvnw", "mvnw.cmd", "mvnwdebug"]),
      basenames: Object.freeze([]),
    }),
  }),
  command: Object.freeze({
    tool: /** @type {const} */ ("command"),
    protectedFiles: Object.freeze({ names: Object.freeze([]), basenames: Object.freeze([]) }),
  }),
});

/**
 * Protected file groups across all built-in runners.
 * @type {readonly RunnerProtectedFiles[]}
 */
export const RUNNER_PROTECTED_FILES = Object.freeze(
  Object.values(RUNNER_DESCRIPTORS).map((d) => d.protectedFiles),
);

/**
 * Applies descriptor defaults (`dir`, and any tool `defaultTask`) to a raw `test_runner` map.
 * @param {Record<string, unknown>} raw
 * @returns {Record<string, unknown>}
 */
export function defaultRunnerConfig(raw) {
  const tool = raw.tool;
  const descriptor = typeof tool === "string" && Object.hasOwn(RUNNER_DESCRIPTORS, tool)
    ? RUNNER_DESCRIPTORS[/** @type {RunnerTool} */ (tool)]
    : undefined;
  return {
    ...raw,
    dir: raw.dir ?? ".",
    ...(descriptor?.defaultTask !== undefined ? { task: raw.task ?? descriptor.defaultTask } : {}),
  };
}
