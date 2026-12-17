---
name: ok-pr-review
description: "Multi-harness PR review suite over EnMaaS: summary, ensemble standard review, deep review, impact review, domain profiling, fact-checked comment drafting, and human-gated GitHub review posting. Trigger on '/ok-pr-review', '@ok-pr-review', 'review PR', 'review this PR', GitHub PR URLs, or preset flags '--mix', '--hosted', '--anthropic', '--openai', '--google'."
---

# `ok-pr-review` — Multi-Harness PR Review Suite over EnMaaS

Run deterministic, read-only GitHub PR reviews across **Claude Code**, **Codex CLI**, and **OpenCode v2** via `scripts/pr-review.mjs`. The CLI fetches PR metadata and linked GitHub/Jira context, pins 3-way read-only git worktrees (`pr`, `base`, `main`), runs EnMaaS models with jailed read-only code inspection (`read_file`, `search_code`, `list_files`), drafts voice-styled comments within budget, runs a two-pass adversarial fact-check, and stops before posting to GitHub until the user explicitly approves.

## Step 1: Locate `<plugin-root>` & `pr-review.mjs`

Resolve `<plugin-root>` relative to this `SKILL.md` file (`<skill-dir>`):
- This file is `<plugin-root>/skills/ok-pr-review/SKILL.md`
- The CLI entrypoint is `<skill-dir>/../../scripts/pr-review.mjs` (`<plugin-root>/scripts/pr-review.mjs`)

Always invoke `node "<skill-dir>/../../scripts/pr-review.mjs"` explicitly — never rely on `+x` file permissions.

All artifacts and state live under `${OK_PR_REVIEW_HOME:-${OK_PLUGINS_HOME:-$HOME/.ok-plugins}/ok-pr-review}/repos/{owner}/{repo}/`.

## Step 2: Map Natural Language & Flags to Presets and Subcommands

### Criticality-Tiered Presets

Default preset when unspecified: **`default`** (alias **`--mix`**).

| Flag / Preset | Natural-Language Triggers | Review Strategy |
|---|---|---|
| `default` / `--mix` | Default when unspecified, "mix preset", "cross-model review" | 3-family ensemble (`claude-opus-5.5` + `gpt-6.2-astra` + `gemini-4-carbon`) + `claude-sonnet-5.5` reconciliation/synthesis + `gemini-3.8-flash` mechanical |
| `--hosted` | "review with hosted models", "hosted only", "open-weights only", "RITS models" | 100% RITS open-weights ensemble (`inkling-2-small` + `muse-spark-open` + `glm-5.3`) + `glm-5.3` synthesis + `deepseek-flash` mechanical |
| `--anthropic` | "use anthropic", "review with Claude", "Anthropic only" | Single-vendor vertical (`claude-opus-5.5` review/deep/impact/verify + `claude-sonnet-5.5` cross-check/synthesis/mechanical) |
| `--openai` | "use openai", "review with GPT", "OpenAI only" | Single-vendor vertical (`gpt-6.2-astra` review/deep/verify + `gpt-6.2-sol` impact/cross-check + `gpt-6-luna` synthesis + `gpt-5.4-mini` mechanical) |
| `--google` | "use google", "review with Gemini", "Google only" | Single-vendor vertical (`gemini-4-carbon` review/deep/impact/verify + `gemini-4-neon` cross-check/synthesis + `gemini-3.8-flash` mechanical) |

To inspect active presets, models, and `config.json` overrides offline:

```bash
timeout 30 node "<skill-dir>/../../scripts/pr-review.mjs" presets
```

### Subcommand Routing

`<pr-ref>` accepts `https://github.com/<owner>/<repo>/pull/<N>`, `<owner>/<repo>#<N>`, or `#<N>` / `<N>` (inferred from current repo when unambiguous).

