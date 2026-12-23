import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";

import { DEFAULT_TIMEOUT_MS, loadConfig, resolvePreset } from "./config.mjs";
import { callModel } from "./enmaas.mjs";
import { buildChairmanPrompt, extractSources } from "./prompts.mjs";
import { loadRuns, loadRunArtifacts } from "./storage.mjs";
import { seededShuffle } from "./council.mjs";

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function meanOf(values) {
  if (!Array.isArray(values) || values.length === 0) {
    return null;
  }
  let sum = 0;
  for (const v of values) {
    sum += v;
  }
  return sum / values.length;
}

function computeDistribution(values) {
  if (!Array.isArray(values) || values.length === 0) {
    return { mean: 0, std: 0, count: 0 };
  }
  const mean = meanOf(values);
  let sqDiffSum = 0;
  for (const v of values) {
    const diff = v - mean;
    sqDiffSum += diff * diff;
  }
  const std = Math.sqrt(sqDiffSum / values.length);
  return { mean, std, count: values.length };
}

function normalizeReviewerScore(rawScore, dist) {
  if (!dist || !(dist.std > 1e-9)) {
    return clamp(rawScore, 1, 10);
  }
  const z = (rawScore - dist.mean) / dist.std;
  return clamp(5.5 + z * 1.5, 1, 10);
}

function isHealthyResponse(res) {
  return (
    Boolean(res?.ok) &&
    typeof res.text === "string" &&
    res.text.trim().length > 0
  );
}

function toClampedScore(raw) {
  let num;
  if (typeof raw === "number") {
    num = raw;
  } else if (typeof raw === "string" && raw.trim().length > 0) {
    num = Number(raw.trim());
  } else {
    return null;
  }
  if (!Number.isFinite(num)) {
    return null;
  }
  return clamp(num, 1, 10);
}

function normalizeVerdictLetter(raw, validMap) {
  if (typeof raw !== "string") {
    return null;
  }
  const cleaned = raw
    .trim()
    .replace(/^(?:verdict|response|candidate)\s+/i, "")
    .trim()
    .toUpperCase();
  return validMap.get(cleaned) ?? null;
}

function findBalancedJsonObjects(text) {
  const results = [];
  for (let start = 0; start < text.length; start++) {
    if (text[start] !== "{") {
      continue;
    }
    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }

      if (ch === '"') {
        inString = true;
      } else if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          const candidate = text.slice(start, i + 1);
          try {
            const parsed = JSON.parse(candidate);
            if (isPlainObject(parsed)) {
              results.push(parsed);
            }
          } catch {
            // Ignore non-JSON brace pairs in prose
          }
          break;
        }
      }
    }
  }
  return results;
}

export function parseJudgeScores(judgeText, validLetters, ownLetter) {
  if (typeof judgeText !== "string" || judgeText.trim().length === 0) {
    return { scores: {}, best: null };
  }

  const validMap = new Map();
  if (Array.isArray(validLetters)) {
    for (const letter of validLetters) {
      if (typeof letter === "string" && letter.trim().length > 0) {
        validMap.set(letter.trim().toUpperCase(), letter.trim());
      }
    }
  }

  const ownCanonical = normalizeVerdictLetter(ownLetter, validMap);
  const objects = findBalancedJsonObjects(judgeText);

  let targetObj = null;
  for (const obj of objects) {
    if (Object.hasOwn(obj, "scores") && isPlainObject(obj.scores)) {
      targetObj = obj;
    }
  }

  if (!targetObj) {
    return { scores: {}, best: null };
  }

  const scores = {};
  for (const [rawLetter, rawEntry] of Object.entries(targetObj.scores)) {
    const letter = normalizeVerdictLetter(rawLetter, validMap);
    if (!letter || letter === ownCanonical || !isPlainObject(rawEntry)) {
      continue;
    }
    const synthesis = toClampedScore(rawEntry.synthesis);
    const conflictClarity = toClampedScore(rawEntry.conflict_clarity);
    const actionability = toClampedScore(rawEntry.actionability);
    if (
      synthesis !== null &&
      conflictClarity !== null &&
      actionability !== null
    ) {
      scores[letter] = {
        synthesis,
        conflict_clarity: conflictClarity,
        actionability,
      };
    }
  }

  const pickedBest = normalizeVerdictLetter(targetObj.best, validMap);
  const best =
    pickedBest && pickedBest !== ownCanonical ? pickedBest : null;

  return { scores, best };
}

