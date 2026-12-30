# qa-skills

An agentic QA engineering framework: skills that turn requirements into durable feature knowledge and test cases,
backed by a durable markdown knowledge layer the agent consults when something changes.

## Language

### The knowledge layer

**Feature**:
A durable area of the system's behaviour, and the home of the knowledge about it. Bounded by the
reach of its Rules: two Test Scenarios belong to the same Feature if any one Rule could govern
both. Drawn by people, not inherited from a tracker's structure.
_Avoid_: group, suite, module, epic

**Rule**:
One addressable statement of required behaviour within a Feature. What a Test Case covers. Its
statement carries the whole claim; any elaboration beneath it explains, and never adds a claim.
A new Rule enters through `/qa-deep-dive`, or through Adopt from an existing test or manual case; only
`/qa-deep-dive` changes or retires one.
_Avoid_: requirement, behaviour, acceptance criterion

**Draft Rule**:
A bulk-table proposal from a Reference's constraint that becomes a Rule only on the engineer's
confirmation.
_Avoid_: Rule, requirement, accepted constraint

**Test Case**:
One manual pass: the claims about how the system under test should behave that a tester checks from
one setup in one run of steps, identified by its own key and carrying its own provenance and review
state. The atomic concept of the knowledge layer. Its summary is part of its claim, not a label for
it: a case that is a summary and nothing else still claims whatever that summary says.
_Avoid_: test, check, assertion

**Expected-result paragraph**:
The one named part of a Test Case's prose that states the outcome the case expects. Its absence is
what makes an Outcome gap.
_Avoid_: assertion, expected output, acceptance criterion

**Automation**:
One executable test in the code, identified by its own automation id. Automations and Test
Cases relate many-to-many. A test written once and run many times (parameterised, or generated
in a loop from a template title) is one Automation.
_Avoid_: test function, script, automated test case

**Automation run**:
One Automation's attempts within a `/qa-execute` Run, re-runs included. It can be Blocked before any
code starts, and it is never an Execution.
_Avoid_: test run, test pass, automated execution

**Automation result**:
The outcome of one Automation run: Passed, Failed, Flaky, or Blocked with its reason. An Automation
that was planned and gave no result is Incomplete, which proves nothing and replaces no earlier result.
It is neither an Execution result nor a Verdict.
_Avoid_: test status, execution result, verdict

**Automation gap**:
A Test Case with no Automation that is not marked `automation: never`: it still waits for a test. A
case marked `never` is not a gap.
_Avoid_: missing test, uncovered case

**Manual case**:
A Test Case a Tester performs by hand: one marked `automation: never`, which stays manual and takes
no Automation. A case with no Automation and no mark is run by hand too, but it is an Automation gap.
_Avoid_: automation-only case, unexecutable case, non-manual case

**Test Scenario**:
A named group of Test Cases that share a subject, and the unit one knowledge file holds. A subject
may be one Rule's partitions, a user journey, or a cluster of Rules that interact.
_Avoid_: test class, test group, suite

**Test level**:
The layer through which a Test Case exercises the system, such as UI or API, chosen from the
project's own list. A Test Case carries one or several only when its claim is bound to those
layers, such as a visual layout, a payload contract, or a denial that must hold on every layer;
otherwise it is a Layer-free case. Part of the claim when present; a Test Scenario carries none.
Never a Coverage category, and never a way of automating, such as a mocked UI.
_Avoid_: test type, layer, tier

**Execution mode**:
How a Test level is driven when its Test Cases run: through a browser, or by direct HTTP calls.
The project pairs each executable Test level with one mode, and two levels may share a mode.
_Avoid_: execution type, runner, wiring

**Layer-free case**:
A Test Case with no Test level: its claim is stated from the actor's side and holds on any one
layer that reaches it, so the layer is chosen when it is executed or automated.
_Avoid_: unleveled case, any-level case, generic case

**Functionality**:
A user-visible capability of a Feature, named as a verb phrase. The deep dive's working unit, and
never stored, except as a Deferred functionality.
_Avoid_: feature, use case, user story

**Coverage**:
_v1 only (retired in v2)._ The Feature's per-category record of what the deep dive considered, held as its `## Coverage`
section. It claims no behaviour.
_Avoid_: coverage matrix, coverage report, test plan

**Coverage category**:
_v1 only (retired in v2)._ A kind of behaviour every Feature is checked for, such as the happy path, permissions or input
validation. A checklist both the deep dive and design walk, never a way to store or split work:
every category ends covered, n/a with a reason, or awaiting a Rule, and the same floor list serves
every project, which a team may extend in `.qa/project.md` (`categories`, with retired keys kept
in `retired_categories`) but never shorten.
_Avoid_: test type, technique, checklist item

**Mirrored value**:
A value copied into the knowledge layer from an external tracker, kept so disagreements can be
seen. Recorded, never authoritative. In v1, a copy of a Tag or Custom field was a label copy: a
difference in it was overwritten by the next publish, never a Divergence.
_Avoid_: synced field, source of truth

**Mirror refresh**:
Copying the tracker's current values over the Mirrored values, done when the knowledge layer is
reconciled with the tracker and never as part of change impact. It rewrites only the copies, never
what the knowledge layer owns, so a disagreement survives it as a Divergence.
_Avoid_: sync, pull, import

**Tag**:
A label `/qa-publish` puts on a Test Case's tracker item when it publishes it, chosen by the team's
rules in `.qa/conventions.md`. Publishing only adds Tags, never removing one the item has, and a
changed rule reaches a published case the next time it is published. A Test Case holds no Tag of its
own, and no run or plan selects by Tag.
_Avoid_: label, marker, suite, Test level

**Untagged case**:
_v1 only (retired in v2, where no Test Case holds a Tag)._ A Test Case that carries no Tag.
Selecting by Tag never picks it; selecting by Test level alone still can. Not the same as an
unclassified case, which is missing a required Custom field.
_Avoid_: unclassified, unlabelled

**Custom field**:
_v1 only (retired in v2, whose Test Case keys are a closed list)._ A kind of label a project
declares for its Test Cases, with a description of what it means, a list of allowed values that may
grow and retire but never rename, and whether a case holds one or several. Never part of a case's
claim, so changing one never needs a Review. A case missing a required one is unclassified, never
invalid.
_Avoid_: metadata, annotation, attribute, Coverage category

**Role**:
A named kind of user of the system under test, carried on a Test Case as part of its claim, with
the tracker's copy kept beside it as a Mirrored value. Optional: a project whose users do not
differ declares none. The knowledge layer keeps only the list of legal role names and what the list
means; what a role may or may not do is behaviour, and lives as Rules in a Feature like any other
behaviour. A Test Case acts as each Role its `As <Role>,` leads name, with one login for each; where it
has such leads, a Role it only mentions is not logged in.
_Avoid_: persona, permission, user type

**Reference**:
Material a Feature's knowledge was derived from, recorded so the derivation can be traced back.
Always durable and resolvable from a fresh clone: a tracker key, a committed file, a source file, a
URL, or the person who settled it in conversation. A live running system is not one — nothing about
it can be cited later.
_Avoid_: input, link, attachment, context

**Parked question**:
_v1 only (retired in v2; replaced by `Q-xx` in `.qa/audits/`)._ A question raised while a Feature was being grilled that the person could not answer yet. Held in
the Feature as prose, never as a Rule, so it is never something a Test Case can cover or contradict.
Cleared by the run that answers it. A Feature's Parked questions may be Published to its tracker
References, where answers are gathered; they still come back only through a run that answers them.
_Avoid_: todo, open issue, backlog, open question (the heading of the section that holds them)

