---
name: ok-pr-review-draft-walkthrough
description: "Walk the user through a drafted PR review finding by finding and post only what they approve, as a single COMMENT review via gh api. Use when a review draft is ready (from the ok-pr-review pipeline or the user's own pass) and the user wants to go over it before posting - 'walk through the findings', 'go over the comments', 'triage the draft', 'пройдемось по кожній знахідці'. Per finding the user decides: post as-is, modify, skip, or frame as a follow-up issue. Not for incoming review comments on the user's own PRs - that is ok-pr-review-comments-triage."
---

# `ok-pr-review-draft-walkthrough` — Finding-by-Finding Review Walkthrough

## Purpose

Turn a finished review draft into a posted GitHub review through a per-finding
conversation with the user. Every comment that reaches GitHub is one the user
has seen and approved, word for word.

Usual entry point: the `ok-pr-review` skill's `draft` stage produced
`{pr}-comment.md` in
`${OK_PR_REVIEW_HOME:-${OK_PLUGINS_HOME:-~/.ok-plugins}/ok-pr-review}/repos/{owner}/{repo}/`,
and instead of confirming the whole package at once (Step 5 of `ok-pr-review`)
the user wants to walk the findings one by one. A draft from the user's own
review pass works the same.

## Step 1: Present findings one at a time

Substantive findings individually; small nits may be batched in a single
message. For each finding give:

- a one-paragraph essence (in the user's language — they often write Ukrainian),
- nuances or options where they exist (a/b/c choices with trade-offs),
- a recommendation,
- the exact draft comment text (English, in the user's voice — run it through
  the `my-voice` skill when available, or the voice profile `ok-pr-review`
  resolves: `OK_PR_REVIEW_VOICE_PROFILE`, then `<data-root>/voice-profile.md`,
  then `~/.claude/voice/profile.md`).

Keep every message short — verdict or essence first, no walls of text.

## Step 2: Record each decision

For every finding, record one of:

- **post as-is**,
- **post modified** (use the user's new text verbatim),
- **skip**,
- **follow-up issue** (e.g. "Worth a follow-up issue if you prefer not to add
  it here").

Also settle explicitly who creates the follow-up issues — usually leave it to
the PR author.

## Step 3: Re-check the PR before posting

Between drafting and posting the PR often moves (force-push, bot reviews,
author fixes). Always:

- re-fetch the head SHA; if it changed, re-read the reviewed files at the new
  head (`gh api repos/<owner>/<repo>/contents/<file>?ref=<sha>`), re-verify
  every anchor `file:line` by reading the actual line, and drop findings the
  author already fixed;
- re-fetch ALL existing review threads and issue comments, with pagination
  (`per_page=100` or `--paginate`) — the default page silently truncates at 30
  items. Any finding already raised by someone else (bots, other reviewers,
  comment threads) is skipped, or continued in that existing thread — never a
  duplicate thread.

## Step 4: Show the final package

Present the review body plus every approved inline comment, each with its
`file:line` anchor verified on the current head. Then ask for the one-word go.

## Step 5: Post as a single COMMENT review

Only after the explicit go (and nothing else unless the user names it):

```bash
timeout 60 gh api -X POST repos/<owner>/<repo>/pulls/<n>/reviews --input <payload.json>
```

with `{"body": ..., "event": "COMMENT", "comments": [{"path", "line", "body"}, ...]}`.
Build the payload with a small script (e.g. Python with `json.dump`), never
hand-rolled shell quoting.

## Step 6: Verify with pagination, by text

Count the posted review's comments with `?per_page=100`; never trust a
non-paginated count — the default page holds 30 items and the tail looks like
"dropped" comments. If a comment seems missing, search for its text across all
comments before re-sending anything: the review API does not silently drop
comments, but a re-send creates real duplicates. If a comment is genuinely
unplaceable, the pending-review flow (create pending review, add comments,
submit) returns an explicit error instead of failing silently.

## Step 7: Clean up mistakes, report the link

Delete accidental duplicate comments
(`gh api -X DELETE repos/<owner>/<repo>/pulls/comments/<id>`) and stray pending
reviews (`gh api -X DELETE repos/<owner>/<repo>/pulls/<n>/reviews/<id>`), then
give the user the review URL.

## Voice and format rules

- Style every drafted comment in the user's voice: direct openers, short
  sentences, regular dashes (never em dashes), backticks for identifiers,
  "nit:" / "Not a blocker, but..." / "Could you..." / "Would it make sense
  to...?".
- Prefer inline comments over one big review body; each maps to a concrete
  `file:line`.
- Mark every drafted comment as carried over or new; on re-review, drop
  findings that no longer apply.
- Nothing is posted to GitHub until the user names the exact text and action.

## Harness execution notes

- **Claude Code (`Bash` tool):** pass `dangerouslyDisableSandbox: true` on
  every `gh` command in this skill — the sandbox TLS proxy cannot verify
  GitHub's certificates.
- Wrap every command in `timeout` (the `Bash` tool stops commands at 2 minutes
  by default).
