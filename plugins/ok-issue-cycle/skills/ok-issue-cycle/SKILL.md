---
name: ok-issue-cycle
description: "Full GitHub issue-to-PR cycle with automatic 3-tier complexity routing (skip design, brainstorming, or ok-council) → spec → plan → strict TDD execution → verification → docs review → gated push & PR. Trigger on '/ok-issue-cycle', '@ok-issue-cycle', 'run issue cycle', or 'issue-cycle #N'."
argument-hint: "<#issue> [--repo owner/repo] [--preset <name>] [--council|--no-council|--skip-design] [--council-preset <hosted|balanced|frontier>] [--chairman <model-name|rotate>] [--no-review]"
---

# `ok-issue-cycle` — Issue-to-PR Cycle

Automates the full GitHub issue-to-PR cycle across **Claude Code**, **Codex CLI**, and **OpenCode v2**. It fetches a GitHub issue, routes the design phase by complexity (`simple` → skip design, `medium` → interactive `brainstorming`, `architectural` → cross-model `ok-council`), then drives the rest of the cycle from one **preset** (`hosted`, `anthropic`, `openai`, `google`): the `planner` model writes the spec and the plan, the `implementer` model builds each task under strict TDD, the `tester` model reviews each task's tests, and the `reviewer` model reviews every task's commits. Two-tier verification, blocking documentation checks, and explicit human gates close the cycle before anything ships.

## Arguments

- `<#issue>` or `<owner/repo#issue>` (required): GitHub issue number
- `--repo <owner/repo>` (optional): Target GitHub repository when not detectable from `git remote`
- `--preset <name>` (optional): `hosted` | `anthropic` | `openai` | `google`. Selects the `planner` / `implementer` / `tester` / `reviewer` models for every routed phase. When omitted, the default comes from `config.json` (`defaultPreset`) or the built-in default `hosted`.
- **Design routing overrides** (optional, mutually exclusive):
  - `--council`: Force `ok-council` multi-model spec design regardless of complexity
  - `--no-council` (alias `--brainstorm`): Force interactive `brainstorming` regardless of complexity
  - `--skip-design`: Force skipping Phase 1 & Phase 2 and proceed straight to Phase 3 (plan)
- **Council passthrough flags** (optional, used only when `ok-council` runs):
  - `--council-preset <hosted|balanced|frontier>`: explicitly choose the council's own preset (overrides the routing rule in Phase 1a)
  - `--chairman <model-name|rotate>`
  - `--no-review`

Preset names appear **without dashes** everywhere in this skill; the removed 1.0.0 standalone preset flags no longer exist.

## Prerequisites & Harness Mechanics

Before starting, verify required skills are installed in the active harness. If a required skill is missing, **STOP** immediately and tell the user how to install it.

**Required when brainstorming routing is selected (`medium` or `--no-council` / `--brainstorm`):**
- `brainstorming` (`superpowers:brainstorming` in Claude Code; `brainstorming` in Codex CLI / OpenCode v2). If Superpowers is missing, stop and provide the harness-appropriate install hint:
  - Claude Code: `/plugin install superpowers@claude-plugins-official`
  - Codex CLI: install Superpowers plugin or skills into Codex
  - OpenCode v2: `opencode plugin add superpowers@git+https://github.com/obra/superpowers.git`

**Required when council routing is selected (`architectural` or `--council`):**
- `ok-council` (`ok-council:ok-council` in Claude Code; `ok-council` in Codex CLI / OpenCode v2).
- If `ok-council` is unavailable and `--council` was **not** explicitly passed, warn the user and fall back to `brainstorming`. If `--council` **was** explicitly passed, STOP and tell the user to install `ok-council`.

**Required for the `spec`, `plan`, `review`, and `test-review` stages:**
- Node.js >= 20 and the `ENMAAS_API_KEY` environment variable. If the key is missing the stage exits `3` with an actionable message — report it and stop. (`presets` and `config reset` work offline.)

No Superpowers skill other than `brainstorming` is invoked by this skill: planning and execution are driven by the plugin's own CLI and the loop in Phase 4.