**Proposed Rule**:
_v1 only (retired in v2; replaced by `W-xx` audit findings)._ A behaviour that designing a Feature's Test Cases showed no Rule states, which the engineer chose to
keep in the Feature for a deep dive to settle. Held as prose, never as a Rule, so no Test Case can
cover or contradict it. Unlike a Parked question, nobody has been asked it yet. Cleared by the deep
dive that makes it a Rule, finds a Rule already states it, rejects it or parks it.
_Avoid_: design gap, missing Rule, suggested Rule

**Deferred functionality**:
_v1 only (retired in v2; replaced by `audit deferred`)._ A whole Functionality that belongs to a Feature but that the engineer chose to leave out of the
deep dive for now, recorded with its reason and the Reference it came from. Held in the Feature as
prose, never as a Rule or a Boundary: it claims no behaviour, so no Test Case can cover or
contradict it, and ownership stays with the Feature. The Feature's Coverage speaks only for what
was walked. Cleared only by a later deep dive that walks it, finds it a duplicate or misreading,
or replaces it with a Boundary.
_Avoid_: backlog, todo, out of scope, pending, non-goal

**Boundary**:
_v1 only (retired in v2)._ One addressable statement in a Feature that a named piece of behaviour is not this Feature's, naming
the Feature it belongs to when one exists. Never a Rule: it claims nothing about how the system
behaves, only where knowledge about it lives. Makes explicit an edge the reach of the Feature's
Rules would otherwise leave implied.
"Boundary test cases" means atomic cases over a limits Rule's stated edges, not a Boundary.
_Avoid_: out of scope, exclusion, non-goal

**Waiver**:
_v1 only (retired in v2)._ A Rule's recorded statement that it is deliberately left without a Test Case, and why. The Rule
still states required behaviour and can still be quoted or contradicted; only its coverage is
given up. A Waived Rule without a case is not a gap; one with a case is an Overreach.
_Avoid_: out of scope, skip, untested, exemption

**Dependency**:
A Rule's recorded statement that the behaviour it requires rests on a Rule of another Feature, its
Upstream Rule. Owned by the dependent Rule and part of its knowledge. It claims no behaviour of its
own, so it never makes two Rules incompatible: a Conflict still needs incompatible quoted claims.
A change to an Upstream Rule reaches every Feature downstream of it, however many Dependencies away.
In v2 it is declared as `depends_on` on the dependent Rule, listing the Rules it depends on, and may
name a Rule of any Feature, its own included.
_Avoid_: link, relation, shared rule, reference

**Upstream Rule**:
The Rule a Dependency names, in the Feature that holds it. Whoever depends on it is downstream; the
Upstream Rule itself does not record its dependents.
_Avoid_: parent rule, source rule, master rule

**Reliance**:
_v1 only (retired in v2; replaced by `requires` edges)._ A Test Case's recorded statement that its setup rests on a Rule it does not cover, such as a case
that prepares a 700-unit shipment under a maximum-shipment Rule; the Rule may sit in another
Feature. Optional and empty unless the
setup rests on one. Claims no behaviour of its own; a change to that Rule makes the case Stale.
_Avoid_: precondition, setup dependency, indirect cover

**Business question**:
A question about how the system under test should behave, asked of the knowledge layer and answered
by quoting its Rules, with each cited statement carrying how far it can be trusted. Answering is
retrieval, never a verdict. One the knowledge does not answer shows a gap, never something guessed
from the code or the tracker.
_Avoid_: open question, query, free-form question

**Convention**:
Plain-Markdown guidance in `.qa/conventions.md` under canonical `##` topic headings (`## General`,
`## Test Design` — optionally holding a `### Priority` or `### Priority Rubric` subsection for
team Test Case priority overrides — `## Test Code`, `## Test Data & Execution`, `## Bug Reports`,
`## Requirements & Deep Dive`, `## Audit`) that steers the *form* and *workflow* of what the agent
writes and how it prepares data or reports: case phrasing, test-code idioms, setup recipes,
bug-draft templates, or audit workflow, scope focus, and phrasing. Never a claim about how the
system under test behaves (that is a Rule), never overrides a Feature Rule, Framework Invariant, or
the Audit Authority Ladder, and never enters `/qa-impact` judge briefs. Held project-wide,
human-editable without frontmatter, and nothing in `.qa/features/` ever references one.
_Avoid_: rule, style guide, template, pattern

**Invariant**:
A statement a command makes about its own work that no Convention can change, such as writing the
tracker only through Publish. Every Invariant is either Enforced or Instructed.
_Avoid_: rule, guardrail, constraint

**Enforced Invariant**:
An Invariant held by the framework's code, which the model cannot get past. One is enforced only
when no human would catch its breach before it became durable or left the repo.
_Avoid_: hard rule, gate, guardrail

**Instructed Invariant**:
An Invariant stated as one line in a command's skill and followed by the model as an instruction,
because a human reviews what a breach would produce.
_Avoid_: soft rule, guideline, prompt rule

**Access note**:
How to reach one Application target that sits behind a login, held in
`.qa/access.md` (shared across the team, managed by `/qa-access`, or legacy `train/access.md` prior
to Schema 7) with optional checkout-local overrides or additions in git-ignored `.qa/access.local.md`
(ADR-0083) — its host, its auth method, which Auth file key, environment variable, or git-ignored
file carries the credential, non-secret identifiers, and where a person gets the credential. Never
the credential itself; matched to URL prefixes declared in `.qa/project.md` `targets` (or their
local overrides in `.qa/project.local.md`).
For the application under test, a saved login state or a user and password the CLI logs in with
(ADR-0019), a Header credential (ADR-0058), a login together with a Header credential, or, tagged
with a Role, `via: none` to log in as nobody: a Test Case carrying that Role opens with no login
(ADR-0063). A note may name the Role it logs in as; one with no Role is the default for its prefix,
and serves only Test Cases and `As a user,` steps that carry no Role. One note with a login is one test account; a no-login
note is no account at all.
_Avoid_: credentials, secrets, connection, environment, auto-login

**Auth file**:
One engineer's own, never-committed file of every test-account secret a project's Access notes name,
one key each; two notes may share a key. Filled in by hand from the Auth template (and any local
Access notes in `.qa/access.local.md`), once per clone, and shared by all its worktrees: a
worktree's own Auth file wins for the keys it sets (ADR-0060).
_Avoid_: secrets file, password file, .env

**Auth template**:
The committed copy of the Auth file with every value blank, listing each key the shared Access notes
in `.qa/access.md` need, the accounts it belongs to, and where to get its secret. Written by the
CLI from shared notes only (ADR-0083), never by hand.
_Avoid_: auth example, sample env

**Header credential**:
A static token or key the CLI adds as one named request header to a Tester's HTTP requests, read
from where its Access note says and never shown to the Tester. Never obtained by the framework:
the engineer supplies it.
_Avoid_: auth profile, bearer, API key (alone), token

**Credential variant**:
A deliberately wrong credential a Tester's request is sent with, to see the application refuse it:
`absent` (no credential at all), `invalid` (a value the CLI makes up) or `expired` (an expired one
the engineer supplies). Named in the case's steps; a wrong Role is never a Credential variant, but
a Test Case run as another Role.
_Avoid_: negative auth (alone), bad token, auth mode

### Change impact

**Verdict**:
_v1 only (retired in v2)._ The judge's answer for one selected Test Case in one run: Conflict or Current. Only the cases the
judge was given to judge get one, never a Context case; a Stale is raised by the Scan, never by a
Verdict.
_Avoid_: result, score, classification