function buildJudgePrompt(
  query,
  opinionsArray,
  reviewsArray,
  anonVerdicts,
  anonMap
) {
  const safeAnonMap = isPlainObject(anonMap) ? anonMap : {};
  const hasAnonEntries = Object.keys(safeAnonMap).length > 0;

  const mappingLines = opinionsArray.map((op) => {
    const letter = safeAnonMap[op.name];
    return letter ? `- Response ${letter} = \`${op.name}\`` : `- \`${op.name}\``;
  });

  const sampleScores = {};
  for (let i = 0; i < anonVerdicts.length; i++) {
    const letter = anonVerdicts[i].letter;
    sampleScores[letter] = {
      synthesis: i === 0 ? 8 : 7,
      conflict_clarity: i === 0 ? 9 : 7,
      actionability: i === 0 ? 8 : 7,
    };
  }
  const sampleJson = JSON.stringify({
    scores: sampleScores,
    best: anonVerdicts[0]?.letter ?? "A",
  });

  const opinionsBlock = opinionsArray
    .map((op) => {
      const letter = safeAnonMap[op.name];
      const suffix = letter ? ` (Response ${letter})` : "";
      return `### Advisor \`${op.name}\`${suffix}\n\n${op.text}`;
    })
    .join("\n\n---\n\n");

  const reviewsBlock =
    reviewsArray.length > 0
      ? reviewsArray
          .map((rev) => `### Peer Review by \`${rev.reviewer}\`\n\n${rev.text}`)
          .join("\n\n---\n\n")
      : "_Peer review phase was skipped for this run._";

  const verdictsBlock = anonVerdicts
    .map((v) => `### Verdict ${v.letter}\n\n${v.text}`)
    .join("\n\n---\n\n");

  return [
    "You are judging anonymized Phase-3 Chairman synthesis verdicts for an AI Council session.",
    "Evaluate each candidate verdict solely on how faithfully, sharply, and actionably it synthesizes the underlying advisor opinions and peer reviews.",
    "",
    "## Original Question",
    "",
    String(query),
    "",
    ...(hasAnonEntries
      ? ["## Advisor Attribution Map", "", ...mappingLines, ""]
      : []),
    "## Phase 1 — Advisor Opinions (Reference)",
    "",
    opinionsBlock,
    "",
    "## Phase 2 — Peer Reviews (Reference)",
    "",
    reviewsBlock,
    "",
    "## Anonymized Candidate Chairman Verdicts",
    "",
    verdictsBlock,
    "",
    "## Scoring Instructions",
    "",
    "Score every candidate verdict from 1 to 10 on three dimensions:",
    "- `synthesis`: Fidelity to the strongest advisor arguments and blind spots caught during peer review (without hallucinating unsupported claims).",
    "- `conflict_clarity`: Honesty and precision in surfacing genuine trade-offs and clashes rather than watered-down consensus.",
    "- `actionability`: Decisiveness of the final recommendation and concreteness of the first next step.",
    "",
    "Briefly explain the key differences, then end your response with a fenced `json` block naming every verdict's scores and the single `best` verdict letter:",
    "",
    "```json",
    sampleJson,
    "```",
  ].join("\n");
}

