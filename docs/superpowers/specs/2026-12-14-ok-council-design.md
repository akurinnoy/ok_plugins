# Cross-Model `ok-council` Plugin Design (Claude Code, Codex CLI, OpenCode v2)

## 1. Intent & Why

Replace the Claude-Code-only `plugins/ok-council` implementation (and retire the ad-hoc local `~/.claude/skills/llm-council` skill) with a portable **`ok-council`** plugin inside `ok-plugins` that:

- Installs natively and behaves identically across **Claude Code**, **Codex CLI**, and **OpenCode v2**.
- Queries genuinely diverse LLMs (Anthropic, OpenAI, Google Gemini, and RITS open-weights models) directly over the **EnMaaS HTTP API** — eliminating external CLI wrappers (`gemini`, Cursor `agent`) and Claude Code's proprietary `Workflow` tool.
- Ships three opinionated presets (`hosted`, `balanced`, `frontier`) matched to cost/stakes, and provides rotating + empirically benchmarked Chairman selection.

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- Native installation from `ok-plugins` in Claude Code, Codex CLI, and OpenCode v2.
- All plugin and skill identifiers follow the repository's mandatory **`ok-` prefix**:
  - Plugin ID / folder: `ok-council` (`plugins/ok-council`)
  - Skills: `ok-council` and `ok-council-stats`
  - Data root: `${OK_COUNCIL_HOME:-$HOME/.ok-council}`
- Three built-in presets out of the box: `hosted` (3 models), `balanced` (4 models, default), `frontier` (4 models).
- End-to-end council pipeline: parallel First Opinions → blind Peer Review (for `>= 3` healthy responses) → rotating Chairman Synthesis → deterministic JSONL logging.
- Resilient handling of slow reasoning models (such as `GLM-5.3` and `Muse-Spark-Open`): `600s` (10-minute) default per-request timeout + SSE streaming (`stream: true`) to prevent gateway idle-read disconnects.
- `ok-council-stats` skill + CLI subcommands for model quality metrics and blind Chairman benchmarking on historical runs.
- Clean removal of legacy Claude-only `workflows/`, `commands/`, and `~/.claude/skills/llm-council`.

### Non-Goals
- Pi harness support (deferred).
- Backward compatibility with legacy `~/.claude/ok-council` logs.
- Giving council models live tool/file access during opinion generation (the host agent gathers concise workspace context prior to invoking the runner).
- Generating HTML report files inside user project directories.

### Anti-Goals
- **Zero third-party npm dependencies at runtime** — Claude Code and Codex marketplace caches do not run `npm install`.
- **Never write under `~/.claude/`** — subprocess writes into `~/.claude` are blocked by Claude Code's sandbox.
- **No per-harness logic duplication or manual file copying/symlinking** during installation.

## 3. Constraints

- **Runtime:** Node.js >= 20 using built-in modules only (`fetch`, `node:fs`, `node:path`, `node:crypto`, `node:test`).
- **Authentication & Gateway:** Reads `ENMAAS_API_KEY` from the environment; base URL defaults to `${ENMAAS_BASE_URL:-https://api.enmaas.devshift.net}`.
- **Three EnMaaS Wire Protocols (all using `stream: true` with JSON fallback):**
  1. `anthropic-messages` (`POST /v1/messages`, headers `x-api-key` + `anthropic-version: 2023-06-01`, `thinking: { type: "adaptive" }`) — used for `claude-sonnet-5-5`, `claude-opus-5-5`.
  2. `openai-responses` (`POST /v1/responses`, `Authorization: Bearer`, `reasoning: { effort }`) — used for `gpt-6-luna`, `gpt-6.2-astra`.
  3. `openai-chat` (`POST /v1/chat/completions`, `Authorization: Bearer`, `user` + `system` roles only — never `developer`, which RITS open-weights models reject) — used for `gemini-4-neon`, `gemini-4-carbon`, `rits/thinkingmachines/Inkling-2-Small`, `rits/meta-models/Muse-Spark-Open-816B-A42B-NVFP4`, `rits/zai-org/glm-5-3`.
- **Timeouts & Long-Running Execution:**
  - Default per-request HTTP deadline: **`600_000` ms (10 minutes)** via `AbortSignal.timeout`, configurable globally (`timeoutMs`) or per model entry in `config.json`, and via `--timeout-ms`.
  - SSE streaming (`stream: true`) keeps bytes flowing during extended reasoning phases (especially `GLM-5.3`) so EnMaaS/load-balancer proxies do not drop idle connections.
  - Because three sequential phases with slow models can exceed foreground tool timeouts (2 min default, 10 min cap in Claude Code `Bash`), `skills/ok-council/SKILL.md` instructs the host agent to run `council.mjs run` in background mode (or with a `1200s` wrapper timeout where supported) and wait for completion without polling.
