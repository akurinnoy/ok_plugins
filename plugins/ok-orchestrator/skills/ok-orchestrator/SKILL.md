---
name: ok-orchestrator
description: "Multi-agent task orchestration for long-running work: an orchestrator session dispatches dedicated worker sessions (implementers, fixers) in isolated worktrees, monitors their liveness on a health-tick cadence, delegates all content verification to read-only verifiers and mechanical checks to finishers, recovers stalls and replaces degraded sessions from durable checkpoints, and routes every merge through human-gated ship approvals. Engine-agnostic — workers may run ok-issue-cycle, any task cycle, or plain instructions. Trigger on '/ok-orchestrator', '@ok-orchestrator', 'orchestrate this', 'run the orchestrator', or when a mission is described as a multi-task, multi-session effort."
argument-hint: "<mission brief | task list> [--engine ok-issue-cycle|none] [--base <integration-branch>] [--tick <seconds>]"
---

# `ok-orchestrator` — Multi-Agent Task Orchestration

Runs long, multi-session task cycles through dedicated worker sessions while **you** — the orchestrator session — plan, dispatch, monitor, verify, and gate. Works across **Claude Code**, **Codex CLI**, and **OpenCode v2**; the methodology is portable, the mechanics are per-harness (see [Harness mechanics](#harness-mechanics)).

The core trade this skill makes: the orchestrator's context and the human's attention are the scarce resources. Workers are cheap and replaceable; verification is delegated, never performed by the orchestrator; durable state (logs + git + run-dirs) survives every session boundary.

## Arguments

- `<mission brief | task list>` (required): what the cycle must deliver. May be a file path, a pasted brief, or a list of tasks.
- `--engine <ok-issue-cycle|none>` (optional): what worker sessions run per task. `ok-issue-cycle` (default when installed) gives each worker a spec → plan → TDD → review loop; `none` means workers follow the standing brief only. Missing engine → warn once and continue with `none`.
- `--base <integration-branch>` (optional): the branch all task branches are cut from and merged back into. Default: the repo's main development branch, or a dedicated integration branch for multi-task missions.
- `--tick <seconds>` (optional): health-check cadence, default `1500` (25 minutes).

## Roles

| Role | Who | Does | Never does |
|------|-----|------|------------|
| **Orchestrator** | The invoking session | Mission intake, rulings, dispatch, liveness monitoring, gate management, record-keeping | Verifies content; implements; pushes without approval |
| **Worker** (implementer / fixer) | A spawned session in a dedicated worktree | Runs one task end-to-end, stops at its gate report | Pushes; opens PRs; decides architecture alone |
| **Verifier** | A read-only spawned agent | Adversarially re-checks claims against the code: CONFIRMED / REFUTED / PARTIAL per claim, with file:line evidence | Modifies anything; proposes fixes |
| **Finisher** | A shell-capable spawned agent | Mechanical checks: commit trailers, sign-offs, upstream-reference greps on messages *and* diffs, subject conventions, independent build + full test re-run | Fixes anything; trusts the worker's numbers |

**Separation of duties (the one hard rule):** the orchestrator checks **liveness only** — is the session alive, is work advancing. Content verification is *always* delegated to a verifier; mechanical verification is *always* delegated to a finisher. An orchestrator that starts reading diffs to check claims will burn its context and lose the mission.

## Phase 0 — Mission intake

Before any dispatch:

1. **Extract the hard constraints** from the brief: what is read-only, what must never appear in anything committed, what is mocked vs real, who merges, what words unlock which gates. Write them into a **standing brief** you will attach to every worker dispatch.
2. **Choose the durable-state layout**: a run-dir (never committed) holding per-task briefs/plans, and a **retro log** (never committed) that is the single source of truth for cross-session state. Every decision, ruling, and checkpoint lands there.
3. **Pre-rule the design questions**: before dispatching a task, research the questions its brief would otherwise leave open (read the code, check conventions) and attach **pre-rulings** to the task brief — labeled, grounded one-paragraph decisions. A worker that must stop to ask a question is a stalled worker; pre-rulings remove the common stalls. Workers still route genuinely new questions back to you and keep working on unblocked items meanwhile.
4. **Record the gate policy**: which actions need the human's exact approval words (typically `push` and `create`, each a single-use token), and whether merge authority is pre-granted (the human may delegate `gh pr merge`-class actions; push and PR creation stay gated).

## Phase 1 — Bootstrap a task

Per task, before any worker exists:

1. **Worktree**: create a dedicated worktree + branch off the *current* integration base, with **absolute paths** (relative paths from another worktree nest wrongly). On harnesses where worktree operations are sandboxed, run them outside the sandbox.
2. **Warm the environment**: run the install yourself (a worker that hits a sandbox/EPERM failure cannot fix it — it cannot answer bypass prompts). Verify the install by checking tool binaries exist and the package count — **never by a pipeline exit code** (`yarn install | tail` reports `tail`'s exit code and masks failures). Build any shared workspace packages the test suite imports — a fresh worktree ships without them and the first test run fails with missing-symbol errors.
3. **Stage the task brief** in the run-dir: the task text, the standing constraints, the pre-rulings, the finish line (what the gate report must contain), and the process rules (checkpoints, foreground commands, dispatch discipline).
4. **Verify** the worktree state (branch, base, clean tree) before handing it over.

## Phase 2 — Dispatch

Spawn the worker with the standing brief. The brief must contain:

- **Working directory** (absolute) and the instruction to confirm it first — a worker that starts in the wrong tree is a lost hour. Require it to report `git status && git log --oneline -1` back to you before starting.
- **The engine invocation** if any (e.g., the run-dir-local task file for `ok-issue-cycle`'s local-draft mode — never an issue tracker lookup).
- **Hard constraints** verbatim: read-only upstreams, forbidden references in anything committed, mock boundaries, commit discipline (`-s` sign-offs, allowed trailers, subject-length limit — state the limit as a hard rule; workers violate it casually and finishers catch it).
- **Process rules**: no push / no PR actions (cannot answer bypass prompts), questions to you with work continuing meanwhile, per-task **checkpoints** appended to the retro log, foreground commands preferred, targeted reads.
- **Dispatch mechanics** (Claude Code only): spawn background agents **without** an isolation/worktree parameter — the harness will lock the agent into an auto-created worktree at the wrong base and structurally block it from yours. This failure mode is silent at spawn time and costs a full round-trip to discover.

## Phase 3 — Monitor

Run a health tick every `--tick` seconds (see harness mechanics for how). Each tick checks **liveness signals only**:

- transcript size / mtime of the worker (bit-identical between ticks = frozen),
- new commits in the worktree,
- expected artifacts (run-dir files, log checkpoints).

Decision table per tick:

| Signal | Meaning | Action |
|---|---|---|
| Growing transcript / advancing commits | healthy | wait |
| Frozen transcript + a background stage's artifact has landed | stalled (wake-on-completion failure) | nudge (Phase 4) |
| Frozen twice consecutively after a nudge | unrecoverable | replace (Phase 4) |
| Transcript past the context threshold | degraded soon | wrap-up advisory at the next natural boundary |
| Gate report received | task claims done | verify (Phase 5) |

Track a **transcript-size threshold** (~4.5 MB is a workable default for background-agent transcripts). Crossing it does not mean failure — it means: instruct the worker to write a **full gate-style handoff** to the retro log (commit list, evidence, remaining work, open questions) and replace it with a continuation session at the next natural boundary (a task completion, never mid-task). A worker with per-task checkpoints is a worker whose replacement costs minutes.

## Phase 4 — Stall protocol

Background workers stall in a specific way: a background stage completes but its completion notification does not wake the session. The fix is mechanical:

1. **Nudge**: message the worker with a decision table, not a question — *consume the completed artifact, or re-run the failed stage in the foreground, then report which path you took*. Add a standing instruction: **run long commands in the foreground**; background completion is exactly what fails to wake it.
2. **Nudge again** if the next tick is still frozen — now with the replacement warning.
3. **Two consecutive frozen ticks after a nudge → replace**: spawn a continuation session with a **bootstrap brief** = working dir + branch + "read the retro checkpoints and `git log`, continue from the next unfinished task". The retro log, run-dir, and git history are the durable state; a replacement loses nothing if checkpoints were written. State this in every brief so workers checkpoint.

Never debug a stalled worker's content yourself — that is verification, and it is delegated.

## Phase 5 — Verification (on every gate report)

When a worker reports done, dispatch **in parallel**:

- **A verifier** (read-only) with the worker's claims restated as numbered claims, each with the anchors the worker cited. Ask for CONFIRMED / PARTIAL / REFUTED per claim plus file:line evidence, and make it flag any negative-only or vacuous test (a guard with no positive test proves nothing). REFUTED claims come off the fix list; PARTIAL claims get their corrected scope.
- **A finisher** (shell-capable) with the mechanical checklist: commit count and head, per-commit trailer/sign-off discipline, forbidden-trailer greps, upstream/forbidden-reference greps on messages **and** the full diff, subject-length flagging, tree cleanliness, and an **independent** build + full test re-run (never relay the worker's numbers — re-run them).

**Never trust a worker's claim about its own compliance.** In the reference run, a worker claimed its commit subjects were within the limit; seven of eleven were not. The finisher exists because self-reports are wrong in exactly the places nobody double-checks.

Both green → ship gates (Phase 6). Anything red → a fix round: a *fresh, small* worker with exactly the confirmed findings (never reuse a bloated session for a surgical fix), then re-verify.

## Phase 6 — Ship gates

- **Approval requests must be unmissable**: lead with a visually distinct block (`🔔 ACTION REQUIRED — reply \`push\``). Status reports stay plain and never casually mention gates — a buried gate request reads as a report and gets ignored for hours.
- **Approval words are single-use tokens** consumed at command *submission*, even if the command then fails. Run each gated command **standalone** — bundling `git push` with anything else burns the token on the bundled command's failure. One branch per approval; ask again for the next.
- **Merge authority** may be pre-granted by the human (`gh pr merge`-class actions without a per-merge approval). Push and PR creation are never pre-granted.
- Keep a fallback quiet-hold tick while waiting: re-present nothing unless the human speaks; just re-arm.

## Phase 7 — Review and fix rounds

For each merged or merge-ready change, run the review loop (if a review plugin exists, use it; otherwise the verifier family *is* the review):

- Digest the verdict; triage findings into fix-now, deferred-with-rationale, and refuted (a fact-check pass before fixing prevents chasing ghosts — a read-only verifier re-checking the reviewer's claims routinely refutes 1-2 in 20).
- Fixes for an already-merged change go to a **follow-up branch off the updated integration base**, never the merged PR.
- Cheap suggestions ride along; everything else is waived *with a one-line rationale in the log*.
- Cap the rounds (4 is generous); after round 2, only bugs and security block. The same finding surviving two rounds goes to the human.

## Phase 8 — Integration verification

When two parallel branches merge into the integration base, the **combined tree** is unverified even though each branch was verified alone (GitHub auto-merges overlapping files without anyone re-running tests). After every merge that combines parallel work:

1. check out or worktree the merged head,
2. sanity-check the auto-merged files (both sides' content present, structure coherent),
3. run an independent build + full test on the combined tree.

Only then update the local integration branch and declare the state landed.

## Phase 9 — Durable state and records

Everything material goes into the retro log as it happens, not in bulk at the end: per-task checkpoints, rulings with dates, verdict digests, gate events, environment lessons. The log is written for three readers: the human reviewing the run, a continuation session bootstrapping after a replacement, and you after a context compaction. At the top of the log keep a **snapshot section** — the first thing any recovery reads.

## Standing rules

1. **Liveness here, verification there.** The orchestrator never hand-checks content; it spawns verifiers.
2. **Pre-rule what you can, route what you can't.** Workers ask questions and keep working; you answer with grounded research, not judgment calls.
3. **Checkpoints are the currency.** A worker without checkpoints is irreplaceable; a worker with them is disposable.
4. **Foreground beats background in workers.** Wake-on-completion is unreliable; nudges are the recovery, replacement is the cure.
5. **Self-reports are not verification.** Every claim gets an independent check.
6. **Gated commands run standalone.** Single-use tokens burn on submission.
7. **Unmissable requests, plain reports.** The human should never have to hunt for a decision.
8. **Record as you go.** The log, the run-dir, and git are the mission; the sessions are just executors.

## Harness mechanics

The methodology above is harness-independent. The mechanics are not.

### Claude Code

- **Workers**: `Agent` tool, `run_in_background`/async spawn, addressed by name via `SendMessage`. **Never pass the `isolation: worktree` or `model` parameters** for workers that must use a prepared worktree (isolation locks them into an auto-created worktree at the wrong base; model shortcuts can resolve to unauthorized aliases — dispatch by agent type whose frontmatter pins the model).
- **Health ticks**: `ScheduleWakeup` with the full decision table in the prompt (the wakeup prompt must be self-contained — it fires in a fresh context). Re-arm every tick while work is in flight; quiet-hold ticks (1800s) while waiting on the human.
- **Nudges**: `SendMessage` to the worker; messages queue and drain at its next tool round; a completed session resumes with the message and notifies.
- **Transcripts**: `~/.claude/projects/<project>/<session>/subagents/agent-<name>-<id>.jsonl` — check size and mtime per tick; compaction markers in the JSONL signal degradation.
- **Worktrees**: `git worktree add` needs sandbox bypass; installs need bypass; `gh` needs bypass. Workers cannot answer bypass prompts — that is why *you* run installs and all gated commands.
- **Parallel verification**: spawn the verifier and finisher in one message so they run concurrently.

### Codex CLI

Codex CLI has no persistent background subagents or scheduled wakeups. Run the loop **in-line**: the orchestrator executes the phases sequentially, one task at a time, with the worker phase executed by a nested agent if the harness supports it or directly otherwise. The verification discipline is unchanged — spawn (or invoke) the verifier and finisher as separate steps and keep their output separate from the worker's. There is no wake-on-completion failure mode to manage, so Phase 3/4 reduce to a simple progress check between steps; keep the transcript-threshold habit anyway (long in-line runs degrade the same way).

### OpenCode v2

OpenCode v2 supports background sessions and plugin-registered skills (`ctx.skill.transform`). Dispatch workers as background sessions pinned to the prepared worktree (move the session into the worktree after creating it), monitor via the session's event log, and use the harness's timer/scheduling equivalent for health ticks. If background sessions do not wake on completion in your OpenCode build, apply the same foreground-preference and nudge rules as Claude Code. The `index.js` in this plugin registers the skill so `/ok-orchestrator` is available natively.

## Quick reference — the per-task loop

```
bootstrap  worktree off integration base → warm install (+ build shared pkgs)
           → stage brief + pre-rulings in run-dir → verify state
dispatch   worker with standing brief (confirm cwd first; no isolation/model params)
monitor    tick every ~25 min: transcript mtime/size, commits, artifacts
stall      nudge (consume-or-rerun, foreground) → nudge → replace via bootstrap brief
verify     verifier (claims → CONFIRMED/REFUTED) ∥ finisher (greps, trailers,
           independent build+test) — never trust self-reports
gates      🔔 single-use approvals, standalone commands; merge under granted authority
integrate  verify the COMBINED tree after parallel merges; update the base
record     retro log as you go; snapshot section on top
```