**Locating the CLI:** `<plugin-root>` is two directories above this file (`<plugin-root>/skills/ok-issue-cycle/SKILL.md`). Every stage command below is `node <plugin-root>/scripts/issue-cycle.mjs <subcommand> ...` (quote the path if it contains spaces). Stage commands exit `0` success / approve, `1` changes-requested (`review` only), `2` usage error (fix the invocation), `3` runtime failure (missing key, EnMaaS error, timeout, invalid model output) — never treat `3` as approval. Any other exit status (e.g. `124` from `timeout`) is a runtime failure — treat as `3`. `--timeout-ms` bounds the whole stage run (the format retry shares the same deadline).

**Cross-harness tool conventions:**
- **Skill invocation:** Use `Skill({ skill: "<name>", args: "..." })` in Claude Code, `skill({ id: "<bare-name>" })` in OpenCode v2 (carrying arguments in task context), or load/follow the installed `SKILL.md` in Codex CLI.
- **Command timeouts & sandbox:** Wrap every shell command with `timeout <seconds>` (`timeout 30` for quick `gh`/`git` reads, `timeout 60` for `git push` / `gh pr create`, `timeout 300` for test/lint runs). For commands above 2 minutes (`timeout 300`), also raise the harness shell tool's own timeout parameter (`timeout: 300000` / `timeout_ms: 300000`, or run it as a harness background task) so the harness does not cut off commands at its 120s default. In Claude Code's sandbox, pass `dangerouslyDisableSandbox: true` on `gh` and `git push` commands.
- **Stage progress narration:** Stage commands (`spec`, `plan`, `review`, `test-review`) can run for several minutes. Each stage invocation is a separate CLI process that creates its progress file fresh (a pre-existing file is truncated), so pick a new path per stage: before each stage command, run a foreground `mktemp "${TMPDIR:-/tmp}/ok-issue-cycle-progress.XXXXXX"` and keep its output as that stage's `<progress-path>`; shell variables do not survive across separate tool calls, so pass the literal path in every command below. Then wrap each stage command in `timeout 900`, pass `--progress-file "<progress-path>"`, launch it as a harness background task, and narrate while it runs by polling roughly every 60 s:
  - **Claude Code (`Bash` tool):** Set `run_in_background: true`, then call `BashOutput` on that background task every ~60 s.
  - **OpenCode v2 (`shell` tool):** Set `background: true` (and `timeout: 900000`), then run a foreground `tail -n +<offset> "<progress-path>"` every ~60 s, starting `<offset>` at 1 when each stage starts and advancing it past the lines already relayed — if you reuse a path from an earlier stage, reset `<offset>` to 1, because the CLI truncates the file.
  - **Codex CLI (`shell` / `exec_command`):** Launch each stage detached in the background — `nohup bash -c 'timeout 900 node "<plugin-root>/scripts/issue-cycle.mjs" <subcommand> ... --progress-file "<progress-path>"; echo $? >"<exit-file>"' >"<stdout-out>" 2>"<stderr-out>" & echo $!` — and remember the printed PID. Then run a foreground `tail -n +<offset> "<progress-path>"` every ~60 s, starting `<offset>` at 1 on a fresh path (or resetting it to 1 when the path is reused), advancing it past the lines already relayed, and detect completion with `kill -0 <pid>`: when it fails, read `<exit-file>` for the stage's exit status and apply the exit-code rules above (`<stdout-out>` holds the stage's stdout, `<stderr-out>` its diagnostics).
  - Post **at most one short status line per poll**, and only for events that are new since the previous poll (e.g. `plan: glm-5.3 started`, `review: done in 92s`); stay silent when nothing new arrived. Stop polling at the completion notification, then apply the exit-code rules above.
- **Git worktrees:** Check `git worktree list --porcelain` first and reuse any existing worktree for `issue-<N>-<topic-slug>`. Otherwise create an isolated worktree on branch `issue-<N>-<topic-slug>` using the active harness's worktree mechanism (`EnterWorktree` in Claude Code, `tools.opencode.worktree_create` + `tools.opencode.session.move` in OpenCode v2, or `git worktree add` following `using-git-worktrees` and the user's `CLAUDE.md` / `AGENTS.md` rules). For any other repo touched during the cycle, create the same branch before its first commit. Never commit to `main` or the default branch.

## Implementer Dispatch Table

The `implementer` role is the only role that runs on a harness subagent (`planner`, `tester`, and `reviewer` call EnMaaS directly through the CLI and are harness-independent). Dispatch each implementer and fix subagent with the `model` resolved by the lookup rule below for the active harness and preset. The implementer's wire ID is the `Wire ID` in the preset's `implementer` row of `node <plugin-root>/scripts/issue-cycle.mjs presets`.

