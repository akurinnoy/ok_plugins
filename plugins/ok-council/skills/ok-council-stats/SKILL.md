---
name: ok-council-stats
description: "Inspect cross-model AI Council performance statistics (z-normalized accuracy/insight, win share, latency, failure rates) and run blind Phase-3 Chairman benchmarks across historical runs. Trigger on '/ok-council-stats', 'council stats', 'benchmark chairman', 'which council model is best', or requests to evaluate and pin a Chairman."
---

# `ok-council-stats` — Council Metrics & Blind Chairman Benchmark

Analyze logged council sessions under `${OK_COUNCIL_HOME:-${OK_PLUGINS_HOME:-$HOME/.ok-plugins}/ok-council}` and empirically benchmark which model synthesizes the strongest Phase-3 Chairman verdicts.

## Locate `<plugin-root>`

Resolve `<plugin-root>` as **two directories up** from this `SKILL.md` file:
- This file is `<plugin-root>/skills/ok-council-stats/SKILL.md`
- The CLI entrypoint is `<plugin-root>/scripts/council.mjs` (relative to this skill directory: `../../scripts/council.mjs`)

Always invoke `node "<plugin-root>/scripts/council.mjs"` explicitly — never rely on `+x` file permissions.

## 1. View Aggregated Model Statistics (`stats`)

Runs completely offline (no `ENMAAS_API_KEY` required) against `${OK_COUNCIL_HOME:-${OK_PLUGINS_HOME:-$HOME/.ok-plugins}/ok-council}/logs/councils.jsonl` and `logs/chairman-benchmarks.jsonl`:

```bash
timeout 60 node "<plugin-root>/scripts/council.mjs" stats
```

Aggregates every logged run; the output includes a per-preset breakdown when the history mixes presets. There is no filter flag — `stats` takes no options beyond `--data-root`.

Present the returned Markdown table and highlight notable patterns:
- **Normalized Peer Quality (`Norm Acc`, `Norm Ins`):** Per-reviewer z-score normalized scores (`1..10`) eliminating harsh/generous reviewer bias, with self-scores excluded.
- **Strongest Win Share:** How often peers picked a model's anonymized opinion as the single strongest response.
- **Reliability & Speed:** Failure rate, average latency, token usage, Chairman synthesis count, and source citation frequency.

## 2. Run a Blind Chairman Benchmark (`benchmark-chairman`)

Replays saved Phase-1 opinions and Phase-2 peer reviews from historical council run(s), asks **every model of the candidate panel** to synthesize a candidate Phase-3 Chairman verdict in parallel, shuffles them into `Verdict A..N`, and has the **jury preset** blindly score each verdict on `synthesis`, `conflict_clarity`, and `actionability` (`1..10`) plus a `best` vote (excluding self-votes).

Two independent panels:

| Flag | Role | Default |
|---|---|---|
| `--preset <name>` | **jury** — the working models that blindly score the verdicts | `hosted` (config `defaultPreset`) |
| `--candidates <name>` | **candidates** — the panel being measured; each of its models writes a verdict | each benchmarked run's own recorded preset |

Run selection is orthogonal to presets: `--run <run_id>` or `--last N` (default: the most recent run). A run whose recorded preset no longer exists fails with a hint to pass `--candidates`; a run with fewer than 2 saved Phase-1 opinions is skipped with a WARN (an all-skipped selection fails loudly).

Requires `ENMAAS_API_KEY` in the environment. Because this dispatches two full rounds of model calls per benchmarked run over EnMaaS, **always execute in background mode**:

```bash
# Benchmark the most recent run: candidates = that run's preset, jury = hosted default
timeout 1200 node "<plugin-root>/scripts/council.mjs" benchmark-chairman

# Benchmark the last N runs with an explicit jury
timeout 1200 node "<plugin-root>/scripts/council.mjs" benchmark-chairman --last 3 --preset frontier

# An external jury over a fixed candidate panel (cross-preset)
timeout 1200 node "<plugin-root>/scripts/council.mjs" benchmark-chairman --candidates hosted --preset frontier

# Benchmark a specific historical run_id
timeout 1200 node "<plugin-root>/scripts/council.mjs" benchmark-chairman --run <run_id> --candidates balanced
```

**Harness-specific execution rule:**
- **Claude Code (`Bash` tool):** Set `run_in_background: true` and wait for the completion notification.
- **OpenCode v2 (`shell` tool):** Set `background: true` (and `timeout: 1200000`) and wait for `<background-result>`.
- **Codex CLI (`shell` / `exec_command`):** Pass `timeout_ms: 1200000`.

Results are appended to `${OK_COUNCIL_HOME:-${OK_PLUGINS_HOME:-$HOME/.ok-plugins}/ok-council}/logs/chairman-benchmarks.jsonl` and rendered as a ranked leaderboard on `stdout`.

## 3. Using the Winning Chairman

By default, every preset uses `"chairman": "rotate"`. When the user wants the benchmark winner (or another preferred model) as Chairman, pass it per run with the `--chairman` flag on the winner's own preset (config.json can no longer pin a Chairman):

```bash
timeout 1200 node "<plugin-root>/scripts/council.mjs" run --preset <winner's preset> --chairman <winner> --query "<question>"
```

Notes:
- `--chairman` applies to a single run only; it never modifies any file.
- If a pinned Chairman fails during Phase 1 or Phase 3 of a future run, `ok-council` automatically falls back to the next healthy model so the run still succeeds.
- To make the pin permanent, open a plugin PR to change the preset's default chairman.
