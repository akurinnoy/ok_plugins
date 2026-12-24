# ok-prerelease-verification

PR readiness assessment for any GitHub repo, plus a DWO (DevWorkspace Operator) prerelease verification checklist generator — as a portable CLI plugin for **Claude Code**, **Codex CLI**, and **OpenCode v2**. Both skills fetch their inputs through `gh`, dispatch the analysis to an EnMaaS model selected by **preset**, validate the output against a strict format contract (one format retry inside the stage deadline), and write a markdown document to `--out`. Nothing is posted to GitHub and no cluster commands are ever executed by the plugin — the generated checklist is executed by the user.

Version: `ok-prerelease-verification@1.0.0` (first versioned release — the CLI runtime, presets, and multi-harness packaging land here; the skills were previously prompt-only and Claude-only).

## Skills

### ok-prerelease-verification

Generates a manual, copy-pasteable verification checklist for confirming a specific GitHub PR fix is correctly included in a DWO prerelease build.

```
/ok-prerelease-verification https://github.com/devfile/devworkspace-operator/pull/123 [--repo <dwo-clone>] [--preset <name>]
```

1. Fetches PR metadata and linked issues via `gh`
2. Reads the diff (capped, with a truncation note) and — when `--repo` is given — opens a read-only jail (`read_file` / `search_code` / `list_files`) over the local clone
3. Derives verification criteria the DWO way: what Kubernetes resource changed, what should exist (or NOT exist) after the fix, what DevWorkspace configuration triggers it, and whether the changed logger uses `.V(1)` (info messages invisible at default verbosity → verify by absence)
4. Validates the checklist structurally (sequential `### Step N:` sections, no unresolved `<placeholder>` tokens in bash fences) and writes it to `--out`

### ok-pr-readiness

Assesses whether any GitHub PR has enough information to reproduce and verify its changes. Produces a structured readiness report — works with any repository.

```
/ok-pr-readiness https://github.com/<owner>/<repo>/pull/123 [--repo <clone>] [--preset <name>]
```

1. Fetches PR metadata, linked issues, PR comments, and the diff via `gh`
2. The `analyst` model classifies the PR kind (`normal` / `trivial` / `refactor`) and assigns PASS / WARN / FAIL per criterion: problem statement, reproduction steps, expected behavior after fix, scope of changes, test evidence, deployment & verification notes
3. The overall verdict — READY / NEEDS WORK / NOT READY — is computed **deterministically in code**, not by the model; `NOT READY` exits `0` (it is the answer, not a failure)
4. Writes the report (criteria table, overall verdict, missing information, what's good) to `--out`

## Presets

One preset selects the `analyst` model for both stages. Pick it per run with `--preset <name>` or set a default in `config.json`. The built-in default is `hosted` (open-weights, works on every EnMaaS account).

| Preset | `analyst` (verify, readiness) |
|---|---|
| `hosted` _(default)_ | `glm-5.3` — `rits/zai-org/glm-5-3` |
| `anthropic` | `claude-sonnet-5.5` — `claude-sonnet-5-5` (effort `high`) |
| `openai` | `gpt-6-luna` — `gpt-6-luna` (effort `xhigh`) |
| `google` | `gemini-4-neon` — `gemini-4-neon` |

Run `node scripts/prerelease.mjs presets` for the live table (including wire protocols) and the effective default.

## CLI

```
node scripts/prerelease.mjs verify     --pr <url|owner/repo#N> --out <file> [--repo <path>] [--preset <name>] [--timeout-ms <ms>] [--progress-file <path>]
node scripts/prerelease.mjs readiness  --pr <url|owner/repo#N> --out <file> [--repo <path>] [--preset <name>] [--timeout-ms <ms>] [--progress-file <path>]
node scripts/prerelease.mjs presets [--json]
node scripts/prerelease.mjs config reset [--data-root <dir>]
```

Exit codes: `0` success (including a readiness verdict of `NOT READY`), `2` usage error, `3` runtime failure (missing `ENMAAS_API_KEY`, `gh` failure, EnMaaS error, timeout, output invalid after the one format retry). `--timeout-ms` bounds the whole stage; the retry shares the deadline. The CLI writes only the `--out` file — create its parent directory first.

## Configuration

Data root: `OK_PRERELEASE_VERIFICATION_HOME`, then `OK_PLUGINS_HOME/ok-prerelease-verification`, then `~/.ok-plugins/ok-prerelease-verification`. The only setting is `defaultPreset`; unknown keys warn. Regenerate the commented template with `node scripts/prerelease.mjs config reset` (backs up the previous file).

## Prerequisites

- `ENMAAS_API_KEY` exported (required for both stages)
- `gh` installed and authenticated (PR metadata, diff, linked issues, comments)
- Optional: a local clone passed via `--repo` for the read-only jail — without it both stages run degraded (noted in the output header)

## Installation

```
/plugin install ok-prerelease-verification@ok-plugins
```