| User Request | Subcommand & Arguments |
|---|---|
| Full PR review (default: "review PR #42", `/ok-pr-review <url>`) | `run <pr-ref> [--mix\|--hosted\|--anthropic\|--openai\|--google] [--deep\|--no-deep] [--impact\|--no-impact] [--delta] [--budget <n>] [--no-fact-check]` |
| Quick orientation ("summarize PR #42", "just a summary") | `summary <pr-ref> [preset flags]` |
| Standard code review only ("run standard review only") | `review <pr-ref> [preset flags] [--delta]` |
| Deep design & behavior-difference review ("run deep review") | `deep-review <pr-ref> [preset flags]` (requires prior `review`) |
| System, RBAC, supply-chain & operational impact ("run impact review") | `impact <pr-ref> [preset flags]` (requires prior `review`) |
| Redraft & fact-check comments ("redraft comments", "prepare comments") | `draft <pr-ref> [preset flags] [--budget <n>] [--no-fact-check]` *(alias: `comment`)* |
| Learn or refresh repository domain profile ("learn repo owner/repo") | `learn-repo <owner/repo \| repo-url> [--mode keep\|regenerate\|merge] [preset flags]` |
| Inspect configured presets ("show PR review presets") | `presets [--json]` |
| Post review to GitHub *(ONLY after explicit user confirmation — see Step 5)* | `post <pr-ref> [--mode pending\|comment\|request-changes\|approve] [--file <path>] [--dry-run]` |
| Submit an existing pending GitHub review *(ONLY after explicit user confirmation — see Step 5)* | `submit <pr-ref> <review-id> <comment\|request-changes\|approve>` |

## Step 3: Execute `pr-review.mjs` with Required Timeout & Sandbox Settings

Multi-stage pipelines (`run`, `review`, `deep-review`, `impact`, `draft`) stream multiple EnMaaS tool-calling rounds and take several minutes — exceeding default 120-second harness tool timeouts.

Each CLI invocation re-creates its progress file (a pre-existing file is truncated), so use a fresh `<progress-path>` per invocation: before each command, run a foreground `mktemp "${TMPDIR:-/tmp}/ok-pr-review-progress.XXXXXX"` call and keep its output as that invocation's `<progress-path>` — or reset `<offset>` to 1 when switching commands on a reused path. Shell variables do not survive into later poll calls, so pass the literal path in every command below:

```bash
timeout 900 node "<skill-dir>/../../scripts/pr-review.mjs" run "<pr-ref>" --mix --progress-file "<progress-path>"
```

*(Use `timeout 600` for single stages like `review`, `deep-review`, `impact`, or `draft`, and `timeout 900` for full `run` pipelines. `--progress-file <path>` is accepted by `run`, `summary`, `review`, `deep-review`, `impact`, `draft`, and `learn-repo`.)*

**Mandatory harness execution rules:**
- **Background mode is required for live narration:** launch every `pr-review.mjs` invocation as a harness background task. A long-timeout foreground wait (`timeout: 900000` / `timeout_ms: 900000` for `run`, `600000` for single stages) still works but runs without narration — nothing is relayed until the command returns.
- **All harnesses — narrate while it runs:** after launching the invocation, poll roughly every 60 s and relay progress to the user.
  - **Claude Code (`Bash` tool):** Set `run_in_background: true`, then call `BashOutput` on that background task every ~60 s.
  - **OpenCode v2 (`shell` tool):** Set `background: true` (and `timeout: 900000` for `run`, `600000` for single stages), then run a foreground `tail -n +<offset> "<progress-path>"` every ~60 s, starting `<offset>` at 1 when each invocation launches and advancing it past the lines already relayed.
  - **Codex CLI (`shell` / `exec_command`):** Launch the invocation detached in the background — `nohup bash -c 'timeout 900 node "<skill-dir>/../../scripts/pr-review.mjs" run "<pr-ref>" --mix --progress-file "<progress-path>"; echo $? >"<exit-file>"' >"<stdout-out>" 2>"<stderr-out>" & echo $!` (`timeout 600` for single stages) — and remember the PID. Then poll every ~60 s with a foreground `tail -n +<offset> "<progress-path>"`, advancing `<offset>` past the lines already relayed, and detect completion with `kill -0 <pid>`: when it fails, read `<exit-file>` for the exit status, `<stdout-out>` for the command's stdout, and continue with Step 4 (`<stderr-out>` holds diagnostics).
  - Post **at most one short status line per poll**, and only for events that are new since the previous poll (e.g. `review: 2/3 models done, deep-review running`); stay silent when nothing new arrived. Stop polling when the background task (or `kill -0`) reports completion, then continue with Step 4.
