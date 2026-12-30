// @ts-check
// Leaf Access-note validator and secret scanner shared by `access-read.mjs`, `v2/write-qa.mjs`,
// and `v2/access.mjs` without importing `v2/` or `header-credential.mjs`.
import {
  ACCESS_TRAIN_KEY,
  NO_LOGIN_VIA,
  PASSWORD_VIA,
  cliLoginUser,
  expandMatch,
  headerCredential,
  isCredentialHeaderName,
  isHeaderCredentialScheme,
  isHeaderCredentialSource,
  isMatchPrefix,
  isNoLogin,
  isRepoRelativePath,
  signInUrl,
} from "./access-note.mjs";
import { credentialIn, secretsIn } from "./credentials.mjs";
import { isMap, parseYaml } from "./dialect.mjs";
import { PATTERN } from "./keys.mjs";
import { keyedHeading, normalizeText, splitFile } from "./markdown.mjs";

/** @import { KnownSecretInput } from "./credentials.mjs" */

/**
 * Structured refusal returned by Access validation and secret scanning.
 * @typedef {{ code: string, hint: string, [fact: string]: unknown }} AccessValidationRefusal
 */

/**
 * Validated Access note entry extracted from `.qa/access.md` or `.qa/access.local.md`. A port range
 * in `match` is read into one prefix for each port, and `ranged` marks the note that had one.
 * @typedef {{ key: string, title: string, line: number, data: Record<string, unknown>, ranged?: boolean }} ValidatedAccessNote
 */

/**
 * Entry passed to `checkAccessCoherence`.
 * @typedef {{ key: string, rel: string, line: number, data: Record<string, unknown> }} AccessCoherenceNote
 */

/**
 * Result returned by `validateAccessDocument`.
 * @typedef {{ ok: true, notes: ValidatedAccessNote[] } | { ok: false, refusal: AccessValidationRefusal }} AccessValidationResult
 */

/** @type {RegExp} */
export const ACCESS_VIA = new RegExp(`^(?:mcp:[a-z0-9_-]+|cli:[a-z0-9_-]+|${NO_LOGIN_VIA})$|${PASSWORD_VIA.source}`);

// It finds `://` first and looks back for the scheme: from the scheme on, one long unbroken word takes minutes.
/** @type {RegExp} */
export const URL_QUERY_CREDENTIAL =
  /:\/\/(?<=[a-z][a-z0-9+.-]*:\/\/)[^\s<>"'`]*[?#](?:[^\s<>"'`]*&)?(?:token|access[-_]?token|id[-_]?token|refresh[-_]?token|api[-_]?key|api[-_]?token|auth[-_]?token|oauth[-_]?token|private[-_]?token|secret|client[-_]?secret|password|passwd|pwd|pass|auth|authorization|session|session[-_]?id|sid|signature|credential|jwt|private[-_]?key|bearer|x-api-key|x-goog-(?:signature|credential)|x-amz-(?:signature|security-token|credential))=[^\s&#<>"'`]/i;

/**
 * @param {string} code
 * @param {string} hint
 * @param {Record<string, unknown>} [extra]
 * @returns {AccessValidationRefusal}
 */
function makeRefusal(code, hint, extra = {}) {
  return { code, ...extra, hint };
}

/**
 * Runs centralized secret scanning (`credentialIn`, URL-query credential checks, and optional
 * YAML `secretsIn`) and returns a `secret_detected` refusal if any credential is found.
 * @param {string} relPath
 * @param {string} content
 * @param {readonly KnownSecretInput[]} knownSecrets
 * @param {unknown} [yamlData]
 * @returns {AccessValidationRefusal | null}
 */
export function scanTextForSecrets(relPath, content, knownSecrets, yamlData = undefined) {
  const cred = credentialIn(content, knownSecrets);
  if (cred !== null) {
    return makeRefusal("secret_detected", `File \`${relPath}\` appears to contain ${cred}; remove it before writing.`, {
      path: relPath,
      detector: "credentialIn",
    });
  }
  if (URL_QUERY_CREDENTIAL.test(content)) {
    return makeRefusal("secret_detected", `File \`${relPath}\` contains a URL with credential query/fragment parameters; remove them before writing.`, {
      path: relPath,
      detector: "url_query",
    });
  }
  if (yamlData !== undefined) {
    const yamlSecrets = secretsIn(yamlData, knownSecrets);
    if (yamlSecrets.length > 0) {
      return makeRefusal(
        "secret_detected",
        `File \`${relPath}\` contains a credential in YAML (${yamlSecrets[0].why}); reference \`env:NAME\` or \`auth:KEY\` instead.`,
        {
          path: relPath,
          detector: "secretsIn",
          field: yamlSecrets[0].path || yamlSecrets[0].key,
        },
      );
    }
  }
  return null;
}