**Finding**:
_v1 only (retired in v2 judge workflow; see Audit Report / White-box QA Risks for v2)._ A problem raised about a Test Case, or about its Feature when there is no case yet, for a person to
settle: a Conflict, a Stale, an Outcome gap, a Divergence or an Overreach. Settled by changing the
knowledge, by a Dismissal, or for a Stale by a person's statement that the case still holds; the
agent never clears one on its own. A judge's Current Verdict on a later run does clear a judged
Conflict on that case (ADR-0020).
_Avoid_: issue, alert, error

**Scan**:
_v1 only (retired in v2; replaced by `graph lint`)._ The mechanical, judgement-free pass over the knowledge layer and the code that finds Integrity
errors, Divergences, Outcome gaps, Review overdue cases, and the Stale cases the Affected Rules
raise. Never blocks, and never asks a judge.
_Avoid_: validation, lint, check

**Conflict**:
_v1 only (retired in v2)._ A Test Case whose claim cannot hold alongside a current Rule or another Test Case. Established
only by quoting both sides, and the quoted words themselves must be incompatible: an implication
read into them is not a Conflict. A Mirrored value is never a side; disagreeing with one is a
Divergence.
_Avoid_: breaks, contradiction, failure

**Stale**:
_v1 only (retired in v2)._ A Test Case that covers or relies on an Affected Rule, with no Conflict established. The case may
still be right. Raised mechanically and stored with its cause, since once the Watermark passes the
change only the stored finding remembers it. Stays open until a person states the case still holds,
dismisses it, or the case itself is edited; a later change adds a cause of its own rather than
reopening a settled one.
_Avoid_: outdated, expired, invalidated

**Outcome gap**:
A Test Case that states no expected outcome. Found mechanically, never by judgement, and fixed by
writing the outcome down. The case is still judged on whatever it does claim; the gap is about
what it leaves unsaid. Like an Automation gap, something missing rather than something wrong.
_Avoid_: unjudgeable, empty case, hollow case

**Divergence**:
A disagreement between the knowledge layer and an outside source of truth (the code, or a
Mirrored value). Not a Conflict: Conflicts are internal to the knowledge. Surfaced for a person to
settle; never corrected automatically, and never a reason to stop. A differing label copy (a Tag
or Custom field) is never one.
_Avoid_: conflict, drift, mismatch

**Overreach**:
_v1 only (retired in v2)._ Knowledge that lands where its Feature said it would not go: a Rule or Test Case about behaviour a
Boundary hands elsewhere, or a Test Case covering a Waived Rule. Not a Conflict: a Boundary or a
Waiver claims nothing about the system, so there is no incompatible claim to quote. Settled by
moving the knowledge, withdrawing the Boundary or Waiver, or a Dismissal.
_Avoid_: out of scope, violation, scope breach

**Owner**:
The one side (the knowledge layer, the code, or the tracker) whose value for a given field counts.
The knowledge layer owns intent; the code owns what runs; the tracker owns its own fields. Every
field has exactly one Owner.
_Avoid_: source of truth, master, authority

**Review**:
A person's recorded statement that they stand behind a Test Case as it is encoded here, pinned to
the version they read. Absent until given, and never written by an agent. Its absence is the normal
state, not a defect: what a claim is worth day to day is read from its provenance.
_Avoid_: approval, sign-off, verification

**Reject**:
The review outcome that removes a Test Case outright, available only while it has no Tracker key.
A case holding a tracker key can only be corrected or Retired, never rejected.
_Avoid_: delete, discard, decline

**Review overdue**:
A Test Case whose review date has passed. A reminder only; the passing of time never makes a
case Stale.
_Avoid_: stale, expired

**Watermark**:
_v1 only (retired in v2)._ The commit at which a Feature's changes were last assessed. The sole baseline for change impact:
any change since it in the Feature's impact projection — its stripped knowledge without `## Coverage`
and without `coverage_digest` — is a candidate, so a Coverage-only change makes none; Bookkeeping
never counts. It advances only once every Stale the Affected Rules raise is stored and every
selected Test Case was judged; it certifies that, not that every case was read. It names a commit
that exists in history.
A finding carried forward from an earlier run keeps the commit it was found at; it does not move
with the Watermark. Like every commit pin, it records a digest of the impact projection it
compares, so after a squash or rebase merge it re-anchors to the commit whose knowledge matches
(ADR-0033).
_Avoid_: revision, version, timestamp, last-run

**Impact forecast**:
_v1 only (retired in v2; replaced by deterministic `qa.mjs impact`)._ A proposed sort of the Rules a change may reach into Changes, May change and Unaffected, put to a
person to confirm before any Rule is edited. A conversation-time proposal: the Rule edits it leads
to are the record. Only the person's confirmed answer for each Rule whose statement was edited, and
whether they widened it, is kept in the change's run dir, and a Settlement is refused without it.
_Avoid_: impact analysis, rule triage, prediction

**Quick path**:
_v1 only (retired in v2)._ Taking a small change to an existing Feature from its References to settled, written Test Cases in
one conversation, rather than through a deep dive and design. Chosen by the change's size: once the
confirmed scope grows past the project's threshold, the change is handed to a deep dive.
_Avoid_: fast track, shortcut, light dive

**Settlement**:
_v1 only (retired in v2; replaced by `qa.mjs audit settle`)._ Walking a Feature's open Findings and due Reviews with the engineer until each has an answer, then
recording the answers: Dismissals, Reviews, edits and retirements. It judges before it records, so
no Test Case is certified unjudged, and it never writes a Rule.
_Avoid_: resolution, cleanup, triage (one step of the walk)

**Checkpoint**:
_v1 only (retired in v2)._ A commit at a fixed point in a change's run, made as the Commit mode says, which the run waits for:
the first after the Rule edits, so the Stale cases they raise are stored against a commit; the
second once settlement is done and the cases are written, which advances the Watermark.
_Avoid_: save point, snapshot

**Commit mode**:
_v1 only (retired in v2 under universal `noGitCommit`)._ How a command treats the commit of the files it wrote, chosen once for the whole project. `print`
gives the engineer the commit to make themselves, and is what a project that never chose has. `ask`
asks at that point and makes the commit on a yes. `auto` makes it without asking, except on the
default branch, with no branch checked out, or where the default branch cannot be told, where it
asks instead. It never reaches the commits of a test-code pull request (ADR-0062).
_Avoid_: auto commit, commit flag, commit option

**Uncited case**:
A Test Case that names no Rule it covers, whatever its Reliance holds, so no change to its own
Feature's Rules can make it Stale. Reported so its links can be filled in; not a Finding.
_Avoid_: unlinked case, orphan case, untraced case

**Uncovered Rule**:
A Rule that no Test Case `verifies` (reported by `qa.mjs graph lint`).
_Avoid_: coverage gap, rule gap, missing case

**Affected Rule**:
_v1 only (retired in v2)._ A Rule changed since a Feature's Watermark, or one downstream of a changed Rule through
Dependencies, however many away. Any edit to a Rule counts: its statement, elaboration, Waiver or
Dependency. The Test Cases that cover or rely on one are Stale.
_Avoid_: changed rule, impacted rule, touched rule

**Change bundle**:
_v1 only (retired in v2)._ What a judge is given about a change, alongside the selected Test Cases it is judging: every Rule
that governs them in full, the other Rules as their statement; the diff since the Watermark; and
the full text of any Test Case the diff touched, and the **Context cases** of the unit's selected
cases. On a first assessment, a Boundary change, or a new or widened Rule, the selection is the
whole Feature. Assembled so both sides of a Conflict can be quoted.
_Avoid_: context, payload, prompt

