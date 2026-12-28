# ok-orchestrator

Multi-agent task orchestration for long-running work, packaged for **Claude Code**, **Codex CLI**, and **OpenCode v2**.

An orchestrator session plans a mission, dispatches dedicated **worker sessions** (each in its own worktree), monitors their liveness on a health-tick cadence, and routes every result through **delegated verification** — read-only verifiers for content claims, finishers for mechanical checks — before anything reaches a human ship gate. Workers that stall get nudged; workers that degrade get replaced from durable checkpoints. Nothing ships without independent verification, and nothing is pushed without an explicit human approval.

The skill is engine-agnostic: worker sessions may run `ok-issue-cycle`, any other task cycle, or plain instructions — the orchestration methodology (bootstrap, dispatch, monitoring, verification, gates, integration, durable state) is the product.

## The loop in one paragraph

Bootstrap each task in a prepared worktree (warmed install, shared packages built, brief with pre-rulings staged in a run-dir) → dispatch a worker with the standing brief → health-tick every ~20-30 minutes checking liveness signals only (transcript growth, commits, artifacts) → nudge stalled workers with a consume-or-rerun instruction, replace after two frozen ticks → on the worker's gate report, verify in parallel (verifier + finisher; never trust the worker's own claims) → present unmissable, single-use ship gates to the human → merge under granted authority → verify the merged result as a combined tree → record everything in the retro log, the durable state a replacement session bootstraps from.

## Installation

```
/plugin install ok-orchestrator@ok-plugins
```

## What's inside

| Path | Purpose |
|------|---------|
| `skills/ok-orchestrator/SKILL.md` | The full methodology — roles, phases, standing rules, harness mechanics |
| `index.js` | OpenCode v2 plugin entry (registers the skill) |
| `tests/` | Wiring tests for the OpenCode v2 entry and skill discovery |

## Origin

Distilled from a real multi-day orchestration run: seven branches, five worker-role sessions, three verifier families, two review-fix rounds, ~20,000 words of retro log — every rule in the skill earned its place by a failure it prevented or a mistake it caught.