/**
 * Validates one Access note's YAML fields using `access-note.mjs` primitives without cross-note state.
 * @param {string} key
 * @param {Record<string, unknown>} data
 * @param {number} line
 * @returns {AccessValidationRefusal | null}
 */
export function validateAccessNoteData(key, data, line) {
  const noLogin = isNoLogin(data);
  if (!Array.isArray(data.match) || data.match.length === 0 || data.match.some((m) => !isMatchPrefix(m))) {
    return makeRefusal("access_invalid", `Access note \`${key}\` needs a non-empty \`match\` list of \`tracker:\` or \`url:\` prefixes.`, {
      key,
      line,
      field: "match",
    });
  }
  if (data.header_via === undefined && data.via === undefined) {
    return makeRefusal("access_invalid", `Access note \`${key}\` needs \`via\` (or \`header_via\` for a Header-only note).`, {
      key,
      line,
      field: "via",
    });
  }
  if (data.via !== undefined && (typeof data.via !== "string" || !ACCESS_VIA.test(data.via))) {
    return makeRefusal("access_invalid", `Access note \`${key}\` has invalid \`via\`.`, {
      key,
      line,
      field: "via",
    });
  }
  if (noLogin) {
    if (typeof data.role !== "string" || data.role.trim() === "" || data.role !== data.role.trim()) {
      return makeRefusal("access_invalid", `Signed-out Access note \`${key}\` (\`via: none\`) requires a non-empty \`role\`.`, {
        key,
        line,
        field: "role",
      });
    }
    if (data.header_via !== undefined || data.expired_via !== undefined) {
      return makeRefusal("access_invalid", `Signed-out Access note \`${key}\` cannot declare \`header_via\` or \`expired_via\`.`, {
        key,
        line,
        field: "via",
      });
    }
    if (isMap(data.identifiers) && (data.identifiers.user !== undefined || data.identifiers.login_state !== undefined)) {
      return makeRefusal("access_invalid", `Signed-out Access note \`${key}\` cannot declare \`identifiers.user\` or \`identifiers.login_state\`.`, {
        key,
        line,
        field: "identifiers",
      });
    }
  }
  if (typeof data.via === "string" && data.via.startsWith("file:")) {
    const fileRel = data.via.slice("file:".length);
    const urlsOnly = data.match.every((m) => typeof m === "string" && m.startsWith("url:"));
    if (!isRepoRelativePath(fileRel) || !cliLoginUser(data) || !urlsOnly) {
      return makeRefusal("access_invalid", `Access note \`${key}\` with \`file:\` needs a repo-relative path, \`identifiers.user\`, and \`url:\` prefixes.`, {
        key,
        line,
        field: "via",
      });
    }
  }
  if (data.header_via !== undefined) {
    const ids = isMap(data.identifiers) ? data.identifiers : {};
    const urlsOnly = data.match.every((m) => typeof m === "string" && m.startsWith("url:"));
    if (!isHeaderCredentialSource(data.header_via) || !isCredentialHeaderName(ids.header) || !isHeaderCredentialScheme(ids.scheme) || !urlsOnly || headerCredential(data) === null) {
      return makeRefusal("access_invalid", `Access note \`${key}\` has invalid \`header_via\` or \`identifiers.header\`/\`scheme\` configuration.`, {
        key,
        line,
        field: "header_via",
      });
    }
  }
  if (data.expired_via !== undefined && (!isHeaderCredentialSource(data.expired_via) || data.header_via === undefined)) {
    return makeRefusal("access_invalid", `Access note \`${key}\` \`expired_via\` requires \`header_via\` and \`auth:KEY\`/\`env:NAME\`.`, {
      key,
      line,
      field: "expired_via",
    });
  }
  if (isMap(data.identifiers)) {
    if (data.identifiers.login_state !== undefined && !isRepoRelativePath(data.identifiers.login_state)) {
      return makeRefusal("access_invalid", `Access note \`${key}\` \`identifiers.login_state\` must be a repo-relative path.`, {
        key,
        line,
        field: "identifiers.login_state",
      });
    }
    if (data.identifiers.sign_in_urls !== undefined) {
      const urls = data.identifiers.sign_in_urls;
      if (!Array.isArray(urls) || urls.length === 0 || urls.some((u) => signInUrl(u) === null)) {
        return makeRefusal("access_invalid", `Access note \`${key}\` \`identifiers.sign_in_urls\` must list valid HTTP(S) URLs without credentials.`, {
          key,
          line,
          field: "identifiers.sign_in_urls",
        });
      }
    }
  }
  if (data.role !== undefined && (typeof data.role !== "string" || data.role.trim() === "" || data.role !== data.role.trim())) {
    return makeRefusal("access_invalid", `Access note \`${key}\` \`role\` must be a trimmed non-empty string.`, {
      key,
      line,
      field: "role",
    });
  }
  return null;
}

