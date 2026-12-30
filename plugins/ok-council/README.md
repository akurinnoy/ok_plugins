# ok-council

A zero-dependency cross-model AI Council plugin for **Claude Code**, **Codex CLI**, and **OpenCode v2**. Queries diverse LLM families (Anthropic Claude, OpenAI GPT, Google Gemini, and RITS open-weights models) directly over the **EnMaaS HTTP API** — with parallel first opinions, blind peer review, rotating Chairman synthesis, and empirical Chairman benchmarking.

## How It Works

```text
                ┌──────────────────────┐
                │  Framed User Query    │
                └──────────┬───────────┘
                           │
        ┌──────────────────┼──────────────────┐
        ▼                  ▼                  ▼
  ┌───────────┐      ┌───────────┐      ┌───────────┐
  │ Model 1   │      │ Model 2   │ ...  │ Model N   │   Phase 1: Parallel First Opinions
  └─────┬─────┘      └─────┬─────┘      └─────┬─────┘
        │                  │                  │
        ▼                  ▼                  ▼
     Deterministic shuffle -> Anonymized Responses A..N
        │                  │                  │
        ▼                  ▼                  ▼
  ┌───────────┐      ┌───────────┐      ┌───────────┐
  │ Blind     │      │ Blind     │ ...  │ Blind     │   Phase 2: Peer Review + JSON Scores
  │ Critique  │      │ Critique  │      │ Critique  │            (self-scores excluded)
  └─────┬─────┘      └─────┬─────┘      └─────┬─────┘
        └──────────────────┼──────────────────┘
                           ▼
                 ┌───────────────────┐
                 │ Rotating Chairman │                  Phase 3: De-anonymized Synthesis
                 └─────────┬─────────┘
                           ▼
                 ┌───────────────────┐
                 │ Markdown Verdict  │
                 └───────────────────┘
```

1. **Phase 1 — First Opinions:** Dispatches all models in the selected preset concurrently over SSE streaming (`stream: true`, 10-minute default per-request timeout) so slow reasoning models never get dropped by idle gateways.
2. **Phase 2 — Anonymous Peer Review:** Whenever `>= 3` models respond, responses are deterministically shuffled (`Response A..N`) and reviewed blindly. Trailing JSON score blocks (`accuracy`, `insight` 1–10 + `strongest` pick) are parsed automatically with self-scores excluded.
3. **Phase 3 — Rotating Chairman Synthesis:** Selects the preset's rotating (or pinned) Chairman — with automatic fallback to the next healthy model if needed — and produces a structured Markdown verdict (`Where the Council Agrees`, `Where the Council Clashes`, `Blind Spots Caught`, `Recommendation`, `First Next Step`, `Sources`).

## Prerequisites

- **Node.js >= 20** (uses built-in `fetch`, `node:fs`, `node:crypto`, `node:test` — zero npm packages).
- **`ENMAAS_API_KEY`** exported in your shell environment:
  ```bash
  export ENMAAS_API_KEY="<your-enmaas-api-key>"
  ```
- Optional environment variables:
  - `ENMAAS_BASE_URL` — gateway URL override (default: `https://api.enmaas.devshift.net`)
  - `OK_COUNCIL_HOME` — data & config directory override (default: `${OK_PLUGINS_HOME:-~/.ok-plugins}/ok-council`)
  - `OK_PLUGINS_HOME` — shared root for all ok-* plugins (default: `~/.ok-plugins`); council data lives at `<root>/ok-council`

## Installation

### Claude Code

Register the `ok-plugins` marketplace once, then install `ok-council`:

```text
/plugin marketplace add https://github.com/akurinnoy/ok_plugins
/plugin install ok-council@ok-plugins
```

For local development from a checkout:

```bash
claude --plugin-dir /path/to/ok_plugins/plugins/ok-council
```

### Codex CLI

Codex CLI reads `.claude-plugin/marketplace.json` together with `plugins/ok-council/.codex-plugin/plugin.json`:

```bash
codex plugin marketplace upgrade ok-plugins
codex plugin add ok-council@ok-plugins
```

Or open `/plugins` inside Codex CLI and install **`ok-council`** from the `ok-plugins` marketplace.

### OpenCode v2

Install directly from GitHub:

```bash
opencode plugin add 'github:akurinnoy/ok_plugins#main::path:plugins/ok-council'
```

Or point `opencode.jsonc` at a local checkout for development:

```jsonc
{
  "plugins": ["/abs/path/to/ok_plugins/plugins/ok-council"]
}
```

## Built-In Presets

Default preset when unspecified: **`hosted`**.

