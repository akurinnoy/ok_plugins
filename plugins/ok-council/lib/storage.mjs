import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validateSafeRunId(runId) {
  if (
    typeof runId !== "string" ||
    runId.trim().length === 0 ||
    runId.includes("/") ||
    runId.includes("\\") ||
    runId.includes("..")
  ) {
    throw new Error(`Invalid council run_id "${runId}"`);
  }
  return runId.trim();
}

export function generateRunId(nowMs = Date.now()) {
  return `council-${nowMs}-${randomBytes(3).toString("hex")}`;
}

export function loadRuns(dataRoot, filter = {}) {
  const jsonlPath = join(dataRoot, "logs", "councils.jsonl");
  if (!existsSync(jsonlPath)) {
    return [];
  }

  const raw = readFileSync(jsonlPath, "utf8");
  const lines = raw.split("\n");
  const presetFilter =
    typeof filter?.preset === "string" && filter.preset.trim().length > 0
      ? filter.preset.trim()
      : null;
  const onWarn =
    typeof filter?.onWarn === "function" ? filter.onWarn : null;

  const runs = [];
  for (let idx = 0; idx < lines.length; idx++) {
    const trimmed = lines[idx].trim();
    if (!trimmed) {
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      if (onWarn) {
        onWarn(
          `Skipping corrupt JSONL line ${idx + 1} in ${jsonlPath}: ${err.message}`
        );
      }
      continue;
    }
    if (!isPlainObject(parsed)) {
      if (onWarn) {
        onWarn(
          `Skipping non-object JSONL line ${idx + 1} in ${jsonlPath}`
        );
      }
      continue;
    }
    if (presetFilter && parsed.preset !== presetFilter) {
      continue;
    }
    runs.push(parsed);
  }

  return runs;
}

export function countPresetRuns(dataRoot, presetName) {
  if (typeof presetName !== "string" || presetName.trim().length === 0) {
    return 0;
  }
  return loadRuns(dataRoot, { preset: presetName.trim() }).length;
}

export function saveCouncilRun(dataRoot, record, artifacts = {}) {
  if (!isPlainObject(record)) {
    throw new Error("saveCouncilRun requires a CouncilRunRecord object");
  }
  const runId = validateSafeRunId(record.run_id);

  const logsDir = join(dataRoot, "logs");
  const runDir = join(logsDir, "responses", runId);
  mkdirSync(runDir, { recursive: true });

  const opinions = isPlainObject(artifacts.opinions) ? artifacts.opinions : {};
  const reviews = isPlainObject(artifacts.reviews) ? artifacts.reviews : {};
  const verdict =
    typeof artifacts.verdict === "string" ? artifacts.verdict : "";

  writeFileSync(
    join(runDir, "opinions.json"),
    `${JSON.stringify(opinions, null, 2)}\n`,
    "utf8"
  );
  writeFileSync(
    join(runDir, "reviews.json"),
    `${JSON.stringify(reviews, null, 2)}\n`,
    "utf8"
  );
  writeFileSync(join(runDir, "verdict.md"), verdict, "utf8");

  const singleLineJson = JSON.stringify(record)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  appendFileSync(join(logsDir, "councils.jsonl"), `${singleLineJson}\n`, "utf8");
}

export function loadRunArtifacts(dataRoot, runId) {
  const safeId = validateSafeRunId(runId);
  const runDir = join(dataRoot, "logs", "responses", safeId);
  if (!existsSync(runDir)) {
    throw new Error(`Council run artifacts not found for "${safeId}" at ${runDir}`);
  }

  const opinionsPath = join(runDir, "opinions.json");
  const reviewsPath = join(runDir, "reviews.json");
  const verdictPath = join(runDir, "verdict.md");

  const opinions = existsSync(opinionsPath)
    ? JSON.parse(readFileSync(opinionsPath, "utf8"))
    : {};
  const reviews = existsSync(reviewsPath)
    ? JSON.parse(readFileSync(reviewsPath, "utf8"))
    : {};
  const verdict = existsSync(verdictPath)
    ? readFileSync(verdictPath, "utf8")
    : "";

  return { opinions, reviews, verdict };
}
