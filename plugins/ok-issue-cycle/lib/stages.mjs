import { spawn } from "node:child_process";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { queryModel } from "./enmaas.mjs";
import { createRepoJail } from "./tools.mjs";
import {
  MAX_REVIEW_DIFF_CHARS,
  buildPlanFormatRetryPrompt,
  buildPlanPrompt,
  buildReviewFormatRetryPrompt,
  buildReviewPrompt,
  buildSpecFormatRetryPrompt,
  buildSpecPrompt,
  buildTestReviewFormatRetryPrompt,
  buildTestReviewPrompt,
  parseVerdict,
  validatePlan,
  validateSpec,
} from "./prompts.mjs";

const EXEC_TIMEOUT_MS = 60_000;
const MAX_STDERR_CHARS = 64 * 1024;

class StageExit extends Error {
  constructor(exitCode, message) {
    super(message);
    this.exitCode = exitCode;
  }
}

// Streams stdout: keeps at most `opts.maxStdoutChars` characters, drains the rest
// so the child can finish, then settles on the exit status. Rejections mirror
// execFile's error shape: numeric `code` = exit status, `killed`/`signal` =
// timeout, string `code` (e.g. ENOENT) = spawn failure.
export function defaultExecFn(cmd, args, opts = {}) {
  const limit = Number.isFinite(opts.maxStdoutChars)
    ? opts.maxStdoutChars
    : Infinity;
  const timeoutMs = opts.timeout ?? EXEC_TIMEOUT_MS;
  return new Promise((resolvePromise, reject) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const kept = [];
    let keptChars = 0;
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const settle = (fn, value) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        fn(value);
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (keptChars >= limit) {
        return;
      }
      const take = chunk.length > limit - keptChars ? chunk.slice(0, limit - keptChars) : chunk;
      kept.push(take);
      keptChars += take.length;
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      if (stderr.length < MAX_STDERR_CHARS) {
        stderr += chunk.slice(0, MAX_STDERR_CHARS - stderr.length);
      }
    });
    child.on("error", (err) => settle(reject, Object.assign(err, { stderr })));
    child.on("close", (code, signal) => {
      if (timedOut) {
        settle(
          reject,
          Object.assign(new Error(`${cmd} timed out after ${timeoutMs}ms`), {
            killed: true,
            signal,
            code: null,
            stderr,
          })
        );
      } else if (code !== 0) {
        settle(
          reject,
          Object.assign(
            new Error(`${cmd} exited with ${code ?? `signal ${signal}`}`),
            { code, signal, stderr }
          )
        );
      } else {
        settle(resolvePromise, { stdout: kept.join(""), stderr });
      }
    });
  });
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

function elapsedSeconds(t0) {
  return Math.round((Date.now() - t0) / 1000);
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
// the format-fix prompt. Both calls share one deadline (timeoutMs bounds the whole
// stage; the retry gets the remaining budget). Throws StageExit(3) with both raw outputs when the retry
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
  const budgetMs = queryOpts.noTools.timeoutMs;
  const deadline = Number.isFinite(budgetMs) ? Date.now() + budgetMs : null;
  const call = async (p, o) => {
    let callOpts = o;
    if (deadline !== null) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new StageExit(
          3,
          `${stage} stage failed: timed out after ${budgetMs}ms`
        );
      }
      callOpts = { ...o, timeoutMs: remaining };
    }
    try {
      return textOf(await queryFn(model, p, callOpts));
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

function assertOutDirExists(outFile) {
  if (typeof outFile !== "string" || outFile.trim().length === 0) {
    throw new StageExit(2, "Missing required --out file path");
  }
  const parent = dirname(resolve(outFile));
  let isDir = false;
  try {
    isDir = statSync(parent).isDirectory();
  } catch {
    // Missing parent is reported below.
  }
  if (!isDir) {
    throw new StageExit(
      2,
      `Output directory does not exist: ${parent} (create it before running the stage)`
    );
  }
}

function writeOutFile(outFile, content) {
  try {
    writeFileSync(
      resolve(outFile),
      content.endsWith("\n") ? content : `${content}\n`
    );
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
    assertOutDirExists(opts.outFile);
    const jail = openJail(opts.repoPath);
    const prompt = prepare(jail);
    const queryFn = resolveQueryFn(opts);
    opts.log?.(`[${stage}] ${opts.preset.planner.name} started`);
    const t0 = Date.now();
    let checked;
    try {
      checked = await queryValidated({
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
    } catch (err) {
      opts.log?.(`[${stage}] failed in ${elapsedSeconds(t0)}s: ${errorMessage(err)}`);
      throw err;
    }
    opts.log?.(`[${stage}] done in ${elapsedSeconds(t0)}s`);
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
      {
        cwd: opts.repoPath,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
        maxStdoutChars: MAX_REVIEW_DIFF_CHARS + 1,
      }
    );
  } catch (err) {
    const detail = String(err?.stderr ?? "").trim() || errorMessage(err);
    // A numeric exit status means git rejected the input (e.g. bad revision);
    // timeouts, signals and spawn failures are runtime failures.
    const invalidInput = Number.isInteger(err?.code) && !err?.killed;
    throw new StageExit(
      invalidInput ? 2 : 3,
      `git diff ${invalidInput ? "failed" : "could not run"} for range ${range}: ${detail}`
    );
  }
  const raw = typeof res === "string" ? res : String(res?.stdout ?? "");
  if (raw.trim().length === 0) {
    throw new StageExit(2, `No changes in range ${range}`);
  }
  return raw.slice(0, MAX_REVIEW_DIFF_CHARS + 1);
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
    opts.log?.(`[review] ${opts.preset.reviewer.name} started`);
    const t0 = Date.now();
    let checked;
    try {
      checked = await queryValidated({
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
    } catch (err) {
      opts.log?.(`[review] failed in ${elapsedSeconds(t0)}s: ${errorMessage(err)}`);
      throw err;
    }
    opts.log?.(`[review] done in ${elapsedSeconds(t0)}s`);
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

export async function runTestReviewStage(opts) {
  const streams = resolveStreams(opts);
  try {
    const jail = openJail(opts.repoPath);
    const diff = await readDiff(opts);
    const prompt = buildTestReviewPrompt({
      diff,
      task: opts.task,
      tools: jail.tools,
    });
    const queryFn = resolveQueryFn(opts);
    opts.log?.(`[test-review] ${opts.preset.tester.name} started`);
    const t0 = Date.now();
    let checked;
    try {
      checked = await queryValidated({
        stage: "test-review",
        queryFn,
        model: opts.preset.tester,
        prompt,
        queryOpts: buildQueryOpts(opts, jail),
        retryPromptFor: buildTestReviewFormatRetryPrompt,
        validate: (raw) => {
          const parsed = parseVerdict(raw);
          return parsed.ok
            ? { ok: true, verdict: parsed.verdict, note: parsed.note }
            : parsed;
        },
      });
    } catch (err) {
      opts.log?.(
        `[test-review] failed in ${elapsedSeconds(t0)}s: ${errorMessage(err)}`
      );
      throw err;
    }
    opts.log?.(`[test-review] done in ${elapsedSeconds(t0)}s`);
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
