// @ts-check
// The mocks of one manual Execution: which responses its Tester replaced, and whether the Test Case or
// the team's Conventions named each endpoint (ADR-0096). It is worked out once, when the result is,
// from the texts the Run pinned. Release proof reads what the record says. Pure: no I/O.

/** @import { ConventionsSection } from "../conventions-parse.mjs" */
/** @import { ExecutionLogEntry } from "../execution-guard.mjs" */
/** @import { ExecutionMock } from "./execution-schema.mjs" */

/** What a mock answers with when its Tester gave only a body. */
const DEFAULT_STATUS = 200;

/**
 * A path in a text, alone or in a whole address, up to the first character that can't be read as part
 * of it. It starts after a space, a quote, a bracket or the like, so `and/or` holds none, and neither
 * does `{host}/api/loans`, whose start nobody knows.
 */
const PATH = /(?<=^|[\s`"'=|,;\p{Ps}\p{Pi}\p{Pf}])(\**)([a-z][a-z0-9+.-]*:\/\/[^\s/`"'<>|?#]+)?(\/(?!\/)[^\s`"'|<>,;()[\]{}*\\?#…\p{Pi}\p{Pf}]*)/giu;

/** What follows a path that goes on with a changing part: `/api/loans/{id}`, `/api/loans/*`. */
const GOES_ON = /^[{<*[\\(…]/;

/** @param {string} path */
const withoutEndSlash = (path) => path.replace(/\/+$/, "");

/** @param {string} address @returns {string | null} */
function originOf(address) {
  try {
    return new URL(address).origin;
  } catch {
    return null;
  }
}

/**
 * The paths a text names: `whole` ones, and what stands before the first changing part of the others.
 * A path given with an address counts for that origin only. One that a mask cut short counts for nothing.
 * @param {string} text
 * @returns {{ whole: Set<string>, begun: Set<string> }}
 */
function pathsIn(text) {
  /** @type {Set<string>} */
  const whole = new Set();
  /** @type {Set<string>} */
  const begun = new Set();
  for (const match of text.matchAll(PATH)) {
    const [all, stars, address, found] = match;
    const rest = text.slice(match.index + all.length);
    const origin = address === undefined ? "" : originOf(address);
    if (origin === null || rest.startsWith("<redacted")) continue;
    const parameter = found.search(/\/:[A-Za-z_]/);
    const path = parameter < 0 ? found : found.slice(0, parameter);
    // `**/api/loans**` is a path in bold, and `/api/loans/**` is one that goes on.
    const bold = stars !== "" && rest.startsWith(stars) && !path.endsWith("/") && !/^[\w/{*]/.test(rest.slice(stars.length));
    const goesOn = parameter >= 0 || /\.{2,}$/.test(path) || (GOES_ON.test(rest) && !bold);
    const named = withoutEndSlash(goesOn ? path.replace(/\.{2,}$/, "") : path.replace(/[.:!]+$/, ""));
    if (named !== "") (goesOn ? begun : whole).add(origin + named);
  }
  return { whole, begun };
}

/**
 * Whether a text names the endpoint of a mock: the pattern's path, up to its first wildcard, stands in
 * it as a whole path, so `/api/loan` is not named by `/api/loans`. A pattern with a wildcard is also
 * named by a path that has a changing part at the same place. Anything in doubt is not named.
 * @param {string} pattern the whole address, as the guard logged it
 * @param {ReturnType<typeof pathsIn>} paths
 * @returns {boolean}
 */
function isNamed(pattern, { whole, begun }) {
  const [, origin, path] = /^([a-z][a-z0-9+.-]*:\/\/[^/?#]+)([^?#]*)/i.exec(pattern) ?? ["", "", ""];
  const at = path.search(/[*{\\]/);
  const start = withoutEndSlash(at < 0 ? path : path.slice(0, at));
  if (start === "" || path[at] === "\\") return false;
  return [start, origin + start].some((named) => whole.has(named) || (at >= 0 && begun.has(named)));
}

/**
 * The mocks an Execution set, in the order they were first set, each one once. One that was cleared
 * again or never used is among them; one that was refused or failed is not. The log can't tell which
 * row of a "Repeat for" Case a mock was for.
 * @param {readonly ExecutionLogEntry[]} log
 * @param {{ case_text: string, conventions: readonly ConventionsSection[] }} pinned what the Run
 *   pinned, with secrets masked, as the pattern in the log is
 * @returns {ExecutionMock[]}
 */
export function mockedRoutes(log, { case_text, conventions }) {
  /** @type {Map<string, { pattern: string, status: number }>} */
  const mocks = new Map();
  for (const { cmd, status: outcome, route } of log) {
    if (cmd !== "route" || outcome !== "ok" || !route?.pattern || route.unroute) continue;
    const { pattern, status = DEFAULT_STATUS } = route;
    const key = `${status} ${pattern}`;
    if (!mocks.has(key)) mocks.set(key, { pattern, status });
  }
  if (mocks.size === 0) return [];
  const paths = pathsIn([case_text, ...conventions.flatMap(({ heading, text }) => [heading, text])].join("\n"));
  return [...mocks.values()].map((mock) => ({ ...mock, named: isNamed(mock.pattern, paths) }));
}

/**
 * The endpoints of a result's mocks that nothing named, which keep a pass from being release proof.
 * @param {readonly ExecutionMock[] | undefined} routes
 * @returns {string[]}
 */
export const unnamedMocks = (routes) => [...new Set((routes ?? []).filter(({ named }) => !named).map(({ pattern }) => pattern))];

/**
 * The mocks of a result in words, for `/qa-next` and Bug drafts, or `null` when it has none.
 * @param {readonly ExecutionMock[] | undefined} routes
 * @returns {string | null}
 */
export const mocksInWords = (routes) => (routes?.length
  ? `mocked responses: ${routes.map(({ pattern, status, named }) => `\`${pattern}\` answered ${status} (${named ? "named" : "not named"} in the Test Case or the Conventions)`).join("; ")}`
  : null);
