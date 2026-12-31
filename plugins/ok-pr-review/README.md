# ok-pr-review

A zero-dependency multi-harness PR review plugin (`v2.6.0`) for **Claude Code**, **Codex CLI**, and **OpenCode v2**. Runs a deterministic Node.js ESM pipeline over the **EnMaaS HTTP API** with 5 criticality-tiered presets (`--mix`, `--hosted`, `--anthropic`, `--openai`, `--google`), pinned 3-way read-only git worktree inspection (`pr`, `base`, `main`), voice-styled comment drafting, two-pass adversarial fact-checking, and human-gated GitHub review posting.

## How It Works

```text
  PR Ref (<owner>/<repo>#<N> | URL | #<N>)
                     │
                     ▼
  ┌────────────────────────────────────────────────────────┐
  │ Fetch PR Data (gh) + Linked Issues/PRs/Jira (gh/acli)  │
  │ + Pin 3-Way Read-Only Git Worktrees (pr, base, main)   │
  └──────────────────────────┬─────────────────────────────┘
                             │
                             ▼
  ┌────────────────────────────────────────────────────────┐
  │ 1. Summary + Scope Decision (runDeepReview, runImpact) │
  └──────────────────────────┬─────────────────────────────┘
                             │
                             ▼
  ┌────────────────────────────────────────────────────────┐
  │ 2. Standard Review (3-model ensemble + reconcile on    │
  │    default/hosted; 1 flagship reviewer on vendor)      │
  └──────────────┬───────────────────────────┬─────────────┘
                 │ (if warranted)            │ (if warranted)
                 ▼                           ▼
      ┌────────────────────┐      ┌────────────────────┐
      │ 3a. Deep Review    │      │ 3b. Impact Review  │
      │ (design & tests)   │      │ (RBAC/ops/supply)  │
      └──────────┬─────────┘      └──────────┬─────────┘
                 └─────────────┬─────────────┘
                               ▼
  ┌────────────────────────────────────────────────────────┐
  │ 4. Draft Comments (dedup + hunk anchors + budget cap   │
  │    + optional voice profile + strict comment-style)    │
  └──────────────────────────┬─────────────────────────────┘
                             │
                             ▼
  ┌────────────────────────────────────────────────────────┐
  │ 5. Two-Pass Fact-Check (split-claims -> parallel       │
  │    verify -> cross-check non-CONFIRMED -> apply-facts) │
  └──────────────────────────┬─────────────────────────────┘
                             │
                             ▼
  ┌────────────────────────────────────────────────────────┐
  │ 6. Human Confirmation Gate -> post / submit via gh api │
  └────────────────────────────────────────────────────────┘
```

- **Jailed Read-Only Code Inspection:** Code-inspection stages (`review`, `deep-review`, `impact`, and `fact-check`) get a 3-tool read-only loop (`read_file`, `search_code`, `list_files`) confined via `realpath` to pinned detached checkouts (`pr`, `base`, `main`) and `{pr}-raw` / findings artifacts — never modifying the checkout or invoking arbitrary shell commands.
- **Adversarial Fact-Checking:** Before presenting drafted comments, `fact-check` backs up `{pr}-comment-precheck.md`, splits every factual claim (`pr-code`, `base-code`, `main-code`, `discussion`, `external`), verifies claims against the pinned checkouts, cross-checks every non-`CONFIRMED` verdict with a second model, rewrites `{pr}-comment.md`, and flags any `SPLIT` claims under `## Needs a human decision` in `{pr}-fact-check.md`.
- **Human-Gated Posting:** `pr-review.mjs run` and `draft` **never** post to GitHub. Posting (`pending`, `comment`, `request-changes`, or `approve`) only runs when you explicitly confirm in chat.

## Prerequisites

- **Node.js >= 20** (built-in ESM modules only — zero npm packages).
- **CLI tools:** `git`, `gh` (authenticated via `gh auth status`), `jq`, `awk`
  - Optional: `rg` (`ripgrep`, with automatic pure-Node regex fallback if absent), `acli` (Atlassian CLI for optional Jira ticket context enrichment).
- **`ENMAAS_API_KEY`** exported in your shell environment:
  ```bash
  export ENMAAS_API_KEY="<your-enmaas-api-key>"
  ```