**Context case**:
_v1 only (retired in v2)._ A Test Case of another scenario file of the same Feature that shares a governing Rule with a case a
judge unit is judging, so the selection chose it too. The unit's brief carries it read-only, with its
Key and text and no Verdict asked: a Conflict may name it as its other side, and the Conflict is
recorded on the judged case alone. Its own Verdict comes from its own unit, which in turn sees the
judged case as context. Under the brief's size cap it is the first thing left out.
_Avoid_: sibling case, neighbouring case

**Dismissal**:
_v1 only (retired in v2)._ A person's recorded statement that a finding needs no action, pinned to the commit it was made at.
The finding becomes actionable again only once the Test Case or the Rule it rests on has changed
since. Distinct from resolving a finding, which changes the knowledge.
_Avoid_: ignore, mute, close, wontfix

**Bookkeeping**:
_v1 only (retired in v2; replaced by lean `.qa/tracker/<feature>.json` sidecars and `audits/`)._ What the framework records *about* the knowledge rather than stating it: the Watermark, every
finding and its Dismissal, the Review stamp, the Review overdue date, the Tracker key and former Tracker keys, the former Keys
kept by the key migration, the Suite key, the Coverage digest (`coverage_digest`), and the Mirrored
values.
Invisible to every question of whether the knowledge changed — the Watermark diff, Review
freshness, a Dismissal re-arming — because a pin is always committed after the commit it names.
Everything that is not Bookkeeping is knowledge, including fields the schema does not yet know.
_Avoid_: metadata, framework fields, state

### The v2 knowledge graph

These terms belong to the v2 `.qa/` layout. v1 terms marked "v1 only" keep their meaning for v1
trees.

**Priority**:
From `schema_version: 10`, a Test Case's closed uppercase scalar criticality (`P0 | P1 | P2 | P3`),
distinct from dynamic release planning fields. `P0` is kept scarce for release-blocking
critical-path journeys; `P1` covers major functionality, security/permissions, data integrity, or
major failure modes; `P2` covers normal edge cases and validations; and `P3` covers minor or
cosmetic checks. Teams may override the built-in rubric in `.qa/conventions.md` under
`## Test Design` (`### Priority` or `### Priority Rubric`). Also called **Test Case Priority** where it
could be confused with **Finding Priority**.
_Avoid_: Risk Tier, Disposition, smoke tag, Finding Priority

**Repeated row**:
One row of a Test Case's "Repeat for" table, from `schema_version: 11`: the case's steps run once
for it and it gets its own result. Its first column is its name and stable key; renaming it starts
its history again. It checks the Rules its `Rule` cell names, or every Rule the case `verifies`.
_Avoid_: variant, parameter set, sub-case, iteration

**Row outcome**:
The named expected result a Repeated row holds in the `Expected` column, defined once under the
case's Expected result. Not the result of running the row.
_Avoid_: expected value, status, verdict

**Verifies**:
A v2 Test Case's edge to a Rule whose behaviour the case checks. Every v2 case verifies at least one
Rule. A change that reaches the Rule makes the case a Logic Regression candidate.
_Avoid_: covers, tests, links to

**Requires**:
A v2 Test Case's edge to a Rule that must hold for the case's setup, without the case checking it.
The v2 successor of a Reliance. A change that reaches the Rule makes the case a Setup Update
candidate.
_Avoid_: precondition, relies on, setup dependency

**Observed via**:
A v2 Test Case's edge to the Rule whose surface the case reads its result through, typically a
Rule about what a page, report or message shows. A change that reaches the Rule makes the case an
Assertion Re-point candidate.
_Avoid_: verified via, asserts on, checked through

Which edge a case gets:

| The case… | Edge | Example |
| --- | --- | --- |
| checks the Rule's behaviour | `verifies` | a case that checks a loan lasts 14 days verifies the loan-length Rule |
| needs the Rule to hold as setup | `requires` | a renewal case needs a book on loan, so it requires the borrowing Rule |
| reads its result through the Rule's surface | `observed_via` | a case that checks the due date on the account page is observed via the account-page Rule |

**Impact Action**:
The kind of follow-up a v2 impact candidate needs, from the edge that reached it:
`logic_regression` (Logic Regression, through `verifies`), `setup_review` (Setup Update, through
`requires`) and `assertion_review` (Assertion Re-point, through `observed_via`). The machine IDs are
fixed; the display names belong to the skills.
_Avoid_: tier, priority, verdict

**Candidate**:
A v2 Test Case that impact lists because a changed Rule reaches it, with its primary Impact Action,
its lowest Hop and every reason. Impact drops none; the skill gives each one a Candidate verdict.
_Avoid_: hit, match, affected case

**Candidate verdict**:
The skill's recorded answer for a Candidate: `confirmed` or `dismissed` with a reason, given per
trigger Rule or per case, the case verdict winning. Distinct from a v1 Dismissal, which is pinned
to a commit.
_Avoid_: dismissal, triage result, ruling

**Hop**:
How far a Rule is from the changed Rule that reached it, counting `depends_on` steps: the changed
Rule is hop 0, a Rule that depends on it hop 1, and so on. A case takes the hop of the Rule it is
linked to.
_Avoid_: depth, distance, level

**Graph lint**:
The v2 command (`qa.mjs graph lint`) that reports relational problems across the whole graph, such
as a reference to a Rule that does not exist or a dependency cycle. It never blocks a write. The
avoid list of Scan applies to v1 prose; this is the v2 command's name. Schema and layout refusals
fire during discovery, before `graph lint` runs.
_Avoid_: validation, scan

**Check**:
The v2 command (`qa.mjs check`) that runs the local checks on one file's proposed content before a
skill writes it, and refuses on any error. The avoid list of Scan applies to v1 prose; this is the v2
command's name.
_Avoid_: validate, lint

**Drift check**:
The v2 command (`qa.mjs drift`) a pull request runs to learn whether `.qa/` still matches itself, the
test code and the application code. It uses no model, changes nothing, and tells what fails from what
only warns and from what could not be checked.
_Avoid_: PR gate, drift report, sync check

**Possibly affected**:
What a Drift check calls a Rule, and its cases, that an audit connects to a changed code file. It is
weaker than an affected case, which a changed Rule reaches, because an audit does not say which file
belongs to which Rule.
_Avoid_: impacted, at risk, suspect

**Companion branch**:
The branch of a separate `.qa/` repository whose name carries the same ticket key as an application
branch. A Drift check of the application branch reads it; with none, it reads the default `.qa/`
branch.
_Avoid_: matching branch, paired branch, sibling branch

### v2 modular audits and security

**Audit Report**:
The persistent task audit document at `.qa/audits/<TASK-ID>.md` (`status: "open" | "clean" | "settled" | "archived"`,
`code_status`, `source_commits`, `tiers_audited`, `source_statuses`, independent per-source
`input_digests`, `Implicates:` links) recording contradictions (`C-xx`), gaps (`G-xx`), white-box
QA risks (`W-xx`), open questions (`Q-xx`), optional `## Verified` behaviors (`V-xx`), optional
non-blocking `## Impact` entries (`I-xx`), scrubbed `## Observed Facts`, and `## Decisions`,
managed by `/qa-audit` and consumed by `/qa-deep-dive`, `/qa-plan`, and `/qa-execute`.
_Avoid_: scan report, judge brief, observation file

**Source repository**:
A System Under Test (SUT) source code repository declared under `source_repos` in `.qa/project.md`
(`slug`, optional `same_repo: true` opt-in for monorepos, optional `remote` and `default_branch`)
and mapped to a machine-local checkout path in git-ignored `.qa/project.local.md` or at runtime
via `--source <slug>=<path>` (ADR-0085). When `source_repos` is omitted, `.qa/` is never silently
treated as SUT code (`code_status: "unconfigured"`). Local checkout and worktree paths are scrubbed
to `<source:<slug>>` in committed records and HTML views.
_Avoid_: QA repo, automation repo, target origin

