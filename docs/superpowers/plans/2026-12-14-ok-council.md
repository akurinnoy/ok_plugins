# `ok-council` Multi-Harness Plugin Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the zero-dependency cross-model `ok-council` plugin (`ok-council` and `ok-council-stats` skills + EnMaaS HTTP CLI) installable across Claude Code, Codex CLI, and OpenCode v2.

**Architecture:** Pure Node.js (>= 20) ESM modules under `plugins/ok-council/lib/` handle preset configuration, streaming HTTP calls across EnMaaS's three wire protocols (`anthropic-messages`, `openai-responses`, `openai-chat`), 3-phase council orchestration with rotating Chairman, deterministic JSONL storage under `${OK_COUNCIL_HOME:-~/.ok-council}`, and blind Phase-3 Chairman benchmarking. Thin plugin manifests (`.claude-plugin/`, `.codex-plugin/`, `package.json` + `index.js`) expose the same `skills/` directory to all three harnesses without runtime npm dependencies.

**Tech Stack:** Node.js >= 20 built-ins (`fetch`, `node:fs`, `node:path`, `node:os`, `node:crypto`, `node:test`, `node:assert/strict`), ESM (`"type": "module"`).

**Spec:** `docs/superpowers/specs/2026-12-14-ok-council-design.md`

## Global Constraints

- Mandatory `ok-` prefix on plugin and skill IDs: plugin `ok-council`, skills `ok-council` and `ok-council-stats`, data root `${OK_COUNCIL_HOME:-$HOME/.ok-council}`.
- Zero runtime `dependencies` or `devDependencies` in `plugins/ok-council/package.json` (marketplace installs do not run `npm install`).
- Never read or write under `~/.claude/`.
- Default per-request HTTP timeout: `600_000` ms (10 minutes) + `stream: true` SSE streaming across all three EnMaaS protocols to survive slow reasoning models (`GLM-5.3`, `Muse-Spark-Open`).
- `openai-chat` requests must use only `system` and `user` roles (never `developer`).
- `anthropic-messages` requests must set `thinking: { type: "adaptive" }`.
- Skills always invoke `node "<plugin-root>/scripts/council.mjs"` explicitly (never rely on `+x` file mode).
- Every `git commit` command MUST include `-s` (`--signoff`).

## Review Focus

1. **EnMaaS HTTP 400 on optional effort fields:** If an `openai-chat` model rejects `reasoning_effort` with HTTP 400, `callModel` retries once without `reasoning_effort` before reporting failure.
2. **Arbitrary SSE chunk boundaries & JSON fallback:** `callModel` reassembles `data:` lines split mid-UTF8/mid-line across stream chunks, ignores `:` keepalive comments, and falls back cleanly when the gateway replies with `Content-Type: application/json` instead of `text/event-stream`.
3. **Noisy reviewer output & self-score bias:** `parseReviewScores` extracts the last valid JSON object containing `"scores"` even when surrounded by prose or markdown fences, clamps scores to `1..10`, drops the reviewer's own anonymized letter, and preserves prose critique when JSON is absent.
4. **Chairman failure in Phase 1 or Phase 3:** If the scheduled/pinned Chairman failed in Phase 1, `runCouncil` picks the next healthy model; if the chosen Chairman errors during Phase 3 synthesis itself, `runCouncil` retries Phase 3 once with the next healthy model so Phase 1–2 work is not lost.
5. **Multiline/Unicode JSONL integrity & corrupt-line resilience:** `saveCouncilRun` writes single-line JSON for queries containing newlines, quotes, and Ukrainian text; `loadRuns` skips blank or corrupt lines without crashing `stats` or rotation counting.

---

### Task 1: Package Scaffold, Legacy Cleanup & Preset Configuration

**Files:**
- Delete: `plugins/ok-council/workflows/llm-council-crossmodel.js`
- Delete: `plugins/ok-council/commands/stats.md`
- Delete: `plugins/ok-council/skills/llm-council-crossmodel/SKILL.md`
- Delete: `plugins/ok-council/tests/config.test.js`
- Create: `plugins/ok-council/package.json`
- Create: `plugins/ok-council/lib/config.mjs`
- Test: `plugins/ok-council/tests/config.test.mjs`

