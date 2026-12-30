# Running against another Target instance

A Target may list several ports in `.qa/project.local.md`, one for each running copy of the app. Each port
position is one **Target instance**, and `--port <n>` pins the whole Run to it: the other Targets move to the
port at the same position. Without `--port` the Run uses the Targets' normal origins.

## Choose the port

Take the port from the engineer. When they describe a copy without its port, ask which port it runs on. A
refused port comes back with the declared ones: offer those, or `/qa-init` to declare another.

## Ask once which build is running

The CLI can't tell which branch a port serves, so for any port but the normal one, settle it before you run
`execute plan`:

1. **The conversation already names the checkout:** offer that folder and let the engineer confirm it.
2. **Otherwise** ask which folder the app was started from.
3. **The engineer doesn't know the branch:** ask what to call this Run, suggesting the task ID when there is one.

A confirmed folder goes in as `--source <slug>=<path>`, with the slug it has in `source_repos` or a short one
for the app, and the CLI reads the branch, the commit and any uncommitted changes from it. A name the engineer
gives goes in as `--run-name <text>`, in their words. Pass one or the other. When they skip both, plan the Run
without them.

Only a folder the engineer confirmed counts as the build. A branch they type is at most a name, and the checkout
mapped in `.qa/project.local.md` may be on another branch than the running app.

## Run again

`--rerun <execution-path>` stays on the port its record names, so leave `--port` out. Pass on the returned
reminder to check that the port still serves the same branch, and ask about the build again, offering the name
the record holds.

## Report

On the pre-run Card and in the closing report, show the returned line about which build was tested. Say that the
record can't be used as release proof, because nothing shows which build ran.
