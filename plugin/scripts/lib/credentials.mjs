// @ts-check
// Unified credential scrubber, variant expander, and static secret floor (ADR-0015).
// Uses one uniform `<redacted>` placeholder, one shared 7-pattern floor, unconditional auth-header
// redaction, and known-secret variant expansion without heuristic runtime key-name guessing.
import { isMap } from "./dialect.mjs";

/**
 * A known secret passed into the scrubber or static validator: either a raw string or a
 * structured entry carrying optional `user` (for Basic Auth `user:value` forms) and `scheme`
 * (for HTTP `scheme value` forms).
 * @typedef {string | { value: string, user?: string, scheme?: string }} KnownSecretInput
 */

/** @type {string} */
export const REDACTED = "<redacted>";

export { stripAnsi } from "./render.mjs";

const MIN_SECRET_LENGTH = 8;
const MIN_SCHEME_SECRET_LENGTH = 4;

/** @type {readonly string[]} */
const UNCONDITIONAL_AUTH_HEADERS = ["authorization", "proxy-authorization", "cookie", "set-cookie"];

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
      variants.add(value);
      variants.add(JSON.stringify(value).slice(1, -1));
      variants.add(encodeURIComponent(value));
      variants.add(Buffer.from(value, "utf8").toString("base64"));
      variants.add(Buffer.from(`${value}:`, "utf8").toString("base64"));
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
    if (variants.some((variant) => text.includes(variant))) return "a known credential";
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
 * Redact HTTP header values in JSON key-value text and `Header: value` lines unconditionally.
 * @param {string} text
 * @param {readonly string[]} headers
 * @returns {string}
 */
function scrubHeaderLines(text, headers) {
  if (!headers.length) return text;
  const alt = headers.map(escapeRegex).join("|");
  return text
    .replace(new RegExp(`(["'])(${alt})\\1([ \\t]*:[ \\t]*)(["'])(?:\\\\.|(?!\\4)[^\\r\\n])*\\4`, "gi"), `$1$2$1$3$4${REDACTED}$4`)
    .replace(new RegExp(`(^|[^\\w-])(${alt})([ \\t]*:[ \\t]*)(["'])(?:\\\\.|(?!\\4)[^\\r\\n])*\\4`, "gi"), `$1$2$3$4${REDACTED}$4`)
    .replace(new RegExp(`(^|[^\\w-])(${alt})([ \\t]*:[ \\t]*)(?!["'])(?=\\S)[^\\r\\n]+`, "gi"), `$1$2$3${REDACTED}`);
}

/**
 * Scrub HTTP auth headers, expanded `knownSecrets`, and the 7-pattern floor from `text` using `<redacted>`.
 * @param {unknown} text
 * @param {readonly KnownSecretInput[]} [knownSecrets]
 * @param {readonly string[]} [headerNames]
 * @returns {string}
 */
export function scrubText(text, knownSecrets = [], headerNames = []) {
  let out = scrubHeaderLines(String(text), normalizedHeaderNames(headerNames));
  for (const variant of expandSecretVariants(knownSecrets)) {
    out = out.split(variant).join(REDACTED);
  }
  out = out.replace(PEM_BLOCK_PATTERN, REDACTED).replace(URL_CREDS_SCRUB, `$1${REDACTED}@`);
  for (const { pattern } of SEVEN_PATTERN_FLOOR) {
    out = out.replace(new RegExp(pattern.source, "g"), REDACTED);
  }
  return out;
}

/**
 * Recursively scrub a parsed JSON value: strings and keys go through `scrubText`, and unconditional
 * auth headers (`Authorization`, `Proxy-Authorization`, `Cookie`, `Set-Cookie`, and configured
 * `headerNames`) have their values redacted regardless of length.
 * @param {unknown} value
 * @param {readonly KnownSecretInput[]} [knownSecrets]
 * @param {readonly string[]} [headerNames]
 * @returns {unknown}
 */
export function scrubJsonValue(value, knownSecrets = [], headerNames = []) {
  if (typeof value === "string") return scrubText(value, knownSecrets, headerNames);
  if (Array.isArray(value)) return value.map((item) => scrubJsonValue(item, knownSecrets, headerNames));
  if (value === null || typeof value !== "object") return value;
  const authHeaders = new Set(normalizedHeaderNames(headerNames));
  const rawName = /** @type {Record<string, unknown>} */ (value).name;
  const namesAuthHeader = typeof rawName === "string" && authHeaders.has(rawName.toLowerCase());
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    let key = scrubText(k, knownSecrets, headerNames);
    for (let n = 2; Object.hasOwn(out, key); n++) key = `${REDACTED}-${n}`;
    const isAuthValue = authHeaders.has(k.toLowerCase()) || (namesAuthHeader && k.toLowerCase() === "value");
    if (isAuthValue && v !== null && typeof v !== "boolean") {
      out[key] = Array.isArray(v) ? v.map((item) => (item === null || typeof item === "boolean" ? item : REDACTED)) : REDACTED;
    } else {
      out[key] = scrubJsonValue(v, knownSecrets, headerNames);
    }
  }
  return out;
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
const OTHER_URL_TAIL = /([a-z][a-z0-9+.-]*:\/\/[^\s<>"'`?#]*)[?#][^\s<>"'`]*/gi;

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
 * ordering and alphanumeric/dot/hyphen/colon boundary guards. Call after `scrubText` and
 * `stripUrlQueries`.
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
  const pattern = new RegExp(`(?<![A-Za-z0-9._-])(?:${tokens.map(escapeRegex).join("|")})(?![A-Za-z0-9.:_-])`, "g");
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