**Shift-Left audit**:
A two-stage task audit workflow enabled by decoupled per-source digests (`tiers_audited` and
`code_status`): Stage 1 (pre-dev, `/qa-audit --code-less`) audits Tiers 1–2 (`prompt`, `spec`)
before implementation exists and records `code_status: "pending"`, which blocks Rule settlement and
`plan close` until Stage 2 (post-dev re-audit) runs Tier 3 Code against resolved SUT checkouts or
an external PR diff.
_Avoid_: partial scan, draft audit

**Rule drift**:
A change to a Feature's committed `.qa/features/<feature>/rules.md` detected offline by comparing
stored `rules:<feature>` digests (for `features_touched`, `rules_touched`, and 1-hop `depends_on`
neighbors) against on-disk `rules.md`. Surfaced by `audit digest` and `/qa-next` (`stale_rules`) and
enforced before `audit settle` so stale audits re-review updated Rules before settling.
_Avoid_: graph staleness, test staleness

**External PR diff**:
A remote pull-request patch and optional head SHA supplied via `--input` (`external_diffs`) when no
local SUT checkout is available. Watermarked offline via rebase-resilient `git patch-id --stable`
into `code:<slug>:external`, tracked via `source_statuses` (`external_diff`) and `source_commits`,
and surfaced as `external_diff_unverified_locally` during `/qa-plan` staleness checks.
_Avoid_: remote checkout, live diff

**Audit Impact**:
Pre-settlement, non-blocking task-scoped change and regression hypotheses (`## Impact` / `I-xx`)
recorded in `.qa/audits/<TASK-ID>.md` across `direct_change`, `cross_feature_regression`, and
`sanity_check` tiers, with terminal `[dismissed]` tombstones and monotonic IDs. Modeled
`direct_change` and `cross_feature_regression` pointers feed `/qa-plan` under
`InclusionSource: "audit_impact"` without triggering Graph Collisions, while `sanity_check` stays
per-task in `/qa-execute`. Distinct from **Rule-Graph Impact** (`/qa-impact`, post-settlement
`.qa/features/` graph diff via `depends_on` edges).
_Avoid_: Rule-Graph Impact, finding, blocking risk

**`Affects:`**:
The single-line graph pointer metadata immediately below an `I-xx` heading in `## Impact`,
listing syntax-validated `feature:<slug>`, `rule_<8>`, or `tc_<8>` targets (including unmodeled
Features before `/qa-deep-dive`). Distinct from **Target** (`--target <name>`, the deployed
Application target origin under test) and `C-xx` **`Implicates:`** (blocking conflict scope).
_Avoid_: Target, Implicates, dependency edge

**Verified Behavior**:
A `V-xx` entry in an Audit Report's optional `## Verified` section recording a behavior the task's
change directly exercises and the audit confirmed working (never a passive baseline invariant). Its
single token is `[pending-rule]` (no committed Rule yet), `[matches:rule_<8>[,...]]` (an existing
Rule covers it), `[settled:rule_<8>[,...]]` (settled into Rule(s)), or terminal `[invalidated]` (a
later change broke it or a scope cut dropped it). Invalidating one that carried `[matches:...]` or
`[settled:...]` opens an `[open]` `C-xx` with `Implicates:` naming the Rule. A `V-xx` never carries
a priority.
_Avoid_: passed check, test result, Rule candidate

**Pending Settlement**:
An Audit Report item still waiting for a Rule decision: a `V-xx [pending-rule]`, a `W-xx
[resolved:promote-to-rule]`, or a bare `[resolved]` `C-xx`/`G-xx`/`Q-xx`. It blocks the audit from
becoming `settled` and blocks `plan close` for a shipped task (even a `clean` audit with zero
findings) until it is settled into one or more Rules via `audit settle`, a finding is marked
`[resolved:no-rule]`, a `V-xx` is marked `[invalidated]`, or the engineer accepts the risk.
Reported as `pending_settlements`.
_Avoid_: unsettled finding, pending promotion

**Resolved: no Rule** (`[resolved:no-rule]`):
A status on a `C-xx`, `G-xx`, or `Q-xx` finding recording that the engineer answered it and decided
no Rule should be written. It never settles into a Rule and is not a Pending Settlement.
_Avoid_: dismissed, won't fix

**Finding Priority**:
An optional triage tag `[P0]`-`[P3]` on a `C-xx`/`G-xx`/`W-xx`/`Q-xx` finding, written before the
status token (`P0` is the most severe; omitted means unprioritized). Assigned from the team rubric in
`.qa/conventions.md` `## Audit` or the built-in rubric in the audit format contract. It only orders
triage output (`audit check` `priority_order`, `audit view`, `audit deferred`, `plan view`) and never
changes status, settlement, or any `/qa-plan` gate. Distinct from **Priority** (Test Case Priority), so
tracker comments label it `Finding Priority P0` while audit headings keep `[P0]`.
_Avoid_: Severity, severity gate, Test Case Priority, Risk Tier

**Audit Authority Ladder**:
The 4-tier evidence precedence used by `/qa-audit` and `/qa-audit-spec` when resolving conflicts
and ambiguities: `User Prompt > Feature Spec/Tracker > Source Code/Diff > Live App Probe`.
_Avoid_: priority order, truth table

**White-box QA Risk**:
A code-derived edge-case, concurrency, state, or failure-mode risk (`W-xx`) surfaced by
`/qa-audit-code` against diffed implementation files, resolved as `[resolved:defect]` (feeding
`qa.mjs bug draft --audit`), `[resolved:test-hint]` (feeding scrubbed tester briefs in
`/qa-execute`), `[resolved:defect-fixed]`, or `[resolved:promote-to-rule]` (pending promotion
into a Feature Rule via `/qa-deep-dive`).
_Avoid_: proposed rule, static warning, code review comment

**Delta Re-audit**:
Recomputing rebase-resilient per-source SHA-256 `input_digests` (`prompt`, `tracker`, `spec`,
`code:<slug>:<scope>` / `code:<slug>:external` via `git patch-id --stable`, `file:<slug>:<path>`,
and `rules:<feature>`) via `qa.mjs audit digest` and reconciling only newly modified sources or
findings via `qa.mjs audit reconcile`, preserving already settled or resolved entries (and keeping
`"settled"` audits settled on clean rebases via `delta_kind: "non_behavioral"`).
_Avoid_: full rescan, checkpoint walk

**Execution Guard**:
The simplified cooperative CLI wrapper guardrail (`execution-guard.mjs`) enforcing `guard.json`
origin pinning, read-only `/qa-probe` route blocking (`GET`/`HEAD`/`OPTIONS`), universal
`noGitCommit`, and `<redacted>` scrubbing across all hosts without host-specific hooks or ACL parsers.
_Avoid_: hook guard, host admission, sandbox

### v2 release planning and archive

**Release Plan**:
An open release manifest at `.qa/plans/<release-id>.md` holding authoritative release inputs
(`release_id`, `status: "open"`, `base_ref`, `baseline` mode `all | automated | impacted | none`,
active task IDs, explicit case/feature inclusions, and `## Notes`) with zero derived case tables
while open, managed by `/qa-plan`.
_Avoid_: test plan, sprint board, release checklist

