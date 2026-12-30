import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { CONFIG_TEMPLATE, loadConfig } from "../lib/config.mjs";
import { saveCouncilRun } from "../lib/storage.mjs";
import {
  computeStats,
  formatStatsMarkdown,
  benchmarkChairman,
  parseJudgeScores,
} from "../lib/stats.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = resolve(__dirname, "../scripts/council.mjs");

test("computeStats & formatStatsMarkdown: handles empty runs gracefully", () => {
  const empty = computeStats([]);
  assert.equal(empty.totalRuns, 0);
  assert.deepEqual(empty.models, []);
  assert.deepEqual(empty.byModel, {});

  const mdAll = formatStatsMarkdown(empty);
  assert.match(mdAll, /no council runs/i);

  const mdPreset = formatStatsMarkdown(empty, "frontier");
  assert.match(mdPreset, /no council runs/i);
  assert.match(mdPreset, /frontier/);
});

test("computeStats & formatStatsMarkdown: per-reviewer z-normalization, std=0/synthetic fallback, strongest win share, failure rate, latency, and Chairman stats", () => {
  // Reviewer profiles across Run 1 & Run 2:
  // - inkling-2-small (harsh, std > 0): emits accuracy [4, 6] (mean=5, std=1) and insight [3, 5] (mean=4, std=1)
  //   -> score 6 accuracy => z = +1 => 5.5 + 1.5 = 7.0
  //   -> score 4 accuracy => z = -1 => 5.5 - 1.5 = 4.0
  //   -> score 5 insight  => z = +1 => 7.0
  //   -> score 3 insight  => z = -1 => 4.0
  // - muse-spark-open (generous, std > 0): emits accuracy [8, 10] (mean=9, std=1) and insight [8, 10] (mean=9, std=1)
  //   -> score 8  => z = -1 => 4.0
  //   -> score 10 => z = +1 => 7.0
  // - glm-5.3 (flat, std === 0): always emits accuracy 7, insight 7 => falls back to raw 7.0
  const runs = [
    {
      schema_version: 1,
      run_id: "council-1001-aaaaaa",
      timestamp: "2026-12-14T10:00:00.000Z",
      preset: "hosted",
      chairman: "inkling-2-small",
      chairman_fallback: false,
      query: "Run 1",
      review_mode: "peer",
      anon_map: {
        "inkling-2-small": "A",
        "muse-spark-open": "B",
        "glm-5.3": "C",
      },
      models: [
        {
          name: "inkling-2-small",
          modelId: "rits/thinkingmachines/Inkling-2-Small",
          provider: "thinkingmachines",
          protocol: "openai-chat",
          tokens_in: 500,
          tokens_out: 400,
          latency_ms: 1000,
          failed: false,
          failure_reason: null,
        },
        {
          name: "muse-spark-open",
          modelId: "rits/meta-models/Muse-Spark-Open-816B-A42B-NVFP4",
          provider: "meta",
          protocol: "openai-chat",
          tokens_in: 300,
          tokens_out: 250,
          latency_ms: 2000,
          failed: false,
          failure_reason: null,
        },
        {
          name: "glm-5.3",
          modelId: "rits/zai-org/glm-5-3",
          provider: "zai",
          protocol: "openai-chat",
          tokens_in: 350,
          tokens_out: 300,
          latency_ms: 3000,
          failed: false,
          failure_reason: null,
        },
      ],
      peer_scores: {
        "inkling-2-small": {
          accuracy: [8, 7],
          insight: [8, 7],
          by_reviewer: {
            "muse-spark-open": { accuracy: 8, insight: 8 },
            "glm-5.3": { accuracy: 7, insight: 7 },
          },
        },
        "muse-spark-open": {
          accuracy: [6, 7],
          insight: [5, 7],
          by_reviewer: {
            "inkling-2-small": { accuracy: 6, insight: 5 },
            "glm-5.3": { accuracy: 7, insight: 7 },
          },
        },
        "glm-5.3": {
          accuracy: [4, 10],
          insight: [3, 10],
          by_reviewer: {
            "inkling-2-small": { accuracy: 4, insight: 3 },
            "muse-spark-open": { accuracy: 10, insight: 10 },
          },
        },
      },
      // 2 non-null votes cast in Run 1 (all 3 models healthy): both go to muse-spark-open
      strongest_picks: {
        "inkling-2-small": "muse-spark-open",
        "muse-spark-open": null,
        "glm-5.3": "muse-spark-open",
      },
      chairman_source_models: ["inkling-2-small", "muse-spark-open"],
    },
    {
      schema_version: 1,
      run_id: "council-1002-bbbbbb",
      timestamp: "2026-12-14T11:00:00.000Z",
      preset: "hosted",
      chairman: "muse-spark-open",
      chairman_fallback: false,
      query: "Run 2 (glm-5.3 failed in Phase 1; synthetic fallback score without by_reviewer)",
      review_mode: "skipped",
      anon_map: {
        "inkling-2-small": "A",
        "muse-spark-open": "B",
      },
      models: [
        {
          name: "inkling-2-small",
          modelId: "rits/thinkingmachines/Inkling-2-Small",
          provider: "thinkingmachines",
          protocol: "openai-chat",
          tokens_in: 600,
          tokens_out: 500,
          latency_ms: 1400,
          failed: false,
          failure_reason: null,
        },
        {
          name: "muse-spark-open",
          modelId: "rits/meta-models/Muse-Spark-Open-816B-A42B-NVFP4",
          provider: "meta",
          protocol: "openai-chat",
          tokens_in: 700,
          tokens_out: 550,
          latency_ms: 2400,
          failed: false,
          failure_reason: null,
        },
        {
          name: "glm-5.3",
          modelId: "rits/zai-org/glm-5-3",
          provider: "zai",
          protocol: "openai-chat",
          tokens_in: null,
          tokens_out: null,
          latency_ms: 50,
          failed: true,
          failure_reason: "HTTP 504: Gateway Timeout",
        },
      ],
      // Synthetic score record without by_reviewer to verify raw-score fallback
      peer_scores: {
        "inkling-2-small": {
          accuracy: [9],
          insight: [9],
        },
      },
      // 1 non-null vote cast in Run 2 (where glm-5.3 failed, so glm-5.3 was NOT healthy)
      strongest_picks: {
        "muse-spark-open": "inkling-2-small",
      },
      chairman_source_models: ["muse-spark-open"],
    },
  ];

  const summary = computeStats(runs);
  assert.equal(summary.totalRuns, 2);

  const ink = summary.byModel["inkling-2-small"];
  const muse = summary.byModel["muse-spark-open"];
  const glm = summary.byModel["glm-5.3"];

  assert.ok(ink && muse && glm);

  // Participation & failure rate
  assert.equal(ink.runs, 2);
  assert.equal(ink.failures, 0);
  assert.equal(ink.failureRate, 0);

  assert.equal(glm.runs, 2);
  assert.equal(glm.failures, 1);
  assert.equal(glm.failureRate, 0.5);

  // Raw vs Z-normalized scores:
  // muse-spark-open received from inkling (6 acc -> norm 7.0; 5 ins -> norm 7.0) and glm (7 acc -> norm 7.0; 7 ins -> norm 7.0)
  // Notice raw accuracy mean = (6 + 7)/2 = 6.5, whereas normalized accuracy mean = (7.0 + 7.0)/2 = 7.0!
  assert.equal(muse.rawAccuracy, 6.5);
  assert.equal(muse.rawInsight, 6.0);
  assert.ok(Math.abs(muse.normAccuracy - 7.0) < 1e-6);
  assert.ok(Math.abs(muse.normInsight - 7.0) < 1e-6);

  // glm-5.3 received from inkling (4 acc -> norm 4.0; 3 ins -> norm 4.0) and muse (10 acc -> norm 7.0; 10 ins -> norm 7.0)
  // Raw accuracy mean = (4 + 10)/2 = 7.0, normalized accuracy mean = (4.0 + 7.0)/2 = 5.5!
  assert.equal(glm.rawAccuracy, 7.0);
  assert.equal(glm.rawInsight, 6.5);
  assert.ok(Math.abs(glm.normAccuracy - 5.5) < 1e-6);
  assert.ok(Math.abs(glm.normInsight - 5.5) < 1e-6);

  // inkling-2-small received in Run 1: muse (8 -> norm 4.0) + glm (7 -> norm 7.0), plus Run 2 synthetic raw [9] -> norm fallback 9.0
  // Raw accuracy = (8 + 7 + 9) / 3 = 8.0; Norm accuracy = (4.0 + 7.0 + 9.0) / 3 = 20 / 3
  assert.ok(Math.abs(ink.rawAccuracy - 8.0) < 1e-6);
  assert.ok(Math.abs(ink.normAccuracy - 20 / 3) < 1e-6);

  // Strongest win share:
  // Run 1 had 2 non-null votes (all 3 healthy); Run 2 had 1 non-null vote (inkling & muse healthy, glm failed).
  // - muse: 2 wins / 3 healthy votes = 2/3
  // - inkling: 1 win / 3 healthy votes = 1/3
  // - glm: 0 wins / 2 healthy votes = 0 (Run 2 vote excluded from glm's denominator because glm failed)
  assert.equal(muse.strongestWins, 2);
  assert.ok(Math.abs(muse.strongestWinShare - 2 / 3) < 1e-6);
  assert.equal(ink.strongestWins, 1);
  assert.ok(Math.abs(ink.strongestWinShare - 1 / 3) < 1e-6);
  assert.equal(glm.strongestWins, 0);
  assert.equal(glm.strongestWinShare, 0);

  // Latency & tokens (healthy runs only: glm failed latency 50ms in Run 2 must not pollute glm's 3000ms healthy latency)
  assert.equal(ink.avgLatencyMs, 1200);
  assert.equal(ink.avgTokensIn, 550);
  assert.equal(ink.avgTokensOut, 450);
  assert.equal(muse.avgLatencyMs, 2200);
  assert.equal(glm.avgLatencyMs, 3000);

  // Chairman counts & source citations
  assert.equal(ink.chairmanCount, 1);
  assert.equal(muse.chairmanCount, 1);
  assert.equal(glm.chairmanCount, 0);
  assert.equal(ink.chairmanSourceCitations, 1);
  assert.equal(muse.chairmanSourceCitations, 2);
  assert.equal(glm.chairmanSourceCitations, 0);

  const md = formatStatsMarkdown(summary, "hosted");
  assert.match(md, /hosted/);
  assert.match(md, /inkling-2-small/);
  assert.match(md, /muse-spark-open/);
  assert.match(md, /glm-5\.3/);
  assert.match(md, /50\.0%|50%/); // glm failure rate
});