/**
 * The refusal of a port range in a shared Access note.
 * @param {string} key
 * @param {number} line
 * @returns {AccessValidationRefusal}
 */
export const sharedRangeRefusal = (key, line) =>
  makeRefusal("access_invalid", `Access note \`${key}\` has a port range in \`match\`, which only the git-ignored \`.qa/access.local.md\` may hold.`, { key, line, field: "match" });

/**
 * Reads the port ranges of a note's `match` (ADR-0093): only `.qa/access.local.md` may hold one, and
 * a note with one names its login page by path, since a full URL is on a single port.
 * @param {string} relPath
 * @param {string} key
 * @param {Record<string, unknown>} data
 * @param {number} line
 * @returns {{ data: Record<string, unknown>, ranged: boolean } | { refusal: AccessValidationRefusal }}
 */
function expandNoteRanges(relPath, key, data, line) {
  const expanded = expandMatch(data.match);
  if ((!expanded.ok || expanded.ranged) && relPath !== "access.local.md") {
    return { refusal: sharedRangeRefusal(key, line) };
  }
  if (!expanded.ok) {
    return { refusal: makeRefusal("access_invalid", `Access note \`${key}\` has an invalid port range in \`${expanded.prefix}\`: ${expanded.reason}.`, { key, line, field: "match" }) };
  }
  if (!expanded.ranged) return { data, ranged: false };
  const loginUrl = isMap(data.identifiers) ? data.identifiers.login_url : undefined;
  if (loginUrl !== undefined && (typeof loginUrl !== "string" || !/^\/(?![/\\])/.test(loginUrl))) {
    return {
      refusal: makeRefusal("access_invalid", `Access note \`${key}\` covers a port range, so \`identifiers.login_url\` must be a path such as \`/login\`: a full URL is on one port.`, { key, line, field: "identifiers.login_url" }),
    };
  }
  return { data: { ...data, match: expanded.match }, ranged: true };
}

