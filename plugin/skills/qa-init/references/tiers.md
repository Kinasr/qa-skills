# Picking and verifying Tier model labels

A **Tier** binds a delegation weight in `.qa/project.md` (`schema_version: 10`) under `tiers`:

- `deep`: hard judgement and auditing
- `standard`: test case filling and design
- `light`: noisy fetching and read-only probes

Any omitted Tier defaults to `inherit` (the session's own model).

Before writing an explicit model label other than `inherit` into `tiers`, verify each distinct
label once by spawning one lightweight in-session subagent with that model and a short echo
check. If the harness refuses the label or the check fails, ask the engineer whether to pick
another label or fall back to `inherit` before running `qa.mjs init apply --input <file>`.