**Interfaces:**
- Produces from `plugins/ok-council/lib/config.mjs`:
  - `DEFAULT_BASE_URL` (`"https://api.enmaas.devshift.net"`)
  - `DEFAULT_TIMEOUT_MS` (`600_000`)
  - `BUILTIN_PRESETS` (`{ hosted, balanced, frontier }`)
  - `resolveDataRoot(env?: Record<string, string | undefined>): string`
  - `loadConfig(opts?: { dataRoot?: string, configPath?: string, env?: Record<string, string | undefined> }): CouncilConfig`
    where `CouncilConfig = { dataRoot: string, baseUrl: string, timeoutMs: number, defaultPreset: string, presets: Record<string, PresetConfig> }`,
    `PresetConfig = { name: string, chairman: string, models: ModelSpec[] }`,
    `ModelSpec = { name: string, modelId: string, provider: string, protocol: "anthropic-messages" | "openai-responses" | "openai-chat", effort?: string, timeoutMs?: number }`
  - `resolvePreset(config: CouncilConfig, presetName?: string): PresetConfig`

- [x] **Step 1: Remove legacy Claude-only files and create zero-dep `plugins/ok-council/package.json`**

Delete the four legacy files above (`git rm`) and write `plugins/ok-council/package.json` with `"name": "ok-council"`, `"version": "2.0.0"`, `"type": "module"`, `"main": "index.js"`, `"scripts": { "test": "node --test tests/*.test.mjs" }`, and no dependencies.

- [x] **Step 2: Write failing config unit tests in `plugins/ok-council/tests/config.test.mjs`**

```js
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_BASE_URL,
  DEFAULT_TIMEOUT_MS,
  BUILTIN_PRESETS,
  resolveDataRoot,
  loadConfig,
  resolvePreset,
} from "../lib/config.mjs";

test("defaults: 600s timeout, ~/.ok-council root, balanced default, exact wire IDs", () => {
  assert.equal(DEFAULT_BASE_URL, "https://api.enmaas.devshift.net");
  assert.equal(DEFAULT_TIMEOUT_MS, 600_000);
  assert.match(resolveDataRoot({}), /\.ok-council$/);
  assert.equal(resolveDataRoot({ OK_COUNCIL_HOME: "/tmp/custom" }), "/tmp/custom");

  const cfg = loadConfig({ dataRoot: "/tmp/nonexistent-ok-council" });
  assert.equal(cfg.defaultPreset, "balanced");
  assert.deepEqual(
    BUILTIN_PRESETS.hosted.models.map((m) => m.modelId),
    [
      "rits/thinkingmachines/Inkling-2-Small",
      "rits/meta-models/Muse-Spark-Open-816B-A42B-NVFP4",
      "rits/zai-org/glm-5-3",
    ]
  );
  assert.deepEqual(
    BUILTIN_PRESETS.balanced.models.map((m) => m.modelId),
    [
      "claude-sonnet-5-5",
      "gpt-6-luna",
      "gemini-4-neon",
      "rits/thinkingmachines/Inkling-2-Small",
    ]
  );
  assert.deepEqual(
    BUILTIN_PRESETS.frontier.models.map((m) => m.modelId),
    [
      "claude-opus-5-5",
      "gpt-6.2-astra",
      "gemini-4-carbon",
      "rits/meta-models/Muse-Spark-Open-816B-A42B-NVFP4",
    ]
  );
});

test("loadConfig merges user config.json overrides and validates >=2 models", () => {
  const dir = mkdtempSync(join(tmpdir(), "ok-council-cfg-"));
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({
      defaultPreset: "frontier",
      timeoutMs: 720_000,
      presets: {
        frontier: { chairman: "claude-opus-5-5" },
      },
    })
  );
  const cfg = loadConfig({ dataRoot: dir });
  assert.equal(cfg.defaultPreset, "frontier");
  assert.equal(cfg.timeoutMs, 720_000);
  assert.equal(resolvePreset(cfg).chairman, "claude-opus-5-5");
  assert.equal(resolvePreset(cfg, "frontier").models.length, 4);
  assert.throws(() => resolvePreset(cfg, "missing"), /Unknown preset/);

  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({ presets: { broken: { models: [{ name: "one", modelId: "x", provider: "p", protocol: "openai-chat" }] } } })
  );
  assert.throws(() => loadConfig({ dataRoot: dir }), /at least 2 models/i);
});
```