- **Claude Code (`Bash` tool):** Always pass **`dangerouslyDisableSandbox: true`** on every `pr-review.mjs` command that calls `gh`, `git`, or EnMaaS HTTPS endpoints (`run`, `summary`, `review`, `deep-review`, `impact`, `draft`, `learn-repo`, `post`, `submit`), because the sandbox TLS proxy blocks GitHub and EnMaaS certificate verification.
- **Missing `ENMAAS_API_KEY`:** If `pr-review.mjs` exits non-zero reporting `Missing required environment variable ENMAAS_API_KEY`, stop and ask the user to export `ENMAAS_API_KEY` in their environment.

## Step 4: Inspect Artifacts & Present the Review Digest

After `run` or `draft` (`comment`) completes, read the generated artifacts in `${OK_PR_REVIEW_HOME:-${OK_PLUGINS_HOME:-$HOME/.ok-plugins}/ok-pr-review}/repos/{owner}/{repo}/` — specifically `{pr}-comment.md` and `{pr}-fact-check.md` (plus `{pr}-summary.md` / `{pr}-review.md` if needed for context) — and present a clear digest in chat:

1. **Verdict & Stage Summary:** Overall verdict (`APPROVE`, `COMMENT`, or `REQUEST_CHANGES`), perspective (`author` vs `reviewer`), and per-stage finding counts (`critical / warning / suggestion`, plus whether `deep-review` and `impact` ran or ensemble degraded).
2. **Fact-Check Summary:** Counts from `{pr}-fact-check.md` / CLI output: `confirmed / corrected / dropped / needHuman` (or skipped reason if checkouts were unavailable).
3. **`Needs a human decision` Items:** Quote any items listed under `## Needs a human decision` in `{pr}-fact-check.md` (`SPLIT` or unverified claims kept in the draft for human judgment).
4. **Budget Drops:** Surface any `Dropped for budget:` line if low-priority inline comments were cut to stay within `--budget`.
5. **Drafted Comments:** Present all drafted review comments from `{pr}-comment.md` (with file/line anchors and bodies) so the user can read, edit, drop, or approve them directly in chat.

If the user asks to tweak wording, remove a comment, or adjust severity, edit `{pr}-comment.md` (and optionally verify payload formatting with `post <pr-ref> --dry-run`), then show the updated draft and ask again before posting.

## Step 5: Hard Human Confirmation Gate Before Posting or Submitting

**HARD GATE — NEVER VIOLATE:**
- **NEVER** run `pr-review.mjs post`, `pr-review.mjs submit`, or `scripts/post-comments.sh` (except with `--dry-run`) automatically after `run` or `draft`.
- After presenting the digest and drafted comments, **STOP** and ask the user whether they want to post the review to GitHub and which mode to use:
  - `pending` *(default — creates a pending draft review on GitHub visible only to the user until submitted)*
  - `comment` *(submits immediately as a `COMMENT` review)*
  - `request-changes` *(submits immediately as `REQUEST_CHANGES`)*
  - `approve` *(submits immediately as `APPROVE`)*
- Only execute `post` or `submit` **after** the user explicitly confirms in chat and chooses or confirms the mode:

```bash
timeout 60 node "<skill-dir>/../../scripts/pr-review.mjs" post "<pr-ref>" --mode <pending|comment|request-changes|approve>
```

And to submit an already-created pending review after explicit confirmation:

```bash
timeout 60 node "<skill-dir>/../../scripts/pr-review.mjs" submit "<pr-ref>" "<review-id>" "<comment|request-changes|approve>"
```
