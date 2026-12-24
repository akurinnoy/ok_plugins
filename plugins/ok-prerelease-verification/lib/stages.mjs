import { spawn } from "node:child_process";
import { statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { PLUGIN_VERSION } from "./config.mjs";
import { queryModel } from "./enmaas.mjs";
import { createRepoJail } from "./tools.mjs";
import {
  MAX_COMMENTS_CHARS,
  MAX_DIFF_CHARS,
  MAX_ISSUE_CHARS,
  MAX_PR_BODY_CHARS,
  aggregateVerdict,
  buildReadinessFormatRetryPrompt,
  buildReadinessPrompt,
  buildVerifyFormatRetryPrompt,
  buildVerifyPrompt,
  parseReadinessVerdict,
  renderReadinessReport,
  validateChecklist,
} from "./prompts.mjs";

const EXEC_TIMEOUT_MS = 60_000;
const MAX_STDERR_CHARS = 64 * 1024;
const MAX_LINKED_ISSUES = 5;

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
  if (!jail) {
    return { withTools: base, noTools: base };
  }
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

export function parsePrRef(raw) {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  const url =
    /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)\/?(?:\?.*)?$/.exec(
      trimmed
    );
  if (url) {
    return { owner: url[1], repo: url[2], number: Number(url[3]) };
  }
  const shorthand = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)$/.exec(trimmed);
  if (shorthand) {
    return {
      owner: shorthand[1],
      repo: shorthand[2],
      number: Number(shorthand[3]),
    };
  }
  return null;
}

function capText(text, max, label, warnings, keep = "head") {
  if (typeof text !== "string" || text.length <= max) {
    return text;
  }
  warnings.push(`${label} truncated at ${max} chars`);
  const note = `... [truncated at ${max} chars]`;
  if (keep === "tail") {
    // The cut is at the start of the original: lead with the note so it
    // cannot read as content that follows the kept text.
    const kept = text.slice(text.length - max);
    return `${note}\n${kept}`;
  }
  const kept = text.slice(0, max);
  return `${kept}\n${note}`;
}

function ghErrorDetail(err) {
  if (err?.code === "ENOENT") {
    return "gh is not installed or not on PATH. Install the GitHub CLI (https://cli.github.com/) and authenticate with `gh auth login`.";
  }
  const detail = err?.stderr ? `: ${err.stderr}` : "";
  return `${errorMessage(err)}${detail}`;
}

function parseLinkedIssues(body) {
  if (typeof body !== "string") {
    return [];
  }
  const numbers = new Set();
  // All nine GitHub closing keywords (close/closes/closed, fix/fixes/fixed,
  // resolve/resolves/resolved), case-insensitive, with GitHub's optional
  // colon form ("Fixes: #123").
  for (const match of body.matchAll(
    /\b(?:fix(?:es|ed)?|close[sd]?|resolve[sd]?)\s*:?\s*#(\d+)/gi
  )) {
    numbers.add(Number(match[1]));
  }
  return [...numbers];
}

export async function fetchPrInputs({ ref, withComments, execFn }) {
  const run = typeof execFn === "function" ? execFn : defaultExecFn;
  const warnings = [];
  const repoArg = `${ref.owner}/${ref.repo}`;
  const fields = withComments
    ? "title,body,files,baseRefName,labels,comments"
    : "title,body,files,baseRefName";

  let prJson;
  try {
    const out = await run("gh", [
      "pr",
      "view",
      String(ref.number),
      "--repo",
      repoArg,
      "--json",
      fields,
    ]);
    prJson = JSON.parse(out.stdout);
  } catch (err) {
    throw new StageExit(3, `gh pr view failed: ${ghErrorDetail(err)}`);
  }
  if (
    !prJson ||
    typeof prJson !== "object" ||
    typeof prJson.title !== "string" ||
    typeof prJson.body !== "string"
  ) {
    throw new StageExit(
      3,
      "gh pr view returned an unexpected payload (expected a PR object with title and body)"
    );
  }

  // Parse closing references from the raw body BEFORE capping it, so a cap
  // can never cut off a linked issue.
  const linkedIssueNumbers = parseLinkedIssues(prJson.body);
  prJson.body = capText(prJson.body, MAX_PR_BODY_CHARS, "PR body", warnings);

  let comments = "";
  if (withComments) {
    comments = capText(
      JSON.stringify(prJson.comments ?? [], null, 2),
      MAX_COMMENTS_CHARS,
      "comments payload",
      warnings,
      "tail"
    );
    delete prJson.comments;
  }

  let diff;
  try {
    const out = await run("gh", [
      "pr",
      "diff",
      String(ref.number),
      "--repo",
      repoArg,
    ]);
    diff = capText(out.stdout, MAX_DIFF_CHARS, "diff payload", warnings);
  } catch (err) {
    throw new StageExit(3, `gh pr diff failed: ${ghErrorDetail(err)}`);
  }

  const issues = [];
  const fetchedIssues = linkedIssueNumbers.slice(0, MAX_LINKED_ISSUES);
  const skippedIssues = linkedIssueNumbers.slice(MAX_LINKED_ISSUES);
  if (skippedIssues.length > 0) {
    warnings.push(
      `linked issues capped at ${MAX_LINKED_ISSUES}: skipped ${skippedIssues
        .map((n) => `#${n}`)
        .join(", ")} (their text was not fetched)`
    );
  }
  for (const issueNumber of fetchedIssues) {
    try {
      const out = await run("gh", [
        "issue",
        "view",
        String(issueNumber),
        "--repo",
        repoArg,
      ]);
      issues.push({
        number: issueNumber,
        text: capText(out.stdout, MAX_ISSUE_CHARS, `linked issue #${issueNumber} text`, warnings),
      });
    } catch (err) {
      warnings.push(
        `linked issue #${issueNumber} could not be fetched: ${ghErrorDetail(err)}`
      );
    }
  }

  return { prJson, diff, comments, issues, warnings };
}

