// @ts-check
// The closed command set of `tester do` and each command's fixed grammar. Pure: words in, the argv `playwright-cli` is called with out, or a refusal code. Nothing
// the Tester types is ever a flag: free text goes after a `--`, which playwright-cli's argument parser
// reads as "everything after is positional" (checked against 0.1.22 and 0.1.27), and a `<ref>` starting with `-`
// is refused.
/** @import { ExecutionRoute } from "./execution-guard.mjs" */
import { isFixtureName } from "./keys.mjs";

/**
 * @typedef {"goto" | "go-back" | "reload" | "snapshot" | "screenshot" | "click" | "dblclick" | "fill" | "fill-password" | "check" | "uncheck" | "select" | "hover" | "press" | "tab-list" | "tab-select" | "dialog-accept" | "dialog-dismiss" | "upload" | "console" | "route" | "unroute" | "resize" | "mousewheel" | "drag" | "wait"} TesterAllowedCommand
 */

/**
 * @typedef {"goto" | "go-back" | "go-forward" | "reload" | "snapshot" | "click" | "dblclick" | "fill" | "check" | "uncheck" | "select" | "hover" | "press" | "mousewheel" | "resize" | "tab-list" | "tab-select" | "dialog-accept" | "dialog-dismiss" | "console" | "close"} ScoutInteractiveAllowedCommand
 */

/**
 * @typedef {"goto" | "go-back" | "reload" | "snapshot" | "screenshot" | "click" | "hover" | "press" | "mousewheel" | "resize" | "tab-list" | "tab-select" | "dialog-dismiss" | "console"} ProbeReadOnlyCommand
 */

/**
 * A successful tester command parse result.
 * @typedef {{
 *   ok: true,
 *   command: string,
 *   argv: string[],
 *   tabs: boolean,
 *   typed?: string,
 *   href?: string,
 *   route?: ExecutionRoute,
 *   logged?: string[],
 *   secret?: true,
 *   expect?: string,
 *   code?: never,
 *   error?: never,
 *   url?: never,
 * }} TesterCommandSuccess
 */

/**
 * A refusal of a tester command parse.
 * @typedef {{
 *   ok: false,
 *   code: string,
 *   error: string,
 *   url?: string,
 *   command?: never,
 *   argv?: never,
 *   tabs?: never,
 *   typed?: never,
 *   href?: never,
 *   expect?: never,
 * }} TesterCommandRefusal
 */

/**
 * @typedef {TesterCommandSuccess | TesterCommandRefusal} TesterCommandResult
 */

/** @type {readonly TesterAllowedCommand[]} */
export const TESTER_ALLOWED = ["goto", "go-back", "reload", "snapshot", "screenshot", "click", "dblclick", "fill", "fill-password", "check", "uncheck", "select", "hover", "press", "tab-list", "tab-select", "dialog-accept", "dialog-dismiss", "upload", "console", "route", "unroute", "resize", "mousewheel", "drag", "wait"];

/**
 * How each `tester do` command is written and what it does. The Tester's brief lists these, so a
 * command added above needs its line here.
 * @type {Readonly<Record<TesterAllowedCommand, { args?: string, does: string }>>}
 */
