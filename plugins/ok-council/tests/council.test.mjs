import test from "node:test";
import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILTIN_PRESETS, loadConfig, resolvePreset } from "../lib/config.mjs";
import {
  buildOpinionPrompt,
  buildReviewPrompt,
  buildChairmanPrompt,
  parseReviewScores,
  extractSources,
} from "../lib/prompts.mjs";
import {
  loadRuns,
  countPresetRuns,
  saveCouncilRun,
  loadRunArtifacts,
} from "../lib/storage.mjs";
import { formatDurationMs, runCouncil } from "../lib/council.mjs";

const SAMPLE_VERDICT = (sourcesLine) =>
  [
    "## Where the Council Agrees",
    "All advisors agree on streaming SSE over EnMaaS with 600s timeouts.",
    "",
    "## Where the Council Clashes",
    "Advisors differed on default retry granularity.",
    "",
    "## Blind Spots Caught",
    "Peer review caught self-score bias and split UTF-8 chunk framing.",
    "",
    "## Recommendation",
    "Adopt zero-dependency Node ESM modules backed by JSONL logs.",
    "",
    "## First Next Step",
    "Implement the 3-phase orchestrator and run unit tests.",
    "",
    "## Sources",
    sourcesLine,
  ].join("\n");

function makeMockCallModel({ sourceModels = [] } = {}) {
  const stats = { activeCalls: 0, maxConcurrentPhase1: 0 };

  const callModelFn = async (modelSpec, prompt) => {
    const isPhase3 = prompt.includes("## Where the Council Agrees");
    const isPhase2 =
      !isPhase3 && prompt.includes("Response A") && prompt.includes('"scores"');

    if (!isPhase2 && !isPhase3) {
      stats.activeCalls += 1;
      stats.maxConcurrentPhase1 = Math.max(
        stats.maxConcurrentPhase1,
        stats.activeCalls
      );
      await new Promise((r) => setTimeout(r, 15));
      stats.activeCalls -= 1;
      return {
        ok: true,
        text: `Opinion from ${modelSpec.name}: propose event-driven JSONL pipeline.`,
        tokensIn: 100,
        tokensOut: 200,
        latencyMs: 25,
        error: null,
      };
    }

    if (isPhase2) {
      // Extract all Response <letter> entries from prompt and score every
      // letter (including self!)
      const letters = [...prompt.matchAll(/###?\s*Response\s+([A-Z])\b/g)].map(
        (m) => m[1]
      );
      const scores = {};
      for (const letter of letters) {
        scores[letter] = { accuracy: 8, insight: 9 };
      }
      // Pick letter A so one reviewer picks itself (-> null) and others pick
      // A's owner
      const reviewJson = JSON.stringify({ scores, strongest: "A" });
      return {
        ok: true,
        text: `Critique by ${modelSpec.name}: solid trade-offs.\n\`\`\`json\n${reviewJson}\n\`\`\``,
        tokensIn: 300,
        tokensOut: 120,
        latencyMs: 30,
        error: null,
      };
    }

    // Phase 3 Chairman synthesis
    return {
      ok: true,
      text: SAMPLE_VERDICT(
        `- Synthesized by ${modelSpec.name} drawing on ${sourceModels.join(", ")}.`
      ),
      tokensIn: 500,
      tokensOut: 350,
      latencyMs: 40,
      error: null,
    };
  };

  return { callModelFn, stats };
}

test("prompts & parseReviewScores: fenced/bare JSON extraction, clamping 1..10, dropping ownLetter, missing JSON safety", () => {
  const opPrompt = buildOpinionPrompt("Should we use SQLite or JSONL?", 4);
  assert.match(opPrompt, /Should we use SQLite or JSONL\?/);
  assert.match(opPrompt, /4/);

  const revPrompt = buildReviewPrompt("Should we use SQLite or JSONL?", [
    { letter: "A", text: "Use SQLite WAL." },
    { letter: "B", text: "Use append-only JSONL." },
    { letter: "C", text: "Use Postgres." },
  ]);
  assert.match(revPrompt, /Response A/);
  assert.match(revPrompt, /Response B/);
  assert.match(revPrompt, /Response C/);
  assert.match(revPrompt, /```json/);
  assert.match(revPrompt, /"scores"/);
  assert.match(revPrompt, /"strongest"/);

  const chairPrompt = buildChairmanPrompt(
    "Should we use SQLite or JSONL?",
    [
      { name: "claude-sonnet-5.5", text: "Opinion 1" },
      { name: "gpt-6-luna", text: "Opinion 2" },
    ],
    [{ reviewer: "claude-sonnet-5.5", text: "Critique 1" }],
    { "claude-sonnet-5.5": "A", "gpt-6-luna": "B" }
  );
  for (const heading of [
    "## Where the Council Agrees",
    "## Where the Council Clashes",
    "## Blind Spots Caught",
    "## Recommendation",
    "## First Next Step",
    "## Sources",
  ]) {
    assert.ok(
      chairPrompt.includes(heading),
      `Expected chairman prompt to request ${heading}`
    );
  }

  // 1. Fenced JSON amidst prose + earlier decoy JSON + clamping 0/14 + dropping ownLetter ("B")
  const noisyFenced = [
    "Strongest response is B, though A is solid.",
    'Note: config example `{"retry": 1, "nested": {"x": true}}` in A had a minor flaw.',
    'Draft scores (superseded): {"scores":{"A":{"accuracy":3,"insight":3}},"strongest":"A"}',
    "```json",
    JSON.stringify({
      scores: {
        A: { accuracy: 0, insight: 14 },
        B: { accuracy: 10, insight: 10 },
        C: { accuracy: 8, insight: 7 },
        Z: { accuracy: 9, insight: 9 },
      },
      strongest: "B",
    }),
    "```",
    "Hope this review helps!",
  ].join("\n");

  const parsedFenced = parseReviewScores(noisyFenced, ["A", "B", "C"], "B");
  assert.deepEqual(parsedFenced, {
    scores: {
      A: { accuracy: 1, insight: 10 },
      C: { accuracy: 8, insight: 7 },
    },
    // Reviewer B picked itself ("B"), so strongest must be dropped to null
    strongest: null,
  });

  // 2. Bare JSON without fences + valid non-self strongest pick
  const bareJsonReview =
    'Response C caught the latency trap. {"scores":{"A":{"accuracy":6,"insight":5},"B":{"accuracy":9,"insight":9},"C":{"accuracy":9,"insight":10}},"strongest":"C"} Done.';
  const parsedBare = parseReviewScores(bareJsonReview, ["A", "B", "C"], "A");
  assert.deepEqual(parsedBare, {
    scores: {
      B: { accuracy: 9, insight: 9 },
      C: { accuracy: 9, insight: 10 },
    },
    strongest: "C",
  });

  // 3. Missing or broken JSON preserves workflow without throwing
  const proseOnly =
    "Response A is strongest; Response B missed network partition edge cases.";
  assert.deepEqual(parseReviewScores(proseOnly, ["A", "B"], "A"), {
    scores: {},
    strongest: null,
  });
  assert.deepEqual(
    parseReviewScores("```json\n{broken json\n```", ["A", "B"], "A"),
    { scores: {}, strongest: null }
  );

  // 4. extractSources scopes to ## Sources when present
  const verdict = [
    "## Where the Council Clashes",
    "gpt-6-luna disagreed with gemini-4-neon on caching.",
    "## Sources",
    "- Primary synthesis from `claude-sonnet-5.5` and **inkling-2-small**.",
  ].join("\n");
  assert.deepEqual(
    extractSources(verdict, [
      "claude-sonnet-5.5",
      "gpt-6-luna",
      "gemini-4-neon",
      "inkling-2-small",
    ]),
    ["claude-sonnet-5.5", "inkling-2-small"]
  );
});

test("storage: multiline Ukrainian query with quotes/backticks round-trips as single JSONL line and skips corrupt lines", () => {
  const dataRoot = mkdtempSync(join(tmpdir(), "ok-council-storage-"));
  try {
    const ukrainianQuery = [
      'Питання: як організувати "ротацію" голови ради (`chairman: "rotate"`)?',
      "Рядок 2 із лапками 'одинарними', \"подвійними\" та `зворотними`.",
      "Рядок 3: перевірка цілісності JSONL — без розривів рядків!",
    ].join("\n");

    const record1 = {
      schema_version: 1,
      run_id: "council-1700000000001-a1b2c3",
      timestamp: "2026-12-14T10:00:00.000Z",
      preset: "hosted",
      chairman: "inkling-2-small",
      chairman_fallback: false,
      query: ukrainianQuery,
      review_mode: "peer",
      anon_map: {
        "inkling-2-small": "A",
        "muse-spark-open": "B",
        "glm-5.3": "C",
      },
      models: [],
      peer_scores: {},
      strongest_picks: {},
      chairman_source_models: ["inkling-2-small"],
    };

    saveCouncilRun(dataRoot, record1, {
      opinions: { "inkling-2-small": "Думка 1\nДеталі" },
      reviews: { "muse-spark-open": "Огляд 1" },
      verdict: SAMPLE_VERDICT("- inkling-2-small"),
    });

    const jsonlPath = join(dataRoot, "logs", "councils.jsonl");
    const rawJsonl = readFileSync(jsonlPath, "utf8");
    const nonEmptyLines = rawJsonl.split("\n").filter((l) => l.length > 0);
    assert.equal(
      nonEmptyLines.length,
      1,
      "Multiline Ukrainian query must serialize as a single JSONL line"
    );

    // Inject blank lines + corrupt line + second preset record
    appendFileSync(
      jsonlPath,
      "\n   \n{corrupt-json-line-without-closing-brace\n",
      "utf8"
    );

    const record2 = {
      ...record1,
      run_id: "council-1700000000002-d4e5f6",
      preset: "balanced",
      chairman: "claude-sonnet-5.5",
    };
    saveCouncilRun(dataRoot, record2, {
      opinions: { "claude-sonnet-5.5": "Opinion A" },
      reviews: {},
      verdict: SAMPLE_VERDICT("- claude-sonnet-5.5"),
    });

    const warnings = [];
    const allRuns = loadRuns(dataRoot, { onWarn: (msg) => warnings.push(msg) });
    assert.equal(allRuns.length, 2);
    assert.equal(warnings.length, 1);
    assert.equal(allRuns[0].query, ukrainianQuery);
    assert.equal(allRuns[1].preset, "balanced");

    assert.equal(countPresetRuns(dataRoot, "hosted"), 1);
    assert.equal(countPresetRuns(dataRoot, "balanced"), 1);
    assert.equal(countPresetRuns(dataRoot, "frontier"), 0);

    const artifacts = loadRunArtifacts(dataRoot, record1.run_id);
    assert.deepEqual(artifacts.opinions, {
      "inkling-2-small": "Думка 1\nДеталі",
    });
    assert.deepEqual(artifacts.reviews, { "muse-spark-open": "Огляд 1" });
    assert.match(artifacts.verdict, /## Where the Council Agrees/);
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test("runCouncil: 4-model hosted (parallel Phase 1, Phase 2 peer review, self-score exclusion, Chairman rotation) and 4-model balanced", async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), "ok-council-orch-"));
  try {
    const cfg = loadConfig({ dataRoot, env: {} });
    const hostedPreset = resolvePreset(cfg, "hosted");
    const balancedPreset = resolvePreset(cfg, "balanced");

    // Track concurrency in Phase 1 to prove parallel dispatch
    const mock = makeMockCallModel({
      sourceModels: [
        ...hostedPreset.models.map((m) => m.name),
        ...balancedPreset.models.map((m) => m.name),
      ],
    });

    // Run 4 consecutive `hosted` sessions to verify rotation across all 4 models
    const chairmen = [];
    for (let i = 0; i < 4; i++) {
      mock.stats.maxConcurrentPhase1 = 0;
      const res = await runCouncil({
        query: `Hosted architecture question #${i + 1}`,
        preset: hostedPreset,
        dataRoot,
        apiKey: "test-key",
        baseUrl: "https://api.enmaas.devshift.net",
        callModelFn: mock.callModelFn,
      });

      assert.equal(
        mock.stats.maxConcurrentPhase1,
        4,
        "All 4 hosted models must run concurrently in Phase 1"
      );
      assert.match(res.runId, /^council-\d+-[0-9a-f]{6}$/);
      assert.equal(res.record.schema_version, 1);
      assert.equal(res.record.preset, "hosted");
      assert.equal(res.record.review_mode, "peer");
      assert.equal(res.record.chairman_fallback, false);
      chairmen.push(res.record.chairman);

      // Every healthy model must have exactly 3 peer scores (4 models minus self-score!)
      for (const m of hostedPreset.models) {
        const ps = res.record.peer_scores[m.name];
        assert.ok(ps, `Missing peer_scores entry for ${m.name}`);
        assert.equal(ps.accuracy.length, 3);
        assert.equal(ps.insight.length, 3);
        assert.equal(
          ps.by_reviewer[m.name],
          undefined,
          `Self-score must be excluded for ${m.name}`
        );
      }

      // Reviewer assigned to letter "A" picked "A" (itself) -> must be null; others -> owner of "A"
      const ownerOfA = Object.entries(res.record.anon_map).find(
        ([, letter]) => letter === "A"
      )[0];
      for (const m of hostedPreset.models) {
        if (m.name === ownerOfA) {
          assert.equal(res.record.strongest_picks[m.name], null);
        } else {
          assert.equal(res.record.strongest_picks[m.name], ownerOfA);
        }
      }

      // Verify token summing across phases: non-chairman ran Phase 1 + Phase 2 (400 in / 320 out);
      // chairman ran Phase 1 + Phase 2 + Phase 3 (900 in / 670 out).
      for (const mRec of res.record.models) {
        assert.equal(mRec.failed, false);
        assert.equal(mRec.failure_reason, null);
        assert.equal(mRec.latency_ms, 25);
        if (mRec.name === res.record.chairman) {
          assert.equal(mRec.tokens_in, 900);
          assert.equal(mRec.tokens_out, 670);
        } else {
          assert.equal(mRec.tokens_in, 400);
          assert.equal(mRec.tokens_out, 320);
        }
      }

      // Artifact files exist on disk
      const runDir = join(dataRoot, "logs", "responses", res.runId);
      assert.equal(existsSync(join(runDir, "opinions.json")), true);
      assert.equal(existsSync(join(runDir, "reviews.json")), true);
      assert.equal(existsSync(join(runDir, "verdict.md")), true);

      // Rendered Markdown contains preset, Chairman, run_id, and verdict sections
      assert.ok(res.markdown.includes("hosted"));
      assert.ok(res.markdown.includes(res.record.chairman));
      assert.ok(res.markdown.includes(res.runId));
      assert.ok(res.markdown.includes("## Where the Council Agrees"));
      assert.ok(res.markdown.includes("## Recommendation"));
    }

    assert.deepEqual(
      chairmen,
      BUILTIN_PRESETS.hosted.models.map((m) => m.name),
      "Chairman must rotate across consecutive hosted runs via countPresetRuns"
    );

    // Run 4-model `balanced` preset
    mock.stats.maxConcurrentPhase1 = 0;
    const balancedRes = await runCouncil({
      query: "Balanced 4-model architecture tradeoff",
      preset: balancedPreset,
      dataRoot,
      apiKey: "test-key",
      baseUrl: "https://api.enmaas.devshift.net",
      callModelFn: mock.callModelFn,
    });
    assert.equal(
      mock.stats.maxConcurrentPhase1,
      4,
      "All 4 balanced models must run concurrently in Phase 1"
    );
    assert.equal(balancedRes.record.review_mode, "peer");
    assert.equal(
      balancedRes.record.chairman,
      balancedPreset.models[0].name
    );
    for (const m of balancedPreset.models) {
      assert.equal(balancedRes.record.peer_scores[m.name].accuracy.length, 3);
      assert.equal(
        balancedRes.record.peer_scores[m.name].by_reviewer[m.name],
        undefined
      );
    }
    assert.deepEqual(
      balancedRes.record.chairman_source_models,
      balancedPreset.models.map((m) => m.name)
    );
    assert.equal(countPresetRuns(dataRoot, "hosted"), 4);
    assert.equal(countPresetRuns(dataRoot, "balanced"), 1);
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test("runCouncil: Phase 1/Phase 3 Chairman fallback, 2-survivor review skip, and <2 quorum error", async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), "ok-council-fallback-"));
  try {
    const cfg = loadConfig({ dataRoot, env: {} });
    const hostedPreset = resolvePreset(cfg, "hosted");
    const balancedPreset = resolvePreset(cfg, "balanced");
    const frontierPreset = resolvePreset(cfg, "frontier");

    // Case A: Pinned Chairman + one more model fail in Phase 1 (4-model preset -> 2 healthy -> skips Phase 2, falls back in Phase 3)
    const phase1PinnedFailRes = await runCouncil({
      query: "What happens when pinned chairman fails Phase 1?",
      preset: hostedPreset,
      chairmanOverride: "inkling-2-small",
      dataRoot,
      apiKey: "test-key",
      baseUrl: "https://api.enmaas.devshift.net",
      callModelFn: async (modelSpec, prompt) => {
        const isPhase3 = prompt.includes("## Where the Council Agrees");
        const isPhase2 =
          !isPhase3 && prompt.includes("Response A") && prompt.includes('"scores"');
        if (isPhase2) {
          throw new Error("Phase 2 should be skipped when only 2 models survive");
        }
        if (
          !isPhase3 &&
          (modelSpec.name === "inkling-2-small" ||
            modelSpec.name === "muse-spark-open")
        ) {
          return {
            ok: false,
            text: "",
            tokensIn: null,
            tokensOut: null,
            latencyMs: 50,
            error: "HTTP 503: upstream overloaded",
          };
        }
        if (isPhase3) {
          return {
            ok: true,
            text: SAMPLE_VERDICT("- glm-5.3\n- ergo"),
            tokensIn: 200,
            tokensOut: 150,
            latencyMs: 30,
            error: null,
          };
        }
        return {
          ok: true,
          text: `Opinion from ${modelSpec.name}`,
          tokensIn: 80,
          tokensOut: 90,
          latencyMs: 20,
          error: null,
        };
      },
    });

    assert.equal(phase1PinnedFailRes.record.review_mode, "skipped");
    assert.equal(phase1PinnedFailRes.record.chairman, "glm-5.3");
    assert.equal(phase1PinnedFailRes.record.chairman_fallback, true);
    const failedRec = phase1PinnedFailRes.record.models.find(
      (m) => m.name === "inkling-2-small"
    );
    assert.equal(failedRec.failed, true);
    assert.match(failedRec.failure_reason, /503/);
    const failedRec2 = phase1PinnedFailRes.record.models.find(
      (m) => m.name === "muse-spark-open"
    );
    assert.equal(failedRec2.failed, true);
    assert.match(failedRec2.failure_reason, /503/);
    assert.match(phase1PinnedFailRes.markdown, /inkling-2-small/);

    // Case A2: Rotating Chairman where preset.models[0] fails Phase 1 -> next healthy model synthesizes
    const rotatePhase1FailRes = await runCouncil({
      query: "What happens when rotating preset loses model 0 in Phase 1?",
      preset: frontierPreset,
      dataRoot,
      apiKey: "test-key",
      baseUrl: "https://api.enmaas.devshift.net",
      callModelFn: async (modelSpec, prompt) => {
        const isPhase3 = prompt.includes("## Where the Council Agrees");
        const isPhase2 =
          !isPhase3 && prompt.includes("Response A") && prompt.includes('"scores"');
        if (!isPhase2 && !isPhase3 && modelSpec.name === "claude-opus-5.5") {
          return {
            ok: false,
            text: "",
            tokensIn: null,
            tokensOut: null,
            latencyMs: 10,
            error: "HTTP 500: internal error",
          };
        }
        if (isPhase2) {
          return {
            ok: true,
            text: '```json\n{"scores":{"A":{"accuracy":8,"insight":8}},"strongest":"A"}\n```',
            tokensIn: 100,
            tokensOut: 50,
            latencyMs: 10,
            error: null,
          };
        }
        if (isPhase3) {
          return {
            ok: true,
            text: SAMPLE_VERDICT(`- ${modelSpec.name}`),
            tokensIn: 200,
            tokensOut: 100,
            latencyMs: 15,
            error: null,
          };
        }
        return {
          ok: true,
          text: `Opinion by ${modelSpec.name}`,
          tokensIn: 50,
          tokensOut: 60,
          latencyMs: 10,
          error: null,
        };
      },
    });
    // priorRuns for frontier was 0 -> startIdx = 0 % 3 = 0 -> next healthy model gpt-6.2-astra synthesizes
    assert.equal(rotatePhase1FailRes.record.chairman, "gpt-6.2-astra");
    assert.equal(rotatePhase1FailRes.record.chairman_fallback, false);
    assert.equal(rotatePhase1FailRes.record.review_mode, "peer");

    // Case B: Scheduled Chairman succeeds in Phase 1 & 2, then FAILS in Phase 3 -> retries next healthy model
    const phase3Attempts = [];
    const phase3FallbackRes = await runCouncil({
      query: "What happens when selected Chairman errors during Phase 3?",
      preset: balancedPreset,
      dataRoot,
      apiKey: "test-key",
      baseUrl: "https://api.enmaas.devshift.net",
      callModelFn: async (modelSpec, prompt) => {
        const isPhase2 = prompt.includes("Response A") && prompt.includes('"scores"');
        const isPhase3 = prompt.includes("## Where the Council Agrees");

        if (isPhase3) {
          phase3Attempts.push(modelSpec.name);
          if (modelSpec.name === "claude-sonnet-5.5") {
            return {
              ok: false,
              text: "",
              tokensIn: null,
              tokensOut: null,
              latencyMs: 100,
              error: "Request timed out after 600000ms",
            };
          }
          return {
            ok: true,
            text: SAMPLE_VERDICT(`- ${modelSpec.name}`),
            tokensIn: 400,
            tokensOut: 250,
            latencyMs: 45,
            error: null,
          };
        }

        if (isPhase2) {
          return {
            ok: true,
            text: 'Good options.\n```json\n{"scores":{"A":{"accuracy":8,"insight":8},"B":{"accuracy":7,"insight":7}},"strongest":"A"}\n```',
            tokensIn: 150,
            tokensOut: 80,
            latencyMs: 20,
            error: null,
          };
        }

        return {
          ok: true,
          text: `Phase 1 opinion by ${modelSpec.name}`,
          tokensIn: 100,
          tokensOut: 120,
          latencyMs: 15,
          error: null,
        };
      },
    });

    assert.deepEqual(phase3Attempts, ["claude-sonnet-5.5", "gpt-6-luna"]);
    assert.equal(phase3FallbackRes.record.chairman, "gpt-6-luna");
    assert.equal(phase3FallbackRes.record.chairman_fallback, true);
    assert.equal(phase3FallbackRes.record.review_mode, "peer");

    // Case B2: All healthy candidates fail Phase 3 -> throws actionable error
    await assert.rejects(
      () =>
        runCouncil({
          query: "What happens when every Chairman candidate fails Phase 3?",
          preset: hostedPreset,
          skipReview: true,
          dataRoot,
          apiKey: "test-key",
          baseUrl: "https://api.enmaas.devshift.net",
          callModelFn: async (modelSpec, prompt) => {
            if (prompt.includes("## Where the Council Agrees")) {
              return {
                ok: false,
                text: "",
                tokensIn: null,
                tokensOut: null,
                latencyMs: 30,
                error: `Phase 3 failure on ${modelSpec.name}`,
              };
            }
            return {
              ok: true,
              text: `Opinion from ${modelSpec.name}`,
              tokensIn: 40,
              tokensOut: 50,
              latencyMs: 10,
              error: null,
            };
          },
        }),
      (err) => {
        assert.match(err.message, /Phase 3/i);
        assert.match(err.message, /inkling-2-small/);
        assert.match(err.message, /muse-spark-open/);
        assert.match(err.message, /glm-5\.3/);
        assert.match(err.message, /ergo/);
        return true;
      }
    );

    // Case C: < 2 models survive Phase 1 -> throws actionable error listing per-model failures
    await assert.rejects(
      () =>
        runCouncil({
          query: "Will quorum check reject <2 healthy models?",
          preset: hostedPreset,
          dataRoot,
          apiKey: "test-key",
          baseUrl: "https://api.enmaas.devshift.net",
          callModelFn: async (modelSpec) => {
            if (modelSpec.name === "inkling-2-small") {
              return {
                ok: true,
                text: "Lone surviving opinion",
                tokensIn: 50,
                tokensOut: 60,
                latencyMs: 10,
                error: null,
              };
            }
            return {
              ok: false,
              text: "",
              tokensIn: null,
              tokensOut: null,
              latencyMs: 12,
              error:
                modelSpec.name === "muse-spark-open"
                  ? "HTTP 502: Bad Gateway"
                  : "Request timed out after 600000ms",
            };
          },
        }),
      (err) => {
        assert.match(err.message, /fewer than 2|at least 2/i);
        assert.match(err.message, /muse-spark-open/);
        assert.match(err.message, /HTTP 502: Bad Gateway/);
        assert.match(err.message, /glm-5\.3/);
        assert.match(err.message, /ergo/);
        assert.match(err.message, /Request timed out after 600000ms/);
        return true;
      }
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test("runCouncil emits per-model progress events with timings and phase summaries", async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), "ok-council-progress-"));
  try {
    const cfg = loadConfig({ dataRoot, env: {} });
    const hostedPreset = resolvePreset(cfg, "hosted");
    const mock = makeMockCallModel({
      sourceModels: hostedPreset.models.map((m) => m.name),
    });
    const events = [];

    await runCouncil({
      query: "Does the council narrate progress?",
      preset: hostedPreset,
      dataRoot,
      apiKey: "test-key",
      baseUrl: "https://api.enmaas.devshift.net",
      callModelFn: mock.callModelFn,
      onProgress: (m) => events.push(m),
    });

    const startedPhase1 = events.filter((m) =>
      /^Phase 1: .+ started$/.test(m)
    );
    assert.equal(
      startedPhase1.length,
      4,
      "one started line per preset model"
    );
    const donePhase1 = events.filter((m) =>
      /^Phase 1: .+ done in \d+s$/.test(m)
    );
    assert.equal(donePhase1.length, 4);
    assert.ok(
      events.some((m) =>
        /^Phase 1: complete — 4\/4 healthy in \d+(s|m\d+s)$/.test(m)
      )
    );

    const startedPhase2 = events.filter((m) =>
      /^Phase 2: .+ started$/.test(m)
    );
    assert.equal(startedPhase2.length, 4);
    const donePhase2 = events.filter((m) =>
      /^Phase 2: .+ done in \d+s$/.test(m)
    );
    assert.equal(donePhase2.length, 4);
    assert.ok(
      events.some((m) => /^Phase 2: complete in \d+(s|m\d+s)$/.test(m))
    );

    assert.ok(events.some((m) => /^Phase 3: .+ started$/.test(m)));
    assert.ok(
      events.some((m) => /^Phase 3: Chairman .+ done in \d+s$/.test(m))
    );
    assert.ok(
      events.some((m) => /^Phase 3: complete in \d+(s|m\d+s)$/.test(m))
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test("runCouncil reports a failing model and a failing chairman with timings", async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), "ok-council-progress-fail-"));
  try {
    const cfg = loadConfig({ dataRoot, env: {} });
    const hostedPreset = resolvePreset(cfg, "hosted");
    const mock = makeMockCallModel({
      sourceModels: hostedPreset.models.map((m) => m.name),
    });
    const events = [];

    await runCouncil({
      query: "Does the council report failures with timings?",
      preset: hostedPreset,
      dataRoot,
      apiKey: "test-key",
      baseUrl: "https://api.enmaas.devshift.net",
      callModelFn: async (modelSpec, prompt) => {
        const isPhase3 = prompt.includes("## Where the Council Agrees");
        const isPhase2 =
          !isPhase3 &&
          prompt.includes("Response A") &&
          prompt.includes('"scores"');

        if (!isPhase2 && !isPhase3 && modelSpec.name === "inkling-2-small") {
          return {
            ok: false,
            text: "",
            tokensIn: null,
            tokensOut: null,
            latencyMs: 50,
            error: "HTTP 503: upstream overloaded",
          };
        }
        if (isPhase3 && modelSpec.name === "muse-spark-open") {
          return {
            ok: false,
            text: "",
            tokensIn: null,
            tokensOut: null,
            latencyMs: 40,
            error: "Request timed out after 600000ms",
          };
        }
        return mock.callModelFn(modelSpec, prompt);
      },
      onProgress: (m) => events.push(m),
    });

    assert.ok(
      events.some(
        (m) =>
          /failed in \d+s: /.test(m) &&
          m.includes("HTTP 503: upstream overloaded")
      ),
      `Expected a Phase-1 failure line with reason, got: ${events.join(" | ")}`
    );
    assert.ok(
      events.some((m) => /^Phase 3: Chairman .+ failed in \d+s$/.test(m)),
      `Expected a Phase-3 chairman failure line, got: ${events.join(" | ")}`
    );
    // The next healthy candidate still synthesizes and the phase completes.
    assert.ok(
      events.some((m) => /^Phase 3: Chairman .+ done in \d+s$/.test(m))
    );
    assert.ok(
      events.some((m) => /^Phase 3: complete in \d+(s|m\d+s)$/.test(m))
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test("formatDurationMs carries a sub-minute duration that rounds to 60s into minutes", () => {
  assert.equal(formatDurationMs(59_600), "1m0s");
});
