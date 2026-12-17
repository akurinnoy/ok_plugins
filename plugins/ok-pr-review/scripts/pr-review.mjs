#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig, resetConfigFile, resolveDataRoot, resolvePreset } from "../lib/config.mjs";
import {
  buildLinkedContext,
  defaultExecFn,
  ensureGithubUser,
  ensurePinnedCheckouts,
  fetchPrArtifacts,
  parsePrRef,
  parseRepoRef,
} from "../lib/context.mjs";
import { queryModel } from "../lib/enmaas.mjs";
import {
  runDeepReviewStage,
  runDraftStage,
  runFactCheckStage,
  runFullPipeline,
  runImpactStage,
  runLearnRepoStage,
  runReviewStage,
  runSummaryStage,
} from "../lib/pipeline.mjs";
import { createProgressLogger } from "../lib/progress.mjs";

const POST_COMMENTS_SCRIPT = fileURLToPath(
  new URL("./post-comments.sh", import.meta.url)
);

const KNOWN_SUBCOMMANDS = new Set([
  "run",
  "summary",
  "review",
  "deep-review",
  "impact",
  "draft",
  "comment",
  "post",
  "submit",
  "learn-repo",
  "presets",
  "config",
]);

const PRESET_SHORTHAND_FLAGS = new Map([
  ["mix", "mix"],
  ["hosted", "hosted"],
  ["anthropic", "anthropic"],
  ["openai", "openai"],
  ["google", "google"],
]);

const BOOLEAN_FLAGS = new Set([
  "deep",
  "no-deep",
  "impact",
  "no-impact",
  "no-fact-check",
  "delta",
  "dry-run",
  "json",
  "help",
]);

const VALUE_FLAGS = new Set([
  "preset",
  "budget",
  "timeout-ms",
  "progress-file",
  "data-root",
  "mode",
  "file",
]);

const VALID_POST_MODES = new Set([
  "pending",
  "comment",
  "request-changes",
  "approve",
]);
const VALID_SUBMIT_MODES = new Set(["comment", "request-changes", "approve"]);
const VALID_LEARN_MODES = new Set(["keep", "regenerate", "merge"]);

const USAGE_TEXT = [
  "# ok-pr-review CLI",
  "",
  "Usage:",
  "  node scripts/pr-review.mjs [run] <pr-ref> [options]",
  "  node scripts/pr-review.mjs <subcommand> [args] [options]",
  "",
  "Subcommands:",
  "  run <pr-ref>                          Run full review pipeline (default when <pr-ref> is first arg)",
  "  summary <pr-ref>                      Run pre-flight PR summary & scope detection",
  "  review <pr-ref>                       Run standard code review (ensemble or single-vendor)",
  "  deep-review <pr-ref>                  Run deep behavior-difference & design review",
  "  impact <pr-ref>                       Run system & operational impact review",
  "  draft <pr-ref> (alias: comment)       Draft styled comments + two-pass fact-check (never posts)",
  "  post <pr-ref>                         Create pending or submitted review on GitHub",
  "  submit <pr-ref> <review-id> <mode>    Submit an existing pending GitHub review",
  "  learn-repo <owner/repo | repo-url>    Generate or update repository profile.md",
  "  presets                               List available criticality-tiered EnMaaS presets (offline)",
  "  config reset                          Back up config.json and regenerate the commented template (offline)",
  "",
  "Preset Options:",
  "  --mix | --hosted | --anthropic | --openai | --google",
  "  --preset <name>                       Explicit preset name (default: config defaultPreset / default)",
  "",
  "Pipeline & Stage Options:",
  "  --deep / --no-deep                    Force enable or skip deep-review stage",
  "  --impact / --no-impact                Force enable or skip impact stage",
  "  --no-fact-check                       Skip two-pass adversarial fact-check after draft",
  "  --delta                               Incremental re-review mode",
  "  --budget <n>                          Max inline comment budget (default: 12)",
  "  --timeout-ms <ms>                     Per-request EnMaaS timeout in ms (default: 600000)",
  "  --progress-file <path>                Append timestamped progress events to <path> (always mirrored to stderr)",
  "  --data-root <dir>                     Override data root (default: ${OK_PR_REVIEW_HOME:-${OK_PLUGINS_HOME:-~/.ok-plugins}/ok-pr-review})",
  "  --mode <mode>                         Mode for `post` (pending|comment|request-changes|approve) or `learn-repo` (keep|regenerate|merge)",
  "  --file <path>                         Explicit markdown/JSON payload file for `post`",
  "  --dry-run                             Print GitHub review payload without calling POST API (`post`)",
  "  --json                                Print structured JSON result to stdout",
  "  -h, --help                            Show this help message",
  "",
  "Environment:",
  "  ENMAAS_API_KEY                        Required for LLM stages",
  "  ENMAAS_BASE_URL                       Optional EnMaaS gateway URL override",
  "  OK_PR_REVIEW_HOME                     Optional artifact directory override (default: ${OK_PLUGINS_HOME:-~/.ok-plugins}/ok-pr-review)",
  "  OK_PLUGINS_HOME                       Shared root for all ok-* plugins (default: ~/.ok-plugins); ok-pr-review data lives at <root>/ok-pr-review",
  "  OK_PR_REVIEW_VOICE_PROFILE            Optional markdown voice profile path override",
  "",
].join("\n");

