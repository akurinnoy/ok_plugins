---
name: ok-prerelease-verification
description: "Generates a manual, ready-to-run verification checklist for confirming a GitHub PR fix is correctly included in a DWO prerelease build. Fetches PR data via gh, dispatches checklist generation to an EnMaaS analyst model by preset (hosted default), validates the checklist format, and writes it to a file. The user executes the checklist — the CLI never touches the cluster."
argument-hint: "<pr-url> [--repo <path>] [--preset <name>] [--out <file>]"
---

# `ok-prerelease-verification` — Pre-Release Verification Checklist

Generates the checklist across **Claude Code**, **Codex CLI**, and **OpenCode v2**. Given a GitHub PR URL, the CLI fetches the PR metadata, linked issues, and diff through `gh`, gives the `analyst` model a read-only jail over the local DevWorkspace Operator clone (when `--repo` is provided), and produces a numbered, copy-pasteable verification checklist grounded in the DWO methodology — including the `.V(1)` log-verbosity gotcha: when the changed controller logger logs at `.V(1)`, the checklist verifies absence of errors and unexpected resources instead of presence of info messages.

**The user executes the checklist themselves in their terminal against a cluster running the prerelease build — you do NOT run anything on the cluster.**

## Arguments

- `<pr-url>` (required): GitHub PR URL (`https://github.com/<owner>/<repo>/pull/<number>`) or `<owner>/<repo>#<number>`
- `--repo <path>` (optional but strongly recommended): local DWO clone for the read-only jail (`read_file` / `search_code` / `list_files`). Without it the checklist degrades to PR-data-only and the output carries a note; the `.V(1)` check is skipped.
- `--preset <name>` (optional): `hosted` | `anthropic` | `openai` | `google`. Selects the `analyst` model. When omitted, the default comes from `config.json` (`defaultPreset`) or the built-in default `hosted`.
- `--out <file>` (CLI-required): output checklist path. The CLI writes only the file — create the parent directory first (`mkdir -p`).
- `--timeout-ms <ms>` (optional): bounds the whole stage (default 600000; the format retry shares the deadline).
- `--progress-file <path>` (optional): timestamped progress log, always mirrored to stderr.

## Process

**Prerequisites:** `ENMAAS_API_KEY` exported; `gh` installed and authenticated; the target DWO clone at HEAD of the PR branch when `--repo` is used.

**Locating the CLI:** `<plugin-root>` is two directories above this file (`<plugin-root>/skills/ok-prerelease-verification/SKILL.md`). Every command below is `node <plugin-root>/scripts/prerelease.mjs <subcommand> ...` (quote the path if it contains spaces).

1. Pick a run directory and create it:

```bash
mkdir -p <run-dir>
```

2. Run the verify stage (Claude Code / OpenCode: foreground; 15-minute cap):

```bash
timeout 900 node <plugin-root>/scripts/prerelease.mjs verify \
  --pr <pr-url> \
  --repo <dwo-clone-path> \
  --out <run-dir>/checklist.md \
  [--preset <name>] \
  --progress-file "<run-dir>/progress.log"
```

Drop `--repo` when no local clone exists.

3. **Exit codes:** `0` success — the checklist is written; `2` usage error (fix the invocation: invalid `--pr`, missing `--out`, missing output parent directory, or the PR has an empty diff — there is nothing to verify); `3` runtime failure (missing `ENMAAS_API_KEY`, `gh` failure, EnMaaS error, timeout, or the checklist failed format validation after one retry) — never treat `3` as success. Any other exit status (e.g. `124` from `timeout`) is a runtime failure — treat as `3`.

4. Relay the checklist: read `<run-dir>/checklist.md` and present it to the user in full. The header comment records the preset, model, and any degradation or fetch warnings. The user executes the steps — you do NOT run `oc`/`kubectl`.

5. Preset details: `timeout 30 node <plugin-root>/scripts/prerelease.mjs presets` renders the live roster (Role `analyst`: Name, Wire ID, Protocol, Effort) plus the effective default and config override state.

### Codex CLI dispatch

**Codex CLI (`shell` / `exec_command`):** Launch the stage detached in the background —

```bash
nohup bash -c 'timeout 900 node "<plugin-root>/scripts/prerelease.mjs" verify --pr <pr-url> --repo <dwo-clone-path> --out <run-dir>/checklist.md --progress-file "<run-dir>/progress.log"; echo $? >"<run-dir>/exit-code"' >"<run-dir>/stdout.log" 2>"<run-dir>/stderr.log" & echo $!
```

— and remember the printed PID. Then run a foreground `tail -n +<offset> "<run-dir>/progress.log"` every ~60 s, starting `<offset>` at 1 on a fresh path (or resetting it to 1 when the path is reused), advancing it past the lines already relayed, and detect completion with `kill -0 <pid>`: when it fails, read `<run-dir>/exit-code` for the stage's exit status and apply the exit-code rules above (`<run-dir>/stdout.log` holds the checklist, `<run-dir>/stderr.log` its diagnostics).

## Configuration (`~/.ok-plugins/ok-prerelease-verification/config.json`)

Data root resolves as `OK_PRERELEASE_VERIFICATION_HOME`, then `OK_PLUGINS_HOME/ok-prerelease-verification`, then `~/.ok-plugins/ok-prerelease-verification`. The only setting is `defaultPreset`. Regenerate the commented template with:

```bash
node <plugin-root>/scripts/prerelease.mjs config reset
```

The CLI never posts to GitHub and never runs cluster commands; it only reads via `gh` and writes the `--out` file.