| Preset | Model Name | EnMaaS Wire ID | Protocol | Effort |
|---|---|---|---|---|
| **`hosted`** _(default)_ | `inkling-2-small` | `rits/thinkingmachines/Inkling-2-Small` | `openai-chat` | `xhigh` |
| | `muse-spark-open` | `rits/meta-models/Muse-Spark-Open-816B-A42B-NVFP4` | `openai-chat` | — |
| | `glm-5.3` | `rits/zai-org/glm-5-3` | `openai-chat` | — |
| | `ergo` | `rits/Amazon-FMR/Ergo` | `openai-chat` | — |
| **`balanced`** | `claude-sonnet-5.5` | `claude-sonnet-5-5` | `anthropic-messages` | `high` |
| | `gpt-6-luna` | `gpt-6-luna` | `openai-responses` | `xhigh` |
| | `gemini-4-neon` | `gemini-4-neon` | `openai-chat` | — |
| | `inkling-2-small` | `rits/thinkingmachines/Inkling-2-Small` | `openai-chat` | `xhigh` |
| **`frontier`** | `claude-opus-5.5` | `claude-opus-5-5` | `anthropic-messages` | `medium` |
| | `gpt-6.2-astra` | `gpt-6.2-astra` | `openai-responses` | `high` |
| | `gemini-4-carbon` | `gemini-4-carbon` | `openai-chat` | — |
| | `muse-spark-open` | `rits/meta-models/Muse-Spark-Open-816B-A42B-NVFP4` | `openai-chat` | — |

## Skills & Usage

### Included Skills

- **`ok-council`** — Frames workspace context neutrally, selects a preset (default `hosted`, or `--balanced`/`--frontier`), runs the 3-phase council in background mode, and returns the synthesized verdict.
- **`ok-council-stats`** — Reports z-normalized model quality metrics (`stats`) and runs blind Phase-3 Chairman evaluations (`benchmark-chairman`) on saved runs.

### Selecting a Preset in Chat

You can pick a preset per prompt with flags, describe it in natural language, or change the global default in `~/.ok-plugins/ok-council/config.json`:

1. **Inline flags (one-off run):**
   - **Claude Code / Codex CLI:**
     ```text
     /ok-council Should we use WebSockets or SSE for live workspace logs?
     /ok-council --hosted Should we cache token lookups in memory or Redis?
     /ok-council --frontier Should we split the operator into two controllers?
     /ok-council --balanced --no-review Quick sanity check on this API shape
     /ok-council --frontier --chairman claude-opus-5.5 Evaluate this migration plan
     ```
   - **OpenCode v2 (`@skill-id`):**
     ```text
     @ok-council Should we use WebSockets or SSE for live workspace logs?
     @ok-council --hosted Should we cache token lookups in memory or Redis?
     @ok-council --frontier Should we split the operator into two controllers?
     ```
   - Supported per-run flags: `--hosted` (default), `--balanced`, `--frontier`, `--no-review` (skips Phase-2 peer review), `--chairman <model-name|rotate>`, and `--progress-file <path>`.

2. **Natural language (without slash/`@` commands):**
   - *"council this (hosted only): ..."* / *"порадься з радою тільки на хостед моделях: ..."* -> `hosted`
   - *"run a frontier council on: ..."* / *"прожени через frontier раду: ..."* -> `frontier`
   - *"council this: ..."* / *"порадься з радою: ..."* -> `defaultPreset` (`hosted` unless overridden)