export const TESTER_COMMAND_LINES = {
  goto: { args: "'<url>'", does: "opens a path of the target, such as `/loans`, or a full URL on its origin" },
  "go-back": { does: "goes back one page" },
  reload: { does: "reloads the page" },
  snapshot: { does: "shows the page as text, with the `ref` of each element" },
  screenshot: { does: "saves a picture of the page and shows its path" },
  click: { args: "<ref> [left|right|middle] ['--expect=<text>']", does: "clicks an element" },
  dblclick: { args: "<ref> [left|right|middle] ['--expect=<text>']", does: "double-clicks an element" },
  fill: { args: "<ref> '<text>' [--submit] ['--expect=<text>']", does: "replaces a field's text; `--submit` then presses Enter" },
  "fill-password": { args: "<ref>", does: "types this session's password into a password field, without showing it to you" },
  check: { args: "<ref> ['--expect=<text>']", does: "ticks a checkbox or picks a radio button" },
  uncheck: { args: "<ref> ['--expect=<text>']", does: "unticks a checkbox" },
  select: { args: "<ref> '<value>' ['--expect=<text>']", does: "chooses an option of a list" },
  hover: { args: "<ref>", does: "moves the mouse over an element" },
  press: { args: "'<key>' ['--expect=<text>']", does: "presses a key, such as `Enter` or `Control+a`" },
  "tab-list": { does: "lists the open tabs with their numbers" },
  "tab-select": { args: "<n>", does: "goes to that tab" },
  "dialog-accept": { args: "['<text>']", does: "accepts the open dialog, answering a prompt with the text" },
  "dialog-dismiss": { does: "dismisses the open dialog" },
  upload: { args: "'<file>'", does: "gives the open file chooser a file listed under `## Uploads`" },
  console: { does: "shows the browser's console messages" },
  route: { args: "'<pattern>' [--status=<status>] ['--body=<text>'] [--content-type=<type>]", does: "mocks the response to matching requests of this session; see `## Mocking`" },
  unroute: { args: "['<pattern>']", does: "ends that mock, or every mock of this session" },
  resize: { args: "<width> <height>", does: "sets the page size in pixels" },
  mousewheel: { args: "<dx> <dy>", does: "scrolls by that many pixels; a positive `<dy>` goes down, a negative one up" },
  drag: { args: "<ref> <ref>", does: "drags the first element onto the second; take a new snapshot after it" },
  wait: { args: "'<text>'", does: "looks for the text on the page until it appears or the time is up" },
};

/** @type {readonly ScoutInteractiveAllowedCommand[]} */
export const SCOUT_INTERACTIVE_ALLOWED = [
  "goto", "go-back", "go-forward", "reload", "snapshot",
  "click", "dblclick", "fill", "check", "uncheck", "select", "hover",
  "press", "mousewheel", "resize",
  "tab-list", "tab-select", "dialog-accept", "dialog-dismiss", "console", "close",
];

/** @type {readonly ProbeReadOnlyCommand[]} */
export const PROBE_READ_ONLY_COMMANDS = [
  "goto", "go-back", "reload", "snapshot", "screenshot",
  "click", "hover", "press", "mousewheel", "resize",
  "tab-list", "tab-select", "dialog-dismiss", "console",
];

/**
 * The commands whose first positional word is a snapshot ref, so an admitted one gets element
 * evidence. `drag`'s second word is one too. The wrapper reads this set; it is the one place a newly
 * allowed ref command is named.
 * @type {ReadonlySet<TesterAllowedCommand>}
 */
export const ELEMENT_COMMANDS = new Set(["click", "dblclick", "fill", "fill-password", "select", "check", "uncheck", "hover", "drag"]);

/**
 * Actions with no element target, including route changes. Their evidence says
 * `target: "none"` and nothing more.
 * @type {ReadonlySet<TesterAllowedCommand>}
 */
export const REF_LESS_COMMANDS = new Set(["press", "upload", "route", "unroute", "resize", "mousewheel"]);

const BUTTON = /^(left|right|middle)$/;
const KEY = /^(?:[A-Za-z0-9]+(?:\+[A-Za-z0-9]+)*|[^\sA-Za-z0-9])$/;
// After these, a new tab or a navigation may have taken the browser off the target (point 4).
const TABS_AFTER = new Set(["click", "dblclick", "drag", "press", "dialog-accept", "dialog-dismiss"]);
// Action commands that accept one trailing `--expect=<text>` wait target (ADR-0070).
const EXPECT_COMMANDS = new Set(["click", "dblclick", "press", "fill", "select", "check", "uncheck"]);
const EXPECT_USAGE = "[--expect=<text>]";

// A refusal of a parse, `tester-request.mjs`'s too.
/**
 * @param {string} code
 * @param {string} error
 * @returns {TesterCommandRefusal}
 */
export const no = (code, error) => ({ ok: false, code, error });

/**
 * @param {string} command
 * @param {string[]} argv
 * @param {{ typed?: string, href?: string, tabs?: boolean, route?: ExecutionRoute, logged?: string[], secret?: true, expect?: string }} [extra]
 * @returns {TesterCommandSuccess}
 */