- [x] **Step 3: Run test to verify it fails**

Run: `timeout 30 node --test plugins/ok-council/tests/config.test.mjs`
Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `../lib/config.mjs`.

- [x] **Step 4: Implement `plugins/ok-council/lib/config.mjs`**

Define `BUILTIN_PRESETS` with exact spec protocols and efforts (`hosted`: `Inkling-2-Small` `xhigh`, `Muse-Spark-Open`, `glm-5-3` all `openai-chat`; `balanced`: `claude-sonnet-5-5` `anthropic-messages` `high`, `gpt-6-luna` `openai-responses` `xhigh`, `gemini-4-neon` `openai-chat`, `Inkling-2-Small` `openai-chat` `xhigh`; `frontier`: `claude-opus-5-5` `anthropic-messages` `medium`, `gpt-6.2-astra` `openai-responses` `high`, `gemini-4-carbon` `openai-chat`, `Muse-Spark-Open` `openai-chat`), `chairman: "rotate"`, `ENMAAS_BASE_URL` env override support, deep-cloned preset merge so user overrides of `chairman` alone keep built-in `models`, and validation of `models.length >= 2` and valid `protocol`.

- [x] **Step 5: Run test to verify it passes**

Run: `timeout 30 node --test plugins/ok-council/tests/config.test.mjs`
Expected: PASS (2 tests passing).

- [x] **Step 6: Commit**

```bash
git add plugins/ok-council
git commit -s -m "feat(ok-council): scaffold ESM package and preset config loader"
```

---

### Task 2: EnMaaS Multi-Protocol Streaming HTTP Client

**Files:**
- Create: `plugins/ok-council/lib/enmaas.mjs`
- Test: `plugins/ok-council/tests/enmaas.test.mjs`

**Interfaces:**
- Consumes: `ModelSpec` shape from `lib/config.mjs`
- Produces from `plugins/ok-council/lib/enmaas.mjs`:
  - `callModel(modelSpec: ModelSpec, prompt: string, opts: { apiKey: string, baseUrl: string, timeoutMs?: number, systemPrompt?: string, fetchImpl?: typeof fetch }): Promise<ModelCallResult>`
    where `ModelCallResult = { ok: boolean, text: string, tokensIn: number | null, tokensOut: number | null, latencyMs: number, error: string | null }`

- [x] **Step 1: Write failing EnMaaS client tests in `plugins/ok-council/tests/enmaas.test.mjs`**

Cover all three wire protocols + Review Focus #1 and #2:
- `anthropic-messages`: verifies `POST /v1/messages`, `x-api-key`, `anthropic-version: "2023-06-01"`, `thinking: { type: "adaptive" }`, `stream: true`, and reassembles split SSE chunks (`content_block_delta` with `delta.type === "text_delta"`, ignoring `thinking_delta`, reading `message_start`/`message_delta` usage).
- `openai-responses`: verifies `POST /v1/responses`, `Authorization: Bearer`, `reasoning: { effort: "xhigh" }`, `stream: true`, and parses `response.output_text.delta` + `response.completed` usage (plus non-stream JSON fallback).
- `openai-chat`: verifies `POST /v1/chat/completions`, `stream: true`, no `developer` role (`system` + `user` only), split UTF-8/line SSE chunks with `: keepalive` comments and `data: [DONE]`, and JSON fallback when `content-type: application/json`.
- **Review Focus #1:** when `openai-chat` with `effort: "xhigh"` gets HTTP 400 mentioning `reasoning_effort`, retries once without `reasoning_effort` and succeeds.
- Timeout / HTTP 500 returns `{ ok: false, text: "", error: ... }` without throwing.

- [x] **Step 2: Run test to verify it fails**