**Risk Tier**:
The impact-based severity (`high`, `medium`, or `baseline`) assigned to a Test Case in a Release
Plan before proof gating: `high` for direct `verifies` hits (hop 0) or any **Graph Collision**,
`medium` for indirect (`hop > 0`), `requires`, `observed_via`, unscoped Feature risks, or explicit
`--include-case` / `--include-feature` inclusions, and `baseline` for automatic `P0` baseline
inclusions added solely via `--baseline`. Orthogonal to static Test Case **Priority** (`P0`–`P3`)
and **Disposition**, and distinct from delegation **Tier** (`deep`, `standard`, `light` model weights)
and **Impact Action** (`logic_regression`, `setup_review`, `assertion_review`).
_Avoid_: Tier, Impact Action, severity level

**Disposition**:
How a Release Plan resolves a Test Case, orthogonal to **Risk Tier** and static **Priority**:
`manual_required` (must be tested manually), `automated_conditional` (has bound Automations with
no Graph Collision and zero open regressions, but lacks a valid Execution Proof), or `verified_skip`
(passed all fail-closed Execution Proof and regression checks).
_Avoid_: Verdict, Case outcome, Execution result

**Execution Proof**:
A commit-pinned JSON evidence file (`--proof <file>`) naming a full `commit_sha` on the
QA/automation repository (`.qa/` graph and test automation suite, distinct from SUT `source_commits`)
plus passing `automations` and/or `cases` results, verified fail-closed against a clean non-`.qa/`
working tree (relative to that target commit and head), unchanged raw case blocks, unchanged
transitive `depends_on` Rule neighborhoods, zero open audit regressions, and passing sibling cases
before granting `verified_skip`. A manual pass counts only when its `case_digest`, the digest of the
case text that was run, matches the case at `commit_sha`. A **Mocked pass** also needs every mocked
endpoint to be named.
_Avoid_: Execution record, test report, coverage proof

**Graph Collision**:
A cross-task integration risk in a Release Plan that escalates impacted Test Cases to `high` Risk
Tier and `manual_required` Disposition across three conditions: two or more tasks reach the same Rule
directly or via `depends_on` forward closure, impact the same multi-rule Test Case, or touch the same
Feature while at least one task is unscoped on that Feature. Exact-file `code_touched` overlaps are
reported separately as advisory file overlaps without escalating unrelated cases.
_Avoid_: Conflict, file overlap, merge conflict

**Audit Archive**:
The immutable directory `.qa/audits/archive/<release-id>/` created atomically when a Release Plan
closes, holding the materialized `plan.md` (`status: "archived"`, pinning QA/automation repository
`head_sha` and `proof_commit_sha`) and every shipped task audit (`<TASK-ID>.md`,
`status: "archived"`, preserving SUT `source_commits`). Active task audits stay at
`.qa/audits/<TASK-ID>.md` while open or rolled over; entries inside an Audit Archive cannot be
overwritten or deleted, and a reopened task requires a new revision identifier such as
`<TASK-ID>-r2`.
_Avoid_: archive folder, historical log, closed sprint

### v2 execution, defects, and sharded tracker

**Tracker sidecar**:
The per-feature JSON file `.qa/tracker/<feature>.json` (`schema_version: 1`, `feature`, `suite_key`,
`cases`, `retired_keys`, with keys sorted canonically via `byCodeUnit`) that stores external tracker
mappings (`tracker_key`, `former_keys`, `published_digest`) outside `.qa/features/` and `inGraph()`.
Updated only by `/qa-publish` (`qa.mjs publish apply`), `/qa-sync` (`qa.mjs sync apply`) and
`/qa-adopt` (`qa.mjs adopt write`, which only adds the keys of adopted manual cases), so parallel
feature branches avoid single-file merge conflicts.
_Avoid_: feature mirror, inline tracker metadata, tracker-state.json

**Published digest**:
The canonical SHA-256 hex digest (`published_digest`) stored per `tc_<8>` entry in
`.qa/tracker/<feature>.json`. Computed from the raw `### tc_<8>` block after stripping `automates:`
and `priority:` lines and collapsing consecutive blank lines inside its YAML fence, so `/qa-codegen`
`automates:` edits, `/qa-sync`, and `/qa-design` priority re-classification never trigger false
`/qa-publish` diffs.
_Avoid_: case digest, review digest, watermark digest

**Bug**:
A scrubbed v2 defect draft stored at `.qa/bugs/<bg_8>.md` (`status: "draft" | "published"`,
`provenance`, `case: string | null`, `features`, `commit_sha`, optional `commit_repo`
`"source" | "qa"`, optional SUT `source_commits`, `tracker_key`), drafted via `qa.mjs bug draft`
from a failed execution or `/qa-codefix` handoff (pinning the QA/automation repository `commit_sha`
with `commit_repo: "qa"`) or from an active `W-xx [resolved:defect]` audit finding
(`## Observed Facts`, propagating SUT `source_commits` and tagging a single SUT commit as
`commit_repo: "source"`), with local SUT paths scrubbed to `<source:<slug>>`, and immutable once
`status: "published"`.
_Avoid_: ticket, defect report, bug item

### Identity

**Key**:
The stable name every reference uses to point at a concept. A file's name or location is never
its identity; moving or renaming a file changes no Key. A Test Case's or Test Scenario's Key is
minted by the framework when the concept is written and never changes; a Tracker key is never one.
_Avoid_: path, id, slug (as identity)

**Test Suite**:
The tracker's container for one Feature's published Test Scenarios and Test Cases, identified by the
Feature's Suite key. Lives in the tracker, never in the knowledge layer, and never defines a
Feature.
_Avoid_: Feature, folder, test plan

**Suite key**:
The permanent identity of the Test Suite a Feature publishes, minted with the Feature and kept
through renames. Bookkeeping that lets Publish recover a Suite it created but did not record.
_Avoid_: Feature slug, Suite Tracker key (as identity)

**Tracker key**:
The key a tracker gives a Test Case, a Test Scenario or a Bug, recorded beside it as Bookkeeping and
never its Key. Apart from the one-off key migration, set only by Publish, Tracker intake, Attach, or
a tracker move the engineer accepts; never edited by hand. A tracker move keeps the old one as a former Tracker key. Test code may name a case
by its current or a former Tracker key, and either resolves to the case.
_Avoid_: Jira key (as the general term), external id

**Retired key**:
A Key or Tracker key whose concept was merged away or deleted, or a Tracker key found to have been
attached in error. Kept on record and never reused, and never resolves to a live concept: test code
naming one is an Integrity error, and a tracker case whose key is retired is never an intake
candidate.
_Avoid_: deleted key, old id

**Attach**:
Recording an existing tracker Test Case or Test Scenario as the Tracker key of a knowledge-layer
entry of the same kind, or an existing tracker Test Suite as a Feature's Suite, through an accepted
`/qa-sync` Card. It changes no Key; an attached Suite is remarked with the Feature's Suite key by
the next Publish.
_Avoid_: link, rekey, match

**Merge**:
Folding two Test Cases, or two Test Scenarios, of one Feature that turn out to be one into a
single survivor chosen by a person. The other's Key is retired, and its Automations, covered Rules,
unresolved findings and child cases move to the survivor. Its Review never does.
_Avoid_: dedupe, combine