test("benchmarkChairman: parallel candidate synthesis, Verdict A..N anonymization, self-vote exclusion, JSONL persistence, and multi-run leaderboard", async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), "ok-council-bench-"));
  try {
    const config = loadConfig({ dataRoot, env: {} });

    // Error when no runs exist
    await assert.rejects(
      () =>
        benchmarkChairman({
          dataRoot,
          config,
          apiKey: "test-key",
          baseUrl: "https://api.enmaas.devshift.net",
          callModelFn: async () => ({ ok: true, text: "noop" }),
        }),
      /no.*council runs/i
    );

    // Seed 2 historical `hosted` runs with saved opinions.json & reviews.json
    for (const [idx, runId] of [
      "council-2001-111111",
      "council-2002-222222",
    ].entries()) {
      saveCouncilRun(
        dataRoot,
        {
          schema_version: 1,
          run_id: runId,
          timestamp: `2026-12-14T1${idx}:00:00.000Z`,
          preset: "hosted",
          chairman: "inkling-2-small",
          chairman_fallback: false,
          query: `Should service #${idx + 1} use event sourcing or outbox CDC?`,
          review_mode: "peer",
          anon_map: {
            "inkling-2-small": "A",
            "muse-spark-open": "B",
            "glm-5.3": "C",
          },
          models: [
            {
              name: "inkling-2-small",
              modelId: "rits/thinkingmachines/Inkling-2-Small",
              provider: "thinkingmachines",
              protocol: "openai-chat",
              tokens_in: 100,
              tokens_out: 100,
              latency_ms: 20,
              failed: false,
              failure_reason: null,
            },
            {
              name: "muse-spark-open",
              modelId: "rits/meta-models/Muse-Spark-Open-816B-A42B-NVFP4",
              provider: "meta",
              protocol: "openai-chat",
              tokens_in: 100,
              tokens_out: 100,
              latency_ms: 20,
              failed: false,
              failure_reason: null,
            },
            {
              name: "glm-5.3",
              modelId: "rits/zai-org/glm-5-3",
              provider: "zai",
              protocol: "openai-chat",
              tokens_in: 100,
              tokens_out: 100,
              latency_ms: 20,
              failed: false,
              failure_reason: null,
            },
          ],
          peer_scores: {},
          strongest_picks: {},
          chairman_source_models: ["muse-spark-open"],
        },
        {
          opinions: {
            "inkling-2-small": `Inkling opinion on service #${idx + 1}: transactional outbox.`,
            "muse-spark-open": `Muse opinion on service #${idx + 1}: outbox + idempotent consumers.`,
            "glm-5.3": `GLM opinion on service #${idx + 1}: full event sourcing.`,
          },
          reviews: {
            "inkling-2-small": "Response C underestimates schema evolution cost.",
            "muse-spark-open": "Response A & B align on operational simplicity.",
            "glm-5.3": "Response B caught consumer idempotency blind spot.",
          },
          verdict: "## Recommendation\nOriginal verdict.",
        }
      );
    }

    // Error when requested runId does not exist
    await assert.rejects(
      () =>
        benchmarkChairman({
          dataRoot,
          config,
          runId: "council-nonexistent-999999",
          apiKey: "test-key",
          baseUrl: "https://api.enmaas.devshift.net",
          callModelFn: async () => ({ ok: true, text: "noop" }),
        }),
      /not found/i
    );

    let activeSynthesis = 0;
    let maxConcurrentSynthesis = 0;
    let activeJudging = 0;
    let maxConcurrentJudging = 0;

    const mockCallModel = async (modelSpec, prompt) => {
      const isJudge =
        prompt.includes("Verdict A") && prompt.includes("conflict_clarity");

      if (!isJudge) {
        // Phase 3 candidate synthesis
        assert.match(prompt, /## Where the Council Agrees/);
        assert.match(prompt, /transactional outbox/);
        assert.match(prompt, /schema evolution cost/);

        activeSynthesis += 1;
        maxConcurrentSynthesis = Math.max(
          maxConcurrentSynthesis,
          activeSynthesis
        );
        await new Promise((r) => setTimeout(r, 15));
        activeSynthesis -= 1;

        return {
          ok: true,
          text: [
            `## Where the Council Agrees`,
            `Marker-Candidate-${modelSpec.name}: advisors agree on durability.`,
            `## Where the Council Clashes`,
            `Outbox vs full event log.`,
            `## Blind Spots Caught`,
            `Idempotent consumers.`,
            `## Recommendation`,
            `Use transactional outbox.`,
            `## First Next Step`,
            `Create outbox table migration.`,
            `## Sources`,
            `- inkling-2-small, muse-spark-open, glm-5.3`,
          ].join("\n"),
          tokensIn: 400,
          tokensOut: 300,
          latencyMs: 35,
          error: null,
        };
      }

      // Blind Chairman judging phase:
      // Verify judge prompt includes Advisor Attribution Map and Response <letter> headings from run.anon_map
      assert.match(prompt, /## Advisor Attribution Map/);
      assert.match(prompt, /- Response A = `inkling-2-small`/);
      assert.match(prompt, /- Response B = `muse-spark-open`/);
      assert.match(prompt, /- Response C = `glm-5\.3`/);
      assert.match(prompt, /### Advisor `inkling-2-small` \(Response A\)/);
      assert.match(prompt, /### Advisor `muse-spark-open` \(Response B\)/);
      assert.match(prompt, /### Advisor `glm-5\.3` \(Response C\)/);

      // Inspect which anonymized Verdict letter corresponds to each candidate marker in the prompt
      // so we can deterministically test self-vote exclusion AND clear winner ranking!
      activeJudging += 1;
      maxConcurrentJudging = Math.max(maxConcurrentJudging, activeJudging);
      await new Promise((r) => setTimeout(r, 15));
      activeJudging -= 1;

      const verdictBlocks = [
        ...prompt.matchAll(
          /###\s*Verdict\s+([A-Z])\b[\s\S]*?Marker-Candidate-([a-z0-9.-]+)/gi
        ),
      ];
      assert.equal(
        verdictBlocks.length,
        4,
        "Judge prompt must present all 4 anonymized Verdict A..D sections"
      );

      const scores = {};
      let museLetter = null;
      let ownLetter = null;

      for (const [, letter, candidateName] of verdictBlocks) {
        if (candidateName === modelSpec.name) {
          ownLetter = letter;
          // Attempt to give self inflated 10/10/10 — must be excluded!
          scores[letter] = {
            synthesis: 10,
            conflict_clarity: 10,
            actionability: 10,
          };
        } else if (candidateName === "muse-spark-open") {
          museLetter = letter;
          scores[letter] = {
            synthesis: 9,
            conflict_clarity: 9,
            actionability: 9,
          };
        } else if (candidateName === "inkling-2-small") {
          scores[letter] = {
            synthesis: 7,
            conflict_clarity: 8,
            actionability: 6,
          };
        } else {
          scores[letter] = {
            synthesis: 5,
            conflict_clarity: 6,
            actionability: 4,
          };
        }
      }

      // muse-spark-open tries to self-vote `best: ownLetter` (must become null!);
      // the other three models legitimately vote `best: museLetter`.
      const best =
        modelSpec.name === "muse-spark-open" ? ownLetter : museLetter;

      return {
        ok: true,
        text: `Blind evaluation by ${modelSpec.name}.\n\`\`\`json\n${JSON.stringify(
          { scores, best }
        )}\n\`\`\``,
        tokensIn: 600,
        tokensOut: 150,
        latencyMs: 25,
        error: null,
      };
    };

    // 1) Benchmark specific `--run`
    const singleRes = await benchmarkChairman({
      dataRoot,
      config,
      runId: "council-2001-111111",
      apiKey: "test-key",
      baseUrl: "https://api.enmaas.devshift.net",
      callModelFn: mockCallModel,
    });

    assert.equal(
      maxConcurrentSynthesis,
      4,
      "All 4 preset models must synthesize Phase 3 verdicts concurrently"
    );
    assert.equal(
      maxConcurrentJudging,
      4,
      "All 4 preset models must judge anonymized verdicts concurrently"
    );
    assert.equal(singleRes.entries.length, 1);

    const entry1 = singleRes.entries[0];
    assert.equal(entry1.run_id, "council-2001-111111");
    assert.equal(entry1.preset, "hosted");
    assert.equal(entry1.jury_preset, "hosted");
    assert.equal(entry1.winner, "muse-spark-open");

    // Verify self-vote exclusion on scores and `best`
    for (const modelName of [
      "inkling-2-small",
      "muse-spark-open",
      "glm-5.3",
      "ergo",
    ]) {
      const cand = entry1.candidates[modelName];
      assert.ok(cand, `Missing candidate entry for ${modelName}`);
      assert.equal(
        cand.scores.by_judge[modelName],
        undefined,
        `Self-score by ${modelName} must be excluded`
      );
      assert.equal(cand.scores.synthesis.length, 3);
    }
    // muse-spark-open tried to vote `best` for itself -> null; other 3 voted muse-spark-open -> 3 votes
    assert.equal(entry1.best_picks["muse-spark-open"], null);
    assert.equal(entry1.candidates["muse-spark-open"].best_votes, 3);
    assert.ok(Math.abs(entry1.candidates["muse-spark-open"].composite - 9) < 1e-6);

    // 2) Benchmark `--last 2` runs: no filter, default jury (config preset = hosted),
    //    candidates default to each run's own recorded preset (hosted here)
    const multiRes = await benchmarkChairman({
      dataRoot,
      config,
      last: 2,
      apiKey: "test-key",
      baseUrl: "https://api.enmaas.devshift.net",
      callModelFn: mockCallModel,
    });

    assert.equal(multiRes.entries.length, 2);
    assert.match(multiRes.markdown, /\*\*Jury Preset:\*\* `hosted`/);
    assert.match(
      multiRes.markdown,
      /\*\*Candidates:\*\* each benchmarked run's own preset/
    );
    assert.match(multiRes.markdown, /muse-spark-open/);
    assert.match(multiRes.markdown, /inkling-2-small/);
    assert.match(multiRes.markdown, /glm-5\.3/);
    // Winner guidance must point at the per-run --chairman flag, not the removed `presets` config key
    assert.match(multiRes.markdown, /--chairman/);
    assert.match(
      multiRes.markdown,
      /--preset hosted --chairman muse-spark-open/,
      "Winner section must show the per-run --chairman pin command"
    );
    assert.doesNotMatch(
      multiRes.markdown,
      /Pin Winner in/,
      "Removed 'Pin Winner in config.json' section must not reappear"
    );
    assert.doesNotMatch(
      multiRes.markdown,
      /config\.json/,
      "Benchmark output must not direct users at config.json"
    );
    assert.ok(
      !multiRes.markdown.includes('"presets"'),
      'Benchmark output must not recommend writing the removed "presets" key'
    );

    // muse-spark-open must appear ahead of inkling-2-small and glm-5.3 in the Markdown table
    const museIdx = multiRes.markdown.indexOf("muse-spark-open");
    const inkIdx = multiRes.markdown.indexOf("inkling-2-small");
    const glmIdx = multiRes.markdown.indexOf("glm-5.3");
    assert.ok(
      museIdx < inkIdx && inkIdx < glmIdx,
      "Markdown leaderboard must rank models by composite score descending"
    );

    const benchJsonlPath = join(
      dataRoot,
      "logs",
      "chairman-benchmarks.jsonl"
    );
    assert.equal(existsSync(benchJsonlPath), true);
    const benchLines = readFileSync(benchJsonlPath, "utf8")
      .split("\n")
      .filter((l) => l.trim().length > 0);
    // 1 line from singleRes + 2 lines from multiRes = 3 single-line JSON records
    assert.equal(benchLines.length, 3);
    for (const line of benchLines) {
      const parsed = JSON.parse(line);
      assert.equal(parsed.preset, "hosted");
      assert.equal(parsed.winner, "muse-spark-open");
    }
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test("council.mjs CLI: presets, offline stats, missing ENMAAS_API_KEY exit code 2, and end-to-end run with stderr progress", async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), "ok-council-cli-"));
  try {
    const envWithoutKey = {
      ...process.env,
      OK_COUNCIL_HOME: dataRoot,
    };
    delete envWithoutKey.ENMAAS_API_KEY;

    // 1. `presets` works offline without ENMAAS_API_KEY and prints all 3 built-in presets
    const presetsRun = spawnSync(
      process.execPath,
      [CLI_PATH, "presets", "--data-root", dataRoot],
      { env: envWithoutKey, encoding: "utf8" }
    );
    assert.equal(presetsRun.status, 0, `stderr: ${presetsRun.stderr}`);
    assert.match(presetsRun.stdout, /hosted/);
    assert.match(presetsRun.stdout, /balanced/);
    assert.match(presetsRun.stdout, /frontier/);

    // 2. `stats` works offline without ENMAAS_API_KEY (empty state)
    const emptyStatsRun = spawnSync(
      process.execPath,
      [CLI_PATH, "stats", "--data-root", dataRoot],
      { env: envWithoutKey, encoding: "utf8" }
    );
    assert.equal(emptyStatsRun.status, 0, `stderr: ${emptyStatsRun.stderr}`);
    assert.match(emptyStatsRun.stdout, /no council runs/i);

    // 3. `run --query "test"` without ENMAAS_API_KEY exits with code 2 and clear stderr message
    const missingKeyRun = spawnSync(
      process.execPath,
      [CLI_PATH, "run", "--query", "test", "--data-root", dataRoot],
      { env: envWithoutKey, encoding: "utf8" }
    );
    assert.equal(missingKeyRun.status, 2);
    assert.match(missingKeyRun.stderr, /ENMAAS_API_KEY/);
    assert.equal(missingKeyRun.stdout, "");

    // 4. `benchmark-chairman` without ENMAAS_API_KEY also exits with code 2
    const missingKeyBench = spawnSync(
      process.execPath,
      [CLI_PATH, "benchmark-chairman", "--data-root", dataRoot],
      { env: envWithoutKey, encoding: "utf8" }
    );
    assert.equal(missingKeyBench.status, 2);
    assert.match(missingKeyBench.stderr, /ENMAAS_API_KEY/);

    // 5. End-to-end `run` against local ephemeral EnMaaS HTTP mock:
    //    verifies pure Markdown on stdout and `[ok-council] Phase 1/3...` on stderr
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        const parsed = JSON.parse(body);
        const userMsg =
          parsed.messages?.find((m) => m.role === "user")?.content ?? "";
        const isPhase3 = userMsg.includes("## Where the Council Agrees");
        const content = isPhase3
          ? [
              "## Where the Council Agrees",
              "Consensus reached.",
              "## Where the Council Clashes",
              "Minor tradeoffs.",
              "## Blind Spots Caught",
              "None.",
              "## Recommendation",
              "Ship it.",
              "## First Next Step",
              "Tag release.",
              "## Sources",
              "- inkling-2-small, muse-spark-open",
            ].join("\n")
          : `Opinion from ${parsed.model}`;

        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message: { content } }],
            usage: { prompt_tokens: 25, completion_tokens: 35 },
          })
        );
      });
    });

    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const port = server.address().port;

    try {
      const queryFile = join(dataRoot, "question.md");
      writeFileSync(queryFile, "Should we ship the CLI?", "utf8");

      const e2eResult = await new Promise((resolvePromise, rejectPromise) => {
        const child = spawn(
          process.execPath,
          [
            CLI_PATH,
            "run",
            "--preset",
            "hosted",
            "--no-review",
            "--query-file",
            queryFile,
            "--data-root",
            dataRoot,
          ],
          {
            env: {
              ...envWithoutKey,
              ENMAAS_API_KEY: "mock-key",
              ENMAAS_BASE_URL: `http://127.0.0.1:${port}`,
            },
          }
        );
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk) => {
          stdout += chunk;
        });
        child.stderr.on("data", (chunk) => {
          stderr += chunk;
        });
        child.on("error", rejectPromise);
        child.on("close", (code) =>
          resolvePromise({ code, stdout, stderr })
        );
      });

      assert.equal(e2eResult.code, 0, `stderr: ${e2eResult.stderr}`);
      assert.match(e2eResult.stderr, /\[ok-council\] Phase 1\/3/);
      assert.match(e2eResult.stderr, /\[ok-council\] Phase 3\/3/);
      assert.ok(
        e2eResult.stdout.startsWith("# Council Verdict"),
        "stdout must stay pure Markdown starting with # Council Verdict"
      );
      assert.doesNotMatch(e2eResult.stdout, /\[ok-council\] Phase/);

      // Populate stats run after e2e run (no filter flag; per-preset breakdown in output)
      const populatedStats = spawnSync(
        process.execPath,
        [CLI_PATH, "stats", "--data-root", dataRoot],
        { env: envWithoutKey, encoding: "utf8" }
      );
      assert.equal(populatedStats.status, 0);
      assert.match(populatedStats.stdout, /inkling-2-small/);

      // `stats --preset` was removed in 2.4.0: loud flag rejection, not silent filtering
      const legacyFilterStats = spawnSync(
        process.execPath,
        [CLI_PATH, "stats", "--preset", "hosted", "--data-root", dataRoot],
        { env: envWithoutKey, encoding: "utf8" }
      );
      assert.equal(legacyFilterStats.status, 2);
      assert.match(legacyFilterStats.stderr, /not supported by "stats"/);

      // `benchmark-chairman --candidates` must parse (the generic parser's
      // valueFlags allowlist) and fail later on the missing API key, not on
      // "Unknown flag"
      const candidatesFlagRun = spawnSync(
        process.execPath,
        [
          CLI_PATH,
          "benchmark-chairman",
          "--candidates",
          "hosted",
          "--data-root",
          dataRoot,
        ],
        { env: envWithoutKey, encoding: "utf8" }
      );
      assert.equal(candidatesFlagRun.status, 2);
      assert.match(candidatesFlagRun.stderr, /ENMAAS_API_KEY/);

      // Stdin piping for `run` + `--help` check
      const helpRun = spawnSync(process.execPath, [CLI_PATH, "--help"], {
        env: envWithoutKey,
        encoding: "utf8",
      });
      assert.equal(helpRun.status, 0);
      assert.match(helpRun.stdout, /benchmark-chairman/);
      assert.match(helpRun.stdout, /--candidates/);
      assert.doesNotMatch(
        helpRun.stdout,
        /\bcustom\b/,
        "Usage text must not advertise user-defined presets removed in v2.1.0"
      );

      const stdinRun = await new Promise((resolvePromise, rejectPromise) => {
        const child = spawn(
          process.execPath,
          [
            CLI_PATH,
            "run",
            "--preset=hosted",
            "--no-review",
            `--data-root=${dataRoot}`,
          ],
          {
            env: {
              ...envWithoutKey,
              ENMAAS_API_KEY: "mock-key",
              ENMAAS_BASE_URL: `http://127.0.0.1:${port}`,
            },
          }
        );
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk) => {
          stdout += chunk;
        });
        child.stderr.on("data", (chunk) => {
          stderr += chunk;
        });
        child.on("error", rejectPromise);
        child.on("close", (code) =>
          resolvePromise({ code, stdout, stderr })
        );
        child.stdin.end("Piped question via stdin", "utf8");
      });
      assert.equal(stdinRun.code, 0, `stderr: ${stdinRun.stderr}`);
      assert.ok(stdinRun.stdout.startsWith("# Council Verdict"));
    } finally {
      await new Promise((r) => server.close(r));
    }
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test("council.mjs CLI: config reset backs up and regenerates config.json offline; presets highlights config overrides", () => {
  const dataRoot = mkdtempSync(join(tmpdir(), "ok-council-config-reset-"));
  try {
    const envWithoutKey = {
      ...process.env,
      OK_COUNCIL_HOME: dataRoot,
    };
    delete envWithoutKey.ENMAAS_API_KEY;

    const configPath = join(dataRoot, "config.json");
    // resetConfigFile stamps backups with the UTC date (toISOString), never local time.
    const todayStamp = new Date()
      .toISOString()
      .slice(0, 10)
      .replaceAll("-", "");

    // 1. Pre-seeded config.json is backed up intact and replaced by the template
    writeFileSync(configPath, JSON.stringify({ defaultPreset: "hosted" }), "utf8");
    const resetRun = spawnSync(
      process.execPath,
      [CLI_PATH, "config", "reset", "--data-root", dataRoot],
      { env: envWithoutKey, encoding: "utf8" }
    );
    assert.equal(resetRun.status, 0, `stderr: ${resetRun.stderr}`);
    assert.match(resetRun.stdout, /# Council Config Reset/);
    assert.match(resetRun.stdout, /- \*\*Backed up to:\*\*/);
    assert.match(resetRun.stdout, /- \*\*Config file:\*\*/);
    assert.ok(
      resetRun.stdout.includes(configPath),
      "stdout must mention the config file path"
    );

    const backupPath = `${configPath}.bak-${todayStamp}`;
    assert.equal(existsSync(backupPath), true, `Expected UTC-dated backup at ${backupPath}`);
    assert.equal(
      readFileSync(backupPath, "utf8"),
      JSON.stringify({ defaultPreset: "hosted" }),
      "Backup must keep the previous config content intact"
    );
    assert.equal(readFileSync(configPath, "utf8"), CONFIG_TEMPLATE);
    assert.ok(
      resetRun.stdout.includes(backupPath),
      "stdout must mention the backup path"
    );

    // 2. Second same-day reset (resolved via OK_COUNCIL_HOME) collides → -2 suffix
    const resetRun2 = spawnSync(process.execPath, [CLI_PATH, "config", "reset"], {
      env: envWithoutKey,
      encoding: "utf8",
    });
    assert.equal(resetRun2.status, 0, `stderr: ${resetRun2.stderr}`);
    const backupPath2 = `${configPath}.bak-${todayStamp}-2`;
    assert.equal(
      existsSync(backupPath2),
      true,
      `Expected collision-suffixed backup at ${backupPath2}`
    );
    assert.equal(readFileSync(backupPath2, "utf8"), CONFIG_TEMPLATE);
    assert.equal(readFileSync(configPath, "utf8"), CONFIG_TEMPLATE);

    // 3. Fresh data root: nothing to back up → (none), template written
    const freshRoot = mkdtempSync(join(tmpdir(), "ok-council-reset-fresh-"));
    try {
      const freshRun = spawnSync(
        process.execPath,
        [CLI_PATH, "config", "reset", "--data-root", freshRoot],
        { env: envWithoutKey, encoding: "utf8" }
      );
      assert.equal(freshRun.status, 0, `stderr: ${freshRun.stderr}`);
      assert.match(freshRun.stdout, /# Council Config Reset/);
      assert.match(freshRun.stdout, /- \*\*Backed up to:\*\* \(none\)/);
      assert.equal(readFileSync(join(freshRoot, "config.json"), "utf8"), CONFIG_TEMPLATE);

      // 4. presets omits the overrides line when config.json sets nothing
      const presetsNoOverride = spawnSync(
        process.execPath,
        [CLI_PATH, "presets", "--data-root", freshRoot],
        { env: envWithoutKey, encoding: "utf8" }
      );
      assert.equal(presetsNoOverride.status, 0, `stderr: ${presetsNoOverride.stderr}`);
      assert.doesNotMatch(presetsNoOverride.stdout, /Overridden by config\.json/);
    } finally {
      rmSync(freshRoot, { recursive: true, force: true });
    }

    // 5. `config` alone and `config bogus` are usage errors (exit 2)
    const configAlone = spawnSync(process.execPath, [CLI_PATH, "config"], {
      env: envWithoutKey,
      encoding: "utf8",
    });
    assert.equal(configAlone.status, 2);
    assert.match(configAlone.stderr, /config reset/);

    const configBogus = spawnSync(process.execPath, [CLI_PATH, "config", "bogus"], {
      env: envWithoutKey,
      encoding: "utf8",
    });
    assert.equal(configBogus.status, 2);
    assert.match(configBogus.stderr, /config reset/);

    // 6. --help and the unknown-subcommand error mention `config reset`
    const helpRun = spawnSync(process.execPath, [CLI_PATH, "--help"], {
      env: envWithoutKey,
      encoding: "utf8",
    });
    assert.equal(helpRun.status, 0);
    assert.match(helpRun.stdout, /config reset/);

    const unknownRun = spawnSync(
      process.execPath,
      [CLI_PATH, "definitely-not-a-subcommand", "--data-root", dataRoot],
      { env: envWithoutKey, encoding: "utf8" }
    );
    assert.equal(unknownRun.status, 2);
    assert.match(unknownRun.stderr, /config reset/);

    // 7. presets highlights config overrides and warns about the unknown key
    writeFileSync(
      configPath,
      JSON.stringify({ defaultPreset: "hosted", bogus: 1 }),
      "utf8"
    );
    const presetsRun = spawnSync(
      process.execPath,
      [CLI_PATH, "presets", "--data-root", dataRoot],
      { env: envWithoutKey, encoding: "utf8" }
    );
    assert.equal(presetsRun.status, 0, `stderr: ${presetsRun.stderr}`);
    const outLines = presetsRun.stdout.split("\n");
    const timeoutLineIdx = outLines.findIndex((line) =>
      line.startsWith("- **Default Timeout:**")
    );
    assert.ok(timeoutLineIdx !== -1, "Expected a Default Timeout line");
    assert.equal(
      outLines[timeoutLineIdx + 1],
      "- **Overridden by config.json:** defaultPreset",
      "Overrides line must immediately follow the Default Timeout line"
    );
    assert.ok(
      presetsRun.stderr.includes(
        '[ok-council] warning: unknown config.json key "bogus" (supported keys: defaultPreset) (ignored)'
      ),
      `Expected unknown-key warning on stderr, got: ${presetsRun.stderr}`
    );

    // 8. Reset failures are not silently ignored (unlike the bootstrap):
    //    read-only data root → exit 1, original config.json intact
    const roRoot = mkdtempSync(join(tmpdir(), "ok-council-reset-ro-"));
    try {
      const roConfigPath = join(roRoot, "config.json");
      writeFileSync(roConfigPath, '{ "defaultPreset": "balanced" }\n', "utf8");
      chmodSync(roRoot, 0o500);
      const roRun = spawnSync(
        process.execPath,
        [CLI_PATH, "config", "reset", "--data-root", roRoot],
        { env: envWithoutKey, encoding: "utf8" }
      );
      assert.equal(roRun.status, 1, `Expected exit 1 on reset failure, stderr: ${roRun.stderr}`);
      assert.match(roRun.stderr, /\[ok-council\] ERROR/);
      assert.equal(
        readFileSync(roConfigPath, "utf8"),
        '{ "defaultPreset": "balanced" }\n',
        "Original config must survive a failed reset"
      );
    } finally {
      chmodSync(roRoot, 0o700);
      rmSync(roRoot, { recursive: true, force: true });
    }
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test("parseJudgeScores: extracts last JSON block, normalizes Verdict prefixes, clamps 1..10, and drops ownLetter", () => {
  const noisy = [
    "Verdict A is comprehensive, Verdict B is sharper.",
    '{"scores":{"A":{"synthesis":2,"conflict_clarity":2,"actionability":2}},"best":"A"}',
    "```json",
    JSON.stringify({
      scores: {
        "Verdict A": { synthesis: 0, conflict_clarity: 14, actionability: 8 },
        "Verdict B": { synthesis: 9, conflict_clarity: 9, actionability: 9 },
        C: { synthesis: 7, conflict_clarity: 8, actionability: 6 },
      },
      best: "Verdict B",
    }),
    "```",
  ].join("\n");

  const parsed = parseJudgeScores(noisy, ["A", "B", "C"], "B");
  assert.deepEqual(parsed, {
    scores: {
      A: { synthesis: 1, conflict_clarity: 10, actionability: 8 },
      C: { synthesis: 7, conflict_clarity: 8, actionability: 6 },
    },
    best: null,
  });

  assert.deepEqual(parseJudgeScores("No json here", ["A", "B"], "A"), {
    scores: {},
    best: null,
  });
});

test("benchmarkChairman: literal last-N selection with per-run candidates, explicit jury/candidates presets, legacy-preset hint, artifact-broken skip, and judge-failure aborts without writing JSONL", async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), "ok-council-bench-edge-"));
  try {
    const config = loadConfig({ dataRoot, env: {} });
    const benchJsonlPath = join(dataRoot, "logs", "chairman-benchmarks.jsonl");

    // Seed mixed-preset history: 1 `hosted` run followed by 2 `balanced` runs
    saveCouncilRun(
      dataRoot,
      {
        schema_version: 1,
        run_id: "council-3001-hosted",
        timestamp: "2026-12-15T08:00:00.000Z",
        preset: "hosted",
        chairman: "muse-spark-open",
        chairman_fallback: false,
        query: "Hosted run question",
        review_mode: "peer",
        anon_map: {
          "inkling-2-small": "A",
          "muse-spark-open": "B",
          "glm-5.3": "C",
        },
        models: [],
        peer_scores: {},
        strongest_picks: {},
        chairman_source_models: [],
      },
      {
        opinions: {
          "inkling-2-small": "Hosted opinion 1",
          "muse-spark-open": "Hosted opinion 2",
          "glm-5.3": "Hosted opinion 3",
        },
        reviews: {
          "inkling-2-small": "Hosted review 1",
        },
        verdict: "Original hosted verdict",
      }
    );

    for (const [idx, runId] of [
      "council-3002-bal1",
      "council-3003-bal2",
    ].entries()) {
      saveCouncilRun(
        dataRoot,
        {
          schema_version: 1,
          run_id: runId,
          timestamp: `2026-12-15T09:0${idx}:00.000Z`,
          preset: "balanced",
          chairman: "claude-sonnet-5.5",
          chairman_fallback: false,
          query: `Balanced run question #${idx + 1}`,
          review_mode: "peer",
          anon_map: {
            "claude-sonnet-5.5": "A",
            "gpt-6-luna": "B",
            "gemini-4-neon": "C",
            "inkling-2-small": "D",
          },
          models: [],
          peer_scores: {},
          strongest_picks: {},
          chairman_source_models: [],
        },
        {
          opinions: {
            "claude-sonnet-5.5": "Balanced opinion A",
            "gpt-6-luna": "Balanced opinion B",
            "gemini-4-neon": "Balanced opinion C",
            "inkling-2-small": "Balanced opinion D",
          },
          reviews: {
            "claude-sonnet-5.5": "Balanced review A",
          },
          verdict: "Original balanced verdict",
        }
      );
    }

    // Also append another `hosted` run BEFORE checking multi-preset scoping?
    // Wait: let's interleave `hosted` between `balanced` runs (hosted -> bal1 -> hosted2 -> bal2)
    // so `allRuns.slice(-3)` WOULD have mixed presets unless scoped to latest preset (`balanced`)!
    saveCouncilRun(
      dataRoot,
      {
        schema_version: 1,
        run_id: "council-3004-hosted2",
        timestamp: "2026-12-15T09:10:00.000Z",
        preset: "hosted",
        chairman: "muse-spark-open",
        chairman_fallback: false,
        query: "Second hosted run question",
        review_mode: "peer",
        anon_map: {
          "inkling-2-small": "A",
          "muse-spark-open": "B",
          "glm-5.3": "C",
        },
        models: [],
        peer_scores: {},
        strongest_picks: {},
        chairman_source_models: [],
      },
      {
        opinions: {
          "inkling-2-small": "Hosted2 opinion 1",
          "muse-spark-open": "Hosted2 opinion 2",
          "glm-5.3": "Hosted2 opinion 3",
        },
        reviews: {},
        verdict: "Hosted2 verdict",
      }
    );

    saveCouncilRun(
      dataRoot,
      {
        schema_version: 1,
        run_id: "council-3005-bal3",
        timestamp: "2026-12-15T09:20:00.000Z",
        preset: "balanced",
        chairman: "gpt-6-luna",
        chairman_fallback: false,
        query: "Third balanced run question",
        review_mode: "peer",
        anon_map: {
          "claude-sonnet-5.5": "A",
          "gpt-6-luna": "B",
          "gemini-4-neon": "C",
          "inkling-2-small": "D",
        },
        models: [],
        peer_scores: {},
        strongest_picks: {},
        chairman_source_models: [],
      },
      {
        opinions: {
          "claude-sonnet-5.5": "Balanced3 opinion A",
          "gpt-6-luna": "Balanced3 opinion B",
          "gemini-4-neon": "Balanced3 opinion C",
          "inkling-2-small": "Balanced3 opinion D",
        },
        reviews: {},
        verdict: "Balanced3 verdict",
      }
    );

    // 1. Total judge failure (HTTP error) AND unparseable judge output must abort BEFORE writing to chairman-benchmarks.jsonl
    await assert.rejects(
      () =>
        benchmarkChairman({
          dataRoot,
          config,
          runId: "council-3001-hosted",
          apiKey: "test-key",
          baseUrl: "https://api.enmaas.devshift.net",
          callModelFn: async (modelSpec, prompt) => {
            const isJudge =
              prompt.includes("Verdict A") &&
              prompt.includes("conflict_clarity");
            if (!isJudge) {
              return {
                ok: true,
                text: `## Recommendation\nCandidate ${modelSpec.name}`,
                latencyMs: 10,
              };
            }
            return {
              ok: false,
              text: "",
              latencyMs: 10,
              error: "HTTP 503: judge unavailable",
            };
          },
        }),
      /judge/i
    );
    assert.equal(
      existsSync(benchJsonlPath),
      false,
      "Failed judge benchmark must not create chairman-benchmarks.jsonl"
    );

    await assert.rejects(
      () =>
        benchmarkChairman({
          dataRoot,
          config,
          runId: "council-3001-hosted",
          apiKey: "test-key",
          baseUrl: "https://api.enmaas.devshift.net",
          callModelFn: async (modelSpec, prompt) => {
            const isJudge =
              prompt.includes("Verdict A") &&
              prompt.includes("conflict_clarity");
            if (!isJudge) {
              return {
                ok: true,
                text: `## Recommendation\nCandidate ${modelSpec.name}`,
                latencyMs: 10,
              };
            }
            // Healthy HTTP response, but prose-only without valid JSON scores
            return {
              ok: true,
              text: "All verdicts look reasonable, no JSON block emitted.",
              latencyMs: 10,
            };
          },
        }),
      /judge|score/i
    );
    assert.equal(
      existsSync(benchJsonlPath),
      false,
      "Unparseable judge benchmark must not write bogus winner to chairman-benchmarks.jsonl"
    );

    // Lone surviving judge (validJudgeCount === 1) must also abort before writing to chairman-benchmarks.jsonl
    // because self-score exclusion would leave that judge's own candidate verdict with composite: null
    await assert.rejects(
      () =>
        benchmarkChairman({
          dataRoot,
          config,
          runId: "council-3001-hosted",
          apiKey: "test-key",
          baseUrl: "https://api.enmaas.devshift.net",
          callModelFn: async (modelSpec, prompt) => {
            const isJudge =
              prompt.includes("Verdict A") &&
              prompt.includes("conflict_clarity");
            if (!isJudge) {
              return {
                ok: true,
                text: `## Where the Council Agrees\nMarker-Candidate-${modelSpec.name}`,
                latencyMs: 10,
              };
            }
            if (modelSpec.name !== "inkling-2-small") {
              return {
                ok: false,
                text: "",
                latencyMs: 10,
                error: "HTTP 502: judge gateway error",
              };
            }
            const verdictBlocks = [
              ...prompt.matchAll(
                /###\s*Verdict\s+([A-Z])\b[\s\S]*?Marker-Candidate-([a-z0-9.-]+)/gi
              ),
            ];
            const scores = {};
            let best = null;
            for (const [, letter, candName] of verdictBlocks) {
              scores[letter] = {
                synthesis: 8,
                conflict_clarity: 8,
                actionability: 8,
              };
              if (candName !== modelSpec.name && !best) {
                best = letter;
              }
            }
            return {
              ok: true,
              text: `\`\`\`json\n${JSON.stringify({ scores, best })}\n\`\`\``,
              latencyMs: 10,
            };
          },
        }),
      /fewer than 2 judges/i
    );
    assert.equal(
      existsSync(benchJsonlPath),
      false,
      "Single valid judge benchmark (validJudgeCount === 1) must not write skewed entry to chairman-benchmarks.jsonl"
    );

    const makeValidBenchMock = () => async (modelSpec, prompt) => {
      const isJudge =
        prompt.includes("Verdict A") && prompt.includes("conflict_clarity");
      if (!isJudge) {
        return {
          ok: true,
          text: `## Where the Council Agrees\nMarker-Candidate-${modelSpec.name}\n## Sources\n- inkling-2-small`,
          latencyMs: 12,
        };
      }
      const verdictBlocks = [
        ...prompt.matchAll(
          /###\s*Verdict\s+([A-Z])\b[\s\S]*?Marker-Candidate-([a-z0-9.-]+)/gi
        ),
      ];
      const scores = {};
      let bestLetter = null;
      for (const [, letter, candName] of verdictBlocks) {
        const val = candName === "gpt-6-luna" ? 9 : 7;
        scores[letter] = {
          synthesis: val,
          conflict_clarity: val,
          actionability: val,
        };
        if (candName === "gpt-6-luna") {
          bestLetter = letter;
        }
      }
      return {
        ok: true,
        text: `\`\`\`json\n${JSON.stringify({
          scores,
          best: bestLetter ?? verdictBlocks[0][1],
        })}\n\`\`\``,
        latencyMs: 15,
      };
    };

    // 2. Multi-preset `councils.jsonl` with `last: 2` and NO explicit candidates:
    //    selects the literal last 2 runs regardless of preset; each run's own
    //    panel are the candidates; the jury defaults to the config preset (hosted).
    const mixedRes = await benchmarkChairman({
      dataRoot,
      config,
      last: 2,
      apiKey: "test-key",
      baseUrl: "https://api.enmaas.devshift.net",
      callModelFn: makeValidBenchMock(),
    });

    assert.deepEqual(
      mixedRes.entries.map((e) => e.run_id),
      ["council-3004-hosted2", "council-3005-bal3"]
    );
    assert.deepEqual(
      Object.keys(mixedRes.entries[0].candidates).sort(),
      ["ergo", "glm-5.3", "inkling-2-small", "muse-spark-open"]
    );
    assert.deepEqual(
      Object.keys(mixedRes.entries[1].candidates).sort(),
      ["claude-sonnet-5.5", "gemini-4-neon", "gpt-6-luna", "inkling-2-small"]
    );
    assert.equal(mixedRes.entries[0].preset, "hosted");
    assert.equal(mixedRes.entries[0].jury_preset, "hosted");
    assert.equal(mixedRes.entries[1].preset, "balanced");
    assert.equal(mixedRes.entries[1].jury_preset, "hosted");
    assert.equal(mixedRes.winner, "gpt-6-luna");
    assert.match(mixedRes.markdown, /\*\*Jury Preset:\*\* `hosted`/);
    assert.match(
      mixedRes.markdown,
      /\*\*Candidates:\*\* each benchmarked run's own preset/
    );
    assert.match(
      mixedRes.markdown,
      /--preset balanced --chairman gpt-6-luna/,
      "Winner section must pin the winner from its own (candidates) panel"
    );
    assert.ok(
      !mixedRes.markdown.includes('"presets"'),
      'Benchmark output must not recommend writing the removed "presets" key'
    );

    // 3. `--run <hosted_run_id>` with an explicit candidates panel:
    //    `balanced` candidates synthesize verdicts from hosted data; jury stays default hosted.
    const crossPresetRes = await benchmarkChairman({
      dataRoot,
      config,
      runId: "council-3001-hosted",
      candidatesPresetName: "balanced",
      apiKey: "test-key",
      baseUrl: "https://api.enmaas.devshift.net",
      callModelFn: makeValidBenchMock(),
    });

    assert.equal(crossPresetRes.entries.length, 1);
    assert.equal(crossPresetRes.entries[0].run_id, "council-3001-hosted");
    assert.equal(crossPresetRes.entries[0].preset, "balanced");
    assert.equal(crossPresetRes.entries[0].jury_preset, "hosted");
    assert.deepEqual(
      Object.keys(crossPresetRes.entries[0].candidates).sort(),
      [
        "claude-sonnet-5.5",
        "gemini-4-neon",
        "gpt-6-luna",
        "inkling-2-small",
      ]
    );

    // 4. Explicit `--preset` jury with default (run's own) candidates:
    //    a `balanced` jury judges the `hosted` candidates of run 3001;
    //    inkling-2-small sits on both sides of the bench and must not score its own verdict.
    const phaseCalls = { synthesis: [], judging: [] };
    const juryRes = await benchmarkChairman({
      dataRoot,
      config,
      runId: "council-3001-hosted",
      juryPresetName: "balanced",
      apiKey: "test-key",
      baseUrl: "https://api.enmaas.devshift.net",
      callModelFn: async (modelSpec, prompt) => {
        const isJudge =
          prompt.includes("Verdict A") && prompt.includes("conflict_clarity");
        if (!isJudge) {
          phaseCalls.synthesis.push(modelSpec.name);
          return {
            ok: true,
            text: `## Where the Council Agrees\nMarker-Candidate-${modelSpec.name}`,
            latencyMs: 10,
          };
        }
        phaseCalls.judging.push(modelSpec.name);
        const verdictBlocks = [
          ...prompt.matchAll(
            /###\s*Verdict\s+([A-Z])\b[\s\S]*?Marker-Candidate-([a-z0-9.-]+)/gi
          ),
        ];
        const scores = {};
        let bestLetter = null;
        for (const [, letter, candName] of verdictBlocks) {
          const val = candName === "muse-spark-open" ? 9 : 7;
          scores[letter] = {
            synthesis: val,
            conflict_clarity: val,
            actionability: val,
          };
          if (candName === "muse-spark-open") {
            bestLetter = letter;
          }
        }
        return {
          ok: true,
          text: `\`\`\`json\n${JSON.stringify({
            scores,
            best: bestLetter ?? verdictBlocks[0][1],
          })}\n\`\`\``,
          latencyMs: 12,
        };
      },
    });

    assert.deepEqual(phaseCalls.synthesis.sort(), [
      "ergo",
      "glm-5.3",
      "inkling-2-small",
      "muse-spark-open",
    ]);
    assert.deepEqual(phaseCalls.judging.sort(), [
      "claude-sonnet-5.5",
      "gemini-4-neon",
      "gpt-6-luna",
      "inkling-2-small",
    ]);
    const juryEntry = juryRes.entries[0];
    assert.equal(juryEntry.preset, "hosted");
    assert.equal(juryEntry.jury_preset, "balanced");
    assert.equal(juryRes.winner, "muse-spark-open");
    // inkling-2-small judged its own candidate verdict -> excluded; 3 non-self judges remain
    const inklingCand = juryEntry.candidates["inkling-2-small"];
    assert.equal(inklingCand.scores.by_judge["inkling-2-small"], undefined);
    assert.equal(inklingCand.scores.synthesis.length, 3);
    // muse-spark-open is not in the balanced jury -> all 4 judges scored its verdict
    assert.equal(
      juryEntry.candidates["muse-spark-open"].scores.synthesis.length,
      4
    );

    // 5. A run whose recorded preset no longer exists fails with a --candidates hint
    saveCouncilRun(
      dataRoot,
      {
        schema_version: 1,
        run_id: "council-3006-legacy",
        timestamp: "2026-12-15T09:30:00.000Z",
        preset: "legacy-gone",
        chairman: "inkling-2-small",
        chairman_fallback: false,
        query: "Legacy run question",
        review_mode: "peer",
        anon_map: {
          "inkling-2-small": "A",
          "muse-spark-open": "B",
          "glm-5.3": "C",
        },
        models: [],
        peer_scores: {},
        strongest_picks: {},
        chairman_source_models: [],
      },
      {
        opinions: {
          "inkling-2-small": "Legacy opinion 1",
          "muse-spark-open": "Legacy opinion 2",
          "glm-5.3": "Legacy opinion 3",
        },
        reviews: {},
        verdict: "Legacy verdict",
      }
    );
    await assert.rejects(
      () =>
        benchmarkChairman({
          dataRoot,
          config,
          runId: "council-3006-legacy",
          apiKey: "test-key",
          baseUrl: "https://api.enmaas.devshift.net",
          callModelFn: makeValidBenchMock(),
        }),
      /legacy-gone[\s\S]*--candidates|--candidates[\s\S]*legacy-gone/
    );

    // 6. Runs with unusable artifacts are skipped with a WARN, not fatal:
    //    a mixed selection still benchmarks the healthy run; an all-skipped
    //    selection fails loudly.
    saveCouncilRun(
      dataRoot,
      {
        schema_version: 1,
        run_id: "council-3007-good",
        timestamp: "2026-12-15T09:40:00.000Z",
        preset: "hosted",
        chairman: "inkling-2-small",
        chairman_fallback: false,
        query: "Good run question",
        review_mode: "peer",
        anon_map: {
          "inkling-2-small": "A",
          "muse-spark-open": "B",
          "glm-5.3": "C",
        },
        models: [],
        peer_scores: {},
        strongest_picks: {},
        chairman_source_models: [],
      },
      {
        opinions: {
          "inkling-2-small": "Good opinion 1",
          "muse-spark-open": "Good opinion 2",
          "glm-5.3": "Good opinion 3",
        },
        reviews: {},
        verdict: "Good verdict",
      }
    );
    saveCouncilRun(
      dataRoot,
      {
        schema_version: 1,
        run_id: "council-3008-broken",
        timestamp: "2026-12-15T09:50:00.000Z",
        preset: "hosted",
        chairman: "inkling-2-small",
        chairman_fallback: false,
        query: "Broken run question",
        review_mode: "peer",
        anon_map: {
          "inkling-2-small": "A",
          "muse-spark-open": "B",
          "glm-5.3": "C",
        },
        models: [],
        peer_scores: {},
        strongest_picks: {},
        chairman_source_models: [],
      },
      {
        opinions: {
          "inkling-2-small": "Only one saved opinion",
        },
        reviews: {},
        verdict: "Broken verdict",
      }
    );

    const skipProgress = [];
    const mixedSkipRes = await benchmarkChairman({
      dataRoot,
      config,
      last: 2,
      apiKey: "test-key",
      baseUrl: "https://api.enmaas.devshift.net",
      onProgress: (msg) => skipProgress.push(msg),
      callModelFn: makeValidBenchMock(),
    });
    assert.deepEqual(
      mixedSkipRes.entries.map((e) => e.run_id),
      ["council-3007-good"]
    );
    assert.ok(
      skipProgress.some((m) => /council-3008-broken/.test(m)),
      "Skip must be narrated via progress"
    );

    await assert.rejects(
      () =>
        benchmarkChairman({
          dataRoot,
          config,
          runId: "council-3008-broken",
          apiKey: "test-key",
          baseUrl: "https://api.enmaas.devshift.net",
          callModelFn: makeValidBenchMock(),
        }),
      /No benchmarkable runs/i
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});