export function computeStats(runs) {
  const safeRuns = Array.isArray(runs)
    ? runs.filter((r) => isPlainObject(r))
    : [];

  if (safeRuns.length === 0) {
    return {
      totalRuns: 0,
      presets: {},
      models: [],
      byModel: {},
    };
  }

  // Pass 1: gather per-reviewer score distributions across all runs
  const reviewerAccValues = new Map();
  const reviewerInsValues = new Map();

  const pushMapVal = (map, key, val) => {
    let arr = map.get(key);
    if (!arr) {
      arr = [];
      map.set(key, arr);
    }
    arr.push(val);
  };

  for (const run of safeRuns) {
    if (!isPlainObject(run.peer_scores)) {
      continue;
    }
    for (const [targetName, ps] of Object.entries(run.peer_scores)) {
      if (!isPlainObject(ps) || !isPlainObject(ps.by_reviewer)) {
        continue;
      }
      for (const [reviewerName, pair] of Object.entries(ps.by_reviewer)) {
        if (reviewerName === targetName || !isPlainObject(pair)) {
          continue;
        }
        if (
          typeof pair.accuracy === "number" &&
          Number.isFinite(pair.accuracy)
        ) {
          pushMapVal(reviewerAccValues, reviewerName, pair.accuracy);
        }
        if (
          typeof pair.insight === "number" &&
          Number.isFinite(pair.insight)
        ) {
          pushMapVal(reviewerInsValues, reviewerName, pair.insight);
        }
      }
    }
  }

  const reviewerAccDist = new Map();
  for (const [reviewerName, vals] of reviewerAccValues.entries()) {
    reviewerAccDist.set(reviewerName, computeDistribution(vals));
  }
  const reviewerInsDist = new Map();
  for (const [reviewerName, vals] of reviewerInsValues.entries()) {
    reviewerInsDist.set(reviewerName, computeDistribution(vals));
  }

  // Pass 2: accumulate per-model metrics
  const presets = {};
  const modelMap = new Map();

  const ensureModel = (rawName) => {
    const name = rawName.trim();
    let entry = modelMap.get(name);
    if (!entry) {
      entry = {
        name,
        runs: 0,
        failures: 0,
        rawAccVals: [],
        rawInsVals: [],
        normAccVals: [],
        normInsVals: [],
        strongestWins: 0,
        strongestOpportunities: 0,
        latencies: [],
        tokensIn: [],
        tokensOut: [],
        chairmanCount: 0,
        chairmanSourceCitations: 0,
      };
      modelMap.set(name, entry);
    }
    return entry;
  };

  for (const run of safeRuns) {
    if (typeof run.preset === "string" && run.preset.trim().length > 0) {
      const pName = run.preset.trim();
      presets[pName] = (presets[pName] ?? 0) + 1;
    }

    const seenInRun = new Set();
    const healthyInRun = new Set();

    if (Array.isArray(run.models)) {
      for (const m of run.models) {
        if (!isPlainObject(m) || typeof m.name !== "string" || !m.name.trim()) {
          continue;
        }
        const mName = m.name.trim();
        const acc = ensureModel(mName);
        seenInRun.add(mName);
        acc.runs += 1;

        if (m.failed === true) {
          acc.failures += 1;
        } else {
          healthyInRun.add(mName);
          if (
            typeof m.latency_ms === "number" &&
            Number.isFinite(m.latency_ms)
          ) {
            acc.latencies.push(m.latency_ms);
          }
          if (typeof m.tokens_in === "number" && Number.isFinite(m.tokens_in)) {
            acc.tokensIn.push(m.tokens_in);
          }
          if (
            typeof m.tokens_out === "number" &&
            Number.isFinite(m.tokens_out)
          ) {
            acc.tokensOut.push(m.tokens_out);
          }
        }
      }
    }

    const registerSyntheticParticipant = (rawName) => {
      const name = rawName.trim();
      const acc = ensureModel(name);
      if (!seenInRun.has(name)) {
        seenInRun.add(name);
        acc.runs += 1;
        healthyInRun.add(name);
      }
      return acc;
    };

    if (typeof run.chairman === "string" && run.chairman.trim().length > 0) {
      const chAcc = registerSyntheticParticipant(run.chairman);
      chAcc.chairmanCount += 1;
    }

    if (Array.isArray(run.chairman_source_models)) {
      const citedSeen = new Set();
      for (const cited of run.chairman_source_models) {
        if (typeof cited !== "string" || !cited.trim()) {
          continue;
        }
        const cName = cited.trim();
        if (citedSeen.has(cName)) {
          continue;
        }
        citedSeen.add(cName);
        const cAcc = registerSyntheticParticipant(cName);
        cAcc.chairmanSourceCitations += 1;
      }
    }

    if (isPlainObject(run.peer_scores)) {
      for (const [rawTarget, ps] of Object.entries(run.peer_scores)) {
        if (!rawTarget.trim() || !isPlainObject(ps)) {
          continue;
        }
        const tAcc = registerSyntheticParticipant(rawTarget);
        const targetName = tAcc.name;

        const hasByReviewer =
          isPlainObject(ps.by_reviewer) &&
          Object.keys(ps.by_reviewer).length > 0;

        if (hasByReviewer) {
          for (const [reviewerName, pair] of Object.entries(ps.by_reviewer)) {
            if (reviewerName === targetName || !isPlainObject(pair)) {
              continue;
            }
            if (
              typeof pair.accuracy === "number" &&
              Number.isFinite(pair.accuracy)
            ) {
              tAcc.rawAccVals.push(pair.accuracy);
              tAcc.normAccVals.push(
                normalizeReviewerScore(
                  pair.accuracy,
                  reviewerAccDist.get(reviewerName)
                )
              );
            }
            if (
              typeof pair.insight === "number" &&
              Number.isFinite(pair.insight)
            ) {
              tAcc.rawInsVals.push(pair.insight);
              tAcc.normInsVals.push(
                normalizeReviewerScore(
                  pair.insight,
                  reviewerInsDist.get(reviewerName)
                )
              );
            }
          }
        } else {
          if (Array.isArray(ps.accuracy)) {
            for (const v of ps.accuracy) {
              if (typeof v === "number" && Number.isFinite(v)) {
                tAcc.rawAccVals.push(v);
                tAcc.normAccVals.push(v);
              }
            }
          }
          if (Array.isArray(ps.insight)) {
            for (const v of ps.insight) {
              if (typeof v === "number" && Number.isFinite(v)) {
                tAcc.rawInsVals.push(v);
                tAcc.normInsVals.push(v);
              }
            }
          }
        }
      }
    }

    const validVotes = [];
    if (isPlainObject(run.strongest_picks)) {
      for (const [reviewerName, picked] of Object.entries(
        run.strongest_picks
      )) {
        if (
          typeof picked === "string" &&
          picked.trim().length > 0 &&
          picked.trim() !== reviewerName
        ) {
          validVotes.push(picked.trim());
        }
      }
    }

    for (const target of validVotes) {
      const tAcc = registerSyntheticParticipant(target);
      tAcc.strongestWins += 1;
    }

    for (const healthyName of healthyInRun) {
      ensureModel(healthyName).strongestOpportunities += validVotes.length;
    }
  }

  const models = [];
  const byModel = {};

  for (const acc of modelMap.values()) {
    const rawAccuracy = meanOf(acc.rawAccVals);
    const rawInsight = meanOf(acc.rawInsVals);
    const normAccuracy = meanOf(acc.normAccVals);
    const normInsight = meanOf(acc.normInsVals);

    const modelStats = {
      name: acc.name,
      runs: acc.runs,
      healthyRuns: acc.runs - acc.failures,
      failures: acc.failures,
      failureRate: acc.runs > 0 ? acc.failures / acc.runs : 0,
      peerReviewCount: acc.normAccVals.length,
      rawAccuracy,
      rawInsight,
      normAccuracy,
      normInsight,
      strongestWins: acc.strongestWins,
      strongestOpportunities: acc.strongestOpportunities,
      strongestWinShare:
        acc.strongestOpportunities > 0
          ? acc.strongestWins / acc.strongestOpportunities
          : 0,
      avgLatencyMs: meanOf(acc.latencies),
      avgTokensIn: meanOf(acc.tokensIn),
      avgTokensOut: meanOf(acc.tokensOut),
      chairmanCount: acc.chairmanCount,
      chairmanSourceCitations: acc.chairmanSourceCitations,
    };

    models.push(modelStats);
    byModel[acc.name] = modelStats;
  }

  const compositeRankScore = (m) => {
    if (m.normAccuracy !== null && m.normInsight !== null) {
      return (m.normAccuracy + m.normInsight) / 2;
    }
    return -1;
  };

  models.sort((a, b) => {
    const diffScore = compositeRankScore(b) - compositeRankScore(a);
    if (Math.abs(diffScore) > 1e-9) {
      return diffScore;
    }
    const diffStrongest = b.strongestWinShare - a.strongestWinShare;
    if (Math.abs(diffStrongest) > 1e-9) {
      return diffStrongest;
    }
    if (b.runs !== a.runs) {
      return b.runs - a.runs;
    }
    return a.name.localeCompare(b.name);
  });

  return {
    totalRuns: safeRuns.length,
    presets,
    models,
    byModel,
  };
}

