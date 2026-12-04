# Judging candidates

A verdict answers one question: could this Rule change make the case wrong? `confirmed` means it
could, and the engineer should look at the case. `dismissed` means it still holds; its reason says
why, in one sentence a reviewer can check against the Rule's `before` and `after`.

## Editorial edits

An edit is **editorial** when the Rule means the same thing after it as before: a reworded
statement, a fixed typo, a clearer elaboration, the same `depends_on` in a new order, or a Rule
moved to another Feature unchanged (`class: moved`). Dismiss an editorial Rule once, as a trigger
Rule, with a reason naming the edit ("statement reworded, same 24-hour limit").

An edit is not editorial when it changes a number, a limit, a condition, an actor, an outcome or a
dependency. Confirm the trigger Rule, then dismiss single cases that do not touch the changed part.
A `removed` Rule is never editorial: every case that verified it has lost its Rule.

## Actions

The `edge` that reaches a case sets its action, and each action asks a narrower question.

- **`logic_regression`** (`verifies`): the case checks the Rule's behaviour. Confirm it whenever
  the Rule's meaning changed.
- **`setup_review`** (`requires`): the case needs the Rule only to set up its starting state.
  Confirm it when the change alters that state or how to reach it; dismiss it when the case's setup
  still works ("setup creates a captured charge; the capture window does not affect it").
- **`assertion_review`** (`observed_via`): the case observes its result through the Rule. Confirm
  it when the change alters what the case would see or how it sees it; dismiss it when the
  observation is the same.

## Hop 2 and beyond

`min_hop` counts the `depends_on` links between the trigger Rule and the Rule that reaches the
case. At hop 2 and beyond, the change usually reaches the case only in name, and the list can run
long. Judge these candidates through their trigger Rule and the Rule at the end of the `path`, and
give a case its own verdict only when it reads the changed part. In the report, count them by
action and trigger Rule ("12 assertion_review cases at hop 2+, through rule_bbbbbbbb, dismissed:
they observe the confirmation page, not the capture window"), and list by name only the confirmed
ones.
