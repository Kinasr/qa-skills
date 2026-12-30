# Drift check on pull requests

`qa.mjs drift` checks one pull request without a model. It answers one question: does `.qa/` still
match itself, your test code and your application? It changes no branch, posts nothing, and writes
nothing in `.qa/` except to [repair a write that was cut off](support.md#interrupted-qa-writes).
[docs/cli.md](cli.md) lists its options.

Two workflow files to copy are below. **They have not yet been proven in a live GitHub Actions run**
([support matrix](support.md#drift-check-in-github-actions)).

## What it reports

| Result | Covers |
| --- | --- |
| **Failure** | Graph errors and graph files that cannot be read; a case bound to an automation key that isn't in the code; duplicate or malformed keys (on an [agent-assisted stack](support.md#agent-assisted-stacks) a repeated key only warns) |
| **Could not be checked** | Something you configured that the run can't check, such as a missing parser or a git ref that was not fetched |
| **Warning** | Affected cases with no verdict; graph warnings; tests without a key; keys no case claims; Rules without a case; changed code no active audit covers |
| **Skipped** | No test stack; what an agent-assisted stack can't tell; a base with no v2 `.qa/`; a base whose own graph is broken, so the pull request that repairs it can pass; no application code supplied |

- It checks the whole tree, so a problem from before the pull request counts too.
- It exits `0` when it passes, warnings included, `1` for a failure or anything that could not be
  checked, and `2` for wrong usage.
- Where the report names a Rule by ID, it also shows the Rule's title when one is known.
- `--warn-only` turns failures into warnings. What could not be checked still exits `1`.
- An affected case stops being listed once `/qa-impact` has stored a verdict for the change. Its
  dismissed cases are only counted.

## Changed Rule links

A diff shows a moved link as two IDs. The report lists what differs between the merge base and the
checked-out `.qa/`:

- Each case whose `verifies`, `requires` or `observed_via` links changed, with every Rule removed
  or added. A new or deleted case is listed with all of its links.
- Changed `depends_on` links, under the Rule that holds them.
- Each Rule whose title changed, once, with its old and new title. A rename alone lists no case.

A removed link shows the Rule's title at the merge base, an added one its title on your branch.
Reordering a list is not a change. These entries are information only: they are not warnings and
never change the exit code. The list is left out when affected cases can't be worked out, and the
report says why.

## Possibly affected Rules and cases

When you supply application code, the report looks up each changed file in every audit, active and
archived, and lists the Rules those audits touched with the cases linked to them.

A match only means **possibly affected**. An audit records which files and which Rules one task
touched, not which file belongs to which Rule, so one that touched ten files and five Rules
connects all of them. Each entry names its files and task IDs so you can judge it.

- A match needs the same source repository and the same path. A renamed file matches under its old
  path.
- Rules with the most changed files come first, up to 20, with the total.
- A case already reached by a changed Rule is left out here, because that is the stronger signal.
- Rules that depend on a match are not added.
- These entries never change the exit code.
- With no match, the report says so. Code no active audit covers is still listed as a warning.

## What it compares with

Each repository is compared from its merge base, so work that lands on the base after your branch
started is not reported as yours. The report names every ref, its commit and why it was picked.

- **The `.qa/` repository:** `--base`, then `qa_default_branch_pattern`, then `qa_default_branch`,
  then the repository's default branch.
- **An application repository:** `--source-base`, then the entry's `default_branch` in
  `source_repos`, then the repository's default branch. An entry with `same_repo: true` uses the
  `.qa/` base.

## Settings

All three are optional and go in `.qa/project.md`:

```yaml
qa_default_branch: develop
qa_default_branch_pattern: "release/[0-9]+[.][0-9]+"
ticket_key_pattern: "[A-Z]+-[0-9]+"
```

- `qa_default_branch`: the branch `.qa/` work merges into, when it isn't the repository's default.
- `qa_default_branch_pattern`: a regular expression for the whole branch name, when that branch
  changes with each release. The highest version wins (`release/1.10` over `release/1.9`). With no
  match, `qa_default_branch` is used.
- `ticket_key_pattern`: a regular expression for the ticket keys in your branch names. Without it,
  a key looks like `DEMO-123`.

## Companion branches

When `.qa/` has its own repository, `drift branch --source-branch <name>` prints the `.qa/` branch
to check an application branch against: the one carrying the same ticket key, or the default branch
when there is none. When several carry it, the one with the latest commit wins and the others are
named. It only reads; your workflow switches the branch.

## Workflow: the `.qa/` repository, or a monorepo

Failures block the pull request once you make the job a required check.

```yaml
name: QA drift check
on: pull_request
permissions:
  contents: read
jobs:
  drift:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          path: repo
          fetch-depth: 0
          persist-credentials: false
      - uses: actions/checkout@v4
        with:
          repository: Kinasr/qa-skills
          ref: vX.Y.Z
          path: qa-skills
          persist-credentials: false
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - name: Install the parser
        working-directory: repo
        run: npm ci --ignore-scripts
      - name: Check
        working-directory: repo
        env:
          BASE: ${{ github.base_ref }}
        run: |
          node ../qa-skills/plugin/scripts/qa.mjs drift --base "origin/$BASE" --out "$RUNNER_TEMP/drift.md"
      - name: Show the report
        if: always()
        run: |
          if [ -f "$RUNNER_TEMP/drift.md" ]; then cat "$RUNNER_TEMP/drift.md" >> "$GITHUB_STEP_SUMMARY"; fi
```

**Monorepo:** the same file also checks your application code once `.qa/project.md` declares it:

```yaml
source_repos:
  - slug: app
    same_repo: true
```

## Workflow: a separate application repository

This one uses `--warn-only`, because the author can't fix `.qa/` from an application pull request.
It still fails when something could not be checked.

```yaml
name: QA drift check
on: pull_request
permissions:
  contents: read
jobs:
  skipped:
    if: github.event.pull_request.head.repo.full_name != github.repository
    runs-on: ubuntu-latest
    steps:
      - name: Say why
        run: |
          echo "QA drift check skipped: a pull request from a fork can't read the .qa/ repository." >> "$GITHUB_STEP_SUMMARY"
  drift:
    if: github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          path: app
          fetch-depth: 0
          persist-credentials: false
      - uses: actions/checkout@v4
        with:
          repository: example-org/demo-qa
          token: ${{ secrets.QA_REPO_TOKEN }}
          path: qa
          fetch-depth: 0
          persist-credentials: false
      - uses: actions/checkout@v4
        with:
          repository: Kinasr/qa-skills
          ref: vX.Y.Z
          path: qa-skills
          persist-credentials: false
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - name: Switch to the companion branch
        working-directory: qa
        shell: bash
        env:
          HEAD_REF: ${{ github.head_ref }}
        run: |
          git remote set-head origin "$(git branch --show-current)"
          node ../qa-skills/plugin/scripts/qa.mjs drift branch --source-branch "$HEAD_REF" | tee "$RUNNER_TEMP/branch.json"
          git switch --detach "$(node -p 'JSON.parse(fs.readFileSync(0, "utf8")).qa_branch.commit' < "$RUNNER_TEMP/branch.json")"
      - name: Install the parser
        working-directory: qa
        run: npm ci --ignore-scripts
      - name: Check
        working-directory: qa
        env:
          BASE: ${{ github.base_ref }}
          HEAD_REF: ${{ github.head_ref }}
        run: |
          node ../qa-skills/plugin/scripts/qa.mjs drift --source "api=../app" --source-base "api=origin/$BASE" --source-branch "$HEAD_REF" --warn-only --out "$RUNNER_TEMP/drift.md"
      - name: Show the report
        if: always()
        run: |
          if [ -f "$RUNNER_TEMP/drift.md" ]; then cat "$RUNNER_TEMP/drift.md" >> "$GITHUB_STEP_SUMMARY"; fi
```

Replace `example-org/demo-qa` with your `.qa/` repository, and `api` with its `slug` in
`source_repos`.

**Token.** When the `.qa/` repository is private, create a fine-grained token that can only read
that repository's contents, and save it as the `QA_REPO_TOKEN` secret here. When it is public,
remove the `token` line, the `skipped` job and the `if` on `drift`.

**Forks.** GitHub gives a fork's pull request no secrets, so it can't read a private `.qa/`
repository. The `skipped` job says so in the job summary. Dependabot pull requests have the same
limit: add the secret to Dependabot's secrets too, or their check fails.

## Before you copy either file

- Replace `vX.Y.Z` with a `Kinasr/qa-skills` release tag that has `qa.mjs drift`: any after
  `v0.18.0`. Keep it pinned, and update it on purpose.
- Keep `fetch-depth: 0`. A shallow checkout has no merge base, and the check exits `1`.
- Keep the install step only for a TypeScript or JavaScript stack, whose parser is your project's
  own `typescript`. Use your package manager's equivalent of `npm ci`, and run it in `stack.root`.
- Keep branch names in `env`, as shown. Written straight into `run`, a branch name could run
  commands.
