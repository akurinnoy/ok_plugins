# ok-plugins

Custom agent plugin marketplace by akurinnoy.

## Plugins

| Plugin | Description |
|--------|-------------|
| [ok-pr-review](./plugins/ok-pr-review) | Multi-harness PR review suite over EnMaaS (`default`/`--mix`, `hosted`, `anthropic`, `openai`, `google` presets): summary, ensemble standard review, deep review, impact review, domain profiling, two-pass adversarial fact-checking, and human-gated GitHub review posting. Supports Claude Code, Codex CLI, and OpenCode v2 |
| [ok-prerelease-verification](./plugins/ok-prerelease-verification) | PR readiness assessment (any GitHub repo) + DWO prerelease verification checklist generator over EnMaaS (`hosted` default; `anthropic`, `openai`, `google` presets). Supports Claude Code, Codex CLI, and OpenCode v2 |
| [ok-council](./plugins/ok-council) | Cross-model AI Council over EnMaaS (`hosted`, `balanced`, `frontier` presets across Claude, GPT, Gemini, and RITS open-weights) with blind peer review, rotating Chairman verdict, and Chairman benchmarking. Supports Claude Code, Codex CLI, and OpenCode v2 |
| [ok-issue-cycle](./plugins/ok-issue-cycle) | End-to-end GitHub issue-to-PR cycle with automatic 3-tier complexity routing (skip design, `brainstorming`, or `ok-council`), strict TDD execution, two-tier verification, blocking docs review, and gated push & PR creation. Supports Claude Code, Codex CLI, and OpenCode v2 |
| [ok-orchestrator](./plugins/ok-orchestrator) | Multi-agent task orchestration: an orchestrator session drives dedicated worker sessions through long task cycles with liveness monitoring, delegated verification (read-only verifiers + mechanical finishers), stall recovery, context-window management, and human-gated shipping. Engine-agnostic — workers may run `ok-issue-cycle`, any task cycle, or plain instructions. Supports Claude Code, Codex CLI, and OpenCode v2 |

## Installation

### Claude Code

1. Register the marketplace (one-time):

```text
/plugin marketplace add https://github.com/akurinnoy/ok_plugins
```

Select "GitHub repository" and enter `akurinnoy/ok_plugins`.

2. Install plugins:

```text
/plugin install ok-pr-review@ok-plugins
/plugin install ok-prerelease-verification@ok-plugins
/plugin install ok-council@ok-plugins
/plugin install ok-issue-cycle@ok-plugins
/plugin install ok-orchestrator@ok-plugins
```

### Codex CLI (`ok-pr-review`, `ok-prerelease-verification`, `ok-council`, `ok-issue-cycle`, `ok-orchestrator`)

Codex CLI discovers plugins from `.claude-plugin/marketplace.json` paired with each plugin's `.codex-plugin/plugin.json`:

```bash
codex plugin add ok-pr-review@ok-plugins
codex plugin add ok-prerelease-verification@ok-plugins
codex plugin add ok-council@ok-plugins
codex plugin add ok-issue-cycle@ok-plugins
codex plugin add ok-orchestrator@ok-plugins
```

Or open `/plugins` inside Codex CLI and select **`ok-pr-review`**, **`ok-prerelease-verification`**, **`ok-council`**, **`ok-issue-cycle`**, or **`ok-orchestrator`** from the `ok-plugins` marketplace.

### OpenCode v2 (`ok-pr-review`, `ok-prerelease-verification`, `ok-council`, `ok-issue-cycle`, `ok-orchestrator`)

Install directly from GitHub:

```bash
opencode plugin add "github:akurinnoy/ok_plugins#main::path:plugins/ok-pr-review"
opencode plugin add 'github:akurinnoy/ok_plugins#main::path:plugins/ok-prerelease-verification'
opencode plugin add 'github:akurinnoy/ok_plugins#main::path:plugins/ok-council'
opencode plugin add 'github:akurinnoy/ok_plugins#main::path:plugins/ok-issue-cycle'
opencode plugin add 'github:akurinnoy/ok_plugins#main::path:plugins/ok-orchestrator'
```

Or load from a local checkout in `opencode.jsonc`:

```jsonc
{
  "plugins": [
    "/abs/path/to/ok_plugins/plugins/ok-pr-review",
    "/abs/path/to/ok_plugins/plugins/ok-prerelease-verification",
    "/abs/path/to/ok_plugins/plugins/ok-council",
    "/abs/path/to/ok_plugins/plugins/ok-issue-cycle",
    "/abs/path/to/ok_plugins/plugins/ok-orchestrator"
  ]
}
```

## Adding New Plugins

1. Create a new directory under `plugins/`
2. Add `.claude-plugin/plugin.json` manifest (and `.codex-plugin/plugin.json` + `package.json` / `index.js` for multi-harness plugins)
3. Add `ok-*` skills, commands, or agents
4. Register in `.claude-plugin/marketplace.json`