- **Executable Bits:** Marketplace caches may strip `+x` permissions; skills always invoke `node "<plugin-root>/scripts/council.mjs" ...` explicitly.

## 4. Approaches Considered

1. **Approach A (Selected): Zero-dependency Node CLI (`scripts/council.mjs`) + `skills/` + thin manifests for all 3 harnesses.**
   A single ESM CLI handles EnMaaS requests, anonymization, peer-review scoring, Chairman synthesis, JSONL persistence, and stats/benchmarking. The host agent gathers relevant project context, writes the framed prompt to a temp file (or stdin), and runs `node "<plugin-root>/scripts/council.mjs"`. Zero background daemons, identical behavior everywhere, trivial unit testing with mocked `fetch`.
2. **Approach B: Local stdio MCP server.**
   Exposes typed MCP tools instead of `Bash`, at the cost of a persistent background process per session and inconsistent MCP env-var forwarding (`ENMAAS_API_KEY`) and plugin MCP registration across Claude Code, Codex CLI, and OpenCode v2.
3. **Approach C: Hybrid (CLI for Claude/Codex + native OpenCode server tool).**
   Splits invocation instructions and doubles integration surface for minimal UX gain in a single harness.

## 5. Architecture & Behavior

### 5.1 Repository Layout

```text
.claude-plugin/marketplace.json            # updated description for ok-council
plugins/ok-council/
├── .claude-plugin/plugin.json             # Claude Code manifest (name: "ok-council")
├── .codex-plugin/plugin.json              # Codex CLI manifest ("skills": "./skills/", "hooks": {})
├── package.json                           # OpenCode v2 package manifest ("name": "ok-council", "type": "module", "main": "index.js")
├── index.js                               # OpenCode v2 setup(): registers skills/* via ctx.skill.transform
├── skills/
│   ├── ok-council/SKILL.md                # Council trigger, context framing, preset flags, CLI invocation
│   └── ok-council-stats/SKILL.md          # Stats & Chairman benchmark skill
├── scripts/
│   └── council.mjs                        # CLI entrypoint: run | stats | benchmark-chairman | presets
├── lib/
│   ├── config.mjs                         # Built-in presets, config.json loading/merging, validation
│   ├── enmaas.mjs                         # Streaming + JSON HTTP adapters for the 3 EnMaaS protocols
│   ├── prompts.mjs                        # Opinion, blind review (with JSON score block), chairman & judge prompts
│   ├── council.mjs                        # Phase 1–3 orchestration, seeded anonymization, score parsing, rotation
│   ├── storage.mjs                        # Atomic/deterministic JSONL + raw transcript persistence under ~/.ok-council
│   └── stats.mjs                          # Normalized peer stats + blind Phase-3 Chairman benchmark
├── tests/
│   ├── config.test.mjs
│   ├── enmaas.test.mjs
│   ├── council.test.mjs
│   ├── stats.test.mjs
│   └── opencode-plugin.test.mjs
└── README.md                              # Multi-harness install, presets, config, stats & Chairman benchmark docs
```

### 5.2 Installation Across Harnesses

- **Claude Code:**
  `/plugin marketplace add https://github.com/akurinnoy/ok_plugins` → `/plugin install ok-council@ok-plugins`
- **Codex CLI:**
  Reads `.claude-plugin/marketplace.json` + `plugins/ok-council/.codex-plugin/plugin.json` from the `ok-plugins` marketplace (`/plugins` → `ok-council`).
- **OpenCode v2:**
  `opencode plugin add 'github:akurinnoy/ok_plugins#main::path:plugins/ok-council'` (or `"plugins": ["/abs/path/to/plugins/ok-council"]` in `opencode.jsonc` for local development).

### 5.3 Built-In Presets & Config (`${OK_COUNCIL_HOME:-~/.ok-council}/config.json`)

Default preset when unspecified: **`balanced`**.

| Preset | Member Models (EnMaaS Wire IDs) | Protocol | Effort |
|---|---|---|---|
| **`hosted`** | `rits/thinkingmachines/Inkling-2-Small` | `openai-chat` | `xhigh` |
| | `rits/meta-models/Muse-Spark-Open-816B-A42B-NVFP4` | `openai-chat` | — |
| | `rits/zai-org/glm-5-3` | `openai-chat` | — |
| **`balanced`** *(default)* | `claude-sonnet-5-5` | `anthropic-messages` | `high` |
| | `gpt-6-luna` | `openai-responses` | `xhigh` |
| | `gemini-4-neon` | `openai-chat` | — |
| | `rits/thinkingmachines/Inkling-2-Small` | `openai-chat` | `xhigh` |
| **`frontier`** | `claude-opus-5.5` | `anthropic-messages` | `medium` |
| | `gpt-6.2-astra` | `openai-responses` | `high` |
| | `gemini-4-carbon` | `openai-chat` | — |
| | `rits/meta-models/Muse-Spark-Open-816B-A42B-NVFP4` | `openai-chat` | — |