export class CliUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = "CliUsageError";
    this.exitCode = 2;
  }
}

function looksLikePrRef(token) {
  return (
    /^https?:\/\//i.test(token) ||
    /^[^/\s#]+\/[^/\s#]+#\d+$/.test(token) ||
    /^#?\d+$/.test(token)
  );
}

function setPresetFlag(flags, nextPreset, rawFlagLabel) {
  if (flags.preset !== undefined && flags.preset !== nextPreset) {
    throw new CliUsageError(
      `Conflicting preset flags: "--preset ${flags.preset}" vs "${rawFlagLabel}"`
    );
  }
  flags.preset = nextPreset;
}

export function parseArgv(rawArgs) {
  const args = Array.isArray(rawArgs) ? [...rawArgs] : [];
  let help = false;
  let subcommand = null;
  const positionals = [];
  const flags = {};

  let i = 0;
  while (i < args.length) {
    const token = String(args[i]);

    if (token === "-h" || token === "--help") {
      help = true;
      i += 1;
      continue;
    }

    if (!token.startsWith("-")) {
      if (!subcommand) {
        if (KNOWN_SUBCOMMANDS.has(token)) {
          subcommand = token;
        } else if (looksLikePrRef(token)) {
          subcommand = "run";
          positionals.push(token);
        } else {
          throw new CliUsageError(
            `Unknown subcommand "${token}". Expected one of: run, summary, review, deep-review, impact, draft, comment, post, submit, learn-repo, presets, config reset. Pass --help for usage.`
          );
        }
      } else {
        positionals.push(token);
      }
      i += 1;
      continue;
    }

    if (!token.startsWith("--")) {
      throw new CliUsageError(`Unknown short option "${token}"`);
    }

    const eqIdx = token.indexOf("=");
    const rawName = eqIdx === -1 ? token.slice(2) : token.slice(2, eqIdx);
    const inlineVal = eqIdx === -1 ? undefined : token.slice(eqIdx + 1);

    if (PRESET_SHORTHAND_FLAGS.has(rawName)) {
      if (inlineVal !== undefined) {
        throw new CliUsageError(`Flag "--${rawName}" does not take a value`);
      }
      setPresetFlag(flags, PRESET_SHORTHAND_FLAGS.get(rawName), `--${rawName}`);
      i += 1;
      continue;
    }

    if (BOOLEAN_FLAGS.has(rawName)) {
      if (inlineVal !== undefined) {
        throw new CliUsageError(`Flag "--${rawName}" does not take a value`);
      }
      if (rawName === "help") {
        help = true;
      } else {
        flags[rawName] = true;
      }
      i += 1;
      continue;
    }

    if (VALUE_FLAGS.has(rawName)) {
      let val = inlineVal;
      if (val === undefined) {
        if (i + 1 >= args.length) {
          throw new CliUsageError(`Flag "--${rawName}" requires a value`);
        }
        val = String(args[i + 1]);
        i += 2;
      } else {
        i += 1;
      }
      if (rawName === "preset") {
        if (val.trim().length === 0) {
          throw new CliUsageError(`Flag "--preset" requires a non-empty name`);
        }
        setPresetFlag(flags, val.trim(), `--preset ${val.trim()}`);
      } else {
        flags[rawName] = val;
      }
      continue;
    }

    throw new CliUsageError(`Unknown flag "--${rawName}"`);
  }

  if (flags.deep && flags["no-deep"]) {
    throw new CliUsageError("Cannot combine --deep and --no-deep");
  }
  if (flags.impact && flags["no-impact"]) {
    throw new CliUsageError("Cannot combine --impact and --no-impact");
  }

  return { help, subcommand, positionals, flags };
}

function assertAllowedFlags(subcommand, flags, allowed) {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(flags)) {
    if (!allowedSet.has(key)) {
      throw new CliUsageError(
        `Flag "--${key}" is not supported by "${subcommand}"`
      );
    }
  }
}

