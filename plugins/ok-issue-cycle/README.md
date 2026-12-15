# ok-issue-cycle

End-to-end GitHub issue-to-PR automation plugin for **Claude Code**, **Codex CLI**, and **OpenCode v2**. Fetches an issue, creates an isolated branch worktree, routes the design phase automatically by issue complexity (`simple` → skip design, `medium` → interactive `brainstorming`, `architectural` → cross-model `ok-council`), executes an implementation plan under strict TDD, runs two-tier verification and blocking documentation checks, and enforces explicit human gates before pushing or opening PRs.

## How It Works

```text
Phase 0: Fetch Issue + Worktree + Complexity Triage
   ├── simple / --skip-design ──────────────────────────────┐
   ├── medium / --no-council ──► Phase 1b: brainstorming ───┤
   └── architectural / --council ► Phase 1a: ok-council     │
                                      │ GATE 1 ("proceed")  │
                                      ▼                     │
                                 Phase 2: Write Spec ───────┤
                                                            ▼
                                               Phase 3: writing-plans
                                                            │
                                                            ▼
                                        Phase 4: subagent-driven-development (TDD)
                                                            │
                                                            ▼
                                     Phase 5: Verify (Tier 1/2 + Wiring + TDD check)
                                                            │
                                                            ▼
                                      Phase 6: Docs Review (6a forward + 6b backward)
                                                            │ GATE 2 ("push")
                                                            ▼
                                     Phase 7: Ship (git push ──► GATE 3 "create" ──► PR)
```

## Complexity Routing & Overrides

By default, Phase 0 inspects the fetched issue and any referenced codebase files to pick the right depth automatically:

| Complexity | Criteria | Route |
|------------|----------|-------|
| **`simple`** | Clear bugfix, config/doc tweak, or well-specified change touching ≤3 files in one component with no API/CRD/schema changes | Skips Phase 1 & Phase 2 → straight to `writing-plans` |
| **`medium`** | Single-component feature or UX/behavior change with ambiguity that benefits from interactive Q&A | Runs Superpowers `brainstorming` |
| **`architectural`** | Cross-component/multi-repo work, new module, API/CRD/schema/protocol change, multi-wave work, or real design trade-offs | Runs `ok-council` + Gate 1 (`proceed`) |

You can override automatic routing or choose an `ok-council` preset per run:

- **Claude Code / Codex CLI:**
  ```text
  /ok-issue-cycle #42
  /ok-issue-cycle #42 --repo owner/repo
  /ok-issue-cycle #42 --skip-design
  /ok-issue-cycle #42 --no-council
  /ok-issue-cycle #42 --council --frontier
  /ok-issue-cycle #42 --hosted
  ```
- **OpenCode v2:**
  ```text
  @ok-issue-cycle #42
  @ok-issue-cycle #42 --skip-design
  @ok-issue-cycle #42 --no-council
  @ok-issue-cycle #42 --council --frontier
  ```

## Prerequisites

1. **GitHub CLI (`gh`)** authenticated for the target repository (`gh auth status`).
2. **[Superpowers](https://github.com/obra/superpowers)** (`writing-plans`, `subagent-driven-development`, `brainstorming`, `using-git-worktrees`) installed in your agent harness.
3. **[`ok-council`](../ok-council)** (optional, required for `architectural` / `--council` runs; if missing and `--council` wasn't forced, `ok-issue-cycle` warns and falls back to `brainstorming`).

## Installation

### Claude Code

```text
/plugin marketplace add https://github.com/akurinnoy/ok_plugins
/plugin install ok-issue-cycle@ok-plugins
```

### Codex CLI

```bash
codex plugin marketplace upgrade ok-plugins
codex plugin add ok-issue-cycle@ok-plugins
```

Or open `/plugins` inside Codex CLI and install **`ok-issue-cycle`** from the `ok-plugins` marketplace.

### OpenCode v2

```bash
opencode plugin add 'github:akurinnoy/ok_plugins#main::path:plugins/ok-issue-cycle'
```

Or load from a local checkout in `opencode.jsonc`:

```jsonc
{
  "plugins": ["/abs/path/to/ok_plugins/plugins/ok-issue-cycle"]
}
```

## Development & Tests

```bash
npm --prefix plugins/ok-issue-cycle test
```
