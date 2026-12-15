---
name: ok-issue-cycle
description: "Full GitHub issue-to-PR cycle with automatic 3-tier complexity routing (skip design, brainstorming, or ok-council) → spec → plan → strict TDD execution → verification → docs review → gated push & PR. Trigger on '/ok-issue-cycle', '@ok-issue-cycle', 'run issue cycle', or 'issue-cycle #N'."
argument-hint: "<#issue> [--repo owner/repo] [--council|--no-council|--skip-design] [--hosted|--balanced|--frontier]"
---

# `ok-issue-cycle` — Issue-to-PR Cycle

Automates the full GitHub issue-to-PR cycle across **Claude Code**, **Codex CLI**, and **OpenCode v2**. It fetches a GitHub issue, routes the design phase by complexity (`simple` → skip design, `medium` → interactive `brainstorming`, `architectural` → cross-model `ok-council`), writes an implementation plan, executes tasks under strict TDD with subagent-driven development, runs two-tier verification and blocking documentation checks, and enforces explicit human gates before shipping.

## Arguments

- `<#issue>` or `<owner/repo#issue>` (required): GitHub issue number
- `--repo <owner/repo>` (optional): Target GitHub repository when not detectable from `git remote`
- **Design routing overrides** (optional, mutually exclusive):
  - `--council`: Force `ok-council` multi-model spec design regardless of complexity
  - `--no-council` (alias `--brainstorm`): Force interactive `brainstorming` regardless of complexity
  - `--skip-design`: Force skipping Phase 1 & Phase 2 and proceed straight to `writing-plans`
- **Council passthrough flags** (optional, forwarded when `ok-council` runs):
  - `--hosted` | `--balanced` | `--frontier`
  - `--chairman <model-name|rotate>`
  - `--no-review`

## Prerequisites & Harness Mechanics

Before starting, verify required skills are installed in the active harness. If a required skill is missing, **STOP** immediately and tell the user how to install it.

**Required for all runs:**
- `writing-plans` (`superpowers:writing-plans` in Claude Code; `writing-plans` in Codex CLI / OpenCode v2)
- `subagent-driven-development` (`superpowers:subagent-driven-development` / `subagent-driven-development`), or `executing-plans` only if the active harness has no subagent tool

If Superpowers is missing, stop and provide the harness-appropriate install hint:
- Claude Code: `/plugin install superpowers@claude-plugins-official`
- Codex CLI: install Superpowers plugin or skills into Codex
- OpenCode v2: `opencode plugin add superpowers@git+https://github.com/obra/superpowers.git`

**Required when council routing is selected (`architectural` or `--council`):**
- `ok-council` (`ok-council:ok-council` in Claude Code; `ok-council` in Codex CLI / OpenCode v2).
- If `ok-council` is unavailable and `--council` was **not** explicitly passed, warn the user and fall back to `brainstorming`. If `--council` **was** explicitly passed, STOP and tell the user to install `ok-council`.

**Required when brainstorming routing is selected (`medium` or `--no-council` / `--brainstorm`):**
- `brainstorming` (`superpowers:brainstorming` / `brainstorming`)

**Cross-harness tool conventions:**
- **Skill invocation:** Use `Skill({ skill: "<name>", args: "..." })` in Claude Code, `skill({ id: "<bare-name>" })` in OpenCode v2 (carrying arguments in task context), or load/follow the installed `SKILL.md` in Codex CLI.
- **Command timeouts & sandbox:** Wrap every shell command with `timeout <seconds>` (`timeout 30` for quick `gh`/`git` reads, `timeout 60` for `git push` / `gh pr create`, `timeout 300` for test/lint runs). For commands above 2 minutes (`timeout 300`), also raise the harness shell tool's own timeout parameter (`timeout: 300000` / `timeout_ms: 300000`, or run in background mode) so the harness does not cut off commands at its 120s default. In Claude Code's sandbox, pass `dangerouslyDisableSandbox: true` on `gh` and `git push` commands.
- **Git worktrees:** Check `git worktree list --porcelain` first and reuse any existing worktree for `issue-<N>-<topic-slug>`. Otherwise create an isolated worktree on branch `issue-<N>-<topic-slug>` using the active harness's worktree mechanism (`EnterWorktree` in Claude Code, `tools.opencode.worktree_create` + `tools.opencode.session.move` in OpenCode v2, or `git worktree add` following `using-git-worktrees` and the user's `CLAUDE.md` / `AGENTS.md` rules). For any other repo touched during the cycle, create the same branch before its first commit. Never commit to `main` or the default branch.

## Phase 0: Fetch Issue, Worktree & Complexity Triage