function assertPositionalCount(subcommand, positionals, expected, usageHint) {
  if (positionals.length < expected) {
    throw new CliUsageError(
      `Missing required argument for "${subcommand}". Expected: ${usageHint}`
    );
  }
  if (positionals.length > expected) {
    throw new CliUsageError(
      `Unexpected positional argument "${positionals[expected]}" for "${subcommand}"`
    );
  }
}

function parsePositiveIntFlag(raw, flagName) {
  if (raw === undefined) {
    return undefined;
  }
  const num = Number(raw);
  if (!Number.isInteger(num) || num <= 0) {
    throw new CliUsageError(
      `Invalid ${flagName} "${raw}": expected a positive integer`
    );
  }
  return num;
}

function parsePrRefCli(raw, resolveRepoFn) {
  try {
    return parsePrRef(raw, { resolveRepoFn });
  } catch (err) {
    throw new CliUsageError(err?.message ?? String(err));
  }
}

function parseRepoRefCli(raw) {
  try {
    return parseRepoRef(raw);
  } catch (err) {
    throw new CliUsageError(err?.message ?? String(err));
  }
}

function resolvePresetCli(config, presetName) {
  try {
    return resolvePreset(config, presetName);
  } catch (err) {
    throw new CliUsageError(err?.message ?? String(err));
  }
}

function requireApiKey(env) {
  const key =
    typeof env?.ENMAAS_API_KEY === "string" ? env.ENMAAS_API_KEY.trim() : "";
  if (!key) {
    const err = new Error(
      "Missing required environment variable ENMAAS_API_KEY. Export ENMAAS_API_KEY before running EnMaaS review stages."
    );
    err.exitCode = 1;
    throw err;
  }
  return key;
}