Optional `${OK_COUNCIL_HOME:-~/.ok-council}/config.json` overrides `defaultPreset`, `timeoutMs` (default `600000`), `baseUrl`, or per-preset `models` and `chairman` (`"rotate"` by default, or a pinned model `name`/`id`).

### 5.4 Council Session Pipeline (`council.mjs run`)

1. **Context Framing (Host Agent via `skills/ok-council/SKILL.md`):**
   - Quickly reads 1–3 relevant workspace files when the question is repo-specific.
   - Writes a neutral, self-contained framed question to a temp file and invokes `timeout 1200 node "<plugin-root>/scripts/council.mjs" run --preset <preset> --query-file <path>` (using background execution so harness foreground limits never truncate slow models).
2. **Phase 1 — First Opinions (Parallel):**
   - Dispatches all models in the selected preset concurrently. Records `latency_ms`, `tokens_in`, `tokens_out`, and failure reason if any model errors or times out.
   - Requires at least 2 healthy responses to proceed; otherwise exits non-zero with a clear diagnostic table.
3. **Phase 2 — Anonymous Peer Review (Parallel, runs whenever `>= 3` healthy responses exist):**
   - Deterministically shuffles healthy responses into `Response A`, `Response B`, ... (seeded by `run_id`).
   - Every healthy model reviews the anonymized set: prose critique (strongest response, biggest blind spot, what all responses missed) followed by a fenced `json` score block (`{"scores":{"A":{"accuracy":8,"insight":7},...},"strongest":"B"}`).
   - Self-scores (a reviewer scoring its own letter) are excluded when aggregating peer scores.
4. **Phase 3 — Chairman Synthesis (Rotating by default):**
   - When `chairman: "rotate"`, selects `healthyModels[priorRunsForPreset % healthyModels.length]`. If a pinned Chairman model failed in Phase 1, falls back to rotation among healthy models and notes the fallback.
   - Produces structured Markdown: `## Where the Council Agrees`, `## Where the Council Clashes`, `## Blind Spots Caught`, `## Recommendation`, `## First Next Step`, `## Sources`.
5. **Persistence & Output:**
   - Writes `logs/responses/<run_id>/{opinions.json,reviews.json,verdict.md}` and appends one single-line JSON record to `logs/councils.jsonl` (with `preset`, `chairman`, `models`, `peer_scores`, `strongest_picks`, `chairman_source_models`, `latency_ms`, `tokens`).
   - Prints the formatted Markdown verdict header + body to `stdout`.

### 5.5 Stats & Blind Chairman Benchmark (`ok-council-stats`)

- `council.mjs stats [--preset <name>]`:
  Computes per-model z-normalized and raw peer `accuracy` / `insight`, strongest-pick share, failure rate, average latency/tokens, and Chairman usage/win stats from `logs/councils.jsonl`.
- `council.mjs benchmark-chairman [--run <run_id> | --last <N>] [--preset <name>]`:
  Loads saved Phase 1 opinions and Phase 2 reviews from historical run(s), runs **Phase 3 synthesis in parallel across all models in that preset**, anonymizes the resulting candidate verdicts (`Verdict A..N`), has the preset panel score each candidate blindly on synthesis fidelity, conflict clarity, and actionability (excluding self-votes), persists results to `logs/chairman-benchmarks.jsonl`, and prints a ranked leaderboard showing which model performs best as Chairman.

## 6. Builder Calls (Default Decisions)

1. **Graceful degradation:** A single model timeout or HTTP 5xx does not abort the council as long as `>= 2` models succeed; failed models are reported in the verdict header and recorded with `failed: true` in `councils.jsonl`.
2. **Zero-extra-token logging:** Scores and `strongest` picks are parsed directly from each reviewer's trailing JSON block (with tolerant regex/JSON extraction so prose around the fence never breaks logging), eliminating the legacy separate "analyst/distiller" LLM call.
3. **Skill path resolution:** Both skills locate `scripts/council.mjs` relative to their own `SKILL.md` (`../../scripts/council.mjs`), which works identically across Claude Code plugin caches, Codex marketplace caches, and OpenCode v2 `ctx.skill.transform`.

## 7. Left to the Implementer

- Exact internal helper signatures inside `lib/*.mjs` and mock fixtures in `tests/*.test.mjs`.
- Exact prompt wording details and Markdown table alignment in `stats` / `benchmark-chairman` CLI output.
