# Adopting on an Agent-assisted stack

No adapter reads this stack's tests. You find the tests and write their keys, and `adopt write` runs each
keyed test once before linking it. To copy the project's test style, and to carry a key where its test
command selects it, read **Follow the project's own tests** in
[Writing and repairing tests on an Agent-assisted stack](../../references/agent-assisted.md).

## Finding the tests (Step 1)

The brief lists the text files in the test folders as `files`, each with the `keys` already in it. It
lists no tests.

- Read every page. When the engineer named files, only those are covered.
- Account for every listed file: it holds tests of this Feature, it doesn't, or it isn't a test file.
- When the framework can list its own tests without running them, compare that list with yours and explain
  every difference.
- A test that already carries a key is not part of the batch.
- When each run of the test command is slow, propose a smaller batch.

Done when every listed file is accounted for and every test of the Feature in them is chosen, already
keyed, or kept for a later batch.

## The table (Step 3)

Also say that each test will be run once before it is linked, on which target (the brief's `target` and the
origin in `test_command`), and that the tests may change data there.

## Writing (Step 4)

The command takes your exact edits in `source_edits`. An edit may only add text: whole lines, or a key
within a line. Give each test exactly one new key, in one place, on that test, and edit no file without one.
When the brief gives a `key_prefix_rule`, mint with a `--prefix` the project already uses for that area, and
ask when none fits.

The input differs from the one above: `tests` take no `line`, and `source_edits` and `target` are added. When you passed
`--port` to the brief, add the same `"port": <n>` beside `target`.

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
  "tests": [
    { "file": "<path>", "name": "<name>", "class": "<class>", "key": "<key>", "case": "tc_<8>" }
  ],
  "source_edits": [
    { "path": "<path>", "before": "<an exact, unique snippet>", "after": "<that snippet with the key added>" }
  ],
  "target": "<target>",
  "expect_hashes": {},
  "source_hashes": {}
}
```

The call runs the tests one after another, so give it time for all of them. One stopped halfway leaves its
edits in the files: take them out before sending it again.

Whatever it refuses, nothing is left changed. Go on without a new confirmation while the rows stay as
confirmed:

- **An edit is refused:** correct the edit and send the batch again.
- **Tests were skipped, blocked or gave no result:** leave out every one it names, with its edit and any
  Rule or Test Case only it needed, and send the rest.
- **The run itself is broken** (a build error, or no results file for any test): correct your edit if it
  caused that. Otherwise stop and recommend `/qa-init`.

## The report (Step 5)

- Name the linked tests whose `result` is not `passed` first. A failing test is linked, and may show a real
  bug.
- Show every line in `added_for_review` and ask the engineer to review it: a line you added without a key, or
  one of theirs you added a key to.
- Give the number of tests in each test file, and say that the count is yours and the tool didn't check it.
- Say what the tool did not check, as the result's `not_checked` words it.
- In place of the second Limit, say that each linked test ran once, and that this run is not release proof:
  `/qa-execute` or the team's CI provides that.
