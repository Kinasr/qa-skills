# Adopting manual cases

The source is an export file or a tracker query. This works on any stack or none: no test code is read
or changed, and no Automation key is drawn. The Invariants hold, and these steps replace the ones in the
skill.

## Reading the source (Step 1)

Run `adopt brief <feature> --manual`. Then read the source yourself, since `qa.mjs` neither parses exports
nor calls a tracker:

- **An export file**, whatever its format.
- **A tracker query**, with your own read access. When it doesn't show you the steps and expected results,
  say so and ask for an export file.

Take the cases in the folder, section, label or query the engineer named. Otherwise propose the ones that
belong to the Feature and say how you chose; ask when that isn't clear. Skip each case whose ID
`recorded_ids` already holds, ignoring case and surrounding spaces (an entry naming another `system` is
another case's ID). Ask which is right when the source holds one ID twice. Take at most 25 source cases
into the batch and keep the rest for the next one.

Done when you have counted the cases found and those skipped, and can state each chosen case's setup,
steps and expected result.

## Judging a case (Step 2)

A row says what the source case says, worded as Step 2 of the skill words a test's row, and reuses an
existing Rule the same way. A case is **not adopted** when it:

- has no clear expected result, such as "works correctly", unless the engineer supplies one;
- contradicts an existing Rule. The Rule wins: show both side by side and point to
  `/qa-deep-dive <feature>`;
- is marked obsolete or retired in the source;
- is in a row the engineer dropped, or whose question they left unanswered;
- says what an existing Test Case already says, and its ID can't become that case's tracker key (below).

**Secrets:** write a password, token or other secret as the Role's (`the Librarian's password`) or a
placeholder, everywhere: the table, the input file and your replies.

One source case that checks several things becomes several Test Cases.

Done when every chosen case is a row or listed as not adopted with its reason.

## Where the source ID is kept

Every new case records its ID. `tracker` and `bug_publish` in `.qa/project.md` say where the project
publishes, and the brief says whether a tracker is configured.

- **The case is in the tracker the project publishes to:** its ID goes in `tracker_keys`. The case counts
  as published as written, so only a later change makes `/qa-publish` offer to update the original.
- **It is somewhere else, or no tracker is configured:** its text ends with a source line,
  `**Source.** <system>: <ID>`, on a line of its own. The system's name holds no colon, and stays the same
  in every batch.
- **You can't tell which:** ask in the table.
- **One source case became several:** one takes the tracker key, and each of the others names the ID on a
  source line.

An existing Test Case takes a tracker key only when it has none. `adopt write` never rewrites it, so it
can't take a source line.

## The table (Step 3)

Above it, show how you read each column or field of the source, with one example case as the source has
it and as you would write it. Then one row per new case:

| Column | Holds |
|---|---|
| Source | ID and title |
| Rule | The new Rule's whole statement, or the existing `rule_<8>` and its title |
| Test Case | The new case's title and expected result, or the existing `tc_<8>` and its title |
| Priority | The suggested `P0`–`P3` |
| Unclear | A question for the engineer |

With the table:

- warn that old cases may be out of date, and that confirming a row makes its Rule official;
- list the cases not adopted, with the reason for each;
- list the new cases whose source names no setup, say they will be written with no Preconditions, and ask
  for any setup the source left out;
- list the cases where you replaced a secret, without repeating it, and say you may have missed one;
- show which case keeps the ID where one source case became several.

Ask for corrections, answers and confirmation in one reply.

## Writing (Step 4)

Mint the IDs and send one input with no `tests`, `source_hashes`, `source_edits` or `target`.
`adopt write` works out the sidecar's published digests itself.

```json
{
  "feature": "<feature>",
  "rules": [
    { "id": "rule_<8>", "title": "<Short Title>", "statement": "<The whole claim.>" }
  ],
  "cases": [
    {
      "id": "tc_<8>",
      "path": "features/<feature>/<scenario>.md",
      "title": "<Short Title>",
      "priority": "P1",
      "verifies": ["rule_<8>"],
      "body": "As <Role>, <action>.\n\n**Preconditions.**\n- ...\n\n**Steps.**\n1. ...\n\n**Expected result.**\n..."
    }
  ],
  "tracker_keys": { "tc_<8>": "<source ID>" },
  "expect_hashes": {}
}
```

For a case with no setup in the source or the engineer's reply, write `- None.` under
`**Preconditions.**`.

Copy `expect_hashes` from the brief. A refusal writes nothing. While the rows stay as confirmed, correct
what it names and send again without a new confirmation. A tracker key refused as held, retired or former
means its source case is already recorded: leave that row out and say so. When a file changed since the
brief, start again from Step 1.

## The report (Step 5)

- Give the number of source cases found, adopted, skipped as already recorded, and left out, and say that
  these counts are yours and the tool didn't check them.
- List each written `.qa/` path to review and commit, and each case not adopted with its reason.
- For each tracker key, say that the original's wording wasn't changed and may differ.
- Name the limits: you read the columns, a secret in the steps may have been missed, attachments and
  images were not copied, and a manual case proves nothing until it is run.
- Recommend `/qa-execute <feature>`. When cases remain, offer the next batch, which starts again from
  Step 1.