function fmtNum(val, digits = 2) {
  return typeof val === "number" && Number.isFinite(val)
    ? val.toFixed(digits)
    : "—";
}

function fmtPct(ratio) {
  return typeof ratio === "number" && Number.isFinite(ratio)
    ? `${(ratio * 100).toFixed(1)}%`
    : "—";
}

function fmtLatency(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) {
    return "—";
  }
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}

export function loadChairmanBenchmarks(dataRoot, filter = {}) {
  if (typeof dataRoot !== "string" || dataRoot.trim().length === 0) {
    return [];
  }
  const jsonlPath = join(dataRoot, "logs", "chairman-benchmarks.jsonl");
  if (!existsSync(jsonlPath)) {
    return [];
  }

  const presetFilter =
    typeof filter?.preset === "string" && filter.preset.trim().length > 0
      ? filter.preset.trim()
      : null;

  const lines = readFileSync(jsonlPath, "utf8").split("\n");
  const entries = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      const parsed = JSON.parse(trimmed);
      if (!isPlainObject(parsed)) {
        continue;
      }
      if (presetFilter && parsed.preset !== presetFilter) {
        continue;
      }
      entries.push(parsed);
    } catch {
      // Skip malformed JSONL lines gracefully
    }
  }
  return entries;
}

function aggregateBenchmarkEntries(entries) {
  const aggMap = new Map();
  let totalBestVotes = 0;

  for (const entry of entries) {
    if (!isPlainObject(entry.candidates)) {
      continue;
    }
    for (const [name, cand] of Object.entries(entry.candidates)) {
      if (!isPlainObject(cand)) {
        continue;
      }
      let item = aggMap.get(name);
      if (!item) {
        item = {
          name,
          runsBenchmarked: 0,
          failures: 0,
          synthesisVals: [],
          conflictVals: [],
          actionabilityVals: [],
          bestVotes: 0,
          runWins: 0,
          latencies: [],
        };
        aggMap.set(name, item);
      }

      item.runsBenchmarked += 1;
      if (typeof entry.preset === "string") {
        item.preset = entry.preset;
      }
      if (cand.failed) {
        item.failures += 1;
      } else if (
        typeof cand.latency_ms === "number" &&
        Number.isFinite(cand.latency_ms)
      ) {
        item.latencies.push(cand.latency_ms);
      }

      if (Array.isArray(cand.scores?.synthesis)) {
        item.synthesisVals.push(...cand.scores.synthesis);
      } else if (typeof cand.synthesis === "number") {
        item.synthesisVals.push(cand.synthesis);
      }

      if (Array.isArray(cand.scores?.conflict_clarity)) {
        item.conflictVals.push(...cand.scores.conflict_clarity);
      } else if (typeof cand.conflict_clarity === "number") {
        item.conflictVals.push(cand.conflict_clarity);
      }

      if (Array.isArray(cand.scores?.actionability)) {
        item.actionabilityVals.push(...cand.scores.actionability);
      } else if (typeof cand.actionability === "number") {
        item.actionabilityVals.push(cand.actionability);
      }

      const votes = typeof cand.best_votes === "number" ? cand.best_votes : 0;
      item.bestVotes += votes;
      totalBestVotes += votes;

      if (entry.winner === name) {
        item.runWins += 1;
      }
    }
  }

  const leaderboard = [];
  for (const item of aggMap.values()) {
    const synthesis = meanOf(item.synthesisVals);
    const conflictClarity = meanOf(item.conflictVals);
    const actionability = meanOf(item.actionabilityVals);
    const composite =
      synthesis !== null && conflictClarity !== null && actionability !== null
        ? (synthesis + conflictClarity + actionability) / 3
        : null;

    leaderboard.push({
      name: item.name,
      preset: item.preset ?? null,
      runsBenchmarked: item.runsBenchmarked,
      failures: item.failures,
      synthesis,
      conflict_clarity: conflictClarity,
      actionability,
      composite,
      bestVotes: item.bestVotes,
      bestVoteShare: totalBestVotes > 0 ? item.bestVotes / totalBestVotes : 0,
      runWins: item.runWins,
      avgLatencyMs: meanOf(item.latencies),
    });
  }

  leaderboard.sort((a, b) => {
    const compA = a.composite ?? -1;
    const compB = b.composite ?? -1;
    if (Math.abs(compB - compA) > 1e-9) {
      return compB - compA;
    }
    if (b.bestVotes !== a.bestVotes) {
      return b.bestVotes - a.bestVotes;
    }
    if (b.runWins !== a.runWins) {
      return b.runWins - a.runWins;
    }
    return a.name.localeCompare(b.name);
  });

  return leaderboard;
}