1. Parse arguments: normalize `<#issue>` or `<owner/repo#issue>` into bare numeric `<N>` (stripping any leading `#`, which shells treat as a comment or glob) and optional `<owner/repo>`, plus `--repo`, routing overrides (`--council`, `--no-council` / `--brainstorm`, `--skip-design`), and council flags.
2. Fetch the issue (`timeout 30`; `dangerouslyDisableSandbox: true` in Claude Code):
   ```bash
   timeout 30 gh issue view <N> --json number,title,body,labels
   ```
   (Append `--repo <owner/repo>` if supplied via `--repo` or `<owner/repo#N>`; if no repo is detectable from `git remote`, ask the user for `--repo <owner/repo>`.)
3. Extract & prepare workspace:
   - Derive `<topic-slug>` from issue title: lowercase, replace spaces and special characters with hyphens, trim hyphens, max 40 chars.
   - Set `<date>` to today's date (`YYYY-MM-DD`).
   - Reuse or create the dedicated worktree on branch `issue-<N>-<topic-slug>`.
   - Quickly inspect files, directories, or symbols referenced in the issue body so triage is grounded in the real codebase.
4. **Complexity Triage** (skip auto-classification if `--council`, `--no-council`, `--brainstorm`, or `--skip-design` was explicitly passed):

   | Complexity | Signals | Design Route |
   |---|---|---|
   | **`simple`** | Clear bugfix, config/doc tweak, or well-specified change touching ≤3 files within one component; no API/CRD/schema/protocol changes and no open design trade-offs | **Skip Phase 1 & Phase 2** → go straight to **Phase 3: Plan** |
   | **`medium`** | Single-component feature or UX/behavior change where requirements have ambiguity or choices that benefit from interactive Q&A with the user | **Phase 1b: `brainstorming`** |
   | **`architectural`** | Cross-component or multi-repo work, new module/service, API/CRD/schema/protocol change, multi-wave execution, or genuine architectural trade-offs | **Phase 1a: `ok-council`** |

5. Announce:
   > "Fetched issue #`<N>`: `<title>`. Complexity: `<simple|medium|architectural>` (`<auto|override>`) → `<skipping design | starting brainstorming | starting ok-council>`."

## Phase 1: Design

### Phase 1a — Council Mode (`architectural` or `--council`)

Craft a neutral council query containing:
- Issue `#<N>` title, labels, and body
- Relevant codebase facts gathered in Phase 0 (existing file paths, interfaces, config/hook wiring)
- Explicit deliverable instruction:
  > "Design a specification (not an implementation plan) for issue #`<N>` in `<repo>`: '`<title>`'. Structure it with Problem, Design, Files to Modify, Runtime Wiring, and Validation sections. The Runtime Wiring section must list every env var to export, config/hook/plugin registration, startup script change, and pipeline/dispatch change required to activate the feature end-to-end in production — not just build it in isolation."

Invoke the `ok-council` skill, forwarding any council flags (`--hosted`, `--balanced`, `--frontier`, `--chairman`, `--no-review`).

Present the council verdict to the user.

**GATE 1**: STOP here. Say:
> "Council verdict above. Reply **'proceed'** to write the spec, or provide feedback to re-run."

Wait for the user. Do NOT continue until they reply `"proceed"` or equivalent.

### Phase 1b — Brainstorming Mode (`medium` or `--no-council` / `--brainstorm`)

Invoke the `brainstorming` skill with context:
> "Design a spec for issue #`<N>`: `<title>`. `<issue-body>`. Relevant Phase-0 codebase findings: `<findings>`. If committing the approved spec, include DCO sign-off (`git commit -s`). When chaining into `writing-plans`, include explicit tasks for all `Runtime Wiring` items, enforce strict TDD on every task (`git commit -s`), and proceed immediately with `subagent-driven-development` (or `executing-plans` only if this harness has no subagent tool) without pausing for an execution choice."

`brainstorming` runs its interactive flow (questions, approaches, design doc).

**GATE 1**: Handled by `brainstorming`'s built-in user approval gate. When `brainstorming` completes and chains into `writing-plans` with the constraints above, skip Phase 2 and Phase 3.

## Phase 2: Write Spec (`ok-council` path only)

Skip in `simple`/`--skip-design` mode (no spec needed) and `brainstorming` mode (`brainstorming` writes its own spec).

In council mode:
1. Determine `<spec-path>`: honor any repository-specific spec location declared in `CLAUDE.md` or `AGENTS.md`; otherwise default to `docs/superpowers/specs/<date>-<topic-slug>-design.md`.
2. Delegate writing the council's synthesized design/verdict to `<spec-path>` via a subagent (when operating as orchestrator, delegate file writes and edits to subagents rather than making them directly).
3. If `<spec-path>` is not gitignored (`! git check-ignore -q "<spec-path>"`), stage and commit it by path with DCO sign-off:
   ```bash
   timeout 30 git add -- "<spec-path>"
   timeout 30 git commit -s -m "spec: <topic-slug> design for issue #<N>" -- "<spec-path>"
   ```
   **Do NOT push yet** — commits ship together in Phase 7.
