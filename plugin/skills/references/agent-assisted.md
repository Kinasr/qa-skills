# Writing and repairing tests on an Agent-assisted stack

No adapter reads this stack's tests, so you do what an adapter does elsewhere: decide how a test is
written, how it carries its Automation key, and whether an edit keeps its meaning. The tool checks an
edit's effects, not its meaning.

## Follow the project's own tests

Read two or three tests near the one you write or repair, and copy how they are declared, named and set
up. Carry the key the way the project's test command selects it, such as a tag, a marker or a name. A key
that is only in a comment is found in the file, but its test never runs.

## Run one test

Use the test command from the brief (`/qa-codefix` only needs it to look closer at a failure):

1. Put the key where `{key}` is, and set the variables the brief lists.
2. Set `QA_RESULTS_FILE` to a new file in an OS temp or scratch directory.
3. Read the key's `status` in that file. The file decides, not the exit code, and no entry means that no test
   with that key ran.

If there is no file, the results reporter is missing. Stop and recommend `/qa-init`, which adds it.

Tests run against the default target. When the brief names a `target` other than that, add
`"target": "<name>"` to the input of `codegen write` or `codefix verify`, so the tool runs them against the
same one. When you passed `--port` to the brief, or a repair brief returned a port, add `"port": <n>` too.

## What the tool refuses

- An edit outside `module_paths`, or one that adds a credential.
- An edit that removes an Automation key from a file, or leaves a key in one more place than before. Any text
  that matches the project's key pattern counts, also in a comment, so name a key only where its test is.
- An edit to a file that isn't UTF-8 text.
- A new link or a repair whose test doesn't pass when the tool runs it. It then undoes the edits it made.

Each test is a full run of the project's command, one after another. For a slow build, allow the call enough
time or hand over fewer keys: a call that is stopped halfway leaves its edits in place.

## What only you can hold

- Keep every assertion as strong as it was, every test running, and every name and structure as they are.
- Leave the results reporter and the test command as they are. They decide what a pass means, so a change to
  either goes to the engineer as its own question.

## In the report

Say what the tool did not check, as its result words it, and ask the engineer to review the diff for exactly
that. On any other stack, leave this out.
