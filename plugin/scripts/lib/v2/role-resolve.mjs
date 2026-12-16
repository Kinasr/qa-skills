// @ts-check
// Pure 3-tier Role resolution for v2 `/qa-execute` (Wave 4 PR 3):
// filters `.qa/access.md` notes by `--target` origin, then resolves:
//   (1) `--role <name>` (`role_unknown` if missing on target)
//   (2) `As <Role>, ` actor-lead (including canonical `As an unauthenticated user,` /
//       `As an unauthenticated visitor,`), whole-token Case prose, then `verifies` Rules fallback
//       only when Case prose has no match (`role_ambiguous` on multi-match)
//   (3) `--default-role <name>`, `--unauthenticated`, or a single role-less default note
//       (`role_required` if none).

/**
 * Minimal Access note shape consumed by `resolveCaseRole`.
 * @typedef {{
 *   key: string,
 *   role?: string,
 *   match?: readonly string[] | unknown,
 *   via?: string | unknown,
 *   header_via?: string | unknown,
 *   [key: string]: unknown,
 * }} AccessNoteLike
 */

/**
 * Minimal Rule context consumed for Tier 2 `verifies` fallback.
 * @typedef {{
 *   id?: string,
 *   title?: string,
 *   statement?: string,
 *   elaboration?: string,
 * }} VerifiesRuleContext
 */

/**
 * Tier that produced a resolved Role outcome.
 * @typedef {(
 *   "flag_role" |
 *   "case_actor_lead" |
 *   "case_unauthenticated" |
 *   "case_prose" |
 *   "rule_prose" |
 *   "flag_default_role" |
 *   "flag_unauthenticated" |
 *   "default_note"
 * )} RoleResolutionTier
 */

/**
 * Refusal codes emitted by `resolveCaseRole`.
 * @typedef {"role_unknown" | "role_required" | "role_ambiguous"} RoleRefusalCode
 */

/**
 * Refusal returned when Role resolution fails closed.
 * @typedef {{
 *   code: RoleRefusalCode,
 *   hint: string,
 *   [fact: string]: unknown,
 * }} RoleRefusal
 */

/**
 * Resolved Role and Access note binding for one Case against a target origin.
 * @typedef {{
 *   kind: "role" | "default_note" | "unauthenticated",
 *   role: string | null,
 *   note: AccessNoteLike | null,
 *   tier: RoleResolutionTier,
 * }} RoleResolution
 */

/**
 * Input to `resolveCaseRole`.
 * @typedef {{
 *   notes: readonly AccessNoteLike[],
 *   targetOrigin: string,
 *   caseText?: string,
 *   caseTitle?: string,
 *   verifiesRules?: readonly VerifiesRuleContext[],
 *   role?: string,
 *   defaultRole?: string,
 *   unauthenticated?: boolean,
 * }} ResolveCaseRoleInput
 */

/**
 * Result of `resolveCaseRole`.
 * @typedef {{ ok: true, resolution: RoleResolution } | { ok: false, refusal: RoleRefusal }} ResolveRoleResult
 */

/** @type {readonly RoleRefusalCode[]} */
export const ROLE_REFUSAL_CODES = Object.freeze([
  "role_unknown",
  "role_required",
  "role_ambiguous",
]);

