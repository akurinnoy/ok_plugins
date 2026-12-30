# ok-issue-cycle

End-to-end GitHub issue-to-PR automation plugin for **Claude Code**, **Codex CLI**, and **OpenCode v2**. Fetches an issue, creates an isolated branch worktree, routes the design phase automatically by issue complexity (`simple` → skip design, `medium` → interactive `brainstorming`, `architectural` → cross-model `ok-council`), then drives the rest of the cycle from one **preset**: a `planner` model writes the spec and the plan, an `implementer` model builds each task under strict TDD, a `tester` model reviews each task's tests, and a `reviewer` model reviews every task's commits. Two-tier verification, blocking documentation checks, and explicit human gates close the cycle before anything is pushed or opened as a PR.

**Version 2.0.0** is a breaking release: the standalone `--hosted` / `--balanced` / `--frontier` flags are gone (use `--preset <name>`; council presets moved to `--council-preset`), planning and execution no longer delegate to the Superpowers `writing-plans` and `subagent-driven-development` skills, and the plugin now ships its own CLI.

## How It Works

```text
Phase 0: Fetch Issue + Worktree + Complexity Triage  (saves runs/issue-<N>/issue.json)
   ├── simple / --skip-design ──────────────────────────────┐
   ├── medium / --no-council ──► Phase 1b: brainstorming ───┤  (lead-driven, no preset routing)
   └── architectural / --council ► Phase 1a: ok-council     │  (saves runs/issue-<N>/verdict.md)
                                      │ GATE 1 ("proceed")  │
                                      ▼                     │
                                 Phase 2: spec stage ───────┤  (planner model)
                                                            ▼
                                               Phase 3: plan stage  (planner model)
                                                            │
                                                            ▼
                         Phase 4: per task — implementer subagent (TDD) ► test-review stage (tester model)
                                                                              + review stage (reviewer model)
                                  ► fix once on changes-requested ► commit -s per task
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

## Presets

One preset governs every routed phase. Pick it per run with `--preset <name>` or set a default in [`config.json`](#configuration-ok-pluginsok-issue-cycleconfigjson). The built-in default is `hosted` (works in every harness, cheapest).

| Preset | `planner` (spec, plan) | `implementer` (build, fixes) | `tester` (per-task test review) | `reviewer` (per-task review) |
|---|---|---|---|---|
| `hosted` _(default)_ | `glm-5.3` — `rits/zai-org/glm-5-3` | `ergo` — `rits/Amazon-FMR/Ergo` | `inkling-2-small` — `rits/thinkingmachines/Inkling-2-Small` (effort `xhigh`) | `glm-5.3` — `rits/zai-org/glm-5-3` |
| `anthropic` | `claude-sonnet-5.5` — `claude-sonnet-5-5` (effort `high`) | `claude-sonnet-5.5` — `claude-sonnet-5-5` (effort `high`) | `claude-sonnet-5.5` — `claude-sonnet-5-5` (effort `high`) | `claude-opus-5.5` — `claude-opus-5-5` |
| `openai` | `gpt-6-luna` — `gpt-6-luna` (effort `xhigh`) | `gpt-6-luna` — `gpt-6-luna` (effort `xhigh`) | `gpt-6-luna` — `gpt-6-luna` (effort `xhigh`) | `gpt-6.2-astra` — `gpt-6.2-astra` |
| `google` | `gemini-4-neon` — `gemini-4-neon` | `gemini-4-neon` — `gemini-4-neon` | `gemini-4-neon` — `gemini-4-neon` | `gemini-4-carbon` — `gemini-4-carbon` |

Within each vendor the workhorse plans and implements while the flagship reviews; the `implementer` and the `tester` are never the `reviewer`. Run `node scripts/issue-cycle.mjs presets` for the live table (including wire protocols).

`brainstorming` (Phase 1b) is interactive, so it stays on the lead session's model: no preset routing applies to it.

### How a preset reaches each phase

| Phase | Role | Mechanism |
|---|---|---|
| 2 — Spec (council route) | `planner` | `spec` stage CLI → EnMaaS directly |
| 3 — Plan | `planner` | `plan` stage CLI → EnMaaS directly |
| 4 — Implement, fix | `implementer` | harness subagent dispatched with the model from the [dispatch table](#per-harness-implementer-dispatch) |
| 4 — Per-task test review | `tester` | `test-review` stage CLI → EnMaaS directly |
| 4 — Per-task review | `reviewer` | `review` stage CLI → EnMaaS directly |
| 5–6 — Verify/docs fixes | `implementer` | harness subagent, same dispatch rule |

`planner`, `tester`, and `reviewer` bypass the harness model configuration entirely, so only the `implementer` role depends on what the active harness can dispatch.

### Council routing

`--preset <name>` is forwarded to `ok-council` only when that name exists in council's preset set (today: `hosted`). For `anthropic`, `openai`, and `google` the council runs its own default preset and a note is printed (a single-vendor council would defeat cross-family deliberation). Use `--council-preset <hosted|balanced|frontier>` to choose the council preset explicitly; `--chairman <model-name|rotate>` and `--no-review` pass through unchanged.

## Complexity Routing & Overrides

By default, Phase 0 inspects the fetched issue and any referenced codebase files to pick the right depth automatically:

| Complexity | Criteria | Route |
|------------|----------|-------|
| **`simple`** | Clear bugfix, config/doc tweak, or well-specified change touching ≤3 files in one component with no API/CRD/schema changes | Skips Phase 1 & Phase 2 → straight to the `plan` stage |
| **`medium`** | Single-component feature or UX/behavior change with ambiguity that benefits from interactive Q&A | Runs Superpowers `brainstorming`, then the `plan` stage |
| **`architectural`** | Cross-component/multi-repo work, new module, API/CRD/schema/protocol change, multi-wave work, or real design trade-offs | Runs `ok-council` + Gate 1 (`proceed`), then the `spec` and `plan` stages |

You can override automatic routing and choose a preset per run:

- **Claude Code / Codex CLI:**
  ```text
  /ok-issue-cycle #42
  /ok-issue-cycle #42 --repo owner/repo
  /ok-issue-cycle #42 --preset anthropic
  /ok-issue-cycle #42 --skip-design
  /ok-issue-cycle #42 --no-council
  /ok-issue-cycle #42 --council --council-preset frontier
  /ok-issue-cycle #42 --council --preset openai --chairman rotate
  ```
- **OpenCode v2:**
  ```text
  @ok-issue-cycle #42
  @ok-issue-cycle #42 --preset google
  @ok-issue-cycle #42 --skip-design
  @ok-issue-cycle #42 --council --council-preset frontier
  ```

## Per-harness implementer dispatch

Implementation and fix subagents are dispatched with the preset's `implementer` model, using the ID the active harness knows it by:

| Preset | Implementer | OpenCode v2 | Claude Code | Codex CLI |
|---|---|---|---|---|
| `hosted` | `ergo` | `ergo/Ergo` | `rits/Amazon-FMR/Ergo` (add to picker) | `rits/Amazon-FMR/Ergo` (add to picker) |
| `anthropic` | `claude-sonnet-5.5` | `anthropic/claude-sonnet-5-5` | `claude-sonnet-5-5` | not dispatchable |
| `openai` | `gpt-6-luna` | `openai/gpt-6-luna` | not dispatchable (add to picker) | not dispatchable |
| `google` | `gemini-4-neon` | `google/gemini-4-neon` | not dispatchable (add to picker) | not dispatchable |

**Natural affinity:** Claude Code → `anthropic` / `hosted`; Codex CLI → `hosted`; OpenCode v2 → any preset.

**The table is advisory.** Dispatchability is decided by attempt-and-catch: the skill dispatches with the table's ID and only a model-not-found failure triggers the fallback rule:

- `--preset` passed **explicitly** → **STOP**, naming the exact model ID to add and the `--preset` alternatives that work in the active harness (a silent substitution could route a cheap preset onto an expensive model).
- Preset came from `config.json` or the built-in default → **warn and continue** on the harness's default subagent model.

Because the check is attempt-and-catch, adding a model to the harness picker (for example `gpt-6-luna` and `gemini-4-neon` in Claude Code's model config) makes the `openai` / `google` presets work with no plugin change. Codex CLI stays `hosted`-only unless you extend its EnMaaS model configuration.

## CLI Reference

The plugin ships a self-contained CLI (Node >= 20, zero npm dependencies) used by the skill and runnable by hand. The `spec`, `plan`, `review`, and `test-review` stages call EnMaaS directly and need `ENMAAS_API_KEY`; `presets` and `config reset` work fully offline.

```bash
node plugins/ok-issue-cycle/scripts/issue-cycle.mjs presets [--json]
node plugins/ok-issue-cycle/scripts/issue-cycle.mjs config reset [--data-root <dir>]
node plugins/ok-issue-cycle/scripts/issue-cycle.mjs spec --repo <path> --issue <file> --verdict <file> --out <file> [--preset <name>] [--timeout-ms <ms>] [--progress-file <path>]
node plugins/ok-issue-cycle/scripts/issue-cycle.mjs plan --repo <path> (--spec <file> | --issue <file>) --out <file> [--preset <name>] [--timeout-ms <ms>] [--progress-file <path>]
node plugins/ok-issue-cycle/scripts/issue-cycle.mjs review --repo <path> --range <base>..<head> [--task <text>] [--preset <name>] [--timeout-ms <ms>] [--progress-file <path>]
node plugins/ok-issue-cycle/scripts/issue-cycle.mjs test-review --repo <path> --range <base>..<head> [--task <text>] [--preset <name>] [--timeout-ms <ms>] [--progress-file <path>]
```

| Subcommand | What it does |
|---|---|
| `presets` | Prints the preset table (roles, wire IDs, protocols, effort), the default preset, the data root, and an `Overridden by config.json` line when `defaultPreset` is set. `--json` prints the same fields as JSON (`defaultPreset`, `dataRoot`, `baseUrl`, `timeoutMs`, `overrides`, `presets`). |
| `config reset` | Backs up the existing `config.json` to `config.json.bak-<YYYYMMDD>` and writes a fresh template. |
| `spec` | `planner` model, read-only repo access. Inputs: issue JSON (`--issue`) and the council verdict markdown (`--verdict`). Writes the design spec to `--out` and echoes it to stdout. |
| `plan` | `planner` model, read-only repo access. Exactly one of `--spec` (approved design spec) or `--issue` (issue JSON, for `simple` / `--skip-design` runs). Writes a task-by-task TDD plan (`### Task N`, `- [ ]` checkboxes, failing-test-first and `git commit -s` steps) to `--out` and echoes it to stdout. |
| `review` | `reviewer` model over `git diff <base>..<head>` with read-only repo access. Writes verdict JSON `{ verdict, findings[], summary }` to stdout. |
| `test-review` | `tester` model over the same range and task text; same verdict JSON shape, scoped to test quality only. |