- Optional environment variables:
  - `ENMAAS_BASE_URL` — EnMaaS gateway URL override (default: `https://api.enmaas.devshift.net`)
  - `OK_PR_REVIEW_HOME` — artifact & config root override (default: `${OK_PLUGINS_HOME:-~/.ok-plugins}/ok-pr-review`)
  - `OK_PLUGINS_HOME` — shared root for all ok-* plugins (default: `~/.ok-plugins`); ok-pr-review data lives at `<root>/ok-pr-review`
  - `OK_PR_REVIEW_VOICE_PROFILE` — path to a markdown voice profile for comment tone

## Installation

### Claude Code

Register the `ok-plugins` marketplace once, then install `ok-pr-review`:

```text
/plugin marketplace add https://github.com/akurinnoy/ok_plugins
/plugin install ok-pr-review@ok-plugins
```

For local development from a checkout:

```bash
claude --plugin-dir /path/to/ok_plugins/plugins/ok-pr-review
```

### Codex CLI

Codex CLI reads `.claude-plugin/marketplace.json` together with `plugins/ok-pr-review/.codex-plugin/plugin.json`:

```bash
codex plugin marketplace upgrade ok-plugins
codex plugin add ok-pr-review@ok-plugins
```

Or open `/plugins` inside Codex CLI and install **`ok-pr-review`** from the `ok-plugins` marketplace.

### OpenCode v2

Install directly from GitHub:

```bash
opencode plugin add "github:akurinnoy/ok_plugins#main::path:plugins/ok-pr-review"
```

Or point `opencode.jsonc` at a local checkout for development:

```jsonc
{
  "plugins": ["/abs/path/to/ok_plugins/plugins/ok-pr-review"]
}
```

## Built-In Presets

Default preset when unspecified: **`hosted`**.

- **Cross-family presets (`--mix`, `--hosted`)** run a **3-model (`--mix`) or 4-model (`--hosted`) parallel ensemble + `reconcile`** on `review`.
- **Single-vendor presets (`--anthropic`, `--openai`, `--google`)** run **1 flagship reviewer** on `review` and cascade mid-tier and fast models from the same vendor onto synthesis and mechanical stages.

| Stage / Role | `--mix` | `--hosted` (RITS) | `--anthropic` | `--openai` | `--google` |
|---|---|---|---|---|---|
| **`reviewers`** | `claude-opus-5.5` + `gpt-6.2-astra` + `gemini-4-carbon` | `inkling-2-small` + `muse-spark-open` + `glm-5.3` + `ergo` | `claude-opus-5.5` | `gpt-6.2-astra` | `gemini-4-carbon` |
| **`deepReview`** | `claude-opus-5.5` | `glm-5.3` | `claude-opus-5.5` | `gpt-6.2-astra` | `gemini-4-carbon` |
| **`impact`** | `gpt-6.2-astra` | `glm-5.3` | `claude-opus-5.5` | `gpt-6.2-sol` | `gemini-4-carbon` |
| **`verifyCode`** | `gpt-6.2-astra` | `glm-5.3` | `claude-opus-5.5` | `gpt-6.2-astra` | `gemini-4-carbon` |
| **`crossChecker`** | `claude-sonnet-5.5` | `inkling-2-small` | `claude-sonnet-5.5` | `gpt-6.2-sol` | `gemini-4-neon` |
| **`synthesis`** | `claude-sonnet-5.5` | `glm-5.3` | `claude-sonnet-5.5` | `gpt-6-luna` | `gemini-4-neon` |
| **`mechanical`** | `gemini-3.8-flash` | `ergo` | `claude-sonnet-5.5` | `gpt-5.4-mini` | `gemini-3.8-flash` |

## Usage in Chat

### Inline Flags & Natural Language

- **Claude Code / Codex CLI:**
  ```text
  /ok-pr-review owner/repo#123
  /ok-pr-review --hosted https://github.com/owner/repo/pull/123
  /ok-pr-review --anthropic #123 --deep
  /ok-pr-review --openai owner/repo#123 --budget 8
  /ok-pr-review learn-repo owner/repo
  ```