| Preset | Implementer model | OpenCode v2 | Claude Code | Codex CLI |
|---|---|---|---|---|
| `hosted` | `ergo` | `ergo/Ergo` | `rits/Amazon-FMR/Ergo` (add to picker) | `rits/Amazon-FMR/Ergo` (add to picker) |
| `anthropic` | `claude-sonnet-5.5` | `anthropic/claude-sonnet-5-5` | `claude-sonnet-5-5` | not dispatchable |
| `openai` | `gpt-6-luna` | `openai/gpt-6-luna` | not dispatchable (add to picker) | not dispatchable |
| `google` | `gemini-4-neon` | `google/gemini-4-neon` | not dispatchable (add to picker) | not dispatchable |

Natural affinity: Claude Code → `anthropic` / `hosted`; Codex CLI → `hosted`; OpenCode v2 → any preset.

**Lookup rule:** Dispatch with the harness-specific ID from the table when the cell names one; otherwise attempt the implementer's wire ID. The availability labels ("not dispatchable", "add to picker") are informational hints, not gates — always make the attempt, since picker additions make it work.

**The table is advisory; dispatchability is attempt-and-catch.** Only an actual dispatch that fails with a **model-not-found** error (unknown/unavailable model) triggers the fallback rule:
- **`--preset` was passed explicitly → STOP.** A silent substitution could route a cheap preset onto an expensive model. Tell the user the exact model ID to add to the harness config and which `--preset` alternatives work in the active harness (per the table).
- **Preset came from `config.json` or the built-in default → warn and continue** on the harness default subagent model (omit `model`). Print one warning naming the preset, the model that failed, and the fallback.

Other dispatch errors are not model-not-found and must not trigger the fallback. **Automatic re-dispatch is allowed only for failures that provably precede execution** (argument, usage, or validation errors reported before any file edit or commit). For any other failure — network drop, rate limit, timeout, or a failed task — a subagent may already have edited files or committed, so stop, inspect each affected worktree's `git status` and the subagent's reported commits, and decide explicitly whether to resume from that state or redo it; never blind-retry.

## Phase 0: Fetch Issue, Worktree & Complexity Triage

1. Parse arguments: normalize `<#issue>` or `<owner/repo#issue>` into bare numeric `<N>` (stripping any leading `#`, which shells treat as a comment or glob) and optional `<owner/repo>`, plus `--repo`, `--preset <name>` (note whether it was **explicit**), routing overrides (`--council`, `--no-council` / `--brainstorm`, `--skip-design`), and council flags (`--council-preset`, `--chairman`, `--no-review`). If the user passes any of the removed 1.0.0 standalone preset flags (the dashed preset-name flags from version 1.0.0), **STOP** immediately and name the replacements: `--preset <name>` for the cycle's own preset, `--council-preset <name>` for the council's preset. Never run with a silently ignored flag.
2. Resolve the preset once for the announcement (offline, no API key needed):
   ```bash
   timeout 30 node <plugin-root>/scripts/issue-cycle.mjs presets
   ```
   Read the active default preset, the `Data Root` (`<data-root>`, default `${OK_ISSUE_CYCLE_HOME:-${OK_PLUGINS_HOME:-~/.ok-plugins}/ok-issue-cycle}`), and any `Overridden by config.json` line. The active preset is `--preset` if given, else the printed default. If `--preset` was given and its name is not one of the preset names the `presets` command printed, **STOP** immediately with `Unknown preset "<name>"` and list the printed names — before any council run, brainstorming, or stage command.
3. Fetch the issue (`timeout 30`; `dangerouslyDisableSandbox: true` in Claude Code):
   ```bash
   timeout 30 gh issue view <N> --json number,title,body,labels
   ```
   (Append `--repo <owner/repo>` if supplied via `--repo` or `<owner/repo#N>`; if no repo is detectable from `git remote`, ask the user for `--repo <owner/repo>`.)
   Save the JSON output as `<run-dir>/issue.json`, where `<run-dir>` = `<data-root>/runs/issue-<N>`. Create the directory first — the stage CLIs never create directories:
   ```bash
   timeout 30 mkdir -p "<data-root>/runs/issue-<N>"
   ```
   Writing these run-dir files is the one file write the orchestrator makes itself; the target repo stays clean of intermediates.