**Behavior notes:**

- `spec` and `plan` write **only** `--out` and never create parent directories: the target directory must already exist (a missing parent exits `2` with nothing written). The skill runs `mkdir -p` first.
- Stage output is validated (verdict JSON schema; plan structure). On failure the model is re-prompted once, then the stage exits `3` with the raw output in the error.
- Large diffs passed to `review` and `test-review` are capped (200,000 characters) with an explicit truncation notice in the prompt.
- `--timeout-ms` defaults to `600000`. `ENMAAS_BASE_URL` overrides the gateway (default `https://api.enmaas.devshift.net`).
- **Progress:** `spec`, `plan`, `review`, and `test-review` narrate each stage and model call on stderr (`[plan] <model> started`, `[plan] done in <S>s`, `[review] failed in <S>s: ...`); `--progress-file <path>` mirrors the same events to a file, one `<ISO timestamp> <message>` line per event, and the `ok-issue-cycle` skill relays new lines while the run is in flight (`BashOutput` in Claude Code; `tail` in OpenCode and Codex).

**Exit codes (uniform):**

| Code | Meaning |
|---|---|
| `0` | Success / `review` (or `test-review`) approved |
| `1` | `review` or `test-review` returned `changes-requested` |
| `2` | Usage error: missing/bad flags, missing or unreadable input file, empty diff range (`No changes in range`) |
| `3` | Runtime failure: missing `ENMAAS_API_KEY`, EnMaaS transport error, timeout, or output failing validation after one retry |