Run: `timeout 30 node --test plugins/ok-council/tests/enmaas.test.mjs`
Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `../lib/enmaas.mjs`.

- [x] **Step 3: Implement `plugins/ok-council/lib/enmaas.mjs`**

Use `AbortSignal.timeout(modelSpec.timeoutMs ?? opts.timeoutMs ?? 600_000)`. Normalize `baseUrl` by stripping trailing `/v1` or `/` before appending `/v1/messages`, `/v1/responses`, or `/v1/chat/completions` so both `https://api.enmaas.devshift.net` and `https://api.enmaas.devshift.net/v1` work identically. Implement a streaming line reader (`TextDecoder` with `{ stream: true }`, buffering partial lines across `reader.read()` chunks) with protocol-specific event extractors and automatic `application/json` fallback. Catch all fetch/abort/HTTP errors into `{ ok: false, text: "", tokensIn: null, tokensOut: null, latencyMs, error }`.

- [x] **Step 4: Run test to verify it passes**

Run: `timeout 30 node --test plugins/ok-council/tests/enmaas.test.mjs`
Expected: PASS.

- [x] **Step 5: Commit**

```bash
git add plugins/ok-council/lib/enmaas.mjs plugins/ok-council/tests/enmaas.test.mjs
git commit -s -m "feat(ok-council): add streaming EnMaaS client for anthropic, responses, and chat APIs"
```

---

### Task 3: Council Prompts, Persistence & 3-Phase Orchestrator

**Files:**
- Create: `plugins/ok-council/lib/prompts.mjs`
- Create: `plugins/ok-council/lib/storage.mjs`
- Create: `plugins/ok-council/lib/council.mjs`
- Test: `plugins/ok-council/tests/council.test.mjs`

**Interfaces:**
- Consumes: `PresetConfig`, `ModelSpec` from `lib/config.mjs`; `callModel` from `lib/enmaas.mjs`
- Produces from `lib/prompts.mjs`:
  - `buildOpinionPrompt(query: string, modelCount: number): string`
  - `buildReviewPrompt(query: string, anonEntries: Array<{ letter: string, text: string }>): string`
  - `buildChairmanPrompt(query: string, opinions: Array<{ name: string, text: string }>, reviews: Array<{ reviewer: string, text: string }>, anonMap: Record<string, string>): string`
  - `parseReviewScores(reviewText: string, validLetters: string[], ownLetter?: string): { scores: Record<string, { accuracy: number, insight: number }>, strongest: string | null }`
  - `extractSources(verdictText: string, modelNames: string[]): string[]`
- Produces from `lib/storage.mjs`:
  - `loadRuns(dataRoot: string, filter?: { preset?: string }): CouncilRunRecord[]`
  - `countPresetRuns(dataRoot: string, presetName: string): number`
  - `saveCouncilRun(dataRoot: string, record: CouncilRunRecord, artifacts: { opinions: Record<string, string>, reviews: Record<string, string>, verdict: string }): void`
  - `loadRunArtifacts(dataRoot: string, runId: string): { opinions: Record<string, string>, reviews: Record<string, string>, verdict: string }`
- Produces from `lib/council.mjs`:
  - `runCouncil(opts: { query: string, preset: PresetConfig, dataRoot: string, apiKey: string, baseUrl: string, timeoutMs?: number, chairmanOverride?: string, skipReview?: boolean, callModelFn?: typeof callModel, onProgress?: (msg: string) => void }): Promise<{ runId: string, record: CouncilRunRecord, markdown: string }>`

- [x] **Step 1: Write failing pipeline & storage tests in `plugins/ok-council/tests/council.test.mjs`**

