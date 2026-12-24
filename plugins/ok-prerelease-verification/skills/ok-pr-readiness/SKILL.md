---
name: ok-pr-readiness
description: "Assesses whether a GitHub PR has sufficient information to reproduce and verify its changes. Fetches PR metadata, linked issues, comments, and the diff via gh, dispatches the six-criterion assessment to an EnMaaS analyst model by preset (hosted default), and writes a readiness report with PASS/WARN/FAIL verdicts and an overall READY / NEEDS WORK / NOT READY verdict computed deterministically in code. Works with any repository."
argument-hint: "<pr-url> [--repo <path>] [--preset <name>] [--out <file>]"
---

# `ok-pr-readiness` — PR Readiness Assessment

Assesses PR readiness across **Claude Code**, **Codex CLI**, and **OpenCode v2**. Given a GitHub PR URL, the CLI fetches the PR metadata, linked issues, PR comments, and the diff through `gh`, gives the `analyst` model a read-only jail over a local clone (when `--repo` is provided), and produces a structured readiness report. The model classifies the PR kind (`normal` / `trivial` / `refactor` — trivial PRs relax the reproduction and test-evidence criteria, refactors reframe the expected-behavior criterion) and assigns a PASS/WARN/FAIL verdict per criterion; the overall verdict is computed deterministically in code:

- any FAIL on Problem Statement, Reproduction Steps, Expected Behavior After Fix, or Test Evidence → **NOT READY**
- two or more FAILs anywhere → **NOT READY**
- exactly one FAIL on Scope of Changes or Deployment & Verification Notes → **NEEDS WORK**
- zero FAILs and two or more WARNs → **NEEDS WORK**
- zero FAILs and at most one WARN → **READY**

**NOT READY is a valid answer, not a failure** — the stage exits `0` for every verdict.

**This is a report only: nothing is posted to GitHub, and no verification steps are generated.**

## Arguments

- `<pr-url>` (required): GitHub PR URL (`https://github.com/<owner>/<repo>/pull/<number>`) or `<owner>/<repo>#<number>`
- `--repo <path>` (optional): local clone for the read-only jail (`read_file` / `search_code` / `list_files`) so the assessment can verify claims against the code. Without it the report notes the degradation and the assessment works from PR data alone.
- `--preset <name>` (optional): `hosted` | `anthropic` | `openai` | `google`. Selects the `analyst` model. When omitted, the default comes from `config.json` (`defaultPreset`) or the built-in default `hosted`.
- `--out <file>` (CLI-required): output report path. The CLI writes only the file — create the parent directory first (`mkdir -p`).
- `--timeout-ms <ms>` (optional): bounds the whole stage (default 600000; the format retry shares the deadline).
- `--progress-file <path>` (optional): timestamped progress log, always mirrored to stderr.

## Process

**Prerequisites:** `ENMAAS_API_KEY` exported; `gh` installed and authenticated.

**Locating the CLI:** `<plugin-root>` is two directories above this file (`<plugin-root>/skills/ok-pr-readiness/SKILL.md`). Every command below is `node <plugin-root>/scripts/prerelease.mjs <subcommand> ...` (quote the path if it contains spaces).

1. Pick a run directory and create it:

```bash
mkdir -p <run-dir>
```

2. Run the readiness stage (Claude Code / OpenCode: foreground; 15-minute cap):

```bash
timeout 900 node <plugin-root>/scripts/prerelease.mjs readiness \
  --pr <pr-url> \
  [--repo <clone-path>] \
  --out <run-dir>/readiness.md \
  [--preset <name>] \
  --progress-file "<run-dir>/progress.log"
```

3. **Exit codes:** `0` success — the report is written, whatever the overall verdict (READY, NEEDS WORK, or NOT READY); `2` usage error (fix the invocation: invalid `--pr`, missing `--out`, missing output parent directory); `3` runtime failure (missing `ENMAAS_API_KEY`, `gh` failure, EnMaaS error, timeout, or the verdict JSON failed validation after one retry) — never treat `3` as success, and never treat a runtime failure as a NOT READY verdict. Any other exit status (e.g. `124` from `timeout`) is a runtime failure — treat as `3`.

4. Relay the report: read `<run-dir>/readiness.md` and present it in full — the criteria table with per-criterion verdicts and notes, the overall verdict, and the "Missing Information" / "What's Good" sections. The header comment records the preset, model, and any degradation or fetch warnings.

5. Preset details: `timeout 30 node <plugin-root>/scripts/prerelease.mjs presets` renders the live roster (Role `analyst`: Name, Wire ID, Protocol, Effort) plus the effective default and config override state.

### Codex CLI dispatch

**Codex CLI (`shell` / `exec_command`):** Launch the stage detached in the background —

```bash
nohup bash -c 'timeout 900 node "<plugin-root>/scripts/prerelease.mjs" readiness --pr <pr-url> --out <run-dir>/readiness.md --progress-file "<run-dir>/progress.log"; echo $? >"<run-dir>/exit-code"' >"<run-dir>/stdout.log" 2>"<run-dir>/stderr.log" & echo $!
```

— and remember the printed PID. Then run a foreground `tail -n +<offset> "<run-dir>/progress.log"` every ~60 s, starting `<offset>` at 1 on a fresh path (or resetting it to 1 when the path is reused), advancing it past the lines already relayed, and detect completion with `kill -0 <pid>`: when it fails, read `<run-dir>/exit-code` for the stage's exit status and apply the exit-code rules above (`<run-dir>/stdout.log` holds the report, `<run-dir>/stderr.log` its diagnostics).

## Configuration (`~/.ok-plugins/ok-prerelease-verification/config.json`)

Data root resolves as `OK_PRERELEASE_VERIFICATION_HOME`, then `OK_PLUGINS_HOME/ok-prerelease-verification`, then `~/.ok-plugins/ok-prerelease-verification`. The only setting is `defaultPreset`. Regenerate the commented template with:

```bash
node <plugin-root>/scripts/prerelease.mjs config reset
```

The CLI never posts to GitHub; it only reads via `gh` and writes the `--out` file.