3. **Change the default preset permanently:**
   Set `"defaultPreset"` in `~/.ok-plugins/ok-council/config.json` (see [Configuration](#configuration-ok-pluginsok-councilconfigjson) below). To check which presets and Chairman settings are currently active, ask *"show council presets"* (runs `council.mjs presets` offline).

4. **Stats & Chairman benchmarking in chat:**
   - `/ok-council-stats` or `@ok-council-stats` — view model accuracy, insight, win share, latency, and failure rates.
   - `/ok-council-stats benchmark chairman --last 3` — run blind Phase-3 Chairman evaluation on recent runs to see which model performs best before pinning one with the per-run `--chairman` flag.

### Direct CLI Commands

```bash
# List presets and active configuration (offline)
node plugins/ok-council/scripts/council.mjs presets

# Run a council session
node plugins/ok-council/scripts/council.mjs run \
  --preset balanced \
  --query "Should our operator reconcile secrets via controller-runtime watches or periodic polling?"

# View aggregated peer-review & reliability stats (offline; per-preset breakdown included)
node plugins/ok-council/scripts/council.mjs stats

# Blind-benchmark models as Phase-3 Chairman on recent runs
node plugins/ok-council/scripts/council.mjs benchmark-chairman --last 3
node plugins/ok-council/scripts/council.mjs benchmark-chairman --run council-1765710000000-a1b2c3

# Explicit jury and/or candidate panels (jury defaults to hosted, candidates to each run's own preset)
node plugins/ok-council/scripts/council.mjs benchmark-chairman --candidates hosted --preset frontier

# Mirror timestamped progress events to a file while the run is in flight
node plugins/ok-council/scripts/council.mjs run --preset balanced --query "..." --progress-file /tmp/ok-council-progress.log
```

**Progress:** `run` narrates each phase and model call on stderr; `--progress-file <path>` mirrors the same events to a file, one `<ISO timestamp> <message>` line per event, and the `ok-council` skill relays new lines while the run is in flight (`BashOutput` in Claude Code; `tail` in OpenCode and Codex).

## Configuration (`~/.ok-plugins/ok-council/config.json`)

On first run the plugin writes a commented template to `~/.ok-plugins/ok-council/config.json` (resolved from `${OK_COUNCIL_HOME:-${OK_PLUGINS_HOME:-~/.ok-plugins}/ok-council}`). Earlier versions stored data at `~/.ok-council`; that directory is not read or migrated — move it manually to keep your settings. The only setting is `defaultPreset` — uncomment its line to pick your default; every active value is your deliberate choice, everything else follows the plugin's built-in defaults.

```jsonc
// ok-council configuration.
// The only setting is the default preset: hosted | balanced | frontier.
// Defaults live in the plugin code. Other keys are ignored with a warning.
// Regenerate with: node scripts/council.mjs config reset
{
  // "defaultPreset": "balanced",
  "$generatedBy": "ok-council@2.5.0"
}
```

To change the default preset, uncomment the single `"defaultPreset"` line and set it to `hosted`, `balanced`, or `frontier`:

```jsonc
{
  "defaultPreset": "frontier",
  "$generatedBy": "ok-council@2.5.0"
}
```

- **JSONC tolerance:** `//` line comments are stripped before parsing (string-aware, so `//` inside values like URLs survives). The template as shipped, the uncommented file, and pre-existing plain-JSON files all parse.
- **`$generatedBy` stamp:** marks the plugin version that wrote the file. It is silently ignored by the loader, but when its version differs from the running plugin's, a one-line stderr note points at `config reset`.
- **Override visibility:** when `config.json` sets `defaultPreset`, `council.mjs presets` prints an extra line: `- **Overridden by config.json:** defaultPreset`.

### Removed keys (`v2.1.0` breaking change)

The config schema was reduced to the single `defaultPreset` key. Keys honored by `2.0.0` no longer take effect: each one emits a one-line stderr warning with its replacement hint and is then ignored, and the built-in defaults apply.

| Removed key | Use instead |
|---|---|
| `presets` | `--preset <name>` per run; model-lineup changes belong in a plugin PR |
| `timeoutMs` | `--timeout-ms` flag |
| `baseUrl` | `ENMAAS_BASE_URL` environment variable |

Any other unknown key warns and is ignored the same way — the loader never throws on unknown keys. Strict validation remains only for an unknown `defaultPreset` value and malformed JSON.

### `config reset`

```bash
# Back up the existing config.json to config.json.bak-<YYYYMMDD> (UTC date;
# -2, -3, ... suffixes on same-day collisions), then write the fresh
# template. Runs offline; never deletes the backup.
node plugins/ok-council/scripts/council.mjs config reset
node plugins/ok-council/scripts/council.mjs config reset --data-root /custom/dir
```

There is no automatic migration between plugin versions — reset, then diff against the `.bak` file by hand.

## Data & Persistence

All logs and artifacts live under `${OK_COUNCIL_HOME:-${OK_PLUGINS_HOME:-~/.ok-plugins}/ok-council}/logs/`:

- `councils.jsonl` — one single-line JSON record per council session (`run_id`, `preset`, `chairman`, `models`, `peer_scores`, `strongest_picks`, `chairman_source_models`, latency, token counts).
- `chairman-benchmarks.jsonl` — one single-line JSON record per blind Chairman benchmark run.
- `responses/<run_id>/opinions.json`, `reviews.json`, `verdict.md` — full per-phase transcripts used for auditing and Chairman benchmarking.

## Plugin Layout

```text
plugins/ok-council/
├── .claude-plugin/plugin.json         # Claude Code manifest
├── .codex-plugin/plugin.json          # Codex CLI manifest
├── package.json                       # OpenCode v2 ESM package manifest (zero dependencies)
├── index.js                           # OpenCode v2 skill registration via ctx.skill.transform
├── skills/
│   ├── ok-council/SKILL.md            # Council execution skill
│   └── ok-council-stats/SKILL.md      # Stats & Chairman benchmark skill
├── scripts/
│   └── council.mjs                    # CLI: run | stats | benchmark-chairman | presets
├── lib/
│   ├── config.mjs                     # Built-in presets & config.json validation
│   ├── enmaas.mjs                     # Streaming EnMaaS HTTP client (3 protocols)
│   ├── prompts.mjs                    # Opinion, blind review, and Chairman prompts + parsers
│   ├── council.mjs                    # 3-phase orchestrator & Chairman fallback/rotation
│   ├── storage.mjs                    # Deterministic JSONL & transcript storage
│   └── stats.mjs                      # Z-normalized stats & blind Chairman benchmark
└── tests/
    ├── config.test.mjs
    ├── enmaas.test.mjs
    ├── council.test.mjs
    ├── stats.test.mjs
    └── opencode-plugin.test.mjs
```

## Testing

```bash
npm --prefix plugins/ok-council test
```

## Credits

Inspired by [Andrej Karpathy's LLM Council](https://github.com/karpathy/llm-council).

## License

See [LICENSE](../../LICENSE) in the repository root.