/**
 * Checks all three cross-note coherence invariants across `{ key, rel, line, data }` entries,
 * citing both `rel:line` locations: (1) duplicate `(role, match)` prefix, (2) shared
 * `identifiers.login_state`, and (3) shared `(origin, identifiers.user)`.
 * @param {readonly AccessCoherenceNote[]} notes
 * @returns {AccessValidationRefusal | null}
 */
export function checkAccessCoherence(notes) {
  /** @type {Map<string, { key: string, rel: string, line: number }>} */
  const seenPrefixes = new Map();
  /** @type {Map<string, { key: string, rel: string, line: number }>} */
  const claimedStates = new Map();
  /** @type {Map<string, { key: string, rel: string, line: number }>} */
  const claimedUsers = new Map();

  for (const note of notes) {
    const { key, rel, line, data } = note;
    if (isMap(data.identifiers)) {
      if (typeof data.identifiers.login_state === "string" && data.identifiers.login_state.trim() !== "") {
        const claim = data.identifiers.login_state;
        const owner = claimedStates.get(claim);
        if (owner && owner.key !== key) {
          return makeRefusal(
            "access_invalid",
            `Access note \`${key}\` (${rel}:${line}) shares \`identifiers.login_state\` with \`${owner.key}\` (${owner.rel}:${owner.line}).`,
            {
              path: rel,
              key,
              line,
              field: "identifiers.login_state",
              related: [`${owner.rel}:${owner.line}`],
            },
          );
        }
        claimedStates.set(claim, { key, rel, line });
      }
      if (typeof data.identifiers.user === "string" && data.identifiers.user.trim() !== "") {
        const matchList = Array.isArray(data.match) ? data.match : [];
        for (const m of matchList) {
          if (typeof m !== "string" || !m.startsWith("url:")) continue;
          let origin = null;
          try {
            origin = new URL(m.slice(4)).origin;
          } catch {
            origin = null;
          }
          if (!origin) continue;
          const claim = `${origin}\n${data.identifiers.user}`;
          const owner = claimedUsers.get(claim);
          if (owner && owner.key !== key) {
            return makeRefusal(
              "access_invalid",
              `Access note \`${key}\` (${rel}:${line}) shares \`identifiers.user\` on \`${origin}\` with \`${owner.key}\` (${owner.rel}:${owner.line}).`,
              {
                path: rel,
                key,
                line,
                field: "identifiers.user",
                related: [`${owner.rel}:${owner.line}`],
              },
            );
          }
          claimedUsers.set(claim, { key, rel, line });
        }
      }
    }

    const roleKey = typeof data.role === "string" ? data.role : "";
    const matchList = Array.isArray(data.match) ? data.match : [];
    for (const m of matchList) {
      const prefixKey = `${roleKey}\n${String(m)}`;
      const owner = seenPrefixes.get(prefixKey);
      if (owner) {
        const detail = owner.key === key
          ? `at ${owner.rel}:${owner.line}`
          : `with \`${owner.key}\` (${owner.rel}:${owner.line})`;
        return makeRefusal(
          "access_invalid",
          `Access note \`${key}\` (${rel}:${line}) duplicates match prefix \`${String(m)}\` for the same role ${detail}.`,
          {
            path: rel,
            key,
            line,
            field: "match",
            related: [`${owner.rel}:${owner.line}`],
          },
        );
      }
      seenPrefixes.set(prefixKey, { key, rel, line });
    }
  }
  return null;
}

/**
 * Parses and validates `.qa/access.md` or `.qa/access.local.md` structure and secret gates,
 * returning parsed note entries on success or an `access_invalid` / `access_local_invalid` /
 * `secret_detected` refusal.
 * @param {string} relPath
 * @param {string} content
 * @param {readonly KnownSecretInput[]} knownSecrets
 * @returns {AccessValidationResult}
 */