export function formatStatsMarkdown(summary, filterPreset, extraOpts = {}) {
  const cleanFilter =
    typeof filterPreset === "string" && filterPreset.trim().length > 0
      ? filterPreset.trim()
      : null;

  if (!summary || summary.totalRuns === 0) {
    const scopeText = cleanFilter ? ` for preset \`${cleanFilter}\`` : "";
    return [
      `# Council Stats${cleanFilter ? ` (${cleanFilter})` : ""}`,
      "",
      `No council runs recorded yet${scopeText}.`,
      "",
      "Run a council session first (`council.mjs run --query \"...\"`) to start collecting model quality metrics.",
      "",
    ].join("\n");
  }

  const presetBreakdown = Object.entries(summary.presets ?? {})
    .map(([name, count]) => `\`${name}\` (${count})`)
    .join(", ");

  const lines = [
    `# Council Stats${cleanFilter ? ` (${cleanFilter})` : ""}`,
    "",
    `- **Total Runs:** ${summary.totalRuns}`,
    ...(presetBreakdown && !cleanFilter
      ? [`- **Presets:** ${presetBreakdown}`]
      : []),
    "",
    "| Model | Runs | Fail % | Norm Acc | Norm Ins | Raw Acc | Raw Ins | Strongest | Avg Latency | Avg Tokens (In/Out) | Chairman | Cited |",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
  ];

  for (const m of summary.models) {
    const strongestCell =
      m.strongestOpportunities > 0
        ? `${fmtPct(m.strongestWinShare)} (${m.strongestWins}/${m.strongestOpportunities})`
        : `${m.strongestWins}`;
    const tokensCell =
      m.avgTokensIn !== null || m.avgTokensOut !== null
        ? `${m.avgTokensIn !== null ? Math.round(m.avgTokensIn) : "—"} / ${
            m.avgTokensOut !== null ? Math.round(m.avgTokensOut) : "—"
          }`
        : "—";

    lines.push(
      `| \`${m.name}\` | ${m.runs} | ${fmtPct(m.failureRate)} | ${fmtNum(
        m.normAccuracy
      )} | ${fmtNum(m.normInsight)} | ${fmtNum(m.rawAccuracy)} | ${fmtNum(
        m.rawInsight
      )} | ${strongestCell} | ${fmtLatency(
        m.avgLatencyMs
      )} | ${tokensCell} | ${m.chairmanCount} | ${
        m.chairmanSourceCitations
      } |`
    );
  }

  lines.push(
    "",
    "_Note: `Norm Acc` and `Norm Ins` apply per-reviewer z-score normalization onto a 1–10 scale (`5.5 + 1.5z`, falling back to raw score when a reviewer has zero variance)._"
  );

  const benchEntries = Array.isArray(extraOpts?.chairmanBenchmarks)
    ? extraOpts.chairmanBenchmarks
    : [];
  if (benchEntries.length > 0) {
    const leaderboard = aggregateBenchmarkEntries(benchEntries);
    if (leaderboard.length > 0) {
      lines.push(
        "",
        "## Historical Chairman Benchmarks",
        "",
        `- **Benchmarked Runs:** ${benchEntries.length}`,
        "",
        "| Rank | Model | Composite | Synthesis | Conflict Clarity | Actionability | Best Votes | Run Wins |",
        "|---:|---|---:|---:|---:|---:|---:|---:|"
      );
      leaderboard.forEach((row, idx) => {
        lines.push(
          `| ${idx + 1} | \`${row.name}\` | ${fmtNum(
            row.composite
          )} | ${fmtNum(row.synthesis)} | ${fmtNum(
            row.conflict_clarity
          )} | ${fmtNum(row.actionability)} | ${row.bestVotes} | ${
            row.runWins
          } |`
        );
      });
    }
  }

  lines.push("");
  return lines.join("\n");
}