### Run directory

The skill materializes stage inputs under `${OK_ISSUE_CYCLE_HOME:-${OK_PLUGINS_HOME:-~/.ok-plugins}/ok-issue-cycle}/runs/issue-<N>/`: Phase 0 saves the `gh issue view` JSON as `issue.json`, and Phase 1a saves the presented council verdict as `verdict.md`. The target repo stays clean of intermediates.

## Configuration (`~/.ok-plugins/ok-issue-cycle/config.json`)

On first run the plugin writes a commented template to `~/.ok-plugins/ok-issue-cycle/config.json` (resolved from `${OK_ISSUE_CYCLE_HOME:-${OK_PLUGINS_HOME:-~/.ok-plugins}/ok-issue-cycle}`; OpenCode v2 creates it at plugin load, the CLI creates it on first use). Earlier versions stored data at `~/.ok-issue-cycle`; that directory is not read or migrated — move it manually to keep your settings. The only setting is `defaultPreset` — uncomment its line to pick your default; every active value is your deliberate choice, everything else follows the plugin's built-in defaults.

```jsonc
// ok-issue-cycle configuration.
// The only setting is the default preset: hosted | anthropic | openai | google.
// Defaults live in the plugin code. Other keys are ignored with a warning.
// Regenerate with: node scripts/issue-cycle.mjs config reset
{
  // "defaultPreset": "hosted",
  "$generatedBy": "ok-issue-cycle@2.3.0"
}
```