Assert:
- Full 3-model (`hosted`) and 4-model (`balanced`) runs execute Phase 1 in parallel, run Phase 2 blind review (even for 3 models!), exclude self-scores in `peer_scores`, rotate Chairman across consecutive runs via `countPresetRuns`, write `logs/councils.jsonl` + `logs/responses/<runId>/{opinions.json,reviews.json,verdict.md}`, and render Markdown containing preset, Chairman name, `run_id`, and verdict sections.
- **Review Focus #3:** `parseReviewScores` extracts trailing ` ```json ... ``` ` or bare JSON amidst prose, clamps `0`/`14` into `1..10`, drops `ownLetter`, and returns `{ scores: {}, strongest: null }` without throwing when JSON is missing.
- **Review Focus #4:** when the scheduled/pinned Chairman fails in Phase 1, the next healthy model synthesizes; when the selected Chairman fails in Phase 3, `runCouncil` retries Phase 3 with the next healthy model and records the fallback; when `< 2` models survive Phase 1, `runCouncil` throws an actionable error listing per-model failures.
- **Review Focus #5:** multiline Ukrainian queries with quotes/backticks round-trip cleanly through `saveCouncilRun` / `loadRuns` as one JSONL line per run, and an injected corrupt line in `councils.jsonl` is skipped without crashing `loadRuns`.

- [x] **Step 2: Run test to verify it fails**

Run: `timeout 30 node --test plugins/ok-council/tests/council.test.mjs`
Expected: FAIL with `ERR_MODULE_NOT_FOUND`.

- [x] **Step 3: Implement `lib/prompts.mjs`, `lib/storage.mjs`, and `lib/council.mjs`**

- `prompts.mjs`: review prompt asks for concise critique (strongest, blind spot, missed by all) ending with a fenced `json` block `{"scores":{"A":{"accuracy":8,"insight":7}},"strongest":"A"}`; chairman prompt requests exact sections `## Where the Council Agrees`, `## Where the Council Clashes`, `## Blind Spots Caught`, `## Recommendation`, `## First Next Step`, `## Sources`.
- `storage.mjs`: `runId` format `council-${Date.now()}-${randomBytes(3).toString("hex")}`; `mkdirSync(..., { recursive: true })`; `appendFileSync(jsonlPath, JSON.stringify(record) + "\n", "utf8")`.
- `council.mjs`: seeded Fisher-Yates shuffle on healthy Phase-1 responders (`>= 3` triggers Phase 2; `=== 2` skips Phase 2); maps anonymized letter scores back to `model.name` while skipping `reviewer === target`; selects Chairman by `chairmanOverride ?? preset.chairman` (`"rotate"` uses `countPresetRuns(dataRoot, preset.name) % healthy.length`), with Phase-3 fallback loop across remaining healthy models if synthesis fails.

- [x] **Step 4: Run test to verify it passes**

Run: `timeout 30 node --test plugins/ok-council/tests/council.test.mjs`
Expected: PASS.

- [x] **Step 5: Commit**

```bash
git add plugins/ok-council/lib/prompts.mjs plugins/ok-council/lib/storage.mjs plugins/ok-council/lib/council.mjs plugins/ok-council/tests/council.test.mjs
git commit -s -m "feat(ok-council): implement 3-phase council orchestrator and JSONL storage"
```

---

### Task 4: Stats, Blind Chairman Benchmark & `council.mjs` CLI

**Files:**
- Create: `plugins/ok-council/lib/stats.mjs`
- Create: `plugins/ok-council/scripts/council.mjs`
- Test: `plugins/ok-council/tests/stats.test.mjs`

**Interfaces:**
- Consumes: `loadConfig`, `resolvePreset`, `resolveDataRoot` from `lib/config.mjs`; `callModel` from `lib/enmaas.mjs`; `buildChairmanPrompt`, `extractSources` from `lib/prompts.mjs`; `loadRuns`, `loadRunArtifacts` from `lib/storage.mjs`; `runCouncil` from `lib/council.mjs`
- Produces from `lib/stats.mjs`:
  - `computeStats(runs: CouncilRunRecord[]): StatsSummary`
  - `formatStatsMarkdown(summary: StatsSummary, filterPreset?: string): string`
  - `benchmarkChairman(opts: { dataRoot: string, config: CouncilConfig, runId?: string, last?: number, presetName?: string, apiKey: string, baseUrl: string, timeoutMs?: number, callModelFn?: typeof callModel }): Promise<{ entries: ChairmanBenchmarkEntry[], markdown: string }>`