function renderBenchmarkMarkdown(entries, leaderboard, meta) {
  const runIds = entries.map((e) => `\`${e.run_id}\``).join(", ");
  const juryPresetName =
    typeof meta?.juryPresetName === "string" &&
    meta.juryPresetName.trim().length > 0
      ? meta.juryPresetName.trim()
      : "unknown";
  const explicitCandidates =
    typeof meta?.candidatesPresetName === "string" &&
    meta.candidatesPresetName.trim().length > 0
      ? meta.candidatesPresetName.trim()
      : null;
  const winnerRow = leaderboard[0] ?? null;
  const winner =
    winnerRow && winnerRow.composite !== null ? winnerRow.name : null;
  const winnerPreset =
    winnerRow && typeof winnerRow.preset === "string"
      ? winnerRow.preset
      : explicitCandidates ?? juryPresetName;

  const lines = [
    "# Blind Chairman Benchmark",
    "",
    `- **Jury Preset:** \`${juryPresetName}\``,
    `- **Candidates:** ${
      explicitCandidates !== null
        ? `\`${explicitCandidates}\``
        : "each benchmarked run's own preset"
    }`,
    `- **Benchmarked Run(s) (${entries.length}):** ${runIds}`,
    ...(winner ? [`- **Recommended Chairman:** \`${winner}\``] : []),
    "",
    "## Leaderboard",
    "",
    "| Rank | Candidate Chairman | Composite | Synthesis | Conflict Clarity | Actionability | Best Votes | Run Wins | Avg Latency |",
    "|---:|---|---:|---:|---:|---:|---:|---:|---:|",
  ];

  leaderboard.forEach((row, idx) => {
    lines.push(
      `| ${idx + 1} | \`${row.name}\` | ${fmtNum(row.composite)} | ${fmtNum(
        row.synthesis
      )} | ${fmtNum(row.conflict_clarity)} | ${fmtNum(
        row.actionability
      )} | ${row.bestVotes} (${fmtPct(row.bestVoteShare)}) | ${
        row.runWins
      }/${row.runsBenchmarked} | ${fmtLatency(row.avgLatencyMs)} |`
    );
  });

  lines.push(
    "",
    "_Self-votes are excluded from all scores and `best` picks._"
  );

  if (winner) {
    lines.push(
      "",
      "## Use the Winner",
      "",
      "To use the top-ranked model as Chairman for its preset, pass it per run:",
      "",
      "```bash",
      `node scripts/council.mjs run --preset ${winnerPreset} --chairman ${winner} --query "<your question>"`,
      "```",
      "",
      "To make the pin permanent, open a plugin PR to change the preset's default chairman."
    );
  }

  lines.push("");
  return lines.join("\n");
}