const URL_HOST_ONLY = /^url:https?:\/\/[^/?#]+$/;
const CASE_HEADING_PREFIX = /^###\s+tc_[^\s]+\s*/;
const AS_ACTOR_LEAD = /(?:^|[\r\n]|(?:\*\*|\d+\.|[-*])\s+|[.!?]\s+)\s*As\s+([^,\r\n]{1,80}),/g;
const UNAUTHENTICATED_ACTOR = /^(?:an?\s+)?unauthenticated\s+(?:user|visitor)$/i;
const UNAUTHENTICATED_NOTE_TOKEN = /^(?:unauthenticated(?:\s+(?:user|visitor))?|anonymous(?:\s+(?:user|visitor))?|anon|guest|visitor|public)$/i;
const LEADING_ARTICLE = /^(?:a|an|the)\s+/i;
const NO_LOGIN_VIA = "none";

/**
 * Finds a matching `via: none` Access note for signed-out execution without inventing a login
 * when multiple unrelated `via: none` notes coexist on the target origin.
 * @param {readonly AccessNoteLike[]} targetNotes
 * @param {string | undefined} [actorHint]
 * @returns {AccessNoteLike | null}
 */
function findUnauthenticatedNote(targetNotes, actorHint) {
  const noLoginNotes = targetNotes.filter((n) => n?.via === NO_LOGIN_VIA);
  if (noLoginNotes.length === 0) return null;

  /** @param {AccessNoteLike} note */
  const noteRoleNorm = (note) => (typeof note.role === "string" ? note.role.trim().replace(/[_-]+/g, " ") : "");
  /** @param {AccessNoteLike} note */
  const noteKeyNorm = (note) => note.key.replace(/^acc[_-]?/i, "").replace(/[_-]+/g, " ").trim();

  const aliasMatches = noLoginNotes.filter((note) => {
    const roleNorm = noteRoleNorm(note);
    return (roleNorm !== "" && UNAUTHENTICATED_NOTE_TOKEN.test(roleNorm))
      || UNAUTHENTICATED_NOTE_TOKEN.test(noteKeyNorm(note));
  });

  if (aliasMatches.length === 1) return aliasMatches[0];
  if (aliasMatches.length > 1) {
    const hint = actorHint?.trim().toLowerCase();
    if (hint) {
      const exact = aliasMatches.filter((n) => {
        const r = noteRoleNorm(n).toLowerCase();
        const k = noteKeyNorm(n).toLowerCase();
        return r === hint || k === hint || r.includes(hint) || k.includes(hint);
      });
      if (exact.length === 1) return exact[0];
    }
    return null;
  }

  const roleLess = noLoginNotes.filter((note) => noteRoleNorm(note) === "");
  return roleLess.length === 1 ? roleLess[0] : null;
}

/**
 * Normalizes a target URL or origin string to its `protocol//host[:port]` origin, or `null`.
 * @param {unknown} originOrUrl
 * @returns {string | null}
 */
export function normalizeTargetOrigin(originOrUrl) {
  if (typeof originOrUrl !== "string" || originOrUrl.trim() === "") return null;
  try {
    const parsed = new URL(originOrUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Whether an Access note `match` prefix covers `uri` (matching `access-read.mjs:covers`).
 * @param {string} prefix
 * @param {string} uri
 * @returns {boolean}
 */
function coversPrefix(prefix, uri) {
  if (!uri.startsWith(prefix)) return false;
  return !URL_HOST_ONLY.test(prefix) || uri.length === prefix.length || /[/:?#]/.test(uri[prefix.length]);
}

/**
 * Ranks how strongly an Access note matches `targetOrigin`:
 * -1 = does not match origin; >= 0 = matches origin (higher means root-covering with longer prefix).
 * @param {AccessNoteLike} note
 * @param {string} normalizedOrigin
 * @returns {number}
 */
function noteOriginRank(note, normalizedOrigin) {
  const matches = Array.isArray(note.match) ? note.match : [];
  const rootUri = `url:${normalizedOrigin}/`;
  let bestRank = -1;
  for (const raw of matches) {
    if (typeof raw !== "string" || !raw.startsWith("url:")) continue;
    let parsed;
    try {
      parsed = new URL(raw.slice(4));
    } catch {
      continue;
    }
    if (parsed.origin !== normalizedOrigin) continue;
    const rank = coversPrefix(raw, rootUri) ? 10000 + raw.length : raw.length;
    if (rank > bestRank) bestRank = rank;
  }
  return bestRank;
}

/**
 * Filters Access notes to those whose `match` prefixes target `targetOrigin`.
 * @param {readonly AccessNoteLike[]} notes
 * @param {string} targetOrigin
 * @returns {AccessNoteLike[]}
 */
export function filterNotesByOrigin(notes, targetOrigin) {
  const normalizedOrigin = normalizeTargetOrigin(targetOrigin);
  if (!normalizedOrigin) return [];
  return notes.filter((note) => noteOriginRank(note, normalizedOrigin) >= 0);
}

/**
 * Extracts Case prose + optional title from a raw `### tc_<8>` block, stripping any fenced YAML
 * metadata blocks so rule/automation IDs are never matched as prose tokens.
 * @param {string} rawBlock
 * @returns {string}
 */
export function extractCaseProse(rawBlock) {
  const lines = rawBlock.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  /** @type {string[]} */
  const out = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!inFence) {
      const open = line.match(/^(`{3,}|~{3,})/);
      if (open) {
        inFence = true;
        fenceChar = open[1][0];
        fenceLen = open[1].length;
        continue;
      }
      if (i === 0 && CASE_HEADING_PREFIX.test(line)) {
        const title = line.replace(CASE_HEADING_PREFIX, "").trim();
        if (title) out.push(title);
        continue;
      }
      out.push(line);
    } else {
      const close = new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`);
      if (close.test(line)) {
        inFence = false;
      }
    }
  }
  return out.join("\n").trim();
}

/**
 * @param {string} text
 * @returns {string}
 */
function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Picks the best matching note for a Role on `normalizedOrigin`, preferring root-covering notes.
 * @param {readonly AccessNoteLike[]} notes
 * @param {string} normalizedOrigin
 * @returns {AccessNoteLike}
 */
function pickBestNote(notes, normalizedOrigin) {
  let best = notes[0];
  let bestRank = noteOriginRank(best, normalizedOrigin);
  for (let i = 1; i < notes.length; i++) {
    const rank = noteOriginRank(notes[i], normalizedOrigin);
    if (rank > bestRank) {
      best = notes[i];
      bestRank = rank;
    }
  }
  return best;
}

/**
 * Builds role index and role-less default note list from origin-filtered Access notes.
 * @param {readonly AccessNoteLike[]} targetNotes
 * @param {string} normalizedOrigin
 * @returns {{
 *   roleList: string[],
 *   roleNotes: Map<string, AccessNoteLike>,
 *   lowerMap: Map<string, string[]>,
 *   roleLessNotes: AccessNoteLike[],
 * }}
 */
function indexTargetNotes(targetNotes, normalizedOrigin) {
  /** @type {Map<string, AccessNoteLike[]>} */
  const byRole = new Map();
  /** @type {AccessNoteLike[]} */
  const roleLessNotes = [];
  for (const note of targetNotes) {
    if (typeof note.role === "string" && note.role.trim() !== "") {
      const role = note.role.trim();
      const list = byRole.get(role) ?? [];
      list.push(note);
      byRole.set(role, list);
    } else {
      roleLessNotes.push(note);
    }
  }
  /** @type {Map<string, AccessNoteLike>} */
  const roleNotes = new Map();
  /** @type {Map<string, string[]>} */
  const lowerMap = new Map();
  for (const [role, list] of byRole) {
    roleNotes.set(role, pickBestNote(list, normalizedOrigin));
    const lower = role.toLowerCase();
    const entries = lowerMap.get(lower) ?? [];
    entries.push(role);
    lowerMap.set(lower, entries);
  }
  return {
    roleList: [...roleNotes.keys()],
    roleNotes,
    lowerMap,
    roleLessNotes,
  };
}

/**
 * Matches a candidate Role name against `roleNotes` (exact case first, then case-insensitive).
 * @param {string} candidate
 * @param {Map<string, AccessNoteLike>} roleNotes
 * @param {Map<string, string[]>} lowerMap
 * @returns {string[]}
 */
function lookupRoleCandidate(candidate, roleNotes, lowerMap) {
  const trimmed = candidate.replace(/\s+/g, " ").trim();
  if (!trimmed) return [];
  if (roleNotes.has(trimmed)) return [trimmed];
  return lowerMap.get(trimmed.toLowerCase()) ?? [];
}

/**
 * Extracts `As <Actor>, ` leads from Case prose and resolves them against `roleNotes` or
 * canonical unauthenticated phrasing.
 * @param {string} prose
 * @param {Map<string, AccessNoteLike>} roleNotes
 * @param {Map<string, string[]>} lowerMap
 * @returns {{ roles: string[], unauthenticated: boolean, unauthenticatedHint?: string }}
 */
function matchActorLeads(prose, roleNotes, lowerMap) {
  /** @type {Set<string>} */
  const roles = new Set();
  let unauthenticated = false;
  /** @type {string | undefined} */
  let unauthenticatedHint;
  for (const match of prose.matchAll(AS_ACTOR_LEAD)) {
    const rawActor = match[1].replace(/\s+/g, " ").trim();
    if (!rawActor) continue;
    if (UNAUTHENTICATED_ACTOR.test(rawActor)) {
      unauthenticated = true;
      unauthenticatedHint ??= rawActor.split(/\s+/).pop();
      continue;
    }
    let matched = lookupRoleCandidate(rawActor, roleNotes, lowerMap);
    if (matched.length === 0 && LEADING_ARTICLE.test(rawActor)) {
      matched = lookupRoleCandidate(rawActor.replace(LEADING_ARTICLE, ""), roleNotes, lowerMap);
    }
    for (const r of matched) roles.add(r);
  }
  return { roles: [...roles], unauthenticated, ...(unauthenticatedHint && { unauthenticatedHint }) };
}

/**
 * Matches known Roles as whole tokens inside `text` (exact-case preferred when ambiguous only by case).
 * @param {string} text
 * @param {readonly string[]} roleList
 * @returns {string[]}
 */
function matchWholeTokenRoles(text, roleList) {
  if (!text.trim() || roleList.length === 0) return [];
  /** @type {string[]} */
  const matched = [];
  for (const role of roleList) {
    const pattern = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegex(role)}(?![A-Za-z0-9_-])`, "i");
    if (pattern.test(text)) {
      matched.push(role);
    }
  }
  return matched;
}

/**
 * Resolves a Test Case's Role and Access note deterministically against `.qa/access.md` notes
 * filtered by `targetOrigin`.
 * @param {ResolveCaseRoleInput} input
 * @returns {ResolveRoleResult}
 */
export function resolveCaseRole(input) {
  const normalizedOrigin = normalizeTargetOrigin(input.targetOrigin);
  const targetNotes = normalizedOrigin ? filterNotesByOrigin(input.notes, normalizedOrigin) : [];
  const { roleList, roleNotes, lowerMap, roleLessNotes } = indexTargetNotes(
    targetNotes,
    normalizedOrigin ?? "",
  );

  // Tier 1: explicit `--role <name>` override.
  if (input.role !== undefined) {
    const requested = input.role.trim();
    const matched = lookupRoleCandidate(requested, roleNotes, lowerMap);
    if (matched.length === 1) {
      const role = matched[0];
      return {
        ok: true,
        resolution: {
          kind: "role",
          role,
          note: roleNotes.get(role) ?? null,
          tier: "flag_role",
        },
      };
    }
    if (matched.length > 1) {
      return {
        ok: false,
        refusal: {
          code: "role_ambiguous",
          role: requested,
          candidates: matched,
          hint: `Multiple Access notes on ${normalizedOrigin ?? input.targetOrigin} match Role \`${requested}\`: ${matched.join(", ")}.`,
        },
      };
    }
    return {
      ok: false,
      refusal: {
        code: "role_unknown",
        role: requested,
        target_origin: normalizedOrigin ?? input.targetOrigin,
        available_roles: roleList,
        hint: `Role \`${requested}\` has no Access note covering ${normalizedOrigin ?? input.targetOrigin}.`,
      },
    };
  }

  // Tier 2: Case prose (`As <Role>, ` actor-lead, then whole-token Case prose), then `verifies` Rules fallback.
  const proseParts = [input.caseTitle ?? "", extractCaseProse(input.caseText ?? "")]
    .map((s) => s.trim())
    .filter(Boolean);
  const prose = proseParts.join("\n");

  if (prose) {
    const leads = matchActorLeads(prose, roleNotes, lowerMap);
    if (leads.unauthenticated && leads.roles.length === 0) {
      const unauthNote = findUnauthenticatedNote(targetNotes, leads.unauthenticatedHint);
      return {
        ok: true,
        resolution: {
          kind: "unauthenticated",
          role: typeof unauthNote?.role === "string" && unauthNote.role.trim() ? unauthNote.role.trim() : null,
          note: unauthNote,
          tier: "case_unauthenticated",
        },
      };
    }
    if (leads.unauthenticated && leads.roles.length > 0) {
      return {
        ok: false,
        refusal: {
          code: "role_ambiguous",
          candidates: ["unauthenticated", ...leads.roles],
          hint: `Case prose mixes unauthenticated phrasing with named Role(s): ${leads.roles.join(", ")}.`,
        },
      };
    }
    if (leads.roles.length === 1) {
      const role = leads.roles[0];
      return {
        ok: true,
        resolution: {
          kind: "role",
          role,
          note: roleNotes.get(role) ?? null,
          tier: "case_actor_lead",
        },
      };
    }
    if (leads.roles.length > 1) {
      return {
        ok: false,
        refusal: {
          code: "role_ambiguous",
          candidates: leads.roles,
          hint: `Case prose names multiple actor Roles: ${leads.roles.join(", ")}. Pass \`--role <name>\` to disambiguate.`,
        },
      };
    }

    const proseMatches = matchWholeTokenRoles(prose, roleList);
    if (proseMatches.length === 1) {
      const role = proseMatches[0];
      return {
        ok: true,
        resolution: {
          kind: "role",
          role,
          note: roleNotes.get(role) ?? null,
          tier: "case_prose",
        },
      };
    }
    if (proseMatches.length > 1) {
      return {
        ok: false,
        refusal: {
          code: "role_ambiguous",
          candidates: proseMatches,
          hint: `Case prose mentions multiple Roles (${proseMatches.join(", ")}). Pass \`--role <name>\` or open with \`As <Role>, \`.`,
        },
      };
    }
  }

  // Tier 2 fallback: `verifies` Rules only when Case prose had no match.
  const ruleCorpus = (input.verifiesRules ?? [])
    .flatMap((rule) => [rule.title ?? "", rule.statement ?? "", rule.elaboration ?? ""])
    .map((s) => s.trim())
    .filter(Boolean)
    .join("\n");
  if (ruleCorpus) {
    const ruleMatches = matchWholeTokenRoles(ruleCorpus, roleList);
    if (ruleMatches.length === 1) {
      const role = ruleMatches[0];
      return {
        ok: true,
        resolution: {
          kind: "role",
          role,
          note: roleNotes.get(role) ?? null,
          tier: "rule_prose",
        },
      };
    }
    if (ruleMatches.length > 1) {
      return {
        ok: false,
        refusal: {
          code: "role_ambiguous",
          candidates: ruleMatches,
          hint: `Verified Rules mention multiple Roles (${ruleMatches.join(", ")}). Pass \`--role <name>\` or name the Role in Case prose.`,
        },
      };
    }
  }

  // Tier 3: `--default-role <name>`, `--unauthenticated`, or single role-less default note.
  if (input.defaultRole !== undefined) {
    const requested = input.defaultRole.trim();
    const matched = lookupRoleCandidate(requested, roleNotes, lowerMap);
    if (matched.length === 1) {
      const role = matched[0];
      return {
        ok: true,
        resolution: {
          kind: "role",
          role,
          note: roleNotes.get(role) ?? null,
          tier: "flag_default_role",
        },
      };
    }
    if (matched.length > 1) {
      return {
        ok: false,
        refusal: {
          code: "role_ambiguous",
          role: requested,
          candidates: matched,
          hint: `Multiple Access notes on ${normalizedOrigin ?? input.targetOrigin} match \`--default-role ${requested}\`: ${matched.join(", ")}.`,
        },
      };
    }
    return {
      ok: false,
      refusal: {
        code: "role_unknown",
        role: requested,
        target_origin: normalizedOrigin ?? input.targetOrigin,
        available_roles: roleList,
        hint: `Default Role \`${requested}\` has no Access note covering ${normalizedOrigin ?? input.targetOrigin}.`,
      },
    };
  }

  if (input.unauthenticated === true) {
    const unauthNote = findUnauthenticatedNote(targetNotes);
    return {
      ok: true,
      resolution: {
        kind: "unauthenticated",
        role: typeof unauthNote?.role === "string" && unauthNote.role.trim() ? unauthNote.role.trim() : null,
        note: unauthNote,
        tier: "flag_unauthenticated",
      },
    };
  }

  if (roleLessNotes.length === 1) {
    return {
      ok: true,
      resolution: {
        kind: "default_note",
        role: null,
        note: roleLessNotes[0],
        tier: "default_note",
      },
    };
  }

  return {
    ok: false,
    refusal: {
      code: "role_required",
      target_origin: normalizedOrigin ?? input.targetOrigin,
      available_roles: roleList,
      hint: roleLessNotes.length > 1
        ? `Multiple role-less Access notes cover ${normalizedOrigin ?? input.targetOrigin}; pass \`--role <name>\`, \`--default-role <name>\`, or \`--unauthenticated\`.`
        : `Could not resolve a Role for ${normalizedOrigin ?? input.targetOrigin}; pass \`--role <name>\`, \`--default-role <name>\`, or \`--unauthenticated\`.`,
    },
  };
}