4. Extract & prepare workspace:
   - Derive `<topic-slug>` from issue title: lowercase, replace spaces and special characters with hyphens, trim hyphens, max 40 chars.
   - Set `<date>` to today's date (`YYYY-MM-DD`).
   - Reuse or create the dedicated worktree on branch `issue-<N>-<topic-slug>`.
   - Quickly inspect files, directories, or symbols referenced in the issue body so triage is grounded in the real codebase.
5. **Complexity Triage** (skip auto-classification if `--council`, `--no-council`, `--brainstorm`, or `--skip-design` was explicitly passed):

   | Complexity | Signals | Design Route |
   |---|---|---|
   | **`simple`** | Clear bugfix, config/doc tweak, or well-specified change touching ≤3 files within one component; no API/CRD/schema/protocol changes and no open design trade-offs | **Skip Phase 1 & Phase 2** → go straight to **Phase 3: Plan** |
   | **`medium`** | Single-component feature or UX/behavior change where requirements have ambiguity or choices that benefit from interactive Q&A with the user | **Phase 1b: `brainstorming`** |
   | **`architectural`** | Cross-component or multi-repo work, new module/service, API/CRD/schema/protocol change, multi-wave execution, or genuine architectural trade-offs | **Phase 1a: `ok-council`** |

6. Announce:
   > "Fetched issue #`<N>`: `<title>`. Complexity: `<simple|medium|architectural>` (`<auto|override>`) → `<skipping design | starting brainstorming | starting ok-council>`. Preset: `<name>` (`<explicit|config|default>`; planner `<model>`, implementer `<model>`, tester `<model>`, reviewer `<model>`)."

## Phase 1: Design

### Phase 1a — Council Mode (`architectural` or `--council`)

Craft a neutral council query containing:
- Issue `#<N>` title, labels, and body
- Relevant codebase facts gathered in Phase 0 (existing file paths, interfaces, config/hook wiring)
- Explicit deliverable instruction:
  > "Design a specification (not an implementation plan) for issue #`<N>` in `<repo>`: '`<title>`'. Structure it with Problem, Design, Files to Modify, Runtime Wiring, and Validation sections. The Runtime Wiring section must list every env var to export, config/hook/plugin registration, startup script change, and pipeline/dispatch change required to activate the feature end-to-end in production — not just build it in isolation."

Choose the council's preset with this routing rule:
- `--council-preset <hosted|balanced|frontier>` given → use exactly that council preset.
- Else, the active preset is `hosted` → run the council with its `hosted` preset.
- Else (`anthropic`, `openai`, `google`) → run the council with its **default** preset and print one note: `Council runs its default preset: the "<name>" preset has no council equivalent (a single-vendor council would defeat cross-family deliberation).`