- **OpenCode v2 (`@skill-id`):**
  ```text
  @ok-pr-review owner/repo#123
  @ok-pr-review --hosted https://github.com/owner/repo/pull/123
  @ok-pr-review --google #123
  ```
- **Natural language:**
  - *"Review PR owner/repo#123"* -> `run` with the `hosted` preset
  - *"Review this PR with hosted models"* -> `run --hosted`
  - *"Run a deep review with Anthropic on #123"* -> `deep-review --anthropic`
  - *"Summarize PR #123"* -> `summary`
  - *"Redraft comments for #123 with budget 6"* -> `draft --budget 6`

After `run` or `draft`, the skill presents the verdict, finding counts, fact-check summary (`confirmed / corrected / dropped / needHuman`), any `Needs a human decision` or `Dropped for budget` items, and the drafted comments from `{pr}-comment.md` — then **waits for your explicit confirmation** before posting (`pending`, `comment`, `request-changes`, or `approve`).

**Progress:** `run`, `summary`, `review`, `deep-review`, `impact`, `draft`, and `learn-repo` narrate each stage and model call on stderr; `--progress-file <path>` mirrors the same events to a file, one `<ISO timestamp> <message>` line per event, and the `ok-pr-review` skill relays new lines while the run is in flight (`BashOutput` in Claude Code; `tail` in OpenCode and Codex).

### `ok-pr-review-draft-walkthrough` — Finding-by-Finding Review Walkthrough

A second skill, `ok-pr-review-draft-walkthrough`, turns a finished review draft (`{pr}-comment.md` from `draft`, or your own review pass) into a posted GitHub review through a per-finding conversation. Nothing reaches GitHub that you have not seen and approved word for word:

- Findings are presented one at a time — essence, nuances or options with trade-offs, a recommendation, and the exact draft comment text (small nits may be batched).
- You decide per finding: post as-is, post modified, skip, or frame as a follow-up issue.
- Before posting it re-checks the PR: if the head moved (force-push, author fixes), every `file:line` anchor is re-verified on the new head and already-fixed findings are dropped; all existing review threads and issue comments are re-fetched **with pagination** (`per_page=100` / `--paginate`), so no finding duplicates a thread someone else already opened — continue that thread instead.
- After your one-word go it posts the approved package as a **single `COMMENT` review** via `gh api -X POST repos/<owner>/<repo>/pulls/<n>/reviews` with a `body` + `comments[]` payload built by a script, then verifies the posted comments **with pagination and text search** (a re-send without checking creates real duplicates), cleans up accidental duplicates and stray pending reviews, and hands you the review URL.

Trigger it with *"walk through the findings"*, *"go over the comments"*, *"triage the draft"*, or *"пройдемось по кожній знахідці"*. It is not for incoming review comments on your own PRs — that is `ok-pr-review-comments-triage`.

### `ok-pr-review-comments-triage` — Incoming Review Comments Triage

A third skill, `ok-pr-review-comments-triage`, works through an external reviewer's comments (bot or human) on **your** pull request one thread at a time, with you deciding each item before any code change or reply:

- Setup fetches all review threads via `gh api graphql` and records the `headRefOid` — a later pass anchored to an older head is stale, and its comments may already be obsolete.
- Each comment gets a brief restatement, an analysis checked against the shipped code (not the reviewer's confidence), a twin check for the same claim elsewhere, then your verdict: `fix`, `reply`, `fold into <other item>`, or `skip`.
- Fixes land as local edits — one issue per signed commit, a behavior fix ships with a test that fails without it, and pushes happen only on your explicit confirmation. Replies go out after the fix is pushed, with the commit SHA.
- Threads are resolved via the `resolveReviewThread` GraphQL mutation only after the fix is pushed and the reply is posted, with the `isResolved` result verified. A thread waiting on something real stays open, with the blocker named.

Trigger it with *"triage the review"*, *"work through the review comments"*, or *"розбери коментарі ревʼюерів"*. It is not for reviewing a diff on your own initiative (that is `ok-pr-review`) or for walking your own drafted review before posting (that is `ok-pr-review-draft-walkthrough`).

### Direct CLI Commands

```bash
# Inspect built-in presets offline
node plugins/ok-pr-review/scripts/pr-review.mjs presets

# Full interactive review pipeline (fetches, reviews, drafts, fact-checks; never posts)
node plugins/ok-pr-review/scripts/pr-review.mjs run owner/repo#123 --mix

# Individual stages
node plugins/ok-pr-review/scripts/pr-review.mjs summary owner/repo#123
node plugins/ok-pr-review/scripts/pr-review.mjs review owner/repo#123 --hosted
node plugins/ok-pr-review/scripts/pr-review.mjs deep-review owner/repo#123
node plugins/ok-pr-review/scripts/pr-review.mjs impact owner/repo#123
node plugins/ok-pr-review/scripts/pr-review.mjs draft owner/repo#123 --budget 10

# Incremental delta re-review after new commits
node plugins/ok-pr-review/scripts/pr-review.mjs run owner/repo#123 --delta

# Build or update reusable domain profile for a repository
node plugins/ok-pr-review/scripts/pr-review.mjs learn-repo owner/repo --mode merge

# Preview or post review to GitHub (pending draft by default)
node plugins/ok-pr-review/scripts/pr-review.mjs post owner/repo#123 --dry-run
node plugins/ok-pr-review/scripts/pr-review.mjs post owner/repo#123 --mode pending

# Submit an existing pending review
node plugins/ok-pr-review/scripts/pr-review.mjs submit owner/repo#123 987654321 comment

# Mirror timestamped progress events to a file while the run is in flight
node plugins/ok-pr-review/scripts/pr-review.mjs run owner/repo#123 --mix --progress-file /tmp/ok-pr-review-progress.log
```

## Configuration (`~/.ok-plugins/ok-pr-review/config.json`)

On first run the plugin writes a commented template to `~/.ok-plugins/ok-pr-review/config.json` (resolved from `${OK_PR_REVIEW_HOME:-${OK_PLUGINS_HOME:-~/.ok-plugins}/ok-pr-review}`). Earlier versions stored data at `~/.ok-pr-review`; that directory is not read or migrated — move it manually to keep your settings. The only setting is `defaultPreset` — uncomment its line to pick your default; every active value is your deliberate choice, everything else follows the plugin's built-in defaults.

```jsonc
// ok-pr-review configuration.
// The only setting is the default preset: mix | hosted | anthropic | openai | google.
// Defaults live in the plugin code. Other keys are ignored with a warning.
// Regenerate with: node scripts/pr-review.mjs config reset
{
  // "defaultPreset": "mix",
  "$generatedBy": "ok-pr-review@2.6.0"
}
```

To change the default preset, uncomment the single `"defaultPreset"` line and set it to `mix`, `hosted`, `anthropic`, `openai`, or `google`:

```jsonc
{
  "defaultPreset": "hosted",
  "$generatedBy": "ok-pr-review@2.6.0"
}
```

- **JSONC tolerance:** `//` line comments are stripped before parsing (string-aware, so `//` inside values like URLs survives). The template as shipped, the uncommented file, and pre-existing plain-JSON files all parse.
- **`$generatedBy` stamp:** marks the plugin version that wrote the file. It is silently ignored by the loader, but when its version differs from the running plugin's, a one-line stderr note points at `config reset`.
- **Override visibility:** when `config.json` sets `defaultPreset`, `pr-review.mjs presets` prints an extra line: `- **Overridden by config.json:** defaultPreset`.

### Removed keys (`v2.1.0` breaking change)

The config schema was reduced to the single `defaultPreset` key. Keys honored by `2.0.0` no longer take effect: each one emits a one-line stderr warning with its replacement hint and is then ignored, and the built-in defaults apply.

| Removed key | Use instead |
|---|---|
| `presets` | `--preset <name>` per run; model-lineup changes belong in a plugin PR |
| `timeoutMs` | `--timeout-ms` flag |
| `commentBudget` | `--budget` flag |
| `baseUrl` | `ENMAAS_BASE_URL` environment variable |
| `voiceProfilePath` | `OK_PR_REVIEW_VOICE_PROFILE` environment variable (see lookup order below) |

Any other unknown key warns and is ignored the same way — the loader never throws on unknown keys. Strict validation remains only for an unknown `defaultPreset` value and malformed JSON.

### `config reset`

```bash
# Back up the existing config.json to config.json.bak-<YYYYMMDD> (UTC date;
# -2, -3, ... suffixes on same-day collisions), then write the fresh
# template. Runs offline; never deletes the backup.
node plugins/ok-pr-review/scripts/pr-review.mjs config reset
node plugins/ok-pr-review/scripts/pr-review.mjs config reset --data-root /custom/dir
```

There is no automatic migration between plugin versions — reset, then diff against the `.bak` file by hand.

**Voice profile lookup order (optional, read-only):**
1. `OK_PR_REVIEW_VOICE_PROFILE` environment variable
2. `${OK_PR_REVIEW_HOME:-${OK_PLUGINS_HOME:-~/.ok-plugins}/ok-pr-review}/voice-profile.md`
3. `~/.claude/voice/profile.md` (automatic read-only `my-voice` fallback when present)

## Artifact Storage

All review artifacts and cached worktrees are stored under `${OK_PR_REVIEW_HOME:-${OK_PLUGINS_HOME:-~/.ok-plugins}/ok-pr-review}`:

```text
~/.ok-plugins/ok-pr-review/
├── .github-user
├── config.json                              # optional
└── repos/{owner}/{repo}/
    ├── _git-cache/                          # shared blobless bare repo cache (--filter=blob:none)
    ├── profile.md                           # reusable domain profile (from learn-repo)
    ├── {pr}-raw/                            # metadata.json, overview.txt, comments.txt, files.txt, diff.txt, inline-comments.json, commits.json
    ├── {pr}-check/                          # CHECKOUTS.md + detached worktrees: pr/, base/, main/
    ├── {pr}-linked-context.md               # linked GitHub issues/PRs & Jira summary
    ├── {pr}-summary.md                      # pre-flight summary & scope decision
    ├── {pr}-review-{slug}.md                # per-model ensemble review transcripts
    ├── {pr}-review.md                       # canonical reconciled standard review
    ├── {pr}-deep-review.md                  # optional deep design & testing review
    ├── {pr}-impact.md                       # optional system & operational impact review
    ├── {pr}-comment-precheck.md             # pre-fact-check draft backup
    ├── {pr}-comment.md                      # final fact-checked review draft
    └── {pr}-fact-check.md                   # claim-by-claim verification report
```

## Plugin Layout

```text
plugins/ok-pr-review/
├── .claude-plugin/plugin.json         # Claude Code manifest (v2.6.0)
├── .codex-plugin/plugin.json          # Codex CLI manifest (v2.6.0)
├── package.json                       # OpenCode v2 ESM package manifest (zero dependencies)
├── index.js                           # OpenCode v2 skill registration via ctx.skill.transform
├── skills/
│   ├── ok-pr-review/SKILL.md            # Unified PR review skill + human posting gate
│   ├── ok-pr-review-comments-triage/SKILL.md # Incoming review comments triage on the user's own PRs
│   └── ok-pr-review-draft-walkthrough/SKILL.md # Finding-by-finding review walkthrough + COMMENT-review posting
├── scripts/
│   ├── pr-review.mjs                  # Main CLI entrypoint
│   ├── fetch-summary-data.sh          # Parallel gh summary metadata/files/diff fetcher
│   ├── fetch-pr-data.sh               # Parallel gh PR artifact fetcher
│   └── post-comments.sh               # gh api + jq review creator & submitter
├── lib/
│   ├── config.mjs                     # 5 built-in presets, model catalog, config.json loader
│   ├── tools.mjs                      # Realpath-jailed read_file, search_code, list_files
│   ├── enmaas.mjs                     # Streaming EnMaaS client + multi-turn tool loop
│   ├── context.mjs                    # PR ref parser, linked context, 3-way git worktrees
│   ├── prompts.mjs                    # Stage prompts, schemas, and comment-style rules
│   └── pipeline.mjs                   # Stage runners, ensemble reconciliation, 2-pass fact-check
└── tests/
    ├── config.test.mjs
    ├── tools.test.mjs
    ├── enmaas.test.mjs
    ├── context.test.mjs
    ├── pipeline.test.mjs
    ├── post-comments.test.mjs
    └── opencode-plugin.test.mjs
```

## Testing

```bash
npm --prefix plugins/ok-pr-review test
```

## License

EPL-2.0 — see [LICENSE](../../LICENSE) in the repository root.
