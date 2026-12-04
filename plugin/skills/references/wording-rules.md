Name each v2 entity by its minted ID (`rule_<8>`, `tc_<8>`, `bg_<8>`, `<feature>`, `<TASK-ID>`, or `<release-id>`), title or summary, and repo-relative `.qa/` path.

Word refusals and findings directly in plain language from the CLI's `refusals` (`hint` and facts) without citing internal refusal codes, and copy suggested `/qa-*` commands, `.qa/` paths, and OS open commands verbatim.

Open summaries with counts of pending items, open questions, and warnings; distinguish proposed file writes from unanswered questions before asking for confirmation; and report only written paths for the engineer to review and commit (`noGitCommit`: never run `git` to stage or commit).

Write Test Cases from the actor's side (`As <Role>, ...`): name a button, selector, HTTP method, endpoint, status, header, or payload field only when the verified or observed Rule requires that detail.
