import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { promisify } from "node:util";
import { queryModel } from "./enmaas.mjs";
import { createRepoJail } from "./tools.mjs";
import {
  buildPlanFormatRetryPrompt,
  buildPlanPrompt,
  buildReviewFormatRetryPrompt,
  buildReviewPrompt,
  buildSpecFormatRetryPrompt,
  buildSpecPrompt,
  parseVerdict,
  validatePlan,
  validateSpec,
} from "./prompts.mjs";

const execFileAsync = promisify(execFile);
const GIT_MAX_BUFFER = 256 * 1024 * 1024;
const GIT_TIMEOUT_MS = 60_000;

class StageExit extends Error {
  constructor(exitCode, message) {
    super(message);
    this.exitCode = exitCode;
  }
}

async function defaultExecFn(cmd, args, opts = {}) {
  const res = await execFileAsync(cmd, args, {
    cwd: opts.cwd,
    env: opts.env,
    timeout: opts.timeout ?? GIT_TIMEOUT_MS,
    maxBuffer: opts.maxBuffer ?? GIT_MAX_BUFFER,
  });
  return { stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? "") };
}

function emit(stream, text) {
  if (!text) {
    return;
  }
  const normalized = text.endsWith("\n") ? text : `${text}\n`;
  if (typeof stream === "function") {
    stream(normalized);
  } else if (stream && typeof stream.write === "function") {
    stream.write(normalized);
  }
}

function errorMessage(err) {
  return err instanceof Error ? err.message : String(err);
}

function resolveStreams(opts) {
  return {
    stdout: opts.stdout ?? process.stdout,
    stderr: opts.stderr ?? process.stderr,
  };
}

function fail(streams, exitCode, message) {
  emit(streams.stderr, message);
  return { exitCode, output: message };
}

function readInput(path, label) {
  if (typeof path !== "string" || path.trim().length === 0) {
    throw new StageExit(2, `Missing required ${label} file path`);
  }
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    throw new StageExit(
      2,
      `Cannot read ${label} file ${path}: ${errorMessage(err)}`
    );
  }
}

function openJail(repoPath) {
  if (typeof repoPath !== "string" || repoPath.trim().length === 0) {
    throw new StageExit(2, "Missing required --repo path");
  }
  try {
    return createRepoJail(repoPath);
  } catch (err) {
    throw new StageExit(
      2,
      `Cannot open repository ${repoPath}: ${errorMessage(err)}`
    );
  }
}

function resolveQueryFn(opts) {
  if (typeof opts.queryFn === "function") {
    return opts.queryFn;
  }
  if (typeof opts.apiKey !== "string" || opts.apiKey.trim().length === 0) {
    throw new StageExit(
      3,
      "Missing ENMAAS_API_KEY. Export ENMAAS_API_KEY to run EnMaaS-backed stages."
    );
  }
  return queryModel;
}

function stripOuterFence(text) {
  const match = /^```(?:markdown|md)?[ \t]*\r?\n([\s\S]*)\r?\n```\s*$/.exec(
    text.trim()
  );
  return match ? match[1] : text.trim();
}

function textOf(result) {
  return typeof result === "string" ? result : String(result?.text ?? "");
}

// Query once with tools; if validation fails, re-prompt once without tools using
// the format-fix prompt. Throws StageExit(3) with both raw outputs when the retry
// also fails.
async function queryValidated({
  stage,
  queryFn,
  model,
  prompt,
  queryOpts,
  retryPromptFor,
  validate,
}) {
  const call = async (p, o) => {
    try {
      return textOf(await queryFn(model, p, o));
    } catch (err) {
      throw new StageExit(
        3,
        `${stage} stage failed: ${errorMessage(err)}`
      );
    }
  };

  const first = await call(prompt, queryOpts.withTools);
  const firstCheck = validate(first);
  if (firstCheck.ok) {
    return firstCheck;
  }

  const second = await call(
    retryPromptFor(first, firstCheck.reason),
    queryOpts.noTools
  );
  const secondCheck = validate(second);
  if (secondCheck.ok) {
    return secondCheck;
  }

  throw new StageExit(
    3,
    [
      `${stage} stage output failed validation after one format retry: ${secondCheck.reason}`,
      `--- Raw output (first attempt) ---\n${first}`,
      `--- Raw output (after format retry) ---\n${second}`,
    ].join("\n")
  );
}

function buildQueryOpts(opts, jail) {
  const base = {
    baseUrl: opts.baseUrl,
    apiKey: opts.apiKey,
    timeoutMs: opts.timeoutMs,
  };
  return {
    withTools: { ...base, tools: jail.tools, executeTool: jail.execute },
    noTools: base,
  };
}

function writeOutFile(outFile, content) {
  if (typeof outFile !== "string" || outFile.trim().length === 0) {
    throw new StageExit(2, "Missing required --out file path");
  }
  try {
    const target = resolve(outFile);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content.endsWith("\n") ? content : `${content}\n`);
  } catch (err) {
    throw new StageExit(
      3,
      `Cannot write output file ${outFile}: ${errorMessage(err)}`
    );
  }
}