function writeOut(stream, text) {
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

async function execCommand(execFn, cmd, args, opts = {}) {
  const fn = typeof execFn === "function" ? execFn : defaultExecFn;
  const res = await fn(cmd, args, opts);
  if (typeof res === "string") {
    return { stdout: res, stderr: "" };
  }
  return {
    stdout: String(res?.stdout ?? ""),
    stderr: String(res?.stderr ?? ""),
  };
}

export function detectExistingCheckouts(pr, repoDir, rawDir) {
  const prNumber = typeof pr === "object" && pr !== null ? pr.number : pr;
  const checkDir = join(repoDir, `${prNumber}-check`);
  const checkoutsMdPath = join(checkDir, "CHECKOUTS.md");
  const roots = {
    pr: join(checkDir, "pr"),
    base: join(checkDir, "base"),
    main: join(checkDir, "main"),
  };
  if (
    !existsSync(roots.pr) ||
    !existsSync(roots.base) ||
    !existsSync(roots.main) ||
    !existsSync(checkoutsMdPath)
  ) {
    return null;
  }

  if (rawDir) {
    const metadataPath = join(rawDir, "metadata.json");
    if (existsSync(metadataPath)) {
      let headRefOid = "";
      try {
        const parsed = JSON.parse(readFileSync(metadataPath, "utf8"));
        headRefOid =
          typeof parsed?.headRefOid === "string" ? parsed.headRefOid.trim() : "";
      } catch {
        headRefOid = "";
      }
      if (headRefOid) {
        let checkoutsMd = "";
        try {
          checkoutsMd = readFileSync(checkoutsMdPath, "utf8");
        } catch {
          return null;
        }
        if (!checkoutsMd.includes(headRefOid)) {
          return null;
        }
      }
    }
  }

  return { ok: true, checkDir, roots };
}

async function prepareStandaloneStage(stageName, workCtx) {
  const { pr, config, repoDir, rawDir, execFn, flags } = workCtx;
  const linkedContextPath = join(repoDir, `${pr.number}-linked-context.md`);
  const needsCheckouts = stageName !== "summary";

  if (typeof workCtx.fetchFn === "function") {
    await workCtx.fetchFn(workCtx);
    if (needsCheckouts && !workCtx.checkouts) {
      workCtx.checkouts = detectExistingCheckouts(pr, repoDir, rawDir);
    }
    return;
  }

  const hasRaw =
    existsSync(join(rawDir, "metadata.json")) &&
    existsSync(join(rawDir, "diff.txt"));

  const summarizeFn = async (rawMd) => {
    const fn =
      typeof workCtx.queryFn === "function"
        ? workCtx.queryFn
        : (spec, p, qOpts) =>
            queryModel(spec, p, {
              apiKey: workCtx.apiKey,
              baseUrl: config.baseUrl,
              timeoutMs: flags.timeoutMs ?? config.timeoutMs,
              ...qOpts,
            });
    const res = await fn(
      workCtx.preset.mechanical,
      `Summarize the following linked issues/PRs/tickets concisely while preserving every requirement and access note:\n\n${rawMd}`,
      { stage: "linked-context-summary" }
    );
    return res?.ok ? res.content : rawMd;
  };

  if (!hasRaw || flags.delta) {
    workCtx.logFn?.(`[fetch] Fetching PR artifacts for ${pr.canonical}...`);
    workCtx.githubUser =
      workCtx.githubUser ?? (await ensureGithubUser(config.dataRoot, execFn));
    await fetchPrArtifacts(pr, rawDir, {
      execFn,
      deltaOnly:
        hasRaw &&
        existsSync(join(rawDir, "overview.txt")) &&
        Boolean(flags.delta),
    });
    await buildLinkedContext(pr, rawDir, linkedContextPath, {
      execFn,
      summarizeFn,
    });
  } else if (!existsSync(linkedContextPath)) {
    await buildLinkedContext(pr, rawDir, linkedContextPath, {
      execFn,
      summarizeFn,
    });
  }

  if (needsCheckouts && !workCtx.checkouts) {
    const existing = !flags.delta
      ? detectExistingCheckouts(pr, repoDir, rawDir)
      : null;
    if (existing) {
      workCtx.checkouts = existing;
    } else {
      workCtx.logFn?.(`[checkouts] Pinning 3-way worktrees for ${pr.canonical}...`);
      workCtx.checkouts = await ensurePinnedCheckouts(pr, repoDir, { execFn });
    }
  }
}

function formatPresetsMarkdown(config) {
  const lines = [
    "# ok-pr-review Presets",
    "",
    `- **Default Preset:** \`${config.defaultPreset}\` _(alias: \`--mix\`)_`,
    `- **Data Root:** \`${config.dataRoot}\``,
    `- **Gateway:** \`${config.baseUrl}\``,
    `- **Default Timeout:** \`${config.timeoutMs}ms\``,
    `- **Comment Budget:** \`${config.commentBudget}\``,
  ];

  if (config.overrides?.length > 0) {
    lines.push(`- **Overridden by config.json:** ${config.overrides.join(", ")}`);
  }

  const roles = [
    ["deepReview", "deepReview"],
    ["impact", "impact"],
    ["verifyCode", "verifyCode"],
    ["crossChecker", "crossChecker"],
    ["synthesis", "synthesis"],
    ["mechanical", "mechanical"],
  ];

  for (const [presetName, preset] of Object.entries(config.presets)) {
    const badge = presetName === config.defaultPreset ? " _(default)_" : "";
    const reviewerList = preset.reviewers
      .map((m) => `\`${m.name}\` (\`${m.modelId}\`, \`${m.protocol}\`)`)
      .join(" + ");

    lines.push(
      "",
      `## \`${presetName}\`${badge}`,
      "",
      `- **reviewers (${preset.reviewers.length === 1 ? "single" : "ensemble"}):** ${reviewerList}`
    );
    for (const [label, key] of roles) {
      const m = preset[key];
      lines.push(
        `- **${label}:** \`${m.name}\` (\`${m.modelId}\`, \`${m.protocol}\`${m.effort ? `, effort=\`${m.effort}\`` : ""})`
      );
    }
  }

  lines.push("");
  return lines.join("\n");
}

function formatRunMarkdown(result, preset) {
  const fc = result.factCheck;
  const fcSummary = fc.skipped
    ? `skipped (${fc.reason})`
    : `${fc.confirmed} confirmed, ${fc.corrected} corrected, ${fc.dropped} dropped, ${fc.needHuman} needs human decision`;

  const lines = [
    `# PR Review Complete: ${result.pr.canonical}`,
    "",
    `- **Preset:** \`${preset.name}\``,
    `- **Perspective:** \`${result.summary.perspective}\``,
    `- **Verdict:** \`${result.review.verdict}\` (${result.review.criticalCount} critical, ${result.review.warningCount} warning, ${result.review.suggestionCount} suggestion${result.review.degraded ? "; degraded ensemble" : ""})`,
    `- **Drafted Comments:** ${result.draft.inlineComments} inline, ${result.draft.generalComments} general`,
    `- **Fact-Check:** ${fcSummary}`,
    "",
    "## Artifacts",
    "",
    `- **Summary:** \`${result.summary.filePath}\``,
    `- **Review:** \`${result.review.filePath}\``,
  ];
  if (result.deepReview) {
    lines.push(`- **Deep Review:** \`${result.deepReview.filePath}\``);
  }
  if (result.impact) {
    lines.push(`- **Impact Review:** \`${result.impact.filePath}\``);
  }
  lines.push(
    `- **Comment Draft:** \`${result.draft.filePath}\``,
    `- **Fact-Check Report:** \`${fc.reportPath}\``,
    "",
    "No comments were posted to GitHub. Review the draft and get explicit user approval before running `post`.",
    ""
  );
  return lines.join("\n");
}

function normalizeStageFlags(flags) {
  return {
    deep: Boolean(flags.deep),
    noDeep: Boolean(flags["no-deep"]),
    impact: Boolean(flags.impact),
    noImpact: Boolean(flags["no-impact"]),
    noFactCheck: Boolean(flags["no-fact-check"]),
    delta: Boolean(flags.delta),
    budget: parsePositiveIntFlag(flags.budget, "--budget"),
    timeoutMs: parsePositiveIntFlag(flags["timeout-ms"], "--timeout-ms"),
    mode: flags.mode,
  };
}

export async function runCli(argv, deps = {}) {
  const env = deps.env ?? process.env;
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const execFn = deps.execFn ?? defaultExecFn;

  try {
    const { help, subcommand, positionals, flags } = parseArgv(argv);
    const progressLog = createProgressLogger(
      stderr,
      typeof flags["progress-file"] === "string" ? flags["progress-file"] : undefined,
      "ok-pr-review"
    );
    const logFn = (msg) => progressLog(`[ok-pr-review] ${msg}`);

    if (help) {
      writeOut(stdout, USAGE_TEXT);
      return 0;
    }

    if (!subcommand) {
      throw new CliUsageError(
        "Missing subcommand or <pr-ref>. Expected one of: run, summary, review, deep-review, impact, draft, comment, post, submit, learn-repo, presets, config reset. Pass --help for usage."
      );
    }

    const dataRootOverride =
      typeof flags["data-root"] === "string" && flags["data-root"].trim().length > 0
        ? flags["data-root"].trim()
        : flags["data-root"] !== undefined
          ? (() => {
              throw new CliUsageError('Flag "--data-root" requires a non-empty path');
            })()
          : undefined;

    if (subcommand === "config") {
      if (positionals.length === 0) {
        throw new CliUsageError(
          'Missing action for subcommand "config". Expected: config reset.'
        );
      }
      if (positionals.length > 1) {
        throw new CliUsageError(
          `Unexpected positional argument "${positionals[1]}" for subcommand "config". Expected: config reset.`
        );
      }
      if (positionals[0] !== "reset") {
        throw new CliUsageError(
          `Unknown action "${positionals[0]}" for subcommand "config". Expected: config reset.`
        );
      }
      assertAllowedFlags("config reset", flags, ["data-root"]);
      const { backedUpTo, configPath } = resetConfigFile(
        resolveDataRoot(dataRootOverride, env, deps.homeDir)
      );
      writeOut(
        stdout,
        [
          "# PR Review Config Reset",
          "",
          `- **Backed up to:** ${backedUpTo === null ? "(none)" : `\`${backedUpTo}\``}`,
          `- **Config file:** \`${configPath}\``,
          "",
        ].join("\n")
      );
      return 0;
    }

    if (subcommand === "presets") {
      assertAllowedFlags("presets", flags, ["data-root", "json"]);
      assertPositionalCount("presets", positionals, 0, "presets [--json]");
      const config = loadConfig({
        dataRoot: dataRootOverride,
        env,
        homeDir: deps.homeDir,
        stderr,
      });
      if (flags.json) {
        writeOut(
          stdout,
          JSON.stringify(
            {
              defaultPreset: config.defaultPreset,
              dataRoot: config.dataRoot,
              baseUrl: config.baseUrl,
              timeoutMs: config.timeoutMs,
              commentBudget: config.commentBudget,
              presets: config.presets,
            },
            null,
            2
          )
        );
      } else {
        writeOut(stdout, formatPresetsMarkdown(config));
      }
      return 0;
    }

    if (subcommand === "post") {
      assertAllowedFlags("post", flags, [
        "mode",
        "file",
        "dry-run",
        "data-root",
        "json",
      ]);
      assertPositionalCount(
        "post",
        positionals,
        1,
        "post <pr-ref> [--mode pending|comment|request-changes|approve] [--file <path>] [--dry-run]"
      );
      const mode = flags.mode ?? "pending";
      if (!VALID_POST_MODES.has(mode)) {
        throw new CliUsageError(
          `Invalid --mode "${mode}" for "post". Expected one of: pending, comment, request-changes, approve`
        );
      }
      const pr = parsePrRefCli(positionals[0], deps.resolveRepoFn);
      const dataRoot = resolveDataRoot(dataRootOverride, env, deps.homeDir);
      const commentFile =
        flags.file !== undefined
          ? flags.file.trim().length > 0
            ? resolve(flags.file.trim())
            : (() => {
                throw new CliUsageError('Flag "--file" requires a non-empty path');
              })()
          : join(dataRoot, "repos", pr.owner, pr.repo, `${pr.number}-comment.md`);

      if (!existsSync(commentFile)) {
        throw new Error(
          `Comment file not found at ${commentFile}. Run "draft" or "run" first, or pass --file <path>.`
        );
      }

      const scriptArgs = [
        POST_COMMENTS_SCRIPT,
        "create",
        pr.owner,
        pr.repo,
        String(pr.number),
        commentFile,
        mode,
      ];
      if (flags["dry-run"]) {
        scriptArgs.push("--dry-run");
      }

      const res = await execCommand(execFn, "bash", scriptArgs, { env });
      if (res.stderr.trim().length > 0) {
        writeOut(stderr, res.stderr.trimEnd());
      }
      if (res.stdout.trim().length > 0) {
        writeOut(stdout, res.stdout.trimEnd());
      }
      return 0;
    }

    if (subcommand === "submit") {
      assertAllowedFlags("submit", flags, ["mode", "data-root", "json"]);
      if (positionals.length < 2 || positionals.length > 3) {
        throw new CliUsageError(
          'Expected: submit <pr-ref> <review-id> <comment|request-changes|approve>'
        );
      }
      if (positionals.length === 3 && flags.mode !== undefined && flags.mode !== positionals[2]) {
        throw new CliUsageError(
          `Conflicting submit modes: positional "${positionals[2]}" vs --mode "${flags.mode}"`
        );
      }
      const mode = positionals[2] ?? flags.mode;
      if (!mode || !VALID_SUBMIT_MODES.has(mode)) {
        throw new CliUsageError(
          `Invalid or missing submit mode "${mode ?? ""}". Expected one of: comment, request-changes, approve`
        );
      }
      const pr = parsePrRefCli(positionals[0], deps.resolveRepoFn);
      const reviewId = String(positionals[1]).trim();
      if (!/^\d+$/.test(reviewId)) {
        throw new CliUsageError(
          `Invalid review ID "${positionals[1]}": expected a numeric review ID`
        );
      }

      const res = await execCommand(
        execFn,
        "bash",
        [
          POST_COMMENTS_SCRIPT,
          "submit",
          pr.owner,
          pr.repo,
          String(pr.number),
          reviewId,
          mode,
        ],
        { env }
      );
      if (res.stderr.trim().length > 0) {
        writeOut(stderr, res.stderr.trimEnd());
      }
      if (res.stdout.trim().length > 0) {
        writeOut(stdout, res.stdout.trimEnd());
      }
      return 0;
    }

    if (subcommand === "learn-repo") {
      assertAllowedFlags("learn-repo", flags, [
        "preset",
        "mode",
        "timeout-ms",
        "progress-file",
        "data-root",
        "json",
      ]);
      assertPositionalCount(
        "learn-repo",
        positionals,
        1,
        "learn-repo <owner/repo | repo-url> [--mode keep|regenerate|merge]"
      );
      const mode = flags.mode ?? "keep";
      if (!VALID_LEARN_MODES.has(mode)) {
        throw new CliUsageError(
          `Invalid --mode "${mode}" for "learn-repo". Expected one of: keep, regenerate, merge`
        );
      }
      const stageFlags = normalizeStageFlags({ ...flags, mode });
      const repo = parseRepoRefCli(positionals[0]);
      const config = loadConfig({
        dataRoot: dataRootOverride,
        env,
        homeDir: deps.homeDir,
        stderr,
      });
      const preset = resolvePresetCli(config, flags.preset);
      const profilePath = join(
        config.dataRoot,
        "repos",
        repo.owner,
        repo.repo,
        "profile.md"
      );

      let apiKey = "";
      if (!(mode === "keep" && existsSync(profilePath))) {
        apiKey = requireApiKey(env);
      }

      const result = await runLearnRepoStage({
        repo,
        config,
        preset,
        dataRoot: config.dataRoot,
        apiKey,
        flags: stageFlags,
        execFn,
        queryFn: deps.queryFn,
        logFn,
      });

      if (flags.json) {
        writeOut(stdout, JSON.stringify({ repo, ...result }, null, 2));
      } else {
        writeOut(
          stdout,
          `# Repository Profile (${repo.canonical})\n\n- **Action:** \`${result.action}\`\n- **File:** \`${result.filePath}\`\n`
        );
      }
      return 0;
    }

    const effectiveSubcommand = subcommand === "comment" ? "draft" : subcommand;

    const allowedByStage = {
      run: [
        "preset",
        "deep",
        "no-deep",
        "impact",
        "no-impact",
        "no-fact-check",
        "delta",
        "budget",
        "timeout-ms",
        "progress-file",
        "data-root",
        "json",
      ],
      summary: [
        "preset",
        "deep",
        "no-deep",
        "impact",
        "no-impact",
        "delta",
        "timeout-ms",
        "progress-file",
        "data-root",
        "json",
      ],
      review: [
        "preset",
        "delta",
        "timeout-ms",
        "progress-file",
        "data-root",
        "json",
      ],
      "deep-review": [
        "preset",
        "delta",
        "timeout-ms",
        "progress-file",
        "data-root",
        "json",
      ],
      impact: [
        "preset",
        "delta",
        "timeout-ms",
        "progress-file",
        "data-root",
        "json",
      ],
      draft: [
        "preset",
        "budget",
        "no-fact-check",
        "delta",
        "timeout-ms",
        "progress-file",
        "data-root",
        "json",
      ],
    };

    assertAllowedFlags(subcommand, flags, allowedByStage[effectiveSubcommand]);
    assertPositionalCount(
      subcommand,
      positionals,
      1,
      `${subcommand} <pr-ref>`
    );

    const stageFlags = normalizeStageFlags(flags);
    const pr = parsePrRefCli(positionals[0], deps.resolveRepoFn);
    const config = loadConfig({
      dataRoot: dataRootOverride,
      env,
      homeDir: deps.homeDir,
      stderr,
    });
    const preset = resolvePresetCli(config, flags.preset);
    const apiKey = requireApiKey(env);

    const repoDir = join(config.dataRoot, "repos", pr.owner, pr.repo);
    const rawDir = join(repoDir, `${pr.number}-raw`);

    const wrappedFetchFn =
      typeof deps.fetchFn === "function"
        ? async (workCtx) => {
            await deps.fetchFn(workCtx);
            if (!workCtx.checkouts) {
              workCtx.checkouts = detectExistingCheckouts(pr, repoDir, rawDir);
            }
          }
        : undefined;

    let voiceProfileText = "";
    if (config.voiceProfilePath) {
      try {
        voiceProfileText = readFileSync(config.voiceProfilePath, "utf8");
      } catch {
        voiceProfileText = "";
      }
    }

    const baseCtx = {
      pr,
      config,
      preset,
      dataRoot: config.dataRoot,
      repoDir,
      rawDir,
      apiKey,
      voiceProfileText,
      flags: stageFlags,
      execFn,
      queryFn: deps.queryFn,
      fetchFn: wrappedFetchFn,
      logFn,
    };

    if (effectiveSubcommand === "run") {
      logFn(`[run] Starting review pipeline for ${pr.canonical} (preset=${preset.name})...`);
      const result = await runFullPipeline(baseCtx);
      if (flags.json) {
        writeOut(stdout, JSON.stringify(result, null, 2));
      } else {
        writeOut(stdout, formatRunMarkdown(result, preset));
      }
      return 0;
    }

    await prepareStandaloneStage(effectiveSubcommand, baseCtx);

    if (effectiveSubcommand === "summary") {
      const result = await runSummaryStage(baseCtx);
      if (flags.json) {
        writeOut(stdout, JSON.stringify({ pr, ...result }, null, 2));
      } else {
        writeOut(
          stdout,
          `# PR Summary: ${pr.canonical}\n\n- **Perspective:** \`${result.perspective}\`\n- **Scope:** deepReview=\`${result.scope.runDeepReview}\`, impact=\`${result.scope.runImpact}\`\n- **File:** \`${result.filePath}\`\n`
        );
      }
      return 0;
    }

    if (effectiveSubcommand === "review") {
      logFn(`[review] Running standard review for ${pr.canonical} (preset=${preset.name})...`);
      const result = await runReviewStage(baseCtx);
      if (flags.json) {
        writeOut(stdout, JSON.stringify({ pr, ...result }, null, 2));
      } else {
        writeOut(
          stdout,
          `# Standard Review: ${pr.canonical}\n\n- **Verdict:** \`${result.verdict}\` (${result.criticalCount} critical, ${result.warningCount} warning, ${result.suggestionCount} suggestion)\n- **File:** \`${result.filePath}\`\n`
        );
      }
      return 0;
    }

    if (effectiveSubcommand === "deep-review") {
      logFn(`[deep-review] Running deep review for ${pr.canonical}...`);
      const result = await runDeepReviewStage(baseCtx);
      if (flags.json) {
        writeOut(stdout, JSON.stringify({ pr, ...result }, null, 2));
      } else {
        writeOut(
          stdout,
          `# Deep Review: ${pr.canonical}\n\n- **File:** \`${result.filePath}\`\n`
        );
      }
      return 0;
    }

    if (effectiveSubcommand === "impact") {
      logFn(`[impact] Running system impact review for ${pr.canonical}...`);
      const result = await runImpactStage(baseCtx);
      if (flags.json) {
        writeOut(stdout, JSON.stringify({ pr, ...result }, null, 2));
      } else {
        writeOut(
          stdout,
          `# System Impact Review: ${pr.canonical}\n\n- **Docs Only Skipped:** \`${result.skippedDocsOnly}\`\n- **File:** \`${result.filePath}\`\n`
        );
      }
      return 0;
    }

    if (effectiveSubcommand === "draft") {
      logFn(`[draft] Drafting comments for ${pr.canonical}...`);
      const draft = await runDraftStage(baseCtx);
      logFn(`[fact-check] Running fact-check stage for ${pr.canonical}...`);
      const factCheck = await runFactCheckStage(baseCtx);
      if (typeof factCheck.inlineComments === "number") {
        draft.inlineComments = factCheck.inlineComments;
      }
      if (typeof factCheck.generalComments === "number") {
        draft.generalComments = factCheck.generalComments;
      }
      if (flags.json) {
        writeOut(stdout, JSON.stringify({ pr, draft, factCheck }, null, 2));
      } else {
        const fcLine = factCheck.skipped
          ? `skipped (${factCheck.reason})`
          : `${factCheck.confirmed} confirmed, ${factCheck.corrected} corrected, ${factCheck.dropped} dropped, ${factCheck.needHuman} needs human decision`;
        writeOut(
          stdout,
          [
            `# Comment Draft Ready: ${pr.canonical}`,
            "",
            `- **Comments:** ${draft.inlineComments} inline, ${draft.generalComments} general`,
            `- **Fact-Check:** ${fcLine}`,
            `- **Comment File:** \`${draft.filePath}\``,
            `- **Fact-Check Report:** \`${factCheck.reportPath}\``,
            "",
            "No comments were posted to GitHub. Review the draft and get explicit user approval before running `post`.",
            "",
          ].join("\n")
        );
      }
      return 0;
    }

    throw new CliUsageError(`Unknown subcommand "${subcommand}"`);
  } catch (err) {
    const code =
      typeof err?.exitCode === "number" && Number.isInteger(err.exitCode)
        ? err.exitCode
        : 1;
    const message = err?.message || String(err);
    writeOut(stderr, `[ok-pr-review] ERROR: ${message}`);
    return code;
  }
}

function safeRealpath(targetPath) {
  try {
    return realpathSync(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

const isDirectExecution =
  typeof process.argv[1] === "string" &&
  process.argv[1].length > 0 &&
  safeRealpath(process.argv[1]) === safeRealpath(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  const exitCode = await runCli(process.argv.slice(2));
  process.exit(exitCode);
}
