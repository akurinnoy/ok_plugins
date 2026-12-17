import { createHash } from "node:crypto";
import { DEFAULT_TIMEOUT_MS } from "./config.mjs";
import { callModel } from "./enmaas.mjs";
import {
  buildOpinionPrompt,
  buildReviewPrompt,
  buildChairmanPrompt,
  parseReviewScores,
  extractSources,
} from "./prompts.mjs";
import {
  countPresetRuns,
  generateRunId,
  saveCouncilRun,
} from "./storage.mjs";

export function seededShuffle(items, seed) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const digest = createHash("sha256")
      .update(`${seed}:${i}`)
      .digest();
    const rand = digest.readUInt32BE(0);
    const j = rand % (i + 1);
    const tmp = copy[i];
    copy[i] = copy[j];
    copy[j] = tmp;
  }
  return copy;
}

function isHealthyResponse(res) {
  return (
    Boolean(res?.ok) &&
    typeof res.text === "string" &&
    res.text.trim().length > 0
  );
}

export function formatDurationMs(ms) {
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  return `${Math.floor(totalSeconds / 60)}m${totalSeconds % 60}s`;
}

function renderCouncilMarkdown(record, verdictText) {
  const healthyNames = record.models
    .filter((m) => !m.failed)
    .map((m) => m.name);
  const failedModels = record.models.filter((m) => m.failed);

  const chairmanLabel = record.chairman_fallback
    ? `${record.chairman} (fallback)`
    : record.chairman;

  const headerLines = [
    "# Council Verdict",
    "",
    `- **Run ID:** \`${record.run_id}\``,
    `- **Preset:** \`${record.preset}\``,
    `- **Chairman:** \`${chairmanLabel}\``,
    `- **Review Mode:** \`${record.review_mode}\``,
    `- **Panel:** ${healthyNames.map((n) => `\`${n}\``).join(", ")}`,
  ];

  if (failedModels.length > 0) {
    const failedSummary = failedModels
      .map((m) => `\`${m.name}\` (${m.failure_reason ?? "failed"})`)
      .join(", ");
    headerLines.push(`- **Failed Models:** ${failedSummary}`);
  }

  return [...headerLines, "", "---", "", verdictText.trim(), ""].join("\n");
}

