// @ts-check
// Unified credential scrubber, variant expander, and static secret floor (ADR-0015).
// Uses one uniform `<redacted>` placeholder, one shared 7-pattern floor, unconditional auth-header
// redaction, and known-secret variant expansion without heuristic runtime key-name guessing.
import { isMap } from "./dialect.mjs";

/**
 * A known secret passed into the scrubber or static validator: either a raw string or a
 * structured entry carrying optional `user` (for Basic Auth `user:value` forms) and `scheme`
 * (for HTTP `scheme value` forms). `typed` marks a password a Tester typed into the app, which is
 * masked even when it is short (ADR-0066).
 * @typedef {string | { value: string, user?: string, scheme?: string, typed?: true }} KnownSecretInput
 */

/** @type {string} */
export const REDACTED = "<redacted>";

export { stripAnsi } from "./render.mjs";

const MIN_SECRET_LENGTH = 8;
const MIN_SCHEME_SECRET_LENGTH = 4;
/** The fewest characters a password a Tester types may have: a shorter one can't be masked (ADR-0066). @type {number} */
export const MIN_TYPED_LENGTH = 4;

// The one definition of a word for a short typed password: letters, marks, digits and `_`, in any script.
const WORD = "[\\p{L}\\p{M}\\p{N}_]";
const IS_WORD = new RegExp(WORD, "u");
// An escaped character right before the password (`%3D`, `%253D`, `\n`, `\u003d`) ends in a letter or digit
// that is no part of a word. One right after it starts with `%` or `\`, which never is.
const AFTER_ESCAPE = "(?<=%(?:25){0,3}[0-9A-Fa-f]{2}|\\\\(?:[bfnrt]|u[0-9A-Fa-f]{4}))";
const WORD_START = `(?:(?<!${WORD})|${AFTER_ESCAPE})`;
const WORD_END = `(?!${WORD})`;

/** @type {readonly string[]} */
const UNCONDITIONAL_AUTH_HEADERS = ["authorization", "proxy-authorization", "cookie", "set-cookie"];

// Named like a credential, but a challenge or a CORS flag: neither ever holds one.
const OPEN_HEADERS = new Set(["www-authenticate", "proxy-authenticate", "access-control-allow-credentials"]);
const SENSITIVE_HEADER = /token|secret|session|cookie|csrf|xsrf|passw(?:or)?d|credential|(?:api|access|private|auth)[-_]?key|(?:^|[-_])(?:auth|authorization|authentication|jwt|bearer|sid)(?:[-_]|$)/;
// Outside a header list, `token` or `session-length` is an ordinary JSON field, so a sensitive name
// counts as a header's only when it is spelled like one.
const HEADER_SPELLING = /^x-|-(?:token|key|secret|auth|session|cookie)$/;

const PEM_BLOCK_PATTERN = /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----[\s\S]*?-----END \1-----/g;
const URL_CREDS_SCRUB = /(:\/\/)[^\s/:@]+:[^\s/@]+@/g;