export function validateAccessDocument(relPath, content, knownSecrets) {
  /** @param {AccessValidationRefusal} refusal @returns {AccessValidationResult} */
  const failDoc = (refusal) => ({
    ok: false,
    refusal: relPath === "access.local.md" && refusal.code === "access_invalid"
      ? { ...refusal, code: "access_local_invalid" }
      : refusal,
  });

  const textSecret = scanTextForSecrets(relPath, content, knownSecrets);
  if (textSecret !== null) return failDoc(textSecret);

  const normalized = normalizeText(content);
  const doc = splitFile(normalized);
  if (!doc.frontmatter) {
    return failDoc(makeRefusal("access_invalid", `File \`${relPath}\` must start with YAML frontmatter (\`type: access\`, \`key: access\`).`, {
      path: relPath,
    }));
  }
  const fm = parseYaml(doc.frontmatter.text, doc.frontmatter.firstLine);
  if (fm.errors.length > 0) {
    return failDoc(makeRefusal("access_invalid", `File \`${relPath}\` has invalid YAML frontmatter.`, {
      path: relPath,
      line: fm.errors[0].line,
    }));
  }
  const fmSecret = scanTextForSecrets(relPath, "", knownSecrets, fm.data);
  if (fmSecret !== null) return failDoc(fmSecret);

  if (fm.data.type !== "access" || (fm.data.key !== undefined && fm.data.key !== ACCESS_TRAIN_KEY)) {
    return failDoc(makeRefusal("access_invalid", `File \`${relPath}\` must declare \`type: access\` and \`key: access\`.`, {
      path: relPath,
    }));
  }

  /** @type {Set<string>} */
  const seenKeys = new Set();
  /** @type {ValidatedAccessNote[]} */
  const notes = [];

  for (let i = 0; i < doc.elements.length; i++) {
    const el = doc.elements[i];
    if (el.kind !== "heading" || el.level !== 3) continue;
    const heading = keyedHeading(el.text);
    if (!heading || !PATTERN.acc.test(heading.key)) {
      return failDoc(makeRefusal("access_invalid", `Heading at line ${el.line} in \`${relPath}\` must use \`### acc_<slug>: <what it reaches>\`.`, {
        path: relPath,
        line: el.line,
      }));
    }
    if (seenKeys.has(heading.key)) {
      return failDoc(makeRefusal("access_invalid", `Duplicate Access note key \`${heading.key}\` in \`${relPath}\`.`, {
        path: relPath,
        line: el.line,
        key: heading.key,
      }));
    }
    seenKeys.add(heading.key);

    const nextEl = doc.elements[i + 1];
    if (!nextEl || nextEl.kind !== "fence" || nextEl.lang !== "yaml") {
      return failDoc(makeRefusal("access_invalid", `Access note \`${heading.key}\` at line ${el.line} requires a fenced \`yaml\` block.`, {
        path: relPath,
        line: el.line,
        key: heading.key,
      }));
    }
    const parsed = parseYaml(nextEl.text, nextEl.firstLine);
    if (parsed.errors.length > 0) {
      return failDoc(makeRefusal("access_invalid", `Access note \`${heading.key}\` has invalid YAML at line ${parsed.errors[0].line}.`, {
        path: relPath,
        line: parsed.errors[0].line,
        key: heading.key,
      }));
    }
    const noteSecret = scanTextForSecrets(relPath, "", knownSecrets, parsed.data);
    if (noteSecret !== null) return failDoc(noteSecret);

    const ranges = expandNoteRanges(relPath, heading.key, parsed.data, el.line);
    if ("refusal" in ranges) return failDoc({ ...ranges.refusal, path: relPath });
    const { data, ranged } = ranges;
    const noteProblem = validateAccessNoteData(heading.key, data, el.line);
    if (noteProblem !== null) return failDoc({ ...noteProblem, path: relPath });

    notes.push({ key: heading.key, title: heading.text, line: el.line, data, ...(ranged && { ranged }) });
  }

  const coherence = checkAccessCoherence(notes.map((n) => ({ key: n.key, rel: relPath, line: n.line, data: n.data })));
  if (coherence !== null) return failDoc(coherence);

  return { ok: true, notes };
}
