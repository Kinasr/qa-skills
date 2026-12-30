# Two-layer test design and interaction strategy

Read this before proposing the two-layer scenario split, when preparing `qa-filler` briefs, and
when reviewing drafted Test Cases before `qa.mjs design write`. Apply this built-in strategy before
project Conventions in `.qa/conventions.md` (`## General` and `## Test Design`) refine prose form.

## 1. Atomic and Multi-Rule Flow layers

Split a Feature's `.qa/features/<feature>/<scenario>.md` files across two complementary layers (`rules.md` in any casing is reserved for Feature Rules, never a scenario filename):

- **Atomic scenario files** (`<topic>.md` or `<rule-group>.md`): test one Rule's partitions,
  boundary limits, permissions, and negative conditions cleanly. Each Atomic case verifies a single
  target Rule (`verifies`), except a "Repeat for" table whose rows check different Rules, and lists
  setup or read-surface Rules separately under `requires` and `observed_via`.
- **Multi-Rule Flow scenario files** (`<journey>.md` or `flow-<name>.md`): test end-to-end user
  journeys or clusters of interacting Rules. Each Flow case verifies the interacting Rules
  together (`verifies`) and asserts only what the combined interaction produces, without repeating
  atomic checks already covered in Atomic files.

Size every Test Case in both layers as one manual pass from one starting setup.

## 2. File Header & Frozen v2 Case keys (`priority`, `verifies`, `requires`, `observed_via`, `automates`)

Do not add file-level YAML frontmatter to newly created v2 scenario files. Existing or migrated scenario files may carry a legacy header above `# <Scenario Title>` (`type`, `key`, `feature`), which the v2 parser ignores, `design classify-write` preserves automatically, and edits through `design write` should leave intact. Keep all Test Case metadata in the per-case fenced `yaml` blocks—every `### tc_<8> <Short Title>` block carries a fenced `yaml` block restricted to these keys:

- `priority:` (required on newly authored cases; uppercase scalar `P0 | P1 | P2 | P3`): static
  criticality of the Test Case. Never write a list (`[P0]` or `- P0`), lowercase (`p0`), empty
  value, or `null`.
- `verifies:` (required, block list of `rule_<8>`): Rules whose required behavior this case tests.
- `requires:` (optional, block list of `rule_<8>`): Rules that must hold for setup without being the
  behavior under test.
- `observed_via:` (optional, block list of `rule_<8>`): Rules describing the UI or API surface used
  to observe the expected outcome.
- `automates:` (optional, block list of `@AutomationKey` strings): omit during design unless preserving
  already-bound Automation keys on existing cases.

Write every list key (`verifies`, `requires`, `observed_via`, `automates`) as a YAML block list
(`- item`), never an inline `[...]` array, and never emit v1 keys (`roles`, `level`, `tags`,
`automatable`, `manual`, `review_by`, `tracker`, `suite_key`, `mirror`, `retired`, `covers`,
`relies_on`).

## 3. Actor-side prose and `As <Role>, ` prefix

- Start every Test Case's prose with `As <Role>, <action>` (for example, `As an admin, ...` or
  `As an unauthenticated user, ` / `As an unauthenticated visitor, ` for signed-out cases) so
  downstream execution resolves Roles from prose without YAML `roles:` keys.
- Write steps and expected results from the actor's side; name a UI control, selector, HTTP method,
  endpoint, status code, or payload field only when a governed Rule states that detail.
- Keep `**Preconditions.**`, `**Steps.**`, and `**Expected result.**` distinct and explicit.

## 4. Ambiguities, Rule conflicts, and Convention-implied claims

- Never invent missing behavior, guess how conflicting Rules interact, or turn a `.qa/conventions.md`
  style rule into a behavioral claim on the system under test.
- When a Convention or Rule interaction implies behavior not stated by any `rule_<8>`, leave it out
  of `.qa/features/<feature>/<scenario>.md` and surface it in chat as a **proposed Rule** for
  `/qa-deep-dive <feature>`.
- Continue proposing and writing all settled Atomic and Multi-Rule Flow cases while holding only the
  unresolved interaction cases until `/qa-deep-dive <feature>` settles the missing Rules.

## 5. Inline sibling duplicate checks

Before running `qa.mjs design write --input <file>`, compare every newly drafted Test Case against
existing sibling Case summaries from `qa.mjs design brief <feature>` and across concurrent
`qa-filler` replies:

- Flag two cases as duplicates when they share `verifies` Rules, starting actor/Role, preconditions,
  and expected outcome without testing a distinct partition or interaction path.
- Merge or drop redundant drafts inline; keep a second case only when setup, Role, or interaction
  behavior differs meaningfully.

## 6. Priority assignment and re-classification

Assign uppercase scalar `priority: P0 | P1 | P2 | P3` using the built-in rubric returned by
`qa.mjs design brief` / `qa.mjs design classify-brief`, overriding tiers only when `.qa/conventions.md`
defines custom guidance under `## Test Design` (`### Priority` or `### Priority Rubric`):

- `P0`: release-blocking critical-path journey (core end-to-end happy path or revenue/data-loss
  blocker); keep `P0` scarce.
- `P1`: major functionality (high-impact path, permissions/security, data integrity invariant, or
  major failure mode; default tier for security checks unless overridden).
- `P2`: normal coverage (standard edge case, boundary condition, or validation error).
- `P3`: minor coverage (rare corner case, cosmetic UI check, or low-impact fallback).

When backfilling or re-calibrating existing suites:

1. Start with `design classify-brief --summary-only` (optionally scoped to `<feature>`, adding
   `--all` when re-calibrating already-classified cases), then fetch pages via
   `design classify-brief [<feature>] [--all] --limit 50 --offset <m>`.
2. Present bounded human-in-the-loop chat diff cards of 25–50 cases per batch, leading with proposed
   `P0` cases, showing each case's ID, title, current vs. proposed priority, and concise rubric
   rationale.
3. After explicit engineer confirmation, apply `{ "updates": [{ "id": "tc_<8>", "priority": "P0" | "P1" | "P2" | "P3" }] }`
   (passing `"overwrite": true` in the JSON payload only when overwriting already-classified cases is
   confirmed) via `design classify-write --input <file>`.