**Key prefix**:
The part of an Automation key that names its test class (a class, or a `describe` block), in a
project whose Automation keys the framework mints in the project's own shape. The class carries it,
so renaming the class keeps it. A test in no class takes its file's, from the file's header.
Two classes may share one: the rest of the key keeps every key unique.
_Avoid_: class code, id prefix (as the framework's term)

**Key carrier**:
The place in a test's own source that holds its Automation key, named per stack: an annotation in
Kotlin, a tag in Playwright (ADR-0005, ADR-0022).
_Avoid_: annotation (as the general term), marker

**Agent-assisted stack**:
A test stack that `project.md` names, with its `module_paths`, and that no adapter reads. The agent
does the test work, and the tool finds Automation keys by searching the test files as text
(ADR-0089). A stack whose adapter can't load, such as one missing its parser, is not one.
_Avoid_: unsupported stack, generic stack, fallback adapter

**Results file**:
Where a reporter in the test project writes each Automation key's result, for a test run through the
project's own command (ADR-0089). It decides the Automation result, not the command's exit code.
_Avoid_: report, test output, log

**Unkeyed test**:
An Automation in the code that carries no Automation key yet, so nothing in the knowledge layer
can point at it. A normal state, never an error: it is a proposal to Adopt the test, or to mint a
key for one that already belongs to a case.
_Avoid_: untracked test, orphan test

**Adopt**:
Bringing a Feature's existing Unkeyed tests or manual cases into the knowledge layer with
`/qa-adopt`: the engineer confirms the Rules and Test Cases they imply. Each test gets a key that
links it to its case. A manual case comes from an export file or a tracker the agent reads, and keeps
its source ID. A test shows what the product does, and an old case what someone once expected, so
confirming its row is what makes that behaviour a Rule.
_Avoid_: import, migrate, tracker intake, onboarding

**Source line**:
The line of a Test Case's text, `**Source.** <system>: <ID>`, that names the case Adopt made it from,
when that ID is not the case's tracker key. It is never used as a tracker key.
_Avoid_: legacy id, reference

**Tracker intake**:
Adding a Test Case or Test Scenario that exists in the tracker but not in the knowledge layer,
transcribed as it stands there and left unreviewed. Never produces a Rule, unlike
Adopt, which proposes Rules the engineer confirms.
_Avoid_: import (the name of a Feature), adopt, sync, reference intake

**Sync**:
Reconciling the knowledge layer with the tracker and the code on one Card: Mirror refresh, Tracker
intake, Attach, Merge and binding Automations to their cases. It reads the tracker and never writes
it; what reaches the tracker goes by Publish.
_Avoid_: publish, push, pull

**Publish**:
The one write qa-skills makes to a tracker, after explicit per-item confirmation in chat:
sending Test Cases (`tc_<8>`), unpublished Bug drafts (`.qa/bugs/<bg_8>.md`), and approval-gated
remote actions (`comment`, opt-in `edit`, `link`, `transition`, and `retire`) bounded by flat
`.qa/project.md` `tracker:` capability policy (`ADR-0026`, `ADR-0055`, `ADR-0086`) while keeping
`qa.mjs` strictly offline and leaving published Bug files immutable locally.
_Avoid_: push, export, sync, upload

**Unlanded case**:
A tracker Test Case that qa-skills Published and the knowledge layer on the default branch does not
hold, such as one published from a branch that never merged. Told apart from an intake candidate
by the mark Publish leaves on it. Reported for a person to settle, by Tracker intake or by retiring
it in the tracker by hand; never deleted automatically.
_Avoid_: orphan, stray case, dangling case

**Unlanded Suite**:
A tracker Test Suite whose mark is a live Suite key that no Feature on the default branch holds,
and that no Feature names as its Suite, such as one published from a branch that never merged.
Settled by a person, by Attaching it to an existing Feature or by retiring it in the tracker by
hand; never taken in as a new Feature.
_Avoid_: orphan suite, stray suite

**Unclaimed Automation**:
An Automation that carries an Automation key but that no Test Case's `automates` names. A
Divergence, not an error: it is a proposal to link it to a case.
_Avoid_: orphan automation, unbound test

**Integrity error**:
A reference that cannot resolve or does not match its kind's pattern: a dead binding, a malformed
key, a key naming two things. Unlike a Divergence, where both sides resolve and disagree, here
one side does not resolve at all. Never corrected automatically.
_Avoid_: broken link, invalid reference, drift

### Delegation

**Delegate**:
The in-session subagent a command hands its judging or filling to (a judge for change impact, a
filler for design), run on the model of the Tier the framework binds it to. Every Delegate runs
under the session's provider; another CLI or provider is never a Delegate (ADR-0020). A Delegate
returns text and never writes; the orchestrator writes what it returns (ADR-0010).
_Avoid_: agent, worker, runner, executor, lane, relay, cli Delegate

**Tier**:
One of three weights of model the engineer maps to a model label: `deep`, `standard` or `light`.
The framework binds every Delegate and Scout to one Tier; a project never rebinds them. A Tier left
unpicked runs on `inherit`, the session's own model (ADR-0021).
_Avoid_: lane, level, effort, model class

**Fallback**:
`inherit`, the session's own model. It runs a unit whose Tier has no model picked, or one the engineer
chooses to run on it. Nothing moves to it on its own when a model is refused or out of quota (ADR-0021).
Using it is announced, never written back.
_Avoid_: default delegate, backup model, Fallback Delegate

**Scout**:
_v1 only (retired in v2; replaced by `/qa-probe` and read-only subagent gathering)._ An in-session subagent that does a command's noisy fetching outside the orchestrator's context and
leaves what it found in one output file of the Run, never in the repository. A UI scout observes
the live application for an `observe:` input to `/qa-deep-dive`, navigating and reading only; a
tracker scout fetches `/qa-sync`'s tracker payload. An interactive UI scout, offered only on the
`/qa-deep-dive` Plan Card for an origin the project lists as a Target, may also operate the
controls the engineer approved there, each step through a CLI guard with a fixed action budget; its
Observation records those approved interactions. A Scout is not a Delegate: it fetches rather than
judges, though it too runs on its Tier's model. Its failure is handled as the command already
handles a failed fetch (ADR-0017, ADR-0018, ADR-0021, ADR-0076).
_Avoid_: agent, researcher, gatherer, crawler

**Publisher**:
The in-session subagent that makes a Publish's tracker writes, doing exactly what its brief lists
and leaving what it created in one output file of the Run. The only agent that ever writes to a
tracker. Not a Scout, which never writes, and not a Delegate, since it judges nothing.
_Avoid_: writer, pusher, sync agent

**Observation**:
_v1 only (retired in v2; `/qa-probe` writes no persistent observations)._ A dated, committed record of what a UI scout saw in the live application, written at the
engineer's `observe:` request and never edited afterwards. Evidence of current behaviour, never of
required behaviour: it enters a Feature as a `file:` Reference, and what it shows becomes a Rule
only once the engineer confirms it. It never carries a secret. The live application itself is
never a Reference (ADR-0016).
_Avoid_: snapshot, recording, crawl

**Tester**:
The in-session subagent that carries out a Test Case's steps in the live application and reports
what happened against its Expected-result paragraphs. Not a Scout, which explores rather than
follows steps, and not a Delegate, since it judges no knowledge.
_Avoid_: executor, runner, agent, UI scout

**Target**:
One entry of the project's `targets` map: the slug that names an Application target, with the exact
origin a Run reaches it at. Shared defaults live in `.qa/project.md`, and a checkout may override a
shared slug's origin in git-ignored `.qa/project.local.md` (ADR-0083). Commands and Cards name the
slug; an origin is never a name.
_Avoid_: environment, host, base URL

**Target instance**:
One running copy of the application under test, reached at one port position across the project's
Targets, so choosing it moves every Target that has several ports together. A Run stays on one
Target instance, and without a choice it is the one at the Targets' normal origins.
_Avoid_: environment, port, replica, instance (alone)

**Local override**:
A git-ignored, checkout-scoped `.qa/project.local.md` Target origin or `.qa/access.local.md` Access
note layered on top of committed `.qa/project.md` and `.qa/access.md` for runtime commands on the
current checkout (ADR-0083). Never bridges credentials across origins, never alters `.qa/auth.example`
or the knowledge graph, and marks committed Execution records with `local_override: true` while
aliasing overridden local origins to `<target:SLUG>`.
_Avoid_: local profile, host override, personal target

**Level target**:
The Target a project names as serving one Test level, such as the API origin for `api` cases. A
level the project names none for is served by its first Target.
_Avoid_: level origin, API target

**Application target**:
A named, non-production deployment of the application under test, from the project's own list, that
Executions and Automation runs are pointed at. Never a commit.
_Avoid_: environment, host

**Execution**:
One Tester's pass over one Test Case in the live application, invoked through `/qa-execute`
(`qa.mjs execute` + `qa.mjs tester`); in v1, a case run at several levels has one Execution per
level, while in v2, Target and Mode (`browser` or `api`) are resolved per Access note and Role. Never
the running of an Automation, which is the test code's own job.
_Avoid_: run (a Run is one command invocation), test run, replay

**Unguarded Run**:
_v1 only (retired in v2; superseded by cooperative CLI origin pinning and `tester report` validation)._ A `/qa-execute` Run, or an interactive UI scout's Run, on a host whose subagent guard cannot be
verified, other than Claude Code below its supported floor. It starts only after the engineer
explicitly acknowledges, on the pre-run Card (for the scout, the `/qa-deep-dive` Plan Card), that
the Run proceeds without a verified guard (ADR-0076).
_Avoid_: unsafe mode, guard bypass, no-guard run

**Execution result**:
The outcome of one Execution: Passed, Failed, or Blocked. Failed only when an Expected-result
paragraph was seen not to hold; Blocked, with its reason, whenever the Tester never reached one to
judge, or when the guard stopped the Execution, which decides the result even after a paragraph
was seen failing. Not a Verdict, which judges whether a case still matches its Feature, not whether the
application meets the case; so it never raises a Finding.
_Avoid_: verdict, status, pass/fail

**Mocked pass**:
A Passed Execution result reached while at least one response was mocked, whether or not the page used
it. The Execution record lists each mock and whether the Test Case or the Conventions named its
endpoint. It is release proof only when they named every one; a single unnamed mock rejects the whole
case, with all its rows.
_Avoid_: fake pass, stubbed pass, partial pass

**Execution record**:
A dated, committed, write-once record of one `/qa-execute` Run's Automation results and Execution
results (in v2, `.qa/executions/<run-id>.md` written with `absent: true` by `qa.mjs execute ingest`
and merged into `ProofPayload` JSON by `qa.mjs execute proof`, pinning the QA/automation
repository `commit_sha` and carrying optional `plan_id` or `task_id` provenance), never edited
afterwards. Each Execution result in it is worked out by the CLI from the Tester's report and the
guard's log, never typed in, and comes with the Tester's texts, the count of its commands that worked and the responses it mocked. Held beside the knowledge, never in it: no Feature cites it and no question of whether
the knowledge changed ever sees it. It never carries a secret.
_Avoid_: report, log, test run

**Task Execution Plan**:
A read-only Markdown summary and structured JSON projection generated for one `<task-id>`
(`qa.mjs execute task-plan <task-id>`) under `$TMPDIR/qa-skills/task-plans/` (or `--out` outside
the repository root) without writing `.qa/plans/`, creating `<run-dir>`, reading Access notes, or
running Automations or Executions. Distinct from a committed **Release Plan** (`/qa-plan`) and a
live **Execution** (`qa.mjs execute plan --task <task-id>`).
_Avoid_: Release Plan, dry run, execution preview

**Case outcome**:
What one Run says about one Test Case across the levels it ran at: Failed if any level failed,
else Blocked if any was blocked, else Passed; Incomplete when a level the case is bound to was not
run. Derived from the Execution and Automation results, never recorded on its own.
_Avoid_: case result, case status, overall result

**Fix item**:
One failing or flaky Automation handed to `/qa-codefix` to repair, from a completed `/qa-execute`
Run or the engineer's own request. It ends done, failed with its reason, or handed off when the
cause is the application's, which becomes a Bug draft and is never repaired in the test code.
_Avoid_: fix task, repair job, bug item

**Bug draft**:
A scrubbed **Bug** written from a failing Test Case's Execution, a code fix hand-off, or (in v2) an
active `W-xx [resolved:defect]` audit finding, held in `.qa/bugs/` until `/qa-publish` creates it in
the tracker; afterwards it keeps the bug's Tracker key (`status: "published"`) as the immutable
record of that link and is never edited or discarded again. Beside the knowledge, never in it. It
never carries a secret.
_Avoid_: bug report, defect, issue, ticket

**Run**:
One invocation of a `/qa-*` command, named by a random id minted at its start. A `/qa-execute`
whose selection spans several targets makes one Run per target.
_Avoid_: session (the agent conversation, which spans many Runs), job, pass

### Engineer interaction

**Card**:
The whole set of changes a command proposes, shown to the engineer in full before anything is
written, with prose written by the model from CLI-supplied data (ADR-0024). Every item that needs
an answer carries its question; nothing takes effect until the engineer's Reply is accepted.
_Avoid_: form, prompt, preview, dry run

**Suggested answer**:
A value a Card shows for a question before the engineer answers it, offered because the evidence
shows nothing better. Taking the item, by `take all` or by number, answers the question with that
value; an edit replaces it. A question that shows no value needs an answer.
_Avoid_: default (a value the framework writes without asking), guess, prefill

**Reply**:
The engineer's free-form answer to a Card, or to one case of a triage walk, mapped by the model
to JSON decisions that the CLI validates against the run dir (ADR-0024). Anything the answer
does not clearly address stays open; ambiguity is asked about, never inferred.
_Avoid_: response, payload, approval (the confirmation a Reply may still need)

**Card page**:
_v1 only (retired in v2)._ A Card shown as an interactive page on the engineer's own machine, offered only when the engineer
opts in. Its submission is a Reply the engineer pastes back into the conversation, so it is mapped
and validated like any other.
_Avoid_: report, review page (a Review is something else), artifact, form

**Agent pointer**:
A short note `/qa-init` reports for the engineer to paste into the repository's own agent guidance.
It tells any agent that `.qa/` is managed by qa-skills and changed only when the engineer or a
`/qa-*` command asks (with `.qa/conventions.md` directly editable by humans), and which `/qa-*`
command to recommend to the user for a request; the agent keeps doing the user's task and
recommends the command, never starts it. `qa.mjs init state` reports it as missing, present, outdated, edited or conflict. `/qa-init` offers to
write or upgrade it, and writes only what the engineer accepts.
_Avoid_: notice, guidance line, agent guidance entry

**Next step**:
One thing the knowledge layer is waiting on, named with the command, or the person's action, that
settles it. Reported by `/qa-next`, never recorded. Not a Finding: it need not be a problem, and an
unreviewed Test Case is never one.
_Avoid_: todo, task, action item, suggestion

**Next steps page**:
Every Next step, shown as a read-only page on the engineer's own machine. A snapshot, never a Card
page: it proposes no change and takes no Reply.
_Avoid_: report, dashboard, Card page

**Knowledge page**:
A read-only HTML snapshot generated on the engineer's machine (under `$TMPDIR/qa-skills/` via `--html` / `qa.mjs show`, `qa.mjs audit view`, `qa.mjs plan view`, or `qa.mjs next summary --html`) showing Rules, Test Cases, Audit findings, Release Plans, and open gaps without executing JavaScript.
_Avoid_: report, dashboard, coverage report, test plan, Card page, Next steps page
