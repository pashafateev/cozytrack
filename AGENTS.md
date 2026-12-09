# AGENTS

## Working Agreement

- When the user gives clear go-ahead to implement a change, complete the work and end that implementation cycle with a git commit.
- Default toward over-committing rather than under-committing. Small, reviewable commits are preferred.
- Do not wait for a separate follow-up request to commit after finishing an approved implementation task.
- If multiple distinct implementation steps happen in sequence, prefer separate commits when they improve reviewability.
- If the user is only asking questions, brainstorming, reviewing, or requesting explanation without implementation, do not commit.
- Before committing, verify the relevant change as much as practical for the scope of the work.
- Use concise commit messages that describe the purpose of the change.

## Review Workflow

- Assume the user reviews every implementation through commits.
- After implementing an approved change, surface the commit hash in the response.
- If there are uncommitted changes that belong to the just-finished implementation, commit them before concluding unless the user explicitly says not to.
- When opening a pull request, create a regular ready-for-review PR unless the user explicitly asks for a draft.

## Handling Review Feedback

This applies to every review comment on a pull request, from a person or from an automated reviewer (for example the Codex review that runs on each push).

Sort each finding before writing any code:

- **Fix it in the PR** when it is directly related to the PR, meaning a bug or regression in what the PR changes or adds, or when it is critical: data loss, a security problem, or something users would plausibly hit in normal use.
- **Open an issue** when it is real and worth addressing later but is not the above: a pre-existing problem the PR only exposed, hardening against inputs or timings nobody has observed, or a larger redesign. Search open and closed issues first; if one already covers it, comment there instead of opening a duplicate.
- **Just answer it** when it is not worth doing. Say why in the PR reply.

Then:

- Reply on the PR once per review round, stating for each finding which of the three it was, with the issue link where there is one.
- Do not push a change only to satisfy a finding that belongs in an issue. Every push invites another automated review, and a PR should not grow past its brief one round at a time.
- A fix needs a failing test first, like any other change.
- If a PR keeps drawing new findings round after round (about three rounds), stop and tell the user what the pattern is instead of continuing to fix. Something structural is usually behind it: a design that needs simplifying, or scope that belongs in a separate change.
- When a finding exists only because of something the PR added beyond its brief, consider removing that addition before building more on top of it.

## Safety

- Never commit secrets or machine-specific local environment files such as `.env` or `.env.local`.
- Do not amend commits unless the user explicitly asks for it.