async function runDocumentStage(opts, { stage, prepare, validate, retryFor }) {
  const streams = resolveStreams(opts);
  try {
    if (typeof opts.outFile !== "string" || opts.outFile.trim().length === 0) {
      throw new StageExit(2, "Missing required --out file path");
    }
    const jail = openJail(opts.repoPath);
    const prompt = prepare(jail);
    const queryFn = resolveQueryFn(opts);
    const checked = await queryValidated({
      stage,
      queryFn,
      model: opts.preset.planner,
      prompt,
      queryOpts: buildQueryOpts(opts, jail),
      retryPromptFor: retryFor,
      validate: (raw) => {
        const content = stripOuterFence(raw);
        const result = validate(content);
        return result.ok ? { ok: true, content } : result;
      },
    });
    writeOutFile(opts.outFile, checked.content);
    emit(streams.stdout, checked.content);
    return { exitCode: 0, output: checked.content };
  } catch (err) {
    if (err instanceof StageExit) {
      return fail(streams, err.exitCode, err.message);
    }
    throw err;
  }
}

export async function runSpecStage(opts) {
  const streams = resolveStreams(opts);
  let inputs;
  try {
    inputs = {
      issue: readInput(opts.issueFile, "--issue"),
      verdict: readInput(opts.verdictFile, "--verdict"),
    };
  } catch (err) {
    if (err instanceof StageExit) {
      return fail(streams, err.exitCode, err.message);
    }
    throw err;
  }
  return runDocumentStage(opts, {
    stage: "spec",
    prepare: (jail) => buildSpecPrompt({ ...inputs, tools: jail.tools }),
    validate: validateSpec,
    retryFor: buildSpecFormatRetryPrompt,
  });
}

export async function runPlanStage(opts) {
  const streams = resolveStreams(opts);
  const hasSpec = Boolean(opts.specFile);
  const hasIssue = Boolean(opts.issueFile);
  if (hasSpec === hasIssue) {
    return fail(
      streams,
      2,
      "Exactly one of --spec or --issue is required for the plan stage"
    );
  }
  let sourceText;
  try {
    sourceText = hasSpec
      ? readInput(opts.specFile, "--spec")
      : readInput(opts.issueFile, "--issue");
  } catch (err) {
    if (err instanceof StageExit) {
      return fail(streams, err.exitCode, err.message);
    }
    throw err;
  }
  return runDocumentStage(opts, {
    stage: "plan",
    prepare: (jail) =>
      buildPlanPrompt({
        sourceKind: hasSpec ? "spec" : "issue",
        sourceText,
        tools: jail.tools,
      }),
    validate: validatePlan,
    retryFor: buildPlanFormatRetryPrompt,
  });
}

async function readDiff(opts) {
  const range = typeof opts.range === "string" ? opts.range.trim() : "";
  if (range.length === 0) {
    throw new StageExit(2, "Missing required --range <base>..<head>");
  }
  if (range.startsWith("-")) {
    throw new StageExit(2, `Invalid range ${range}: must not start with "-"`);
  }
  const execFn = typeof opts.execFn === "function" ? opts.execFn : defaultExecFn;
  let res;
  try {
    res = await execFn(
      "git",
      ["diff", "--no-color", "--no-ext-diff", range, "--"],
      { cwd: opts.repoPath }
    );
  } catch (err) {
    const detail = String(err?.stderr ?? "").trim() || errorMessage(err);
    throw new StageExit(2, `git diff failed for range ${range}: ${detail}`);
  }
  const diff = typeof res === "string" ? res : String(res?.stdout ?? "");
  if (diff.trim().length === 0) {
    throw new StageExit(2, `No changes in range ${range}`);
  }
  return diff;
}

export async function runReviewStage(opts) {
  const streams = resolveStreams(opts);
  try {
    const jail = openJail(opts.repoPath);
    const diff = await readDiff(opts);
    const prompt = buildReviewPrompt({
      diff,
      task: opts.task,
      tools: jail.tools,
    });
    const queryFn = resolveQueryFn(opts);
    const checked = await queryValidated({
      stage: "review",
      queryFn,
      model: opts.preset.reviewer,
      prompt,
      queryOpts: buildQueryOpts(opts, jail),
      retryPromptFor: buildReviewFormatRetryPrompt,
      validate: (raw) => {
        const parsed = parseVerdict(raw);
        return parsed.ok
          ? { ok: true, verdict: parsed.verdict, note: parsed.note }
          : parsed;
      },
    });
    emit(streams.stderr, checked.note);
    const json = JSON.stringify(checked.verdict, null, 2);
    emit(streams.stdout, json);
    return {
      exitCode: checked.verdict.verdict === "approve" ? 0 : 1,
      output: json,
    };
  } catch (err) {
    if (err instanceof StageExit) {
      return fail(streams, err.exitCode, err.message);
    }
    throw err;
  }
}