4. Announce: `"Spec written to <spec-path>."`

## Phase 3: Plan (`ok-council` and `simple` / `--skip-design` paths)

In `brainstorming` mode, skip this phase if `brainstorming` already chained into `writing-plans` (ensure the TDD and Runtime Wiring constraints below remain active).

1. Determine `<plan-path>`: honor any repository-specific plan location declared in `CLAUDE.md` or `AGENTS.md`; otherwise default to `docs/superpowers/plans/<date>-<topic-slug>.md`.
2. Invoke `writing-plans` with:
   - **Source:** `<spec-path>` (in council mode) or the fetched issue `#<N>` title, body, and Phase-0 codebase findings (in `simple` / `--skip-design` mode).
   - **Target:** `<plan-path>`.
   - **Mandatory constraints appended to `writing-plans` context:**
     > "Save the plan to `<plan-path>`. If a Runtime Wiring section exists in the spec (or runtime wiring is implied by the issue), generate explicit implementation tasks for every wiring item (env var exports, config/hook/plugin registrations, startup scripts, pipeline/dispatch changes) — these are required tasks, not follow-up work. Every task follows strict TDD: write the failing test first, verify it fails, then implement, verify it passes, and commit with `git commit -s`. Reviewers reject tasks where tests were added after implementation. Do not pause to ask for an execution choice: proceed immediately with `subagent-driven-development` (or `executing-plans` only if this harness has no subagent tool)."

## Phase 4: Execute

If not already running via the `writing-plans` transition:
- Invoke `subagent-driven-development` (or `executing-plans` when the active harness lacks a subagent tool) on `<plan-path>`.
- Execution dispatches a fresh implementer subagent per task, runs two-stage review (spec compliance + code quality) per task, signs off every commit (`git commit -s`), and runs continuously without pausing between tasks.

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

**4. Activation / Runtime Wiring check** — verify a user can trigger the feature end-to-end without unimplemented pieces. Check every `Runtime Wiring` item (env exports, hook/plugin/config registrations, startup scripts, dispatch wiring). Dispatch a fix subagent if anything is missing.

**5. TDD compliance spot-check** — inspect `git log --name-only` across the branch's task commits. If test files (`*_test.go`, `*.test.*`, `*.spec.*`, `__tests__/`, `test_*.py`, `*_test.py`, `tests/`) appear exclusively in later commits after implementation files, report a non-blocking TDD violation warning. (Treat Rust inline `mod tests` as inconclusive.)

**Reporting:** State discovery tier and per-command status (`Verification (CLAUDE.md|AGENTS.md|auto-detected: ...): X checks run, Y passed, Z skipped`). On any check failure, dispatch a fix subagent and re-run Phase 5.

## Phase 6: Documentation Review

Both documentation checks are **blocking** before shipping.

### 6a. Forward check: new user-facing features must be documented

Scan `git diff <base-branch>..HEAD` for new user-facing additions:
- New CLI flags (`--<flag>`)
- New environment variables (`export <VAR_NAME>` / `process.env.<VAR_NAME>`)
- New config keys or manifest entries
- New scripts under `scripts/`

Verify each appears in `README.md` and in the repo's instruction file (`CLAUDE.md` and/or `AGENTS.md`, whichever exist in the repo). Dispatch a fix subagent to add missing entries (or ask the user if placement is ambiguous) and commit with `git commit -s`.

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
- **Orchestrator discipline:** Delegate implementation file writes and edits to subagents rather than making them directly in the orchestrator context (when the harness supports subagents).

## TDD Enforcement Summary

1. Write the failing test first
2. Run it and confirm it fails for the expected reason
3. Write minimal code to pass
4. Run the test suite and confirm it passes
5. Commit with `git commit -s`

Enforced at three levels: **Plan** (explicit RED-GREEN-COMMIT steps), **Task Review** (reviewers reject tests-after-implementation), and **Phase 5 Verify** (`git log --name-only` commit-order spot-check).

## Flow Diagram

```text
/ok-issue-cycle <#issue> [--council|--no-council|--skip-design] [--hosted|--balanced|--frontier]

                        +-------------------------------+
                        |  Phase 0: Fetch, Worktree &   |
                        |      Complexity Triage        |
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
+---------+---------+         +---------+---------+                   |
          | GATE 1 ("proceed")          | GATE 1 (built-in)           |
          v                             |                             |
+-------------------+                   | (writes spec &              |
| Phase 2: Spec     |                   |  chains to plan)            |
+---------+---------+                   |                             |
          |                             v                             |
          |                   +-------------------+                   |
          +------------------>|   Phase 3: Plan   |<------------------+
                              |  (writing-plans)  |
                              +---------+---------+
                                        |
                                        v
                              +-------------------+
                              | Phase 4: Execute  |
                              | (subagent-driven) |
                              +---------+---------+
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