// Shared 7-pattern floor across runtime scrubbing and static scans.
const SEVEN_PATTERN_FLOOR = [
  { name: "a PEM private key", pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { name: "a JSON Web Token", pattern: /eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/ },
  { name: "a URL carrying a password", pattern: /:\/\/[^\s/:@]+:[^\s/@]+@/ },
  { name: "an AWS access key id", pattern: /(?<![A-Z0-9])A(?:KI|SI)A[A-Z0-9]{16}(?![A-Z0-9])/ },
  { name: "a GitHub token", pattern: /(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{20,}/ },
  { name: "a GitHub fine-grained token", pattern: /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{20,}/ },
  { name: "a Slack token", pattern: /(?<![A-Za-z0-9])xox[baprs]-[A-Za-z0-9-]{10,}/ },
];

// Literal YAML keys flagged by `secretsIn` on `.qa/access.md`, `test_runner`, and `train` YAML blocks.
const SECRET_YAML_KEYS = new Set([
  "password",
  "secret",
  "api_key",
  "private_key",
  "token",
  "cookie",
  "authorization",
]);

/**
 * @param {string} text
 * @returns {string}
 */
const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The shared 7-pattern token format `text` carries, by name, or null.
 * @param {string} text
 * @returns {string | null}
 */
export function tokenIn(text) {
  return SEVEN_PATTERN_FLOOR.find((s) => s.pattern.test(text))?.name ?? null;
}

// What a reader shows for a train entry's or file's key: the key, or `WITHHELD` when the key is
// itself in a token format (a Slack token is a valid slug, so `prc_<it>` is a well-formed key).
/** @type {string} */
export const WITHHELD = "(withheld: it looks like a credential)";

/**
 * @param {unknown} key
 * @returns {unknown}
 */
export const shownKey = (key) => (typeof key === "string" && tokenIn(key) ? WITHHELD : key);

/** @param {string} value How a secret is spelled in plain, JSON and URL text. */
const plainSpellings = (value) => [value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value)];
/** @param {string} value How a secret is spelled in Base64, alone and as `value:`. */
const base64Spellings = (value) => [value, `${value}:`].map((text) => Buffer.from(text, "utf8").toString("base64"));

/**
 * How many characters of a password show: spaces at its ends may be cut wherever it is shown.
 * @param {string} value
 * @returns {number}
 */
export const shownLength = (value) => [...value.trim()].length;

/**
 * The typed passwords of 4 to 7 characters among `entries`, each spelling with the pattern that finds
 * it as a whole word, longest first. A password that starts or ends with punctuation needs no word
 * boundary on that side. Longer ones are masked anywhere, by `expandSecretVariants`.
 * @param {readonly KnownSecretInput[]} entries
 * @returns {Array<[spelling: string, pattern: string]>}
 */
function typedWords(entries) {
  /** @type {Map<string, string>} */
  const words = new Map();
  for (const entry of entries) {
    if (typeof entry === "string" || entry?.typed !== true || typeof entry.value !== "string") continue;
    const { value } = entry;
    if (value.length >= MIN_SECRET_LENGTH || shownLength(value) < MIN_TYPED_LENGTH) continue;
    const add = (/** @type {string} */ spelling, /** @type {string} */ edges) => {
      const chars = [...edges];
      words.set(spelling, `${IS_WORD.test(chars[0]) ? WORD_START : ""}${escapeRegex(spelling)}${IS_WORD.test(chars[chars.length - 1]) ? WORD_END : ""}`);
    };
    for (const spelling of base64Spellings(value)) add(spelling, spelling);
    for (const spelling of plainSpellings(value)) add(spelling, value);
  }
  return [...words].sort(([a], [b]) => b.length - a.length);
}

/**
 * `text` with each short typed password in `entries` masked where it stands as a whole word, and
 * nothing else: `scrubText` does this too, with everything else it masks.
 * @param {string} text
 * @param {readonly KnownSecretInput[]} entries
 * @returns {{ text: string, masked: number }}
 */
export function maskTypedWords(text, entries) {
  const found = typedWords(entries).filter(([spelling]) => text.includes(spelling));
  if (found.length === 0) return { text, masked: 0 };
  let masked = 0;
  const out = text.replace(new RegExp(found.map(([, pattern]) => pattern).join("|"), "gu"), () => {
    masked++;
    return REDACTED;
  });
  return { text: out, masked };
}

/**
 * Expand known secrets into deduplicated, longest-first literal strings for scrubbing and scanning:
 * - When `value.length >= 8`: raw `value`, `JSON.stringify(value).slice(1, -1)`,
 *   `encodeURIComponent(value)`, bare `Base64(value)`, and `Base64(value + ":")`.
 * - Whenever `user` is non-empty and `${user}:${value}`.length >= 8: `Base64(user + ":" + value)`
 *   and `encodeURIComponent(...)` (no outer-quote forms, no JSON-escaped Base64).
 * - Whenever `scheme` is non-empty, `value.length >= 4`, and `${scheme} ${value}`.trim().length >= 8:
 *   `${scheme} ${value}` and its trimmed form.
 * @param {readonly KnownSecretInput[]} [entries]
 * @returns {string[]}
 */
export function expandSecretVariants(entries = []) {
  /** @type {Set<string>} */
  const variants = new Set();
  for (const entry of entries) {
    const value = typeof entry === "string" ? entry : entry?.value;
    const user = typeof entry === "string" ? undefined : entry?.user;
    const scheme = typeof entry === "string" ? undefined : entry?.scheme;
    if (typeof value !== "string" || !value) continue;

    if (value.length >= MIN_SECRET_LENGTH) {
      for (const spelling of [...plainSpellings(value), ...base64Spellings(value)]) variants.add(spelling);
    }

    if (typeof user === "string" && user.length > 0 && `${user}:${value}`.length >= MIN_SECRET_LENGTH) {
      const basic = Buffer.from(`${user}:${value}`, "utf8").toString("base64");
      variants.add(basic);
      variants.add(encodeURIComponent(basic));
    }

    if (typeof scheme === "string" && scheme.trim().length > 0 && value.length >= MIN_SCHEME_SECRET_LENGTH) {
      const combined = `${scheme} ${value}`;
      const trimmed = combined.trim();
      if (trimmed.length >= MIN_SECRET_LENGTH) {
        variants.add(combined);
        variants.add(trimmed);
      }
    }
  }
  return [...variants].filter(Boolean).sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Whether `text` carries a credential from the 7-pattern floor or `knownSecrets`, by description, or null.
 * @param {string} text
 * @param {readonly KnownSecretInput[]} [knownSecrets]
 * @returns {string | null}
 */
export function credentialIn(text, knownSecrets = []) {
  const tok = tokenIn(text);
  if (tok) return tok;
  if (knownSecrets.length > 0) {
    const variants = expandSecretVariants(knownSecrets);
    if (variants.some((variant) => text.includes(variant)) || maskTypedWords(text, knownSecrets).masked > 0) return "a known credential";
  }
  return null;
}

/**
 * Normalize and deduplicate unconditional + configured `header_via` HTTP header names, longest-first.
 * @param {readonly string[]} [headerNames]
 * @returns {string[]}
 */
function normalizedHeaderNames(headerNames = []) {
  /** @type {Set<string>} */
  const names = new Set(UNCONDITIONAL_AUTH_HEADERS);
  for (const name of headerNames) {
    if (typeof name === "string" && name.trim()) names.add(name.trim().toLowerCase());
  }
  return [...names].sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * @param {string} lower A header name in lower case.
 * @param {readonly string[]} headerNames
 * @returns {boolean}
 */
const isConfiguredHeader = (lower, headerNames) => headerNames.some((name) => name.trim().toLowerCase() === lower);

/**
 * Whether a header's value may be a credential: a configured credential header (`headerNames`), an auth
 * or cookie header, or a name with a word such as `token`. The one answer for the headers
 * `tester request` and `probe request` show and for header lists found in text.
 * @param {string} name
 * @param {readonly string[]} [headerNames]
 * @returns {boolean}
 */
export function isSensitiveHeader(name, headerNames = []) {
  const lower = name.toLowerCase();
  return isConfiguredHeader(lower, headerNames) || (!OPEN_HEADERS.has(lower) && SENSITIVE_HEADER.test(lower));
}

/**
 * Whether `name` is a sensitive header's where it stands: in a header list any `isSensitiveHeader` name
 * is; elsewhere it must be an auth, cookie or configured header, or be spelled like a header.
 * @param {string} name
 * @param {readonly string[]} headerNames
 * @param {boolean} inHeaders
 * @returns {boolean}
 */
export function namesSecretHeader(name, headerNames, inHeaders) {
  const lower = name.toLowerCase();
  if (UNCONDITIONAL_AUTH_HEADERS.includes(lower) || isConfiguredHeader(lower, headerNames)) return true;
  return isSensitiveHeader(lower) && (inHeaders || HEADER_SPELLING.test(lower));
}

// A quoted name in JSON text, at any depth of JSON inside a JSON string: `"name"`, `\"name\"`, …
const QUOTED_NAME = /(?<!\\)(\\{0,15})"([\w!#$%&'*+.^`|~-]{1,100})\1"/g;
const QUOTED_NAME_HERE = new RegExp(QUOTED_NAME.source, "y");
const JSON_SPACE = /(?:\s|\\+[nrt])*/y;
const JSON_NUMBER = /-?\d[\w.+-]*/y;
const JSON_LITERAL = /true|false|null/y;
const HEADER_LIST_KEY = /headers?$/i;
const NAME_MEMBER = /^(?:name|key|header|headername)$/i;
const VALUE_MEMBER = /^values?$/i;
// The only list `namedHeader` reads past: short and flat, so nested lists are not read again and again.
const SHORT_LIST = /\[[^[\]{}]{0,4000}\]/y;
/** How many members after a `name` or `value` one are searched for the other. */
const MAX_MEMBERS = 8;

/**
 * One sensitive header value found in JSON text: where it stands, without its quotes.
 * @typedef {{ name: string, start: number, end: number, slashes: number, quoted: boolean }} HeaderValueSpan
 */

/**
 * @param {string} text
 * @param {number} at
 * @returns {number}
 */
function afterSpace(text, at) {
  JSON_SPACE.lastIndex = at;
  JSON_SPACE.exec(text);
  return Math.max(at, JSON_SPACE.lastIndex);
}

/**
 * Whether the last thing before `at`, spaces aside, is `[`.
 * @param {string} text
 * @param {number} at
 * @returns {boolean}
 */
function opensList(text, at) {
  let i = at - 1;
  while (i >= 0) {
    if (/\s/.test(text[i])) i--;
    else if (/[nrt]/.test(text[i]) && text[i - 1] === "\\") {
      i--;
      while (text[i] === "\\") i--;
    } else break;
  }
  return text[i] === "[";
}

/**
 * The end of the JSON string whose content starts at `from`, its quotes written after `slashes`
 * backslashes. A string cut short ends at the line's end, or at the quote that ends the text around it.
 * @param {string} text
 * @param {number} from
 * @param {number} slashes
 * @returns {{ end: number, next: number }} The end of the content, and what follows the closing quote.
 */
function stringEnd(text, from, slashes) {
  for (let at = from; ;) {
    const quote = text.indexOf('"', at);
    const stop = quote === -1 ? text.length : quote;
    const newline = text.slice(at, stop).indexOf("\n");
    if (newline !== -1) return { end: at + newline, next: at + newline };
    if (quote === -1) return { end: stop, next: stop };
    let before = 0;
    while (quote - before > from && text[quote - before - 1] === "\\") before++;
    const own = before % (2 * (slashes + 1));
    if (own === slashes) return { end: quote - slashes, next: quote + 1 };
    if (own < slashes) return { end: quote - before, next: quote - before };
    at = quote + 1;
  }
}

/**
 * Reads the JSON value at `at` and returns where it ends, giving each string and number in it (member
 * names aside) to `found`. Text that stops being JSON ends it.
 * @param {string} text
 * @param {number} at
 * @param {number} slashes
 * @param {(start: number, end: number, quoted: boolean) => void} found
 * @returns {number}
 */
function readJsonValue(text, at, slashes, found) {
  const quote = `${"\\".repeat(slashes)}"`;
  let depth = 0;
  let i = at;
  while (i < text.length) {
    if (text[i] === "{" || text[i] === "[") {
      depth++;
      i++;
    } else if (depth > 0 && (text[i] === "}" || text[i] === "]")) {
      depth--;
      i++;
    } else if (depth > 0 && (text[i] === "," || text[i] === ":")) {
      i++;
    } else if (text.startsWith(quote, i)) {
      const start = i + quote.length;
      const { end, next } = stringEnd(text, start, slashes);
      if (depth === 0 || text[afterSpace(text, next)] !== ":") found(start, end, true);
      i = next;
    } else {
      JSON_NUMBER.lastIndex = i;
      JSON_LITERAL.lastIndex = i;
      if (JSON_NUMBER.test(text)) {
        found(i, JSON_NUMBER.lastIndex, false);
        i = JSON_NUMBER.lastIndex;
      } else if (JSON_LITERAL.test(text)) i = JSON_LITERAL.lastIndex;
      else return i;
    }
    if (depth === 0) return i;
    i = afterSpace(text, i);
  }
  return i;
}

/**
 * The header a `{"name": …, "value": …}` object holds, read from its first such member on, whichever
 * comes first: its name and where its value starts.
 * @param {string} text
 * @param {number} at The start of the member's name.
 * @returns {{ name: string, valueAt: number } | null}
 */
function namedHeader(text, at) {
  /** @type {string | null} */
  let name = null;
  let valueAt = -1;
  let i = at;
  for (let n = 0; n < MAX_MEMBERS; n++) {
    QUOTED_NAME_HERE.lastIndex = i;
    const key = QUOTED_NAME_HERE.exec(text);
    if (!key) break;
    const colon = afterSpace(text, QUOTED_NAME_HERE.lastIndex);
    if (text[colon] !== ":") break;
    const start = afterSpace(text, colon + 1);
    if (VALUE_MEMBER.test(key[2])) valueAt = start;
    if (name !== null && valueAt !== -1) break;
    SHORT_LIST.lastIndex = start;
    if (text[start] === "{" || (text[start] === "[" && !SHORT_LIST.test(text))) break;
    const end = readJsonValue(text, start, key[1].length, (from, to, quoted) => {
      if (quoted && NAME_MEMBER.test(key[2])) name = text.slice(from, to);
    });
    if (name !== null && valueAt !== -1) break;
    const comma = afterSpace(text, end);
    if (text[comma] !== ",") break;
    i = afterSpace(text, comma + 1);
  }
  return name !== null && valueAt !== -1 ? { name, valueAt } : null;
}

/**
 * Every sensitive header value in the JSON that `text` holds, whole, cut short, or inside other text:
 * `{"Name": value}`, `["Name", value]` and `{"name": "Name", "value": value}`, on one line or several,
 * and as JSON inside a JSON string. Each is found from its own quoted name, so text that is not JSON
 * around it can't hide it, and nothing is read more than a fixed number of times.
 * @param {string} text
 * @param {readonly string[]} [headerNames]
 * @returns {HeaderValueSpan[]} In the text's order, none inside another.
 */
export function headerValuesInJson(text, headerNames = []) {
  /** @type {HeaderValueSpan[]} */
  const spans = [];
  let headersEnd = 0;
  QUOTED_NAME.lastIndex = 0;
  for (let match = QUOTED_NAME.exec(text); match !== null; match = QUOTED_NAME.exec(text)) {
    const at = match.index;
    const slashes = match[1].length;
    const name = match[2];
    const after = QUOTED_NAME.lastIndex;
    const inHeaders = at < headersEnd;
    const next = afterSpace(text, after);
    const isMember = text[next] === ":";
    if (!isMember && (text[next] !== "," || !opensList(text, at))) continue;
    const valueAt = afterSpace(text, next + 1);
    const isList = text[valueAt] === "{" || text[valueAt] === "[";

    /** @type {{ name: string, valueAt: number } | null} */
    let header = null;
    if (namesSecretHeader(name, headerNames, inHeaders)) header = { name, valueAt };
    else if (isMember && isList && !inHeaders && HEADER_LIST_KEY.test(name)) {
      headersEnd = readJsonValue(text, valueAt, slashes, () => {});
    } else if (isMember && (NAME_MEMBER.test(name) || VALUE_MEMBER.test(name))) {
      const named = namedHeader(text, at);
      if (named !== null && namesSecretHeader(named.name, headerNames, inHeaders)) header = named;
    }
    if (header === null) continue;

    const { name: found, valueAt: from } = header;
    /** @type {HeaderValueSpan[]} */
    const values = [];
    const end = readJsonValue(text, from, slashes, (start, stop, quoted) => {
      if (stop > start) values.push({ name: found, start, end: stop, slashes, quoted });
    });
    // A longer list, such as the names of allowed headers, is no pair.
    if (!isMember && text[afterSpace(text, end)] === ",") continue;
    spans.push(...values);
    // A list is not searched again: its values are all here.
    if (text[from] === "{" || text[from] === "[") QUOTED_NAME.lastIndex = Math.max(after, end);
  }
  let last = 0;
  return spans.sort((a, b) => a.start - b.start).filter((span) => {
    if (span.start < last) return false;
    last = span.end;
    return true;
  });
}

/**
 * What stands for a value the writer left out: `<token>`, `{{token}}`, `${TOKEN}`, `$TOKEN`, `YOUR_TOKEN`,
 * `***`, `…`, or a pointer such as `env:TOKEN`.
 */
const PLACEHOLDER = [
  "<[^<>\\n]{1,80}>",
  "\\{\\{[^{}\\n]{1,80}\\}\\}",
  "\\$\\{[^{}\\n]{1,80}\\}",
  "\\$[A-Z_][A-Z0-9_]*(?![\\w])",
  "\\$[A-Za-z_]{0,40}(?:[tT]oken|[sS]ecret|[pP]assword|[kK]ey|[jJ]wt|[sS]ession)(?![\\w])",
  "\\{[A-Za-z_][\\w .-]{0,60}\\}",
  "\\[[A-Za-z_][\\w .-]{0,60}\\]",
  "%[A-Za-z_]\\w{0,60}%",
  "(?<![\\w])(?:env|auth):[A-Z_][A-Z0-9_]*(?![\\w])",
  "(?<![\\w])[A-Z]+(?:_[A-Z]+)+(?![\\w])",
  "(?<![\\w])[yY]our[-_][A-Za-z_-]{1,40}(?![\\w])",
  "(?<![\\w])[xX]{3,}(?![\\w])",
  "\\*{3,}",
  "\\.{3}",
  "…",
].join("|");
const PLACEHOLDERS = new RegExp(PLACEHOLDER, "g");
const URL_PASSWORD_PLACEHOLDER = new RegExp(`(:\\/\\/)[^\\s/:@]+:(?:${PLACEHOLDER})(?=@)`, "g");
const URL_QUERY_PLACEHOLDER = new RegExp(`([?#&][^\\s=&#<>"'\`]{1,60}=)(?:${PLACEHOLDER})(?=[\\s&#"'\`<>()\\[\\].,;:!|*]|$)`, "g");

/**
 * `text` with each URL password and query value that is only a placeholder emptied, so a check for
 * credentials in URLs passes an example such as `https://<user>:<password>@host`.
 * @param {string} text
 * @returns {string}
 */
export const withoutUrlPlaceholders = (text) =>
  text.replace(URL_PASSWORD_PLACEHOLDER, "$1<>").replace(URL_QUERY_PLACEHOLDER, "$1<>");

/**
 * `text` with each placeholder replaced by `by`.
 * @param {string} text
 * @param {string} by
 * @returns {string}
 */
export const replacePlaceholders = (text, by) => text.replace(PLACEHOLDERS, () => by);

/**
 * Whether a header's value holds only placeholders: `<token>`, `Bearer <token>`, `sid=<id>`.
 * @param {string} value
 * @returns {boolean}
 */
const isOnlyPlaceholders = (value) => /^\s*(?:[A-Za-z][\w-]*(?:=|\s+))?\0[\s"'`.,;)\]}*]*$/.test(replacePlaceholders(value, "\0"));

/**
 * Redact HTTP header values: in the JSON `text` holds, in quoted key-value text, and in `Header: value` lines.
 * @param {string} text
 * @param {readonly string[]} headerNames
 * @param {(value: string) => string} mask
 * @returns {string}
 */
function scrubHeaderValues(text, headerNames, mask) {
  let out = "";
  let last = 0;
  for (const { start, end, slashes, quoted } of text.includes('"') ? headerValuesInJson(text, headerNames) : []) {
    const quote = quoted ? "" : `${"\\".repeat(slashes)}"`;
    out += `${text.slice(last, start)}${quote}${mask(text.slice(start, end))}${quote}`;
    last = end;
  }
  out += text.slice(last);

  const alt = normalizedHeaderNames(headerNames).map(escapeRegex).join("|");
  // A quoted value ends at its quote, or with the line when it was cut short.
  const quoted = (/** @type {number} */ group) => `(["'])((?:\\\\.|(?!\\${group})[^\\\\\\r\\n])*)(?:\\${group}|\\\\?(?=[\\r\\n]|$))`;
  return out
    .replace(new RegExp(`(["'])(${alt})\\1([ \\t]*:[ \\t]*)${quoted(4)}`, "gi"), (_, q, name, colon, open, value) => `${q}${name}${q}${colon}${open}${mask(value)}${open}`)
    .replace(new RegExp(`(^|[^\\w-])(${alt})([ \\t]*:[ \\t]*)${quoted(4)}`, "gi"), (_, before, name, colon, open, value) => `${before}${name}${colon}${open}${mask(value)}${open}`)
    .replace(new RegExp(`(^|[^\\w-])(${alt})([ \\t]*:[ \\t]*)(?!["'])(?=\\S)([^\\r\\n]+)`, "gi"), (_, before, name, colon, value) => `${before}${name}${colon}${mask(value)}`);
}

/**
 * `scrubText`, with how many credentials it masked. A placeholder where a header's value goes is masked
 * as before but not counted.
 * @param {unknown} text
 * @param {readonly KnownSecretInput[]} [knownSecrets]
 * @param {readonly string[]} [headerNames]
 * @returns {{ text: string, masked: number }}
 */
export function scrubTextCounted(text, knownSecrets = [], headerNames = []) {
  let masked = 0;
  let out = scrubHeaderValues(String(text), headerNames, (value) => {
    if (value !== "" && !isOnlyPlaceholders(value)) masked++;
    return REDACTED;
  });
  for (const variant of expandSecretVariants(knownSecrets)) {
    const parts = out.split(variant);
    masked += parts.length - 1;
    out = parts.join(REDACTED);
  }
  const count = (/** @type {string} */ by) => () => {
    masked++;
    return by;
  };
  out = out.replace(PEM_BLOCK_PATTERN, count(REDACTED)).replace(URL_CREDS_SCRUB, count(`://${REDACTED}@`));
  for (const { pattern } of SEVEN_PATTERN_FLOOR) {
    out = out.replace(new RegExp(pattern.source, "g"), count(REDACTED));
  }
  const words = maskTypedWords(out, knownSecrets);
  return { text: words.text, masked: masked + words.masked };
}

/**
 * Scrub HTTP auth headers, expanded `knownSecrets`, and the 7-pattern floor from `text` using `<redacted>`.
 * @param {unknown} text
 * @param {readonly KnownSecretInput[]} [knownSecrets]
 * @param {readonly string[]} [headerNames]
 * @returns {string}
 */
export function scrubText(text, knownSecrets = [], headerNames = []) {
  return scrubTextCounted(text, knownSecrets, headerNames).text;
}

/**
 * Recursively scrub a parsed JSON value: strings and keys go through `scrubText`, and the value of a
 * sensitive header (`namesSecretHeader`) is redacted whatever its length, as `{"Name": value}`,
 * `["Name", value]` or `{"name": "Name", "value": value}`. A number is masked when a typed password is
 * that number.
 * @param {unknown} value
 * @param {readonly KnownSecretInput[]} [knownSecrets]
 * @param {readonly string[]} [headerNames]
 * @returns {unknown}
 */
export function scrubJsonValue(value, knownSecrets = [], headerNames = []) {
  const typed = knownSecrets.flatMap((entry) => (typeof entry !== "string" && entry?.typed === true ? [entry.value] : []));
  const hide = (/** @type {unknown} */ v) => {
    if (v === null || typeof v === "boolean") return v;
    return Array.isArray(v) ? v.map((item) => (item === null || typeof item === "boolean" ? item : REDACTED)) : REDACTED;
  };
  /**
   * @param {unknown} v
   * @param {boolean} inHeaders
   * @returns {unknown}
   */
  const scrub = (v, inHeaders) => {
    if (typeof v === "string") return scrubText(v, knownSecrets, headerNames);
    if (typeof v === "number") return typed.includes(String(v)) ? REDACTED : v;
    if (Array.isArray(v)) {
      const isPair = v.length === 2 && typeof v[0] === "string" && namesSecretHeader(v[0], headerNames, inHeaders);
      return isPair ? [scrub(v[0], inHeaders), hide(v[1])] : v.map((item) => scrub(item, inHeaders));
    }
    if (v === null || typeof v !== "object") return v;
    const entries = Object.entries(v);
    const isNamed = entries.some(([k, x]) => NAME_MEMBER.test(k) && typeof x === "string" && namesSecretHeader(x, headerNames, inHeaders));
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [k, x] of entries) {
      let key = scrubText(k, knownSecrets, headerNames);
      for (let n = 2; Object.hasOwn(out, key); n++) key = `${REDACTED}-${n}`;
      const isValue = namesSecretHeader(k, headerNames, inHeaders) || (isNamed && VALUE_MEMBER.test(k));
      out[key] = isValue ? hide(x) : scrub(x, inHeaders || HEADER_LIST_KEY.test(k));
    }
    return out;
  };
  return scrub(value, false);
}

// `text` with the query string and fragment cut from every http(s) URL in it, since either can carry
// a token (a session id, an access token) and an Observation is committed. Punctuation ending the
// sentence after a URL is kept.
const URL_TAIL = /(https?:\/\/[^\s?#<>`"']+)[?#][^\s<>`"']*?(?=[.,;:!)\]]*(?:[\s<>`"']|$))/g;

/**
 * @param {string} text
 * @returns {string}
 */
export const stripUrls = (text) => text.replace(URL_TAIL, "$1");

// A URL of another scheme (`stripUrls` cuts http and https): committed Evidence refuses any with a
// query or fragment, so it cuts those too.
// It finds `://` first and looks back for the scheme: from the scheme on, one long unbroken word (a
// dumped image) takes hours.
const OTHER_URL_TAIL = /(:\/\/(?<=[a-z][a-z0-9+.-]*:\/\/)[^\s<>"'`?#]*)[?#][^\s<>"'`]*/gi;

/**
 * Every URL's query and fragment cut, http(s) and other schemes alike: the shared first step of the
 * committed Evidence scrub and the element-evidence scrub.
 * @param {string} text
 * @returns {string}
 */
export const stripUrlQueries = (text) => stripUrls(text).replace(OTHER_URL_TAIL, "$1");

/**
 * Scrub committed record text (`stripUrlQueries`, `scrubText`, and per-line `credentialIn` backstop),
 * returning both the scrubbed text and whether credential scrubbing changed anything beyond URL stripping.
 * @param {unknown} text
 * @param {readonly KnownSecretInput[]} [knownSecrets]
 * @param {readonly string[]} [headerNames]
 * @returns {{ text: string, hit: boolean }}
 */
export function scrubRecordTextWithHit(text, knownSecrets = [], headerNames = []) {
  const stripped = stripUrlQueries(String(text));
  const scrubbed = scrubText(stripped, knownSecrets, headerNames)
    .split("\n")
    .map((line) => (credentialIn(line, knownSecrets) ? REDACTED : line))
    .join("\n");
  return { text: scrubbed, hit: scrubbed !== stripped };
}

/**
 * The record scrub: what an Execution record, its briefs and a Bug draft use.
 * @param {unknown} text
 * @param {readonly KnownSecretInput[]} [knownSecrets]
 * @param {readonly string[]} [headerNames]
 * @returns {string}
 */
export function scrubRecordText(text, knownSecrets = [], headerNames = []) {
  return scrubRecordTextWithHit(text, knownSecrets, headerNames).text;
}

/**
 * The page scrub: what text leaving the session (a PR body, a fix brief, a diagnostic) uses.
 * @param {unknown} text
 * @param {readonly KnownSecretInput[]} [knownSecrets]
 * @param {readonly string[]} [headerNames]
 * @returns {string}
 */
export function scrubPageText(text, knownSecrets = [], headerNames = []) {
  return scrubRecordText(text, knownSecrets, headerNames);
}

/**
 * Whether `value` is a secret pointer (`env:...`, `auth:...`, or `.qa/auth...`) exempted from
 * literal YAML secret-key checks inside `secretsIn`.
 * @param {unknown} value
 * @returns {boolean}
 */
function isSecretPointer(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return (
    /^env:[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed) ||
    /^auth:[A-Z_][A-Z0-9_]*$/.test(trimmed) ||
    /^(?:file:)?\.qa\/auth(?:\/[^\s]+)?$/.test(trimmed)
  );
}

/**
 * A credential location found in parsed YAML.
 * @typedef {{
 *   key: string,
 *   path: string,
 *   why: string,
 * }} DiscoveredSecret
 */

/**
 * Static YAML validation helper for `.qa/access.md`, `test_runner`, and `train` YAML blocks.
 * Checks `knownSecrets`, the 7-pattern floor, and literal YAML keys (`password`, `secret`,
 * `api_key`, `private_key`, `token`, `cookie`, `authorization`) while exempting pointer forms
 * (`env:...`, `auth:...`, `.qa/auth...`).
 * @param {unknown} data
 * @param {readonly KnownSecretInput[]} [knownSecrets]
 * @returns {DiscoveredSecret[]}
 */
export function secretsIn(data, knownSecrets = []) {
  /** @type {DiscoveredSecret[]} */
  const out = [];
  /**
   * @param {unknown} v
   * @param {string | null} top
   * @param {string} at
   */
  const walk = (v, top, at) => {
    if (Array.isArray(v)) return v.forEach((x) => walk(x, top, at));
    if (isMap(v)) {
      for (const [k, x] of Object.entries(v)) {
        const key = top ?? k;
        const tok = tokenIn(k);
        const keyCred = tok ?? credentialIn(k, knownSecrets);
        const p = keyCred ? at : at ? `${at}.${k}` : k;
        if (tok) {
          out.push({ key, path: p, why: `a key is in the format of ${tok}` });
        } else if (keyCred) {
          out.push({ key, path: p, why: `a key holds ${keyCred}` });
        } else if (SECRET_YAML_KEYS.has(k.toLowerCase()) && !isSecretPointer(x)) {
          out.push({ key, path: p, why: `the key \`${k}\` names a credential` });
        }
        walk(x, key, p);
      }
      return;
    }
    if (typeof v === "string") {
      const tok = tokenIn(v);
      if (tok) {
        out.push({ key: /** @type {string} */ (top), path: at, why: `its value is in the format of ${tok}` });
      } else {
        const cred = credentialIn(v, knownSecrets);
        if (cred) out.push({ key: /** @type {string} */ (top), path: at, why: `its value holds ${cred}` });
      }
    }
  };
  walk(data, null, "");
  return out;
}

/**
 * Format a secret-detection problem message without repeating the secret value.
 * @param {number} line
 * @param {string} found
 * @param {{ label?: string, kind?: string } | null | undefined} [entry]
 * @param {string | null} [key]
 * @returns {string}
 */
export function credentialMessage(line, found, entry, key) {
  const where = entry && key ? ` of ${entry.label} \`${key}\`` : "";
  const remedy = entry?.kind === "access_note" ? "an Access note names where the credential lives in `via`, never the credential itself" : "training never holds a credential";
  return `line ${line}${where} holds ${found}: ${remedy}; remove it, and revoke it if it is real`;
}

/**
 * Origin alias entry built from overridden local Targets.
 * @typedef {{ slug: string, origin: string, host: string }} OriginAlias
 */

/**
 * Replace overridden local origins and bare hosts with `<target:SLUG>` using longest-first
 * ordering and alphanumeric/dot/hyphen/colon boundary guards; a dot or colon that only ends the
 * host's sentence is no part of it. Call after `scrubText` and `stripUrlQueries`.
 * @param {string} text
 * @param {readonly OriginAlias[]} [aliases]
 * @returns {string}
 */
export function aliasOrigins(text, aliases = []) {
  if (!text || aliases.length === 0) return text;
  /** @type {Map<string, string>} */
  const tokenToReplacement = new Map();
  for (const a of aliases) {
    if (!a?.slug) continue;
    const replacement = `<target:${a.slug}>`;
    if (a.origin && !tokenToReplacement.has(a.origin)) tokenToReplacement.set(a.origin, replacement);
    if (a.host && !tokenToReplacement.has(a.host)) tokenToReplacement.set(a.host, replacement);
  }
  if (tokenToReplacement.size === 0) return text;
  const tokens = [...tokenToReplacement.keys()].sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));
  const pattern = new RegExp(`(?<![A-Za-z0-9._-])(?:${tokens.map(escapeRegex).join("|")})(?![A-Za-z0-9_-]|[.:][A-Za-z0-9])`, "g");
  return text.replace(pattern, (match) => tokenToReplacement.get(match) ?? match);
}

/**
 * Source path alias entry built from local or runtime source repository checkouts/worktrees.
 * @typedef {{ slug: string, path: string, realPath?: string }} SourcePathAlias
 */

/**
 * Replace local/worktree source repository checkout paths (`path` and optional `realPath`,
 * normalized across `/` and `\`) with `<source:<slug>>` using longest-first ordering and
 * path-segment boundary guards.
 * @param {string} text
 * @param {readonly SourcePathAlias[]} [aliases]
 * @returns {string}
 */
export function aliasSourcePaths(text, aliases = []) {
  if (!text || aliases.length === 0) return text;
  /** @type {Map<string, string>} */
  const tokenToReplacement = new Map();
  for (const a of aliases) {
    if (!a?.slug) continue;
    const replacement = `<source:${a.slug}>`;
    for (const raw of [a.path, a.realPath]) {
      if (typeof raw !== "string" || !raw.trim()) continue;
      const trimmed = raw.length > 1 && !/^[A-Za-z]:[\\/]?$/.test(raw) ? raw.replace(/[\\/]+$/, "") : raw;
      if (!trimmed) continue;
      const posixForm = trimmed.replace(/\\/g, "/");
      const winForm = trimmed.replace(/\//g, "\\");
      if (!tokenToReplacement.has(posixForm)) tokenToReplacement.set(posixForm, replacement);
      if (!tokenToReplacement.has(winForm)) tokenToReplacement.set(winForm, replacement);
    }
  }
  if (tokenToReplacement.size === 0) return text;
  const tokens = [...tokenToReplacement.keys()].sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));
  const pattern = new RegExp(`(?<![A-Za-z0-9._-])(?:${tokens.map(escapeRegex).join("|")})(?![A-Za-z0-9._-])`, "g");
  return text.replace(pattern, (match, offset) => {
    if (!/^[\\/]/.test(match) && !/^[A-Za-z]:[\\/]/.test(match) && offset > 0 && (text[offset - 1] === "/" || text[offset - 1] === "\\")) {
      return match;
    }
    return tokenToReplacement.get(match) ?? match;
  });
}