export async function benchmarkChairman(opts = {}) {
  const dataRoot = opts.dataRoot;
  if (typeof dataRoot !== "string" || dataRoot.trim().length === 0) {
    throw new Error("benchmarkChairman requires a non-empty dataRoot path");
  }

  const config = opts.config ?? loadConfig({ dataRoot });
  const callModelFn = opts.callModelFn ?? callModel;
  const onProgress =
    typeof opts.onProgress === "function" ? opts.onProgress : () => {};
  const timeoutMs = opts.timeoutMs ?? config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const apiKey = opts.apiKey;
  const baseUrl = opts.baseUrl ?? config.baseUrl;

  const juryPresetName =
    typeof opts.juryPresetName === "string" &&
    opts.juryPresetName.trim().length > 0
      ? opts.juryPresetName.trim()
      : undefined;
  const explicitCandidatesName =
    typeof opts.candidatesPresetName === "string" &&
    opts.candidatesPresetName.trim().length > 0
      ? opts.candidatesPresetName.trim()
      : undefined;

  // The jury (working models) defaults through the same chain as `run --preset`
  const juryPreset = resolvePreset(config, juryPresetName);
  const explicitCandidates = explicitCandidatesName
    ? resolvePreset(config, explicitCandidatesName)
    : null;

  const councilsJsonlPath = join(dataRoot, "logs", "councils.jsonl");

  // Run selection: a literal --run <id> or the last N runs, never scoped by preset
  let targetRuns;
  if (typeof opts.runId === "string" && opts.runId.trim().length > 0) {
    const wantedId = opts.runId.trim();
    const allRuns = loadRuns(dataRoot);
    const match = allRuns.find((r) => r.run_id === wantedId);
    if (!match) {
      throw new Error(
        `Council run "${wantedId}" not found in ${councilsJsonlPath}`
      );
    }
    targetRuns = [match];
  } else {
    const lastN = opts.last === undefined ? 1 : Number(opts.last);
    if (!Number.isInteger(lastN) || lastN < 1) {
      throw new Error(
        `Invalid --last value "${opts.last}": expected a positive integer`
      );
    }
    const allRuns = loadRuns(dataRoot);
    if (allRuns.length === 0) {
      throw new Error(
        `No logged council runs found in ${councilsJsonlPath}`
      );
    }
    targetRuns = allRuns.slice(-lastN);
  }

  const entries = [];
  const skippedRuns = [];
  const logsDir = join(dataRoot, "logs");
  const benchJsonlPath = join(logsDir, "chairman-benchmarks.jsonl");

  for (let runIdx = 0; runIdx < targetRuns.length; runIdx++) {
    const run = targetRuns[runIdx];

    // Candidate panel: an explicit --candidates preset, else the run's own recorded preset
    let preset;
    if (explicitCandidates) {
      preset = explicitCandidates;
    } else {
      const runPresetName =
        typeof run.preset === "string" ? run.preset.trim() : "";
      if (!runPresetName || !config.presets[runPresetName]) {
        throw new Error(
          `Run "${run.run_id}" was recorded with preset "${run.preset}" which is not defined in this plugin version. Pass --candidates <name> to benchmark a current panel on its data. Available presets: ${Object.keys(
            config.presets
          ).join(", ")}`
        );
      }
      preset = resolvePreset(config, runPresetName);
    }

    const { opinions, reviews } = loadRunArtifacts(dataRoot, run.run_id);

    // Build deterministic opinionsArray preserving preset order first, then any extra saved keys
    const opinionsArray = [];
    const seenOpinionNames = new Set();
    for (const m of preset.models) {
      const text = opinions?.[m.name];
      if (typeof text === "string" && text.trim().length > 0) {
        opinionsArray.push({ name: m.name, text });
        seenOpinionNames.add(m.name);
      }
    }
    if (isPlainObject(opinions)) {
      for (const [name, text] of Object.entries(opinions)) {
        if (
          !seenOpinionNames.has(name) &&
          typeof text === "string" &&
          text.trim().length > 0
        ) {
          opinionsArray.push({ name, text });
          seenOpinionNames.add(name);
        }
      }
    }

    if (opinionsArray.length < 2) {
      onProgress(
        `Benchmark: skipping run "${run.run_id}" (fewer than 2 saved Phase-1 opinions found)`
      );
      skippedRuns.push(run.run_id);
      continue;
    }

    const reviewsArray = [];
    if (isPlainObject(reviews)) {
      for (const [reviewer, text] of Object.entries(reviews)) {
        if (typeof text === "string" && text.trim().length > 0) {
          reviewsArray.push({ reviewer, text });
        }
      }
    }

    const chairmanPrompt = buildChairmanPrompt(
      run.query,
      opinionsArray,
      reviewsArray,
      run.anon_map
    );

    onProgress(
      `Benchmark (${runIdx + 1}/${targetRuns.length}) [${run.run_id}]: generating candidate verdicts from ${preset.models.length} models...`
    );

    const synthesisEntries = await Promise.all(
      preset.models.map(async (model) => {
        const res = await callModelFn(model, chairmanPrompt, {
          apiKey,
          baseUrl,
          timeoutMs: model.timeoutMs ?? timeoutMs,
        });
        return {
          model,
          res,
          healthy: isHealthyResponse(res),
        };
      })
    );

    const healthyCandidates = synthesisEntries.filter((e) => e.healthy);
    if (healthyCandidates.length < 2) {
      const details = synthesisEntries
        .map((e) =>
          e.healthy
            ? `- ${e.model.name}: ok`
            : `- ${e.model.name}: FAILED (${e.res?.error || "Empty verdict"})`
        )
        .join("\n");
      throw new Error(
        `Chairman benchmark aborted for "${run.run_id}": fewer than 2 candidate verdicts succeeded.\n${details}`
      );
    }

    const shuffled = seededShuffle(
      healthyCandidates,
      `benchmark:${run.run_id}`
    );
    const anonVerdicts = shuffled.map((entry, idx) => ({
      letter: String.fromCharCode(65 + idx),
      model: entry.model,
      text: entry.res.text,
    }));

    const verdictAnonMap = {};
    const letterToCandidate = {};
    const validLetters = [];
    for (const item of anonVerdicts) {
      verdictAnonMap[item.model.name] = item.letter;
      letterToCandidate[item.letter] = item.model.name;
      validLetters.push(item.letter);
    }

    const judgePrompt = buildJudgePrompt(
      run.query,
      opinionsArray,
      reviewsArray,
      anonVerdicts,
      run.anon_map
    );

    onProgress(
      `Benchmark (${runIdx + 1}/${targetRuns.length}) [${run.run_id}]: running blind panel evaluation across ${juryPreset.models.length} judges...`
    );

    const judgeEntries = await Promise.all(
      juryPreset.models.map(async (judgeModel) => {
        const res = await callModelFn(judgeModel, judgePrompt, {
          apiKey,
          baseUrl,
          timeoutMs: judgeModel.timeoutMs ?? timeoutMs,
        });
        return {
          model: judgeModel,
          res,
          healthy: isHealthyResponse(res),
        };
      })
    );

    const candidateRecords = {};
    const opinionNames = opinionsArray.map((op) => op.name);
    for (const syn of synthesisEntries) {
      const name = syn.model.name;
      candidateRecords[name] = {
        letter: verdictAnonMap[name] ?? null,
        failed: !syn.healthy,
        failure_reason: syn.healthy
          ? null
          : syn.res?.error || "Empty verdict in Phase 3 benchmark",
        latency_ms:
          typeof syn.res?.latencyMs === "number" &&
          Number.isFinite(syn.res.latencyMs)
            ? syn.res.latencyMs
            : null,
        tokens_in:
          typeof syn.res?.tokensIn === "number" &&
          Number.isFinite(syn.res.tokensIn)
            ? syn.res.tokensIn
            : null,
        tokens_out:
          typeof syn.res?.tokensOut === "number" &&
          Number.isFinite(syn.res.tokensOut)
            ? syn.res.tokensOut
            : null,
        cited_sources: syn.healthy
          ? extractSources(syn.res.text, opinionNames)
          : [],
        synthesis: null,
        conflict_clarity: null,
        actionability: null,
        composite: null,
        best_votes: 0,
        scores: {
          synthesis: [],
          conflict_clarity: [],
          actionability: [],
          by_judge: {},
        },
      };
    }

    const bestPicks = {};
    let validJudgeCount = 0;
    const judgeDiagnostics = [];

    for (const jEntry of judgeEntries) {
      const judgeName = jEntry.model.name;
      if (!jEntry.healthy) {
        bestPicks[judgeName] = null;
        judgeDiagnostics.push(
          `- ${judgeName}: FAILED (${jEntry.res?.error || "Empty judge response"})`
        );
        continue;
      }

      const ownLetter = verdictAnonMap[judgeName] ?? null;
      const parsed = parseJudgeScores(
        jEntry.res.text,
        validLetters,
        ownLetter
      );

      let addedNonSelfScore = false;
      for (const [letter, triple] of Object.entries(parsed.scores)) {
        const candName = letterToCandidate[letter];
        if (!candName || candName === judgeName) {
          continue;
        }
        const rec = candidateRecords[candName];
        rec.scores.synthesis.push(triple.synthesis);
        rec.scores.conflict_clarity.push(triple.conflict_clarity);
        rec.scores.actionability.push(triple.actionability);
        rec.scores.by_judge[judgeName] = {
          synthesis: triple.synthesis,
          conflict_clarity: triple.conflict_clarity,
          actionability: triple.actionability,
        };
        addedNonSelfScore = true;
      }

      if (addedNonSelfScore) {
        validJudgeCount += 1;
      } else {
        judgeDiagnostics.push(
          `- ${judgeName}: no valid non-self judge scores parsed`
        );
      }

      const pickedTarget = parsed.best
        ? letterToCandidate[parsed.best] ?? null
        : null;
      if (pickedTarget && pickedTarget !== judgeName) {
        bestPicks[judgeName] = pickedTarget;
        candidateRecords[pickedTarget].best_votes += 1;
      } else {
        bestPicks[judgeName] = null;
      }
    }

    if (validJudgeCount < 2) {
      const diagSuffix =
        judgeDiagnostics.length > 0 ? `\n${judgeDiagnostics.join("\n")}` : "";
      throw new Error(
        `Chairman benchmark aborted for "${run.run_id}": fewer than 2 judges produced valid non-self scores (${validJudgeCount}/${juryPreset.models.length} valid).${diagSuffix}`
      );
    }

    for (const rec of Object.values(candidateRecords)) {
      rec.synthesis = meanOf(rec.scores.synthesis);
      rec.conflict_clarity = meanOf(rec.scores.conflict_clarity);
      rec.actionability = meanOf(rec.scores.actionability);
      if (
        rec.synthesis !== null &&
        rec.conflict_clarity !== null &&
        rec.actionability !== null
      ) {
        rec.composite =
          (rec.synthesis + rec.conflict_clarity + rec.actionability) / 3;
      }
    }

    const singleLeaderboard = Object.entries(candidateRecords)
      .filter(([, rec]) => !rec.failed)
      .sort(([nameA, a], [nameB, b]) => {
        const compA = a.composite ?? -1;
        const compB = b.composite ?? -1;
        if (Math.abs(compB - compA) > 1e-9) {
          return compB - compA;
        }
        if (b.best_votes !== a.best_votes) {
          return b.best_votes - a.best_votes;
        }
        return nameA.localeCompare(nameB);
      });

    const runWinner =
      singleLeaderboard[0]?.[1]?.composite !== null &&
      singleLeaderboard[0]?.[1]?.composite !== undefined
        ? singleLeaderboard[0][0]
        : null;

    const benchEntry = {
      schema_version: 1,
      benchmark_id: `bench-${Date.now()}-${randomBytes(3).toString("hex")}`,
      timestamp: new Date().toISOString(),
      run_id: run.run_id,
      preset: preset.name,
      jury_preset: juryPreset.name,
      original_chairman: run.chairman ?? null,
      winner: runWinner,
      anon_map: verdictAnonMap,
      candidates: candidateRecords,
      best_picks: bestPicks,
    };

    mkdirSync(logsDir, { recursive: true });
    const singleLine = JSON.stringify(benchEntry)
      .replace(/\u2028/g, "\\u2028")
      .replace(/\u2029/g, "\\u2029");
    appendFileSync(benchJsonlPath, `${singleLine}\n`, "utf8");

    entries.push(benchEntry);
  }

  if (entries.length === 0) {
    const skippedSuffix =
      skippedRuns.length > 0 ? ` Skipped runs: ${skippedRuns.join(", ")}.` : "";
    throw new Error(
      `No benchmarkable runs found in ${councilsJsonlPath}.${skippedSuffix}`
    );
  }

  const leaderboard = aggregateBenchmarkEntries(entries);
  const winner =
    leaderboard[0]?.composite !== null ? leaderboard[0]?.name ?? null : null;
  const markdown = renderBenchmarkMarkdown(entries, leaderboard, {
    juryPresetName: juryPreset.name,
    candidatesPresetName: explicitCandidates ? explicitCandidates.name : null,
  });

  return {
    entries,
    leaderboard,
    winner,
    markdown,
  };
}
