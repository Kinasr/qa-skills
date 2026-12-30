# Hard areas: state, repeats, concurrency, permissions

Four areas where a plausible case can pass without checking the Rule. Cover what the Rules state; a
gap in them is a proposed Rule for `/qa-deep-dive <feature>`.

## Table or separate cases

Use one case with a "Repeat for" table when the Steps stay the same and only the data, Role or
outcome changes. Different Steps mean separate cases.

A table needs `schema_version: 11`. On an older project write one case per row, and tell the engineer
that `/qa-init` offers the move to 11.

## State machines

Cover both sides of the changes of state the Rules govern:

- **Allowed:** Preconditions name the starting state; the Expected result names the new one.
- **Refused:** start in a state that forbids the change; the Expected result names the refusal and
  the state left unchanged.

## Idempotency

The Steps send the same request twice, keeping whatever the Rule says makes it the same. The Expected
result says what the second one gets and how many effects exist afterwards, such as one charge.

## Concurrency

Truly simultaneous actions need an automated test: the Tester does one thing at a time, so a manual
case cannot make them collide. For a Rule about simultaneous actions, write no manual case. Tell the
engineer the Rule stays uncovered until a test sends the actions together, and that
`/qa-adopt <feature>` brings that test in. A case that acts one request after another covers only
what a Rule says about that order.

## Permission matrices

Write one case with a "Repeat for" table: one row per Role, and named outcomes such as `allowed` and
`denied`. A new Role is a new row, not a new case.

- The first column names the row; `<Role>` in the prose points to it.
- `Expected` holds an outcome name, each defined once as a `- name: text` bullet under Expected
  result. When every row has the same outcome, leave the column out and state that outcome.
- When rows check different Rules, add a `Rule` column naming them, each also in `verifies`.

````markdown
### tc_<8> Approve a payment by Role

```yaml
priority: P1
verifies:
  - rule_<8>
```

As <Role>, I approve a payment that waits for approval.

**Preconditions.**
- A payment waits for approval.

**Steps.**
1. As <Role>, open the payment and approve it.

**Repeat for.**

| Role | Expected |
| --- | --- |
| Checker | allowed |
| Maker | denied |

**Expected result.** The payment gives the outcome in the row.
- allowed: it shows as approved.
- denied: the approval is refused and it still waits for approval.
````