function buildStageHeader({ preset, repoAvailable, warnings }) {
  const lines = [
    `<!-- Generated by ok-prerelease-verification@${PLUGIN_VERSION} — preset: \`${preset.name}\`, model: \`${preset.analyst.name}\` -->`,
  ];
  if (!repoAvailable) {
    lines.push(
      "<!-- NOTE: no --repo given: the output was built from PR data alone; code-level checks (including the .V(1) log-verbosity search) were skipped. -->"
    );
  }
  for (const warning of warnings) {
    lines.push(`<!-- WARNING: ${warning} -->`);
  }
  return `${lines.join("\n")}\n\n`;
}

export async function runVerifyStage(opts) {
  const streams = resolveStreams(opts);
  try {
    assertOutDirExists(opts.outFile);
    const ref = parsePrRef(opts.prRef);
    if (!ref) {
      throw new StageExit(
        2,
        `Invalid --pr "${opts.prRef}": expected a GitHub PR URL (https://github.com/<owner>/<repo>/pull/<number>) or <owner>/<repo>#<number>`
      );
    }
    const jail = opts.repoPath ? openJail(opts.repoPath) : null;
    const inputs = await fetchPrInputs({
      ref,
      withComments: false,
      execFn: opts.execFn,
    });
    if (inputs.diff.trim().length === 0) {
      throw new StageExit(
        2,
        "The pull request has an empty diff — there is nothing to verify."
      );
    }
    const prompt = buildVerifyPrompt({
      prJson: inputs.prJson,
      issues: inputs.issues,
      diff: inputs.diff,
      tools: jail?.tools ?? [],
      repoAvailable: Boolean(jail),
    });
    const queryFn = resolveQueryFn(opts);
    opts.log?.(`[verify] ${opts.preset.analyst.name} started`);
    const t0 = Date.now();
    let checked;
    try {
      checked = await queryValidated({
        stage: "verify",
        queryFn,
        model: opts.preset.analyst,
        prompt,
        queryOpts: buildQueryOpts(opts, jail),
        retryPromptFor: buildVerifyFormatRetryPrompt,
        validate: (raw) => {
          const content = stripOuterFence(raw);
          const result = validateChecklist(content);
          return result.ok ? { ok: true, content } : result;
        },
      });
    } catch (err) {
      opts.log?.(`[verify] failed in ${elapsedSeconds(t0)}s: ${errorMessage(err)}`);
      throw err;
    }
    opts.log?.(`[verify] done in ${elapsedSeconds(t0)}s`);
    const content =
      buildStageHeader({
        preset: opts.preset,
        repoAvailable: Boolean(jail),
        warnings: inputs.warnings,
      }) + checked.content;
    writeOutFile(opts.outFile, content);
    emit(streams.stdout, content);
    return { exitCode: 0, output: content };
  } catch (err) {
    if (err instanceof StageExit) {
      return fail(streams, err.exitCode, err.message);
    }
    throw err;
  }
}

export async function runReadinessStage(opts) {
  const streams = resolveStreams(opts);
  try {
    assertOutDirExists(opts.outFile);
    const ref = parsePrRef(opts.prRef);
    if (!ref) {
      throw new StageExit(
        2,
        `Invalid --pr "${opts.prRef}": expected a GitHub PR URL (https://github.com/<owner>/<repo>/pull/<number>) or <owner>/<repo>#<number>`
      );
    }
    const jail = opts.repoPath ? openJail(opts.repoPath) : null;
    const inputs = await fetchPrInputs({
      ref,
      withComments: true,
      execFn: opts.execFn,
    });
    const prompt = buildReadinessPrompt({
      prJson: inputs.prJson,
      issues: inputs.issues,
      comments: inputs.comments,
      diff: inputs.diff,
      tools: jail?.tools ?? [],
      repoAvailable: Boolean(jail),
    });
    const queryFn = resolveQueryFn(opts);
    opts.log?.(`[readiness] ${opts.preset.analyst.name} started`);
    const t0 = Date.now();
    let checked;
    try {
      checked = await queryValidated({
        stage: "readiness",
        queryFn,
        model: opts.preset.analyst,
        prompt,
        queryOpts: buildQueryOpts(opts, jail),
        retryPromptFor: buildReadinessFormatRetryPrompt,
        validate: (raw) => {
          const parsed = parseReadinessVerdict(raw);
          return parsed.ok ? { ok: true, verdict: parsed.verdict } : parsed;
        },
      });
    } catch (err) {
      opts.log?.(`[readiness] failed in ${elapsedSeconds(t0)}s: ${errorMessage(err)}`);
      throw err;
    }
    opts.log?.(`[readiness] done in ${elapsedSeconds(t0)}s`);
    const overall = aggregateVerdict(checked.verdict);
    const report = renderReadinessReport({
      verdict: checked.verdict,
      overall,
      owner: ref.owner,
      repo: ref.repo,
      number: ref.number,
      title: inputs.prJson.title,
      linkedIssues: inputs.issues,
    });
    const content =
      buildStageHeader({
        preset: opts.preset,
        repoAvailable: Boolean(jail),
        warnings: inputs.warnings,
      }) + report;
    writeOutFile(opts.outFile, content);
    emit(streams.stdout, content);
    opts.log?.(`[readiness] overall: ${overall}`);
    return { exitCode: 0, output: content, overall };
  } catch (err) {
    if (err instanceof StageExit) {
      return fail(streams, err.exitCode, err.message);
    }
    throw err;
  }
}