Invoke the `ok-council` skill and hand it the chosen council preset by name as its own preset selection (council's CLI form is `council.mjs run --preset <council-preset>`), forwarding `--chairman` and `--no-review` unchanged when given. The delegated `ok-council` run narrates its own progress — relay those updates to the user as they arrive; the GATE 1 flow below is unchanged.

Present the council verdict to the user, and save the presented verdict text (captured from your own context — never read from ok-council's private storage layout) as `<run-dir>/verdict.md`.

**GATE 1**: STOP here. Say:
> "Council verdict above. Reply **'proceed'** to write the spec, or provide feedback to re-run."

Wait for the user. Do NOT continue until they reply `"proceed"` or equivalent. If the user's feedback triggers a council re-run, overwrite `<run-dir>/verdict.md` with the new verdict.

### Phase 1b — Brainstorming Mode (`medium` or `--no-council` / `--brainstorm`)

Brainstorming is interactive and lead-driven: it runs in the main session on the lead model and no preset routing applies to it.

Invoke the `brainstorming` skill with context:
> "Design a spec for issue #`<N>`: `<title>`. `<issue-body>`. Relevant Phase-0 codebase findings: `<findings>`. If committing the approved spec, include DCO sign-off (`git commit -s`). The spec must include a `Runtime Wiring` section listing every env var export, config/hook/plugin registration, startup script change, and pipeline/dispatch change needed to activate the feature end-to-end. **Do not chain into `writing-plans` or any other planning skill when the spec is approved:** this skill's Phase 3 runs `node <plugin-root>/scripts/issue-cycle.mjs plan`, which replaces the `writing-plans` invocation. Stop once the spec is approved and report its file path."

`brainstorming` runs its interactive flow (questions, approaches, design doc). **Follow this skill's instruction over brainstorming's default chain**: the planner CLI replaces the `writing-plans` step, so never invoke `writing-plans` here even if `brainstorming` instructs it.

**GATE 1**: Handled by `brainstorming`'s built-in user approval gate. When `brainstorming` completes, record the approved spec's file path as `<spec-path>` and skip Phase 2. If `<spec-path>` is not gitignored (`! git check-ignore -q "<spec-path>"`) and `brainstorming` has not already committed it, commit it by path with DCO sign-off:
```bash
timeout 30 git add -- "<spec-path>"
timeout 30 git commit -s -m "spec: <topic-slug> design for issue #<N>" -- "<spec-path>"
```
If the path is gitignored, make no commit. Either way, continue with Phase 3 (plan) using `--spec <spec-path>` — the spec path flows into Phase 3 regardless of whether a commit happened.

## Phase 2: Write Spec (`ok-council` path only)

Skip in `simple`/`--skip-design` mode (no spec needed) and `brainstorming` mode (`brainstorming` writes its own spec).

In council mode, after GATE 1 (`proceed`):
1. Determine `<spec-path>`: honor any repository-specific spec location declared in `CLAUDE.md` or `AGENTS.md`; otherwise default to `docs/superpowers/specs/<date>-<topic-slug>-design.md`.
2. Create the spec's parent directory, then run the `spec` stage. The CLI writes `<spec-path>` itself (and echoes it to stdout) and never creates parent directories, so a missing parent exits `2` with nothing written:
   ```bash
   timeout 30 mkdir -p "$(dirname "<spec-path>")"
   timeout 900 node <plugin-root>/scripts/issue-cycle.mjs spec --repo <worktree-path> --issue <run-dir>/issue.json --verdict <run-dir>/verdict.md --out <spec-path> [--preset <name>] --progress-file "<progress-path>"
   ```
   Forward `--preset <name>` only when it was passed explicitly; otherwise the CLI applies the same config/default resolution Phase 0 reported. Handle exit codes `2` / `3` as described under Prerequisites. This write is performed by the CLI, so it is exempt from the "delegate file writes to subagents" rule.
3. If `<spec-path>` is not gitignored (`! git check-ignore -q "<spec-path>"`), stage and commit it by path with DCO sign-off:
   ```bash
   timeout 30 git add -- "<spec-path>"
   timeout 30 git commit -s -m "spec: <topic-slug> design for issue #<N>" -- "<spec-path>"
   ```
   **Do NOT push yet** — commits ship together in Phase 7.
4. Announce: `"Spec written to <spec-path>."`

## Phase 3: Plan (all routes)

1. Determine `<plan-path>`: honor any repository-specific plan location declared in `CLAUDE.md` or `AGENTS.md`; otherwise default to `docs/superpowers/plans/<date>-<topic-slug>.md`.
2. Create the plan's parent directory, then run the `plan` stage with exactly one source flag — `--spec <spec-path>` (council and brainstorming routes) or `--issue <run-dir>/issue.json` (`simple` / `--skip-design` routes):
   ```bash
   timeout 30 mkdir -p "$(dirname "<plan-path>")"
   timeout 900 node <plugin-root>/scripts/issue-cycle.mjs plan --repo <worktree-path> (--spec <spec-path> | --issue <run-dir>/issue.json) --out <plan-path> [--preset <name>] --progress-file "<progress-path>"
   ```
   Forward `--preset <name>` only when it was passed explicitly. The CLI writes `<plan-path>` itself, validates the plan's structure (`### Task N` sections, `- [ ]` checkboxes, failing-test-first steps, `git commit -s` steps), and never creates parent directories.
3. Read `<plan-path>`. If the spec has a `Runtime Wiring` section (or runtime wiring is implied by the issue), confirm the plan contains an explicit task for every wiring item (env var exports, config/hook/plugin registrations, startup scripts, pipeline/dispatch changes) — these are required tasks, not follow-up work. If any item has no task, dispatch a fix subagent to append the missing tasks (each following strict TDD and ending in `git commit -s`).
4. Announce: `"Plan written to <plan-path> (<K> tasks)."`

## Phase 4: Execute

This skill runs its own implementer → review → fix loop; no other skill is invoked. Work through the tasks of `<plan-path>` in order, continuously, without pausing between tasks.

A task may touch more than one repository or worktree (the primary worktree plus any secondary-repo worktrees created for this issue). Each task is reviewed per worktree.

For each task:
1. **Record the bases:** for every worktree in play for this issue (the primary one and each secondary-repo worktree), run `timeout 30 git rev-parse HEAD` → `<base>` keyed by worktree path. A worktree created during the task uses its branch-point commit as `<base>`.
2. **Dispatch an implementer subagent** with `model` per the Implementer Dispatch Table lookup rule (apply the attempt-and-catch fallback rule only on a model-not-found failure). The prompt contains the full task text from the plan, the path of every worktree the task may touch, the relevant `CLAUDE.md` / `AGENTS.md` rules, and this TDD discipline verbatim:
   > "Strict TDD: (1) write the failing test first; (2) run it and confirm it fails for the expected reason; (3) write the minimal code to make it pass; (4) run the tests and confirm they pass; (5) commit with `git commit -s`. Never add tests after the implementation. Wrap every shell command in `timeout <seconds>`. Do not push. Report the commit SHAs (per worktree) and test output."
3. **Determine the affected worktrees:** after the subagent finishes, check every worktree in play: `timeout 30 git rev-parse HEAD` → `<head>` and `timeout 30 git status --porcelain`. A worktree is *affected* if its `<head>` differs from its `<base>` or it has uncommitted changes (with or without new commits). Per-worktree range: `<base>..<head>`.
   - No affected worktree (no new commits and no changes anywhere): the implementer did not deliver. Apply the retry rule from the dispatch section (inspect first; never blind-retry), then report to the user.
   - An affected worktree with uncommitted changes (with or without new commits): the implementer broke the commit rule — have a fix subagent commit them with `git commit -s` (or ask the user) before reviewing, then recompute that worktree's `<head>`, so every range covers all of the work.
4. **Review and test-review** each affected worktree with the `reviewer` and `tester` models. First write the task's FULL text from the plan (title, every checkbox step, and the Files/Interfaces details) to `<run-dir>/task-<K>.md` (`<K>` = the task number; a run-dir write the orchestrator makes itself). Then run each stage once per affected worktree — `review` for correctness, `test-review` for test quality (the two lenses are disjoint by design; give each stage command a fresh `<progress-path>` per the stage-progress rule above):
   ```bash
   timeout 900 node <plugin-root>/scripts/issue-cycle.mjs review --repo <worktree-path> --range <per-worktree-range> --task "$(cat <run-dir>/task-<K>.md)" [--preset <name>] --progress-file "<progress-path>"
   timeout 900 node <plugin-root>/scripts/issue-cycle.mjs test-review --repo <worktree-path> --range <per-worktree-range> --task "$(cat <run-dir>/task-<K>.md)" [--preset <name>] --progress-file "<progress-path>"
   ```
   Pass the task through `$(cat ...)` rather than typing it inline: plan titles contain backticks, which the shell would run as commands inside double quotes, whereas command-substitution output is not re-evaluated.
   Each verdict JSON arrives on stdout. Exit `0` → that stage approves the worktree. Exit `1` → changes requested (step 5). Exit `2` → fix the invocation. Exit `3` → report the runtime failure to the user; never treat it as approval. A worktree passes only when both stages approve it; the task passes only when every affected worktree is approved by both; move to the next task only then.
5. **Fix once:** for each worktree where either stage returned `1`, dispatch ONE fix subagent (same `model` rule) with that worktree's merged findings from both verdicts (deduplicate findings reported by both stages by file and topic, keeping the higher severity on collisions) plus the `summary` lines, the original task text, and the TDD discipline above; it commits its fix with `git commit -s`. Then re-run both stages for that worktree over `<base>..<new-head>`. If any second round still returns `1`, stop the loop and present the remaining findings to the user instead of iterating further.
6. Every commit in the loop is signed off (`git commit -s`); the loop commits per task, so each task ends with its own commit(s) before the next one starts.

When all tasks are done, continue to Phase 5.

## Phase 5: Verify

After all plan tasks finish, run all five checks in each affected repository:

**1. Field/symbol name consistency** — grep all modified files for newly introduced identifiers, flags, env vars, and config keys to catch naming drift across files (e.g., `workspace_source` vs `workspaceSource`).

**2. Two-tier test/lint discovery:**
- **Tier 1 — Instruction-file declared (authoritative):** Scan the repo's `CLAUDE.md`, then `AGENTS.md`, for a heading matching `## Validation`, `## Verify`, or `## Testing` (case-insensitive, exact heading text; first match wins). Extract all fenced code blocks under that heading and run each (`timeout 300`). If the section exists, skip Tier 2 entirely. If the section exists with zero runnable code blocks, report a configuration error.
- **Tier 2 — Convention-based fallback (when no Tier 1 section exists):** Probe marker files at the repo root and in directories containing modified files. Run all matching commands (`timeout 300` each):

  | Marker file | Condition | Command | Required? |
  |---|---|---|---|
  | `tsconfig.json` | exists | `npx tsc --noEmit` | yes |
  | `package.json` | has `scripts.test` | `npm test` | yes |
  | `package.json` | has `scripts.lint` | `npm run lint` | no |
  | `go.mod` | exists | `go vet ./...`, `go test ./...` | yes |
  | `.golangci.yml` | exists | `golangci-lint run` | no |
  | `Cargo.toml` | exists | `cargo test` | yes |
  | `Cargo.toml` | exists | `cargo clippy --all-targets -- -D warnings` | no |
  | `pyproject.toml` or `setup.py` | exists | `pytest` | yes |
  | `Makefile` | has `test` target | `make test` | yes |

  Verify each binary with `command -v <tool>` first: missing required tool = failed check; missing optional tool = warn and skip. Run **all** discovered commands without stopping on first failure. If neither Tier 1 nor marker files exist, report `"Verification (consistency only): no language checks discovered."`

**3. Cross-repo alignment** — if changes span multiple repositories, verify cross-repo references, versions, and contracts align.

**4. Activation / Runtime Wiring check** — verify a user can trigger the feature end-to-end without unimplemented pieces. Check every `Runtime Wiring` item (env exports, hook/plugin/config registrations, startup scripts, dispatch wiring). Dispatch a fix subagent (on the implementer model, per the Implementer Dispatch Table) if anything is missing.

**5. TDD compliance spot-check** — inspect `git log --name-only` across the branch's task commits. If test files (`*_test.go`, `*.test.*`, `*.spec.*`, `__tests__/`, `test_*.py`, `*_test.py`, `tests/`) appear exclusively in later commits after implementation files, report a non-blocking TDD violation warning. (Treat Rust inline `mod tests` as inconclusive.)

**Reporting:** State discovery tier and per-command status (`Verification (CLAUDE.md|AGENTS.md|auto-detected: ...): X checks run, Y passed, Z skipped`). On any check failure, dispatch a fix subagent (implementer model; same attempt-and-catch fallback rule as Phase 4) and re-run Phase 5. The `review` stage may be run over any fix range as an optional spot check, but it is not required here. Verification commands themselves are run by the orchestrator, not the subagent.

## Phase 6: Documentation Review

Both documentation checks are **blocking** before shipping.

### 6a. Forward check: new user-facing features must be documented

Scan `git diff <base-branch>..HEAD` for new user-facing additions:
- New CLI flags (`--<flag>`)
- New environment variables (`export <VAR_NAME>` / `process.env.<VAR_NAME>`)
- New config keys or manifest entries
- New scripts under `scripts/`

Verify each appears in `README.md` and in the repo's instruction file (`CLAUDE.md` and/or `AGENTS.md`, whichever exist in the repo). Dispatch a fix subagent (implementer model) to add missing entries (or ask the user if placement is ambiguous) and commit with `git commit -s`.

### 6b. Backward check: stale references

Scan `README.md`, `docs/`, and `CLAUDE.md` / `AGENTS.md` in each affected repo for references to symbols, file paths, flags, config values, or workflow steps changed by this implementation. Propose backward-check updates to the user first — apply and commit (`git commit -s`) only after user approval.

Report:
> "Documentation review: `N` files checked, `M` updates proposed (`F` forward, `B` backward)."

## Phase 7: Ship

Present a clean summary:
- Files changed
- Commits made (with short SHAs)
- Repositories affected (with commit ranges)

**GATE 2**: STOP here. Say:
> "Implementation complete. Reply **'push'** to push all repos, or review the changes first."

Wait for the user to reply with exact **`push`** (not `"proceed"`, `"go ahead"`, or `"yes"`).

When confirmed:
- Detect all repositories with unpushed commits (`timeout 30 git log origin/<default-branch>..HEAD --oneline`)
- Push each branch (`timeout 60 git push -u origin issue-<N>-<topic-slug>`, with `dangerouslyDisableSandbox: true` in Claude Code)
- Report `"Pushed: <repo> (<range>)"` for each repository

**GATE 3**: STOP and ask:
> "Reply **'create'** to open PRs for: `<repos>`."

Run `timeout 60 gh pr create` (with `dangerouslyDisableSandbox: true` in Claude Code, following the repo's PR template or `pr-description` skill if installed) **only** after the user replies with exact **`create`**.

## Important Rules

- Follow user-level `CLAUDE.md` / `AGENTS.md` rules throughout: DCO sign-off (`git commit -s`), never pushing to `main`, separate exact `push` and `create` approvals, `timeout` wrappers on shell commands, and stopping to answer user questions without acting until instructed.
- **Issue Scope Completeness:** Do not claim an issue is ready to close if delivered code still requires follow-up wiring to function end-to-end.
- **Orchestrator discipline:** Delegate implementation file writes and edits to subagents rather than making them directly in the orchestrator context (when the harness supports subagents). Exceptions: files written by the `spec` / `plan` stage CLIs (`--out`) and the run-dir intermediates (`issue.json`, `verdict.md`, `task-<K>.md`).
- **Stage CLIs write only `--out` and never create parent directories:** always `mkdir -p` the target directory first (spec, plan, and run-dir).
- **Preset fidelity:** never substitute a different model silently — see the fallback rule in the Implementer Dispatch Table.

## TDD Enforcement Summary

1. Write the failing test first
2. Run it and confirm it fails for the expected reason
3. Write minimal code to pass
4. Run the test suite and confirm it passes
5. Commit with `git commit -s`

Enforced at three levels: **Plan** (explicit RED-GREEN-COMMIT steps), **Task Review** (the `review` stage rejects tests-after-implementation), and **Phase 5 Verify** (`git log --name-only` commit-order spot-check).

## Flow Diagram

```text
/ok-issue-cycle <#issue> [--preset <name>] [--council|--no-council|--skip-design]
                         [--council-preset <hosted|balanced|frontier>]

                        +-------------------------------+
                        |  Phase 0: Fetch, Worktree &   |
                        |  Complexity Triage; presets;  |
                        |  runs/issue-<N>/issue.json    |
                        +---------------+---------------+
                                        |
          +-----------------------------+-----------------------------+
          |                             |                             |
   architectural                 medium / --no-council        simple / --skip-design
   (or --council)                 (or --brainstorm)                   |
          v                             v                             |
+-------------------+         +-------------------+                   |
| Phase 1a: Council |         | Phase 1b:         |                   |
|   (ok-council)    |         |   Brainstorming   |                   |
| verdict.md saved  |         |  (lead-driven)    |                   |
+---------+---------+         +---------+---------+                   |
          | GATE 1 ("proceed")          | GATE 1 (built-in)           |
          v                             | (spec path; commit only if  |
+-------------------+                   |  not gitignored; no chain)  |
| Phase 2: Spec     |                   |                             |
| (spec stage CLI,  |                   |                             |
|  planner model)   |                   |                             |
+---------+---------+                   |                             |
          |                             v                             |
          |                   +-------------------+                   |
          +------------------>|   Phase 3: Plan   |<------------------+
                              | (plan stage CLI,  |
                              |  planner model)   |
                              +---------+---------+
                                        |
                                        v
                              +-------------------------+
                              | Phase 4: Execute        |
                              | per task:               |
                              |  implementer subagent   |
                              |  -> review stage CLI    |
                              |  -> (fix once, re-review)|
                              |  -> commit -s per task  |
                              +-----------+-------------+
                                          |
                                          v
                              +-------------------+
                              | Phase 5: Verify   |
                              | (Tier 1/2 + TDD + |
                              |  Runtime Wiring)  |
                              +---------+---------+
                                        |
                                        v
                              +-------------------+
                              | Phase 6: Docs     |
                              | (6a fwd + 6b bwd) |
                              +---------+---------+
                                        | GATE 2 ("push")
                                        v
                              +-------------------+
                              | Phase 7: Ship     |
                              | push -> GATE 3    |
                              | ("create") -> PRs |
                              +-------------------+
```