const yes = (command, argv, extra = {}) => ({ ok: true, command, argv, tabs: TABS_AFTER.has(command), ...extra });

/**
 * Check whether Playwright URL glob `{a,b}` braces in `glob` are non-nested and balanced.
 * @param {string} glob
 * @returns {boolean}
 */
function hasBalancedRouteBraces(glob) {
  let group = false;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "\\") { i++; continue; }
    if (c === "{") { if (group) return false; group = true; }
    else if (c === "}") { if (!group) return false; group = false; }
  }
  return !group;
}

/**
 * Resolve only the authority with URL, preserving the path's glob syntax (URL encodes braces
 * and changes backslashes). With no baseURL in the browser, the emitted glob is always absolute.
 * A refusal's optional `url` is the only safe pattern the trace may retain: no credentials or
 * query, no malformed URL or dot segments, and only the origin when off target.
 * @param {string | undefined} raw
 * @param {string} origin
 * @param {readonly string[]} [allowedOrigins] sibling configured target origins that a full URL may also name
 * @returns {{ pattern: string, origin: string, ok: true } | TesterCommandRefusal}
 */
export function routePattern(raw, origin, allowedOrigins = []) {
  if (!raw) return no("route_bad_pattern", "A route needs a non-empty URL pattern");
  const full = /^(?:[A-Za-z][A-Za-z0-9+.-]*:)?\/\/([^/?#]*)([\s\S]*)$/.exec(raw);
  if (full && /[*{}\\]/.test(full[1])) return no("route_host_glob", "The route host must be literal");
  if (!full && /^[A-Za-z][A-Za-z0-9+.-]*:/.test(raw)) return no("route_bad_pattern", "A full route URL needs // before the host");
  if (!full && !raw.startsWith("/") && /[*{}\\]/.test(raw)) return no("route_host_glob", "Cross-origin route wildcards are not allowed; use a target /path or explicit origin");
  let url;
  try { url = new URL(raw, `${origin}/`); }
  catch { return no("route_bad_pattern", "The route pattern is not a valid URL or target path"); }
  const path = full ? full[2] : raw;
  // URL removes literal and percent-encoded dot segments before Playwright matches the glob.
  // Include backslash separators and URL-ignored whitespace so they cannot disguise a dot segment.
  const segments = path.split(/[?#]/)[0].replace(/[\t\r\n]/g, "").trim().split(/[/\\]/);
  const dotSegment = segments.some(segment => /^(?:\.|%2e){1,2}$/i.test(segment));
  const base = full && allowedOrigins.includes(url.origin) ? url.origin : origin;
  const pattern = base + (path.startsWith("/") ? "" : "/") + path;
  const cut = dotSegment ? undefined : url.origin === base ? pattern.split(/[?#]/)[0] : url.origin;
  /** @param {string} code @param {string} error @returns {TesterCommandRefusal} */
  const refuse = (code, error) => ({ ...no(code, error), ...(cut && { url: cut }) });
  if (url.username || url.password) return refuse("route_credentials", "A route URL cannot contain credentials");
  if (url.origin !== base && url.protocol !== new URL(origin).protocol) return refuse("route_scheme", "A route uses the target's scheme");
  if (url.origin !== base) return refuse("route_off_target", "A route stays on the target origin or another configured target's origin");
  if (dotSegment) return refuse("route_dot_segment", "A route pattern cannot contain dot path segments");
  return { ok: true, pattern, origin: base };
}

/**
 * @param {string} command
 * @param {readonly string[]} args
 * @param {number} min
 * @param {number} max
 * @param {string} usage
 * @returns {TesterCommandRefusal | null}
 */
function countArgs(command, args, min, max, usage) {
  return args.length < min || args.length > max ? no("bad_arguments", `usage: ${command} ${usage}`) : null;
}

/**
 * @param {string} command
 * @param {string} value
 * @returns {TesterCommandRefusal | null}
 */
function checkRef(command, value) {
  return value === "" || value.startsWith("-") ? no("bad_ref", `\`${command}\` needs a <ref> from the snapshot, which never starts with \`-\``) : null;
}

/**
 * @param {string} command
 * @param {readonly string[]} args
 * @returns {TesterCommandResult}
 */
function validateZeroArg(command, args) {
  return countArgs(command, args, 0, 0, "(no arguments)") ?? yes(command, []);
}

/**
 * @param {readonly string[]} args
 * @param {string} origin
 * @param {{ allowRelative: boolean }} options
 * @returns {TesterCommandResult}
 */
function validateGoto(args, origin, { allowRelative }) {
  const bad = countArgs("goto", args, 1, 1, "<url>");
  if (bad) return bad;
  let url;
  try {
    url = allowRelative ? new URL(args[0], `${origin}/`) : new URL(args[0]);
  } catch {
    return no("bad_url", "`goto` needs an http or https URL");
  }
  // What the trace may keep of a URL with credentials in it: its origin and path, its origin when off the target.
  if (url.username || url.password) return { ...no("bad_url", "`goto` needs an http or https URL without credentials in it"), url: url.origin === origin ? url.origin + url.pathname : url.origin };
  if (!["http:", "https:"].includes(url.protocol)) return no("bad_url", "`goto` needs an http or https URL");
  return yes("goto", [url.href], { href: url.href });
}

/**
 * @param {string} command `click` or `dblclick`
 * @param {readonly string[]} args
 * @param {string} [expectUsage]
 * @returns {TesterCommandResult}
 */
function validateClick(command, args, expectUsage = "") {
  const suffix = expectUsage ? ` ${expectUsage}` : "";
  const bad = countArgs(command, args, 1, 2, `<ref> [left|right|middle]${suffix}`) ?? checkRef(command, args[0]);
  if (bad) return bad;
  if (args[1] !== undefined && !BUTTON.test(args[1])) return no("bad_arguments", `usage: ${command} <ref> [left|right|middle]${suffix}`);
  return yes(command, [...args]);
}

/**
 * @param {string} command `check` or `uncheck`
 * @param {readonly string[]} args
 * @param {string} [expectUsage]
 * @returns {TesterCommandResult}
 */
function validateToggle(command, args, expectUsage = "") {
  const suffix = expectUsage ? ` ${expectUsage}` : "";
  return countArgs(command, args, 1, 1, `<ref>${suffix}`) ?? checkRef(command, args[0]) ?? yes(command, [...args]);
}

/**
 * @param {readonly string[]} args
 * @returns {TesterCommandResult}
 */
function validateHover(args) {
  return countArgs("hover", args, 1, 1, "<ref>") ?? checkRef("hover", args[0]) ?? yes("hover", [...args]);
}

/**
 * @param {readonly string[]} args
 * @param {string} [expectUsage]
 * @returns {TesterCommandResult}
 */
function validateFill(args, expectUsage = "") {
  const suffix = expectUsage ? ` ${expectUsage}` : "";
  const bad = countArgs("fill", args, 2, 3, `<ref> <text> [--submit]${suffix}`) ?? checkRef("fill", args[0]);
  if (bad) return bad;
  const submit = args.length === 3;
  if (submit && args[2] !== "--submit") return no("bad_arguments", `usage: fill <ref> <text> [--submit]${suffix}`);
  return yes("fill", [args[0], ...(submit ? ["--submit"] : []), "--", args[1]], { typed: args[1], tabs: submit });
}

/**
 * @param {readonly string[]} args
 * @param {string} [expectUsage]
 * @returns {TesterCommandResult}
 */
function validateSelect(args, expectUsage = "") {
  const suffix = expectUsage ? ` ${expectUsage}` : "";
  return countArgs("select", args, 2, 2, `<ref> <value>${suffix}`) ?? checkRef("select", args[0]) ?? yes("select", [args[0], "--", args[1]]);
}

/**
 * @param {readonly string[]} args
 * @param {string} [expectUsage]
 * @returns {TesterCommandResult}
 */
function validatePress(args, expectUsage = "") {
  const suffix = expectUsage ? ` ${expectUsage}` : "";
  return countArgs("press", args, 1, 1, `<key>${suffix}`) ?? (KEY.test(args[0]) ? yes("press", [...args]) : no("bad_arguments", "`press` takes one key, such as Enter or Control+a"));
}

/**
 * @param {readonly string[]} args
 * @returns {TesterCommandResult}
 */
function validateTabSelect(args) {
  return countArgs("tab-select", args, 1, 1, "<n>") ?? (/^[0-9]+$/.test(args[0]) ? yes("tab-select", [...args]) : no("bad_arguments", "`tab-select` takes a tab number from `tab-list`"));
}

/**
 * @param {readonly string[]} args
 * @returns {TesterCommandResult}
 */
function validateDialogAccept(args) {
  const bad = countArgs("dialog-accept", args, 0, 1, "[<text>]");
  return bad ?? yes("dialog-accept", args.length ? ["--", args[0]] : [], args.length ? { typed: args[0] } : {});
}

/**
 * @param {readonly string[]} args
 * @returns {TesterCommandResult}
 */
function validateMousewheel(args) {
  const bad = countArgs("mousewheel", args, 2, 2, "<dx> <dy>");
  if (bad) return bad;
  if (!/^-?\d+$/.test(args[0]) || !/^-?\d+$/.test(args[1])) return no("bad_arguments", "`mousewheel` takes two integer deltas: <dx> <dy>");
  return yes("mousewheel", ["--", args[0], args[1]]);
}

/**
 * @param {readonly string[]} args
 * @returns {TesterCommandResult}
 */
function validateResize(args) {
  const bad = countArgs("resize", args, 2, 2, "<width> <height>");
  if (bad) return bad;
  if (!/^[1-9]\d*$/.test(args[0]) || !/^[1-9]\d*$/.test(args[1])) return no("bad_arguments", "`resize` takes positive integer dimensions: <width> <height>");
  return yes("resize", [args[0], args[1]]);
}

/**
 * @param {readonly string[]} args
 * @returns {TesterCommandResult}
 */
function validateDrag(args) {
  return countArgs("drag", args, 2, 2, "<ref> <ref>") ?? checkRef("drag", args[0]) ?? checkRef("drag", args[1]) ?? yes("drag", [...args]);
}

/**
 * `wait` is the wrapper's own: it has no `playwright-cli` command, so `argv` is the text it looks for,
 * and `typed` masks that text in what the browser answers.
 * @param {readonly string[]} args
 * @returns {TesterCommandResult}
 */
function validateWait(args) {
  const bad = countArgs("wait", args, 1, 1, "<text>");
  if (bad) return bad;
  return args[0].trim() === "" ? no("bad_arguments", "`wait` needs the text to look for") : yes("wait", [args[0]], { typed: args[0] });
}

// `words` is `[<command>, <arg>…]`; `{origin, uploads}` is the Execution's target origin and its
// `guard.uploads`. `{ok: true, command, argv, tabs, typed?, href?}` or `{ok: false, code, error}`:
// `argv` follows the command name, `tabs` says every tab is checked afterwards, `typed` is the text
// the guard masks, `href` the resolved URL of a `goto`.
/**
 * @param {readonly string[]} words
 * @param {{ origin: string, uploads: Record<string, string>, allowedOrigins?: readonly string[] }} options
 * @returns {TesterCommandResult}
 */
export function parseTesterCommand(words, { origin, uploads, allowedOrigins = [] }) {
  const [command, ...rawArgs] = words;
  if (typeof command !== "string" || !TESTER_ALLOWED.includes(/** @type {TesterAllowedCommand} */ (command))) return no("unknown_command", `\`${command ?? ""}\` is not a tester command; the commands are ${TESTER_ALLOWED.join(", ")}`);
  if (rawArgs.some((a) => typeof a !== "string" || a.includes("\0"))) return no("bad_arguments", `${command} takes plain text arguments`);
  let args = rawArgs;
  /** @type {string | undefined} */
  let expect;
  if (EXPECT_COMMANDS.has(command) && args.length > 0 && args[args.length - 1].startsWith("--expect=")) {
    const value = args[args.length - 1].slice("--expect=".length);
    if (value === "") return no("bad_expect", "`--expect=` needs non-empty text");
    expect = value;
    args = args.slice(0, -1);
  }
  /** @param {TesterCommandResult} result @returns {TesterCommandResult} */
  const applyExpect = (result) => (result.ok && expect !== undefined ? { ...result, expect } : result);

  switch (/** @type {TesterAllowedCommand} */ (command)) {
    case "go-back": case "reload": case "snapshot": case "screenshot": case "tab-list": case "dialog-dismiss": case "console":
      return validateZeroArg(command, args);
    case "route": case "unroute": {
      if (command === "unroute") {
        const bad = countArgs(command, args, 0, 1, "['<pattern>']");
        if (bad) return bad;
        if (!args.length) return yes(command, [], { route: { unroute: true }, logged: [] });
      }
      const resolved = routePattern(args[0], origin, allowedOrigins);
      if (!resolved.ok) return resolved;
      const { pattern } = resolved;
      if (command === "unroute") return yes(command, ["--", pattern], { route: { unroute: true, pattern }, logged: [pattern] });
      if (!hasBalancedRouteBraces(pattern)) return no("route_bad_pattern", "The route glob has unbalanced or nested braces");
      /** @type {Record<string, string>} */
      const options = {};
      for (const arg of args.slice(1)) {
        const at = arg.indexOf("=");
        const name = at < 0 ? arg : arg.slice(0, at);
        if (name === "--header") return no("route_header", "Routes cannot rewrite outgoing request headers with --header");
        if (name === "--remove-header") return no("route_remove_header", "Routes cannot rewrite outgoing request headers with --remove-header");
        if (!["--status", "--body", "--content-type"].includes(name)) return no("route_unknown_option", "route takes only --status=, --body= and --content-type=");
        if (Object.hasOwn(options, name)) return no("route_repeated_option", "Each route option appears at most once");
        if (at < 0) return no("route_option_value", "Route options need = followed by their value");
        options[name] = arg.slice(at + 1);
      }
      const status = options["--status"];
      const body = options["--body"];
      const contentType = options["--content-type"];
      if (status !== undefined && (!/^[0-9]{3}$/.test(status) || Number(status) < 100 || Number(status) > 599)) return no("route_status", "--status= needs an integer from 100 through 599");
      if (contentType !== undefined && !["application/json", "text/plain"].includes(contentType)) return no("route_content_type", "--content-type= takes application/json or text/plain");
      const bytes = body === undefined ? undefined : Buffer.byteLength(body, "utf8");
      if (bytes !== undefined && bytes > 65536) return no("route_body_too_large", "A route body is at most 65,536 UTF-8 bytes");
      if (status === undefined && body === undefined) return no("route_no_response", "route needs --status= or --body= to answer a request");
      /** @type {ExecutionRoute} */
      const route = { pattern, ...(status !== undefined && { status: Number(status) }), ...(contentType !== undefined && { content_type: contentType }), ...(bytes !== undefined && { body_bytes: bytes }) };
      const answers = [
        ...(status !== undefined ? [{ sent: `--status=${Number(status)}`, logged: `--status=${Number(status)}` }] : []),
        ...(body !== undefined ? [{ sent: `--body=${body}`, logged: `--body=${bytes} bytes` }] : []),
        ...(contentType !== undefined ? [{ sent: `--content-type=${contentType}`, logged: `--content-type=${contentType}` }] : []),
      ];
      return yes(command, [...answers.map((answer) => answer.sent), "--", pattern], {
        route, typed: body,
        logged: [pattern, ...answers.map((answer) => answer.logged)],
      });
    }
    case "goto":
      return validateGoto(args, origin, { allowRelative: true });
    case "click": case "dblclick":
      return applyExpect(validateClick(command, args, EXPECT_USAGE));
    case "check": case "uncheck":
      return applyExpect(validateToggle(command, args, EXPECT_USAGE));
    case "hover":
      return validateHover(args);
    case "fill":
      return applyExpect(validateFill(args, EXPECT_USAGE));
    // The wrapper types the Role's password itself: argv holds only the ref, and `secret` tells it to.
    case "fill-password":
      return countArgs(command, args, 1, 1, "<ref>") ?? checkRef(command, args[0]) ?? yes(command, [args[0]], { secret: true });
    case "select":
      return applyExpect(validateSelect(args, EXPECT_USAGE));
    case "press":
      return applyExpect(validatePress(args, EXPECT_USAGE));
    case "tab-select":
      return validateTabSelect(args);
    case "dialog-accept":
      return validateDialogAccept(args);
    case "resize":
      return validateResize(args);
    case "mousewheel":
      return validateMousewheel(args);
    case "drag":
      return validateDrag(args);
    case "wait":
      return validateWait(args);
    case "upload": {
      const bad = countArgs(command, args, 1, 1, "<fixture-name>");
      if (bad) return bad;
      if (!isFixtureName(args[0]) || !Object.hasOwn(uploads, args[0])) return no("bad_upload", "`upload` takes the bare name of a fixture the brief lists");
      return yes(command, [uploads[args[0]]]);
    }
  }
}

/**
 * Parse a `scout-do do` command against `SCOUT_INTERACTIVE_ALLOWED` (no `--expect=` support,
 * explicit `http:`/`https:` URLs only for `goto`, and `--` barriers including `mousewheel`).
 * @param {readonly string[]} words
 * @param {{ origin: string }} options
 * @returns {TesterCommandResult}
 */
export function parseScoutCommand(words, { origin }) {
  const [command, ...args] = words;
  if (typeof command !== "string" || !SCOUT_INTERACTIVE_ALLOWED.includes(/** @type {ScoutInteractiveAllowedCommand} */ (command))) {
    return no("unknown_command", `\`${command ?? ""}\` is not a scout command; the commands are ${SCOUT_INTERACTIVE_ALLOWED.join(", ")}`);
  }
  if (args.some((a) => typeof a !== "string" || a.includes("\0"))) return no("bad_arguments", `${command} takes plain text arguments`);

  switch (/** @type {ScoutInteractiveAllowedCommand} */ (command)) {
    case "go-back": case "go-forward": case "reload": case "tab-list": case "snapshot": case "console": case "close": case "dialog-dismiss":
      return validateZeroArg(command, args);
    case "goto":
      return validateGoto(args, origin, { allowRelative: false });
    case "tab-select":
      return validateTabSelect(args);
    case "hover":
      return validateHover(args);
    case "mousewheel":
      return validateMousewheel(args);
    case "resize":
      return validateResize(args);
    case "click": case "dblclick":
      return validateClick(command, args);
    case "fill":
      return validateFill(args);
    case "select":
      return validateSelect(args);
    case "check": case "uncheck":
      return validateToggle(command, args);
    case "press":
      return validatePress(args);
    case "dialog-accept":
      return validateDialogAccept(args);
  }
}

/**
 * Parse a `probe do` command against `PROBE_READ_ONLY_COMMANDS`, refusing all mutating browser
 * commands (`fill`, `fill-password`, `check`, `uncheck`, `select`, `upload`, `route`, `unroute`,
 * `dialog-accept`, etc.) with `command_not_read_only`.
 * @param {readonly string[]} words
 * @param {{ origin: string, allowedOrigins?: readonly string[] }} options
 * @returns {TesterCommandResult}
 */
export function parseProbeCommand(words, { origin, allowedOrigins = [] }) {
  void allowedOrigins;
  const [command, ...args] = words;
  if (typeof command !== "string" || !PROBE_READ_ONLY_COMMANDS.includes(/** @type {ProbeReadOnlyCommand} */ (command))) {
    return no("command_not_read_only", `\`${command ?? ""}\` is not a read-only probe command; the allowed commands are ${PROBE_READ_ONLY_COMMANDS.join(", ")}`);
  }
  if (args.some((a) => typeof a !== "string" || a.includes("\0"))) {
    return no("bad_arguments", `${command} takes plain text arguments`);
  }

  switch (/** @type {ProbeReadOnlyCommand} */ (command)) {
    case "go-back": case "reload": case "snapshot": case "screenshot": case "tab-list": case "dialog-dismiss": case "console":
      return validateZeroArg(command, args);
    case "goto":
      return validateGoto(args, origin, { allowRelative: true });
    case "click":
      return validateClick(command, args);
    case "hover":
      return validateHover(args);
    case "press":
      return validatePress(args);
    case "mousewheel":
      return validateMousewheel(args);
    case "resize":
      return validateResize(args);
    case "tab-select":
      return validateTabSelect(args);
  }
}