- Produces CLI `plugins/ok-council/scripts/council.mjs`:
  - Subcommands:
    - `run [--preset <name>] [--chairman <name|rotate>] [--query <text> | --query-file <path>] [--timeout-ms <ms>] [--no-review] [--data-root <dir>]` (also reads stdin if neither `--query` nor `--query-file` given)
    - `stats [--preset <name>] [--data-root <dir>]`
    - `benchmark-chairman [--run <run_id> | --last <N>] [--preset <name>] [--timeout-ms <ms>] [--data-root <dir>]`
    - `presets [--data-root <dir>]`

- [x] **Step 1: Write failing stats, benchmark & CLI tests in `plugins/ok-council/tests/stats.test.mjs`**

Assert:
- `computeStats` & `formatStatsMarkdown` compute per-model participation, failure rate, raw + z-normalized `accuracy` and `insight`, `strongest` win share, average latency, and Chairman run counts (and return a friendly empty-state message when `runs` is empty).
- `benchmarkChairman` loads saved Phase-1 `opinions.json` and Phase-2 `reviews.json` for target run(s), generates candidate Phase-3 verdicts in parallel from every model in that preset, anonymizes them as `Verdict A..N`, has all preset models score each verdict (`synthesis`, `conflict_clarity`, `actionability` 1–10 + `best`), excludes self-votes, persists to `logs/chairman-benchmarks.jsonl`, and ranks models in Markdown output.
- Spawning `node scripts/council.mjs presets` prints all three presets (`hosted`, `balanced`, `frontier`), and `node scripts/council.mjs run --query "test"` without `ENMAAS_API_KEY` exits with code 2 and a clear error message on `stderr`.

- [x] **Step 2: Run test to verify it fails**

Run: `timeout 30 node --test plugins/ok-council/tests/stats.test.mjs`
Expected: FAIL with `ERR_MODULE_NOT_FOUND`.

- [x] **Step 3: Implement `plugins/ok-council/lib/stats.mjs` and `plugins/ok-council/scripts/council.mjs`**

- `stats.mjs`: z-score normalization per reviewer across runs mapped onto `1..10` (falling back to raw mean when reviewer std-dev is 0); `benchmarkChairman` defaults to `--last 1` when `--run` is omitted, writes one JSONL line per benchmarked run to `logs/chairman-benchmarks.jsonl`, and aggregates multi-run `--last N` into a combined Chairman leaderboard recommending which model to pin in `config.json`.
- `scripts/council.mjs`: zero-dep argv parser, progress lines written to `stderr` (`[ok-council] Phase 1/3...`) so `stdout` stays pure Markdown for the host agent.

- [x] **Step 4: Run test to verify it passes**

Run: `timeout 30 node --test plugins/ok-council/tests/stats.test.mjs`
Expected: PASS.

- [x] **Step 5: Commit**

```bash
git add plugins/ok-council/lib/stats.mjs plugins/ok-council/scripts/council.mjs plugins/ok-council/tests/stats.test.mjs
git commit -s -m "feat(ok-council): add stats, blind chairman benchmark, and council CLI"
```

---

### Task 5: Multi-Harness Manifests, `ok-*` Skills & Documentation

**Files:**
- Modify: `.claude-plugin/marketplace.json`
- Modify: `README.md`
- Modify: `plugins/ok-council/.claude-plugin/plugin.json`
- Create: `plugins/ok-council/.codex-plugin/plugin.json`
- Create: `plugins/ok-council/index.js`
- Create: `plugins/ok-council/skills/ok-council/SKILL.md`
- Create: `plugins/ok-council/skills/ok-council-stats/SKILL.md`
- Modify: `plugins/ok-council/README.md`
- Test: `plugins/ok-council/tests/opencode-plugin.test.mjs`

**Interfaces:**
- Consumes: `plugins/ok-council/scripts/council.mjs` CLI contract from Task 4
- Produces:
  - OpenCode v2 plugin default export `{ id: "ok-council", setup(ctx) }` in `plugins/ok-council/index.js` registering `ok-council` and `ok-council-stats` via `ctx.skill.transform`
  - Claude Code manifest `plugins/ok-council/.claude-plugin/plugin.json` (`name: "ok-council"`, `version: "2.0.0"`)
  - Codex CLI manifest `plugins/ok-council/.codex-plugin/plugin.json` (`name: "ok-council"`, `"skills": "./skills/"`, `"hooks": {}`)
  - Harness-agnostic skills `skills/ok-council/SKILL.md` and `skills/ok-council-stats/SKILL.md`

