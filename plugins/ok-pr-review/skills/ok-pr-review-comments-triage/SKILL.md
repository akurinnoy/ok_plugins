---
name: ok-pr-review-comments-triage
description: "Work through an external reviewer's comments on a GitHub pull request one thread at a time, with the user deciding each item before any code changes or replies. Use when a bot or human posted review comments on a PR and the user wants them analyzed, fixed, answered, and resolved - 'triage the review', 'work through the review comments', 'розбери коментарі ревʼюерів'. Not for reviewing a diff on the user's own initiative (that is ok-pr-review) or for walking through the user's own drafted review before posting (that is ok-pr-review-draft-walkthrough)."
---

# `ok-pr-review-comments-triage` — Incoming Review Comments Triage

## Purpose

Work through an external reviewer's comments on a GitHub pull request one
thread at a time. The user stays in the loop per comment — never batch ahead
of a verdict, never push or reply without an explicit decision.

Accepts a `<pr-ref>` (`https://github.com/<owner>/<repo>/pull/<N>`,
`<owner>/<repo>#<N>`, or `#<N>` / `<N>`), or infers the PR from the current
worktree.

> **Note:** This skill triages **incoming** review comments on the user's own
> PRs. For reviewing a diff on the user's own initiative use the `ok-pr-review`
> skill; for walking a drafted review before posting use
> `ok-pr-review-draft-walkthrough`.

## Step 1: Setup

```bash
gh api graphql -f query='query{repository(owner:"OWNER",name:"REPO"){pullRequest(number:N){headRefOid reviewThreads(first:100){nodes{id isResolved isOutdated path line comments(first:1){nodes{author{login} body}}}}}}}'
```

Keep a table: `#`, `comment`, `file:line`, `analysis`, `verdict`, `fix commit`,
`replied`, `resolved`. One row per thread; never reopen a closed row.

Record `headRefOid` — it decides later whether a review is stale.

Do not click "accept suggestion" in the UI. Fixes land as local edits so they
can be tested.

## Step 2: Per-comment loop — one at a time

1. **Brief** — restate the comment in one or two lines. Nothing else.
2. **Analysis** — does fixing it make sense? Check the claim against the
   shipped code or docs, not the reviewer's confidence. Reviewers get things
   wrong: report so, with the file and line that disproves them.
3. **Twin check** — the same claim often has a copy in a second repo or file
   (docs vs installer, two manifests). Plan it as a separate PR, and only if it
   stands on its own.
4. **Stop** — state the recommended outcome first, then the alternatives:
   `fix` (apply the proposed edit), `reply` (answer without editing),
   `fold into <other item>`, `skip`. Wait for the verdict, then next item.

## Step 3: Fix

- One issue per commit, signed off (`git commit -s -F -`), with the assistant
  attribution trailer the harness specifies. Read the message back after
  committing.
- A behavior fix ships with a test that fails without it. Prove teeth by
  restoring the old line and showing the failure.
- Push only on explicit confirmation, naming repo, branch, and commits.
  Approval of a fix is not approval to push.

## Step 4: Reply

One short reply per comment after the fix is pushed: what changed plus the
commit SHA. No essays, no restating.

Leave a thread unanswered and unresolved when it waits on something real
(upstream, another team, a design decision), and say what it waits on.

## Step 5: Resolve

Only after the fix is pushed and the reply is posted:

```bash
gh api graphql -f query='mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}' -f id=THREAD_ID
```

Check that `isResolved` came back `true`. A failed mutation leaves the thread
open, and the next round reads as a regression.

## Step 6: Re-check

Poll for the reviewer's next pass. A review anchored to an older `headRefOid`
is stale and its comments may already be obsolete. New comments restart at
Step 2. Stop when a pass on the current head adds nothing — not when the list
merely looks short.

## Report

Per round: a table of item → brief → analysis → verdict → outcome, then
explicit `Skipped` and `Risk` lines.

## Harness execution notes

- **Claude Code (`Bash` tool):** pass `dangerouslyDisableSandbox: true` on
  every `gh` command in this skill — the sandbox TLS proxy cannot verify
  GitHub's certificates.
- Wrap every command in `timeout` (the `Bash` tool stops commands at 2 minutes
  by default).