export async function runCouncil(opts = {}) {
  const query = typeof opts.query === "string" ? opts.query : "";
  if (query.trim().length === 0) {
    throw new Error("runCouncil requires a non-empty query string");
  }

  const preset = opts.preset;
  if (
    !preset ||
    typeof preset !== "object" ||
    typeof preset.name !== "string" ||
    !Array.isArray(preset.models) ||
    preset.models.length < 2
  ) {
    throw new Error(
      "runCouncil requires a valid preset with at least 2 models"
    );
  }

  const dataRoot = opts.dataRoot;
  if (typeof dataRoot !== "string" || dataRoot.trim().length === 0) {
    throw new Error("runCouncil requires a non-empty dataRoot path");
  }

  const chairmanTarget = String(
    opts.chairmanOverride ?? preset.chairman ?? "rotate"
  ).trim();
  const pinnedModelInPreset =
    chairmanTarget === "rotate"
      ? null
      : preset.models.find(
          (m) => m.name === chairmanTarget || m.modelId === chairmanTarget
        );

  if (chairmanTarget !== "rotate" && !pinnedModelInPreset) {
    throw new Error(
      `Unknown chairman "${chairmanTarget}" for preset "${preset.name}". Expected "rotate" or one of: ${preset.models
        .map((m) => m.name)
        .join(", ")}`
    );
  }

  const callModelFn = opts.callModelFn ?? callModel;
  const onProgress =
    typeof opts.onProgress === "function" ? opts.onProgress : () => {};
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const apiKey = opts.apiKey;
  const baseUrl = opts.baseUrl;

  const runId = generateRunId();
  const timestamp = new Date().toISOString();

  // Track cumulative token usage across all phases per model name
  const tokenStats = new Map();
  for (const m of preset.models) {
    tokenStats.set(m.name, {
      inSum: 0,
      sawIn: false,
      outSum: 0,
      sawOut: false,
    });
  }

  const recordModelUsage = (modelName, res) => {
    const stat = tokenStats.get(modelName);
    if (!stat || !res) {
      return;
    }
    if (typeof res.tokensIn === "number" && Number.isFinite(res.tokensIn)) {
      stat.inSum += res.tokensIn;
      stat.sawIn = true;
    }
    if (typeof res.tokensOut === "number" && Number.isFinite(res.tokensOut)) {
      stat.outSum += res.tokensOut;
      stat.sawOut = true;
    }
  };

  // Phase 1: Parallel First Opinions
  const phase1StartedAt = Date.now();
  onProgress(
    `Phase 1: requesting first opinions from ${preset.models.length} models (${preset.name})...`
  );
  const opinionPrompt = buildOpinionPrompt(query, preset.models.length);
  const phase1Entries = await Promise.all(
    preset.models.map(async (model) => {
      onProgress(`Phase 1: ${model.name} started`);
      const t0 = Date.now();
      const res = await callModelFn(model, opinionPrompt, {
        apiKey,
        baseUrl,
        timeoutMs: model.timeoutMs ?? timeoutMs,
      });
      const secs = Math.round((Date.now() - t0) / 1000);
      recordModelUsage(model.name, res);
      const healthy = isHealthyResponse(res);
      if (healthy) {
        onProgress(`Phase 1: ${model.name} done in ${secs}s`);
      } else {
        onProgress(
          `Phase 1: ${model.name} failed in ${secs}s: ${
            res?.error || "empty response"
          }`
        );
      }
      return {
        model,
        res,
        healthy,
      };
    })
  );

  const healthyPhase1 = phase1Entries.filter((entry) => entry.healthy);
  onProgress(
    `Phase 1: complete — ${healthyPhase1.length}/${
      preset.models.length
    } healthy in ${formatDurationMs(Date.now() - phase1StartedAt)}`
  );
  if (healthyPhase1.length < 2) {
    const diagnostics = phase1Entries
      .map((entry) => {
        if (entry.healthy) {
          return `- ${entry.model.name}: ok`;
        }
        const reason = entry.res?.error || "Empty response in Phase 1";
        return `- ${entry.model.name}: FAILED (${reason})`;
      })
      .join("\n");
    throw new Error(
      `Council aborted: fewer than 2 models succeeded in Phase 1 (${healthyPhase1.length}/${preset.models.length} healthy).\n${diagnostics}`
    );
  }

  const healthyModels = healthyPhase1.map((entry) => entry.model);
  const opinionsArtifact = {};
  for (const entry of healthyPhase1) {
    opinionsArtifact[entry.model.name] = entry.res.text;
  }

  // Deterministic anonymization seeded by runId
  const shuffledHealthy = seededShuffle(healthyPhase1, runId);
  const anonEntries = shuffledHealthy.map((entry, idx) => ({
    letter: String.fromCharCode(65 + idx),
    model: entry.model,
    text: entry.res.text,
  }));

  const anonMap = {};
  const letterToModelName = {};
  const validLetters = [];
  for (const item of anonEntries) {
    anonMap[item.model.name] = item.letter;
    letterToModelName[item.letter] = item.model.name;
    validLetters.push(item.letter);
  }

  // Phase 2: Blind Peer Review (runs when >= 3 healthy responses & !skipReview)
  const shouldRunReview = !opts.skipReview && healthyModels.length >= 3;
  const reviewMode = shouldRunReview ? "peer" : "skipped";
  const reviewsArtifact = {};
  const peerScores = {};
  const strongestPicks = {};
  const reviewsForChairman = [];

  if (shouldRunReview) {
    const phase2StartedAt = Date.now();
    onProgress(
      `Phase 2: running blind peer review across ${healthyModels.length} models...`
    );
    for (const m of healthyModels) {
      peerScores[m.name] = {
        accuracy: [],
        insight: [],
        by_reviewer: {},
      };
    }

    const reviewPrompt = buildReviewPrompt(
      query,
      anonEntries.map(({ letter, text }) => ({ letter, text }))
    );

    const phase2Entries = await Promise.all(
      healthyModels.map(async (reviewerModel) => {
        onProgress(`Phase 2: ${reviewerModel.name} started`);
        const t0 = Date.now();
        const res = await callModelFn(reviewerModel, reviewPrompt, {
          apiKey,
          baseUrl,
          timeoutMs: reviewerModel.timeoutMs ?? timeoutMs,
        });
        const secs = Math.round((Date.now() - t0) / 1000);
        recordModelUsage(reviewerModel.name, res);
        const healthy = isHealthyResponse(res);
        if (healthy) {
          onProgress(`Phase 2: ${reviewerModel.name} done in ${secs}s`);
        } else {
          onProgress(
            `Phase 2: ${reviewerModel.name} failed in ${secs}s: ${
              res?.error || "empty response"
            }`
          );
        }
        return {
          model: reviewerModel,
          res,
          healthy,
        };
      })
    );
    onProgress(
      `Phase 2: complete in ${formatDurationMs(Date.now() - phase2StartedAt)}`
    );

    for (const entry of phase2Entries) {
      const reviewerName = entry.model.name;
      if (!entry.healthy) {
        strongestPicks[reviewerName] = null;
        continue;
      }

      reviewsArtifact[reviewerName] = entry.res.text;
      reviewsForChairman.push({
        reviewer: reviewerName,
        text: entry.res.text,
      });

      const ownLetter = anonMap[reviewerName];
      const parsed = parseReviewScores(
        entry.res.text,
        validLetters,
        ownLetter
      );

      for (const [letter, scorePair] of Object.entries(parsed.scores)) {
        const targetName = letterToModelName[letter];
        if (!targetName || targetName === reviewerName) {
          continue;
        }
        peerScores[targetName].accuracy.push(scorePair.accuracy);
        peerScores[targetName].insight.push(scorePair.insight);
        peerScores[targetName].by_reviewer[reviewerName] = {
          accuracy: scorePair.accuracy,
          insight: scorePair.insight,
        };
      }

      const pickedTarget = parsed.strongest
        ? letterToModelName[parsed.strongest] ?? null
        : null;
      strongestPicks[reviewerName] =
        pickedTarget && pickedTarget !== reviewerName ? pickedTarget : null;
    }
  }

  // Phase 3: Chairman Selection & Fallback Synthesis
  const phase3StartedAt = Date.now();
  const priorRuns = countPresetRuns(dataRoot, preset.name);
  const startIdx = priorRuns % healthyModels.length;
  const rotatedHealthy = [
    ...healthyModels.slice(startIdx),
    ...healthyModels.slice(0, startIdx),
  ];

  let chairmanCandidates;
  let chairmanFallback = false;

  if (chairmanTarget === "rotate") {
    chairmanCandidates = rotatedHealthy;
  } else {
    const pinnedHealthy = healthyModels.find(
      (m) => m.name === pinnedModelInPreset.name
    );
    if (pinnedHealthy) {
      chairmanCandidates = [
        pinnedHealthy,
        ...rotatedHealthy.filter((m) => m.name !== pinnedHealthy.name),
      ];
    } else {
      chairmanCandidates = rotatedHealthy;
      chairmanFallback = true;
    }
  }

  const opinionsForChairman = healthyPhase1.map((entry) => ({
    name: entry.model.name,
    text: entry.res.text,
  }));
  const chairmanPrompt = buildChairmanPrompt(
    query,
    opinionsForChairman,
    reviewsForChairman,
    anonMap
  );

  let winningChairman = null;
  let verdictText = "";
  const phase3Failures = [];

  for (let idx = 0; idx < chairmanCandidates.length; idx++) {
    const candidate = chairmanCandidates[idx];
    onProgress(
      `Phase 3: synthesizing verdict with Chairman ${candidate.name}...`
    );
    onProgress(`Phase 3: ${candidate.name} started`);
    const t0 = Date.now();
    const res = await callModelFn(candidate, chairmanPrompt, {
      apiKey,
      baseUrl,
      timeoutMs: candidate.timeoutMs ?? timeoutMs,
    });
    const secs = Math.round((Date.now() - t0) / 1000);
    recordModelUsage(candidate.name, res);

    if (isHealthyResponse(res)) {
      onProgress(`Phase 3: Chairman ${candidate.name} done in ${secs}s`);
      winningChairman = candidate;
      verdictText = res.text;
      if (idx > 0) {
        chairmanFallback = true;
      }
      break;
    }

    onProgress(`Phase 3: Chairman ${candidate.name} failed in ${secs}s`);
    phase3Failures.push({
      name: candidate.name,
      reason: res?.error || "Empty response in Phase 3 synthesis",
    });
  }

  if (!winningChairman) {
    const details = phase3Failures
      .map((f) => `- ${f.name}: ${f.reason}`)
      .join("\n");
    throw new Error(
      `Council aborted: all healthy models failed Phase 3 Chairman synthesis:\n${details}`
    );
  }

  onProgress(
    `Phase 3: complete in ${formatDurationMs(Date.now() - phase3StartedAt)}`
  );

  const chairmanSourceModels = extractSources(
    verdictText,
    healthyModels.map((m) => m.name)
  );

  const modelsRecord = phase1Entries.map((entry) => {
    const stat = tokenStats.get(entry.model.name);
    const p1Latency =
      typeof entry.res?.latencyMs === "number" &&
      Number.isFinite(entry.res.latencyMs)
        ? entry.res.latencyMs
        : null;
    return {
      name: entry.model.name,
      modelId: entry.model.modelId,
      provider: entry.model.provider,
      protocol: entry.model.protocol,
      tokens_in: stat?.sawIn ? stat.inSum : null,
      tokens_out: stat?.sawOut ? stat.outSum : null,
      latency_ms: p1Latency,
      failed: !entry.healthy,
      failure_reason: entry.healthy
        ? null
        : entry.res?.error || "Empty response in Phase 1",
    };
  });

  const record = {
    schema_version: 1,
    run_id: runId,
    timestamp,
    preset: preset.name,
    chairman: winningChairman.name,
    chairman_fallback: chairmanFallback,
    query,
    review_mode: reviewMode,
    anon_map: anonMap,
    models: modelsRecord,
    peer_scores: peerScores,
    strongest_picks: strongestPicks,
    chairman_source_models: chairmanSourceModels,
  };

  saveCouncilRun(dataRoot, record, {
    opinions: opinionsArtifact,
    reviews: reviewsArtifact,
    verdict: verdictText,
  });

  const markdown = renderCouncilMarkdown(record, verdictText);

  return {
    runId,
    record,
    markdown,
  };
}