- [x] **Step 1: Write failing manifest & OpenCode plugin tests in `plugins/ok-council/tests/opencode-plugin.test.mjs`**

Assert:
- `index.js` exports `default.id === "ok-council"` and `typeof default.setup === "function"`.
- Calling `await plugin.setup(mockCtx)` invokes `ctx.skill.transform` and registers exactly `{ id: "ok-council", ... }` and `{ id: "ok-council-stats", ... }` with stripped YAML frontmatter, non-empty `description`, and existing `path` ending in `SKILL.md`, and fails gracefully without throwing if a `draft.add` call throws or `ctx` lacks `skill.transform`.
- `.claude-plugin/plugin.json`, `.codex-plugin/plugin.json`, and `package.json` all share `"name": "ok-council"` and `"version": "2.0.0"`, and every skill directory under `plugins/ok-council/skills/` starts with `ok-`.

- [x] **Step 2: Run test to verify it fails**

Run: `timeout 30 node --test plugins/ok-council/tests/opencode-plugin.test.mjs`
Expected: FAIL (`index.js` not found).

- [x] **Step 3: Implement manifests, `index.js`, skills, and READMEs**

- `plugins/ok-council/index.js`: pure Node (`node:fs`, `node:path`, `node:url`), strips YAML frontmatter from each `skills/*/SKILL.md` and registers `{ id, name, description, path, content }` via `ctx.skill.transform` with per-skill `try/catch` (matching OpenCode v2 `Skill.Info` contract).
- `plugins/ok-council/skills/ok-council/SKILL.md`:
  - `name: ok-council`
  - Triggers on council phrases (`/ok-council`, "council this", "run the council", "порадься з радою", preset flags `--hosted`, `--balanced`, `--frontier`).
  - Instructs the host agent to: (1) locate `<plugin-root>` two directories above `SKILL.md`, (2) gather concise context from 1–3 relevant project files if repo-related, (3) write the neutral framed prompt to a temp file (`mktemp`), (4) invoke `timeout 1200 node "<plugin-root>/scripts/council.mjs" run --preset <preset> --query-file "<tmp>"` using the harness's background execution (`run_in_background: true` / `background: true`, or high timeout where foreground-only) so slow models like `GLM-5.3` are never truncated at 2m/10m tool caps, clean up `<tmp>`, and present the returned verdict directly.
- `plugins/ok-council/skills/ok-council-stats/SKILL.md`:
  - `name: ok-council-stats`
  - Covers `stats` and `benchmark-chairman` (`--last N`, `--run <id>`, `--preset <name>`) and explains how to pin the winning Chairman in `~/.ok-council/config.json`.
- Update `.claude-plugin/marketplace.json`, `plugins/ok-council/.claude-plugin/plugin.json`, `plugins/ok-council/.codex-plugin/plugin.json`, `plugins/ok-council/README.md`, and root `README.md` with install commands for Claude Code, Codex CLI, and OpenCode v2.

- [x] **Step 4: Run full test suite**

Run: `timeout 60 npm --prefix plugins/ok-council test`
Expected: PASS across all 5 test files (`config`, `enmaas`, `council`, `stats`, `opencode-plugin`).

- [x] **Step 5: Remove deprecated local `~/.claude/skills/llm-council` skill and verify clean repo state**

Run: `timeout 15 rm -rf "$HOME/.claude/skills/llm-council" && timeout 15 git status`
Expected: `~/.claude/skills/llm-council` removed; only tracked `ok-plugins` changes present.

- [x] **Step 6: Commit**

```bash
git add .claude-plugin/marketplace.json README.md plugins/ok-council docs/superpowers
git commit -s -m "feat(ok-council): add Claude Code, Codex, and OpenCode v2 packaging and skills"
```