To change the default preset, uncomment the single `"defaultPreset"` line and set it to `hosted`, `anthropic`, `openai`, or `google`:

```jsonc
{
  "defaultPreset": "anthropic",
  "$generatedBy": "ok-issue-cycle@2.3.0"
}
```

- **JSONC tolerance:** `//` line comments are stripped before parsing (string-aware, so `//` inside values like URLs survives). The template as shipped, the uncommented file, and plain-JSON files all parse.
- **`$generatedBy` stamp:** marks the plugin version that wrote the file. It is silently ignored by the loader, but when its version differs from the running plugin's, a one-line stderr note points at `config reset`.
- **Unknown keys:** any key other than `defaultPreset` (and `$`-prefixed metadata) warns on stderr and is ignored — the loader never throws on unknown keys. Strict validation remains only for an unknown `defaultPreset` value and malformed JSON.
- **Override visibility:** when `config.json` sets `defaultPreset`, `issue-cycle.mjs presets` prints an extra line: `- **Overridden by config.json:** defaultPreset`.

### `config reset`

```bash
# Back up the existing config.json to config.json.bak-<YYYYMMDD> (UTC date;
# -2, -3, ... suffixes on same-day collisions), then write the fresh
# template. Runs offline; never deletes the backup.
node plugins/ok-issue-cycle/scripts/issue-cycle.mjs config reset
node plugins/ok-issue-cycle/scripts/issue-cycle.mjs config reset --data-root /custom/dir
```

There is no automatic migration between plugin versions — reset, then diff against the `.bak` file by hand. `1.0.0` had no config file.

## Prerequisites

1. **Node.js >= 20** (the CLI and the OpenCode v2 plugin use Node built-ins only).
2. **GitHub CLI (`gh`)** authenticated for the target repository (`gh auth status`).
3. **`ENMAAS_API_KEY`** environment variable for the `spec`, `plan`, `review`, and `test-review` stages. Optional: `ENMAAS_BASE_URL` (gateway override) and `OK_ISSUE_CYCLE_HOME` (data root; falls back to `OK_PLUGINS_HOME`/`~/.ok-plugins/ok-issue-cycle`).
4. **[Superpowers](https://github.com/obra/superpowers)** `brainstorming` (for `medium` / `--no-council` runs) and `using-git-worktrees` installed in your agent harness. `writing-plans` and `subagent-driven-development` are **no longer required**.
5. **[`ok-council`](../ok-council)** (optional, required for `architectural` / `--council` runs; if missing and `--council` wasn't forced, `ok-issue-cycle` warns and falls back to `brainstorming`).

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

## Plugin Layout

```text
plugins/ok-issue-cycle/
├── .claude-plugin/plugin.json         # Claude Code manifest (v2.3.0)
├── .codex-plugin/plugin.json          # Codex CLI manifest (v2.3.0)
├── package.json                       # OpenCode v2 ESM package manifest (zero dependencies)
├── index.js                           # OpenCode v2 skill registration + best-effort config bootstrap
├── skills/
│   └── ok-issue-cycle/SKILL.md        # Issue-to-PR cycle skill + human gates
├── scripts/
│   └── issue-cycle.mjs                # CLI entrypoint (presets, config reset, spec, plan, review, test-review)
└── lib/
    ├── config.mjs                     # Presets, model catalog, one-key config loader/template/reset
    ├── enmaas.mjs                     # Multi-protocol EnMaaS client + multi-turn tool loop
    ├── tools.mjs                      # Realpath-jailed read-only read_file, search_code, list_files
    ├── prompts.mjs                    # Spec / plan / review prompts and output contracts
    └── stages.mjs                     # spec, plan, review, test-review stage runners and validation
```

## Development & Tests

```bash
npm --prefix plugins/ok-issue-cycle test
```
