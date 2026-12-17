#!/usr/bin/env node
import { readFileSync } from "node:fs";
import {
  loadConfig,
  resetConfigFile,
  resolveDataRoot,
  resolvePreset,
} from "../lib/config.mjs";
import { loadRuns } from "../lib/storage.mjs";
import { createProgressLogger } from "../lib/progress.mjs";
import { runCouncil } from "../lib/council.mjs";
import {
  computeStats,
  formatStatsMarkdown,
  loadChairmanBenchmarks,
  benchmarkChairman,
} from "../lib/stats.mjs";

const USAGE_TEXT = [
  "# ok-council CLI",
  "",
  "Usage:",
  "  node scripts/council.mjs <subcommand> [options]",
  "",
  "Subcommands:",
  "  run                 Run a 3-phase AI Council session and print the Markdown verdict",
  "  stats               Print aggregated model quality & peer-review statistics (offline)",
  "  benchmark-chairman  Blind-benchmark all preset models as Phase-3 Chairman on saved runs",
  "  presets             List available council presets and member models (offline)",
  "  config reset        Back up config.json and regenerate the commented template (offline)",
  "",
  "Options for `run`:",
  "  --preset <name>         Preset name (hosted | balanced | frontier)",
  "  --chairman <name|rotate> Pin Chairman model name/id or rotate (default: preset config)",
  "  --query <text>          Question / prompt text",
  "  --query-file <path>     Read question / prompt text from file (or pipe via stdin)",
  "  --timeout-ms <ms>       Per-request HTTP timeout in milliseconds (default: 600000)",
  "  --no-review             Skip Phase-2 blind peer review",
  "  --progress-file <path>  Write timestamped progress events to <path> (re-created on each run; always mirrored to stderr)",
  "  --data-root <dir>       Override data directory (default: ${OK_COUNCIL_HOME:-${OK_PLUGINS_HOME:-~/.ok-plugins}/ok-council})",
  "",
  "Options for `stats`:",
  "  --preset <name>         Filter runs by preset name",
  "  --data-root <dir>       Override data directory",
  "",
  "Options for `benchmark-chairman`:",
  "  --run <run_id>          Benchmark a specific historical council run_id",
  "  --last <N>              Benchmark the most recent N runs (default: 1)",
  "  --preset <name>         Filter runs / resolve preset by name",
  "  --timeout-ms <ms>       Per-request HTTP timeout in milliseconds",
  "  --data-root <dir>       Override data directory",
  "",
  "Options for `presets`:",
  "  --data-root <dir>       Override data directory",
  "",
  "Options for `config reset`:",
  "  --data-root <dir>       Override data directory",
  "",
  "Environment:",
  "  ENMAAS_API_KEY          Required for `run` and `benchmark-chairman`",
  "  ENMAAS_BASE_URL         Optional gateway override (default: https://api.enmaas.devshift.net)",
  "  OK_COUNCIL_HOME         Optional data directory override (default: ${OK_PLUGINS_HOME:-~/.ok-plugins}/ok-council)",
  "  OK_PLUGINS_HOME         Shared root for all ok-* plugins (default: ~/.ok-plugins); council data lives at <root>/ok-council",
  "",
].join("\n");

class CliUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = "CliUsageError";
    this.exitCode = 2;
  }
}

function parseArgv(rawArgs) {
  const args = [...rawArgs];
  let help = false;
  let subcommand = null;
  let configAction = null;
  const flags = {};

  const booleanFlags = new Set(["no-review", "help"]);
  const valueFlags = new Set([
    "preset",
    "chairman",
    "query",
    "query-file",
    "timeout-ms",
    "progress-file",
    "data-root",
    "run",
    "last",
  ]);

  let i = 0;
  while (i < args.length) {
    const token = args[i];

    if (token === "-h" || token === "--help") {
      help = true;
      i += 1;
      continue;
    }

    if (!token.startsWith("-")) {
      if (!subcommand) {
        subcommand = token;
        i += 1;
        continue;
      }
      if (subcommand === "config" && configAction === null) {
        configAction = token;
        i += 1;
        continue;
      }
      throw new CliUsageError(
        `Unexpected positional argument "${token}" for subcommand "${subcommand}"`
      );
    }

    if (!token.startsWith("--")) {
      throw new CliUsageError(`Unknown short option "${token}"`);
    }

    const eqIdx = token.indexOf("=");
    const rawName =
      eqIdx === -1 ? token.slice(2) : token.slice(2, eqIdx);
    const inlineVal = eqIdx === -1 ? undefined : token.slice(eqIdx + 1);

    if (booleanFlags.has(rawName)) {
      if (inlineVal !== undefined) {
        throw new CliUsageError(
          `Flag "--${rawName}" does not take a value`
        );
      }
      if (rawName === "help") {
        help = true;
      } else {
        flags[rawName] = true;
      }
      i += 1;
      continue;
    }

    if (valueFlags.has(rawName)) {
      let val = inlineVal;
      if (val === undefined) {
        if (i + 1 >= args.length) {
          throw new CliUsageError(`Flag "--${rawName}" requires a value`);
        }
        val = args[i + 1];
        i += 2;
      } else {
        i += 1;
      }
      flags[rawName] = val;
      continue;
    }

    throw new CliUsageError(`Unknown flag "--${rawName}"`);
  }

  return { help, subcommand, configAction, flags };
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

function requireApiKey(env = process.env) {
  const key =
    typeof env.ENMAAS_API_KEY === "string" ? env.ENMAAS_API_KEY.trim() : "";
  if (!key) {
    throw new CliUsageError(
      "Missing required environment variable ENMAAS_API_KEY. Export ENMAAS_API_KEY before running live EnMaaS council commands."
    );
  }
  return key;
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

async function readStdinText() {
  if (process.stdin.isTTY) {
    return "";
  }
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
  }
  return chunks.join("");
}

function makeLogProgress(progressFile) {
  const logger = createProgressLogger(
    process.stderr,
    progressFile,
    "ok-council"
  );
  return (msg) => {
    const normalized = String(msg).replace(/^Phase ([123]):/, "Phase $1/3:");
    logger(`[ok-council] ${normalized}`);
  };
}

function formatPresetsMarkdown(config) {
  const lines = [
    "# Council Presets",
    "",
    `- **Default Preset:** \`${config.defaultPreset}\``,
    `- **Data Root:** \`${config.dataRoot}\``,
    `- **Gateway:** \`${config.baseUrl}\``,
    `- **Default Timeout:** \`${config.timeoutMs}ms\``,
  ];

  if (config.overrides?.length > 0) {
    lines.push(
      `- **Overridden by config.json:** ${config.overrides.join(", ")}`
    );
  }

  for (const [presetName, preset] of Object.entries(config.presets)) {
    const defaultBadge =
      presetName === config.defaultPreset ? " _(default)_" : "";
    lines.push(
      "",
      `## \`${presetName}\`${defaultBadge}`,
      "",
      `- **Chairman:** \`${preset.chairman}\``,
      "",
      "| Model | Wire ID | Protocol | Effort |",
      "|---|---|---|---|"
    );

    for (const m of preset.models) {
      lines.push(
        `| \`${m.name}\` | \`${m.modelId}\` | \`${m.protocol}\` | ${
          m.effort ? `\`${m.effort}\`` : "—"
        } |`
      );
    }
  }

  lines.push("");
  return lines.join("\n");
}

function writeMarkdownStdout(md) {
  process.stdout.write(md.endsWith("\n") ? md : `${md}\n`);
}

async function main() {
  const { help, subcommand, configAction, flags } = parseArgv(process.argv.slice(2));

  if (help || !subcommand) {
    if (help) {
      writeMarkdownStdout(USAGE_TEXT);
      return;
    }
    throw new CliUsageError(
      "Missing subcommand. Expected one of: run, stats, benchmark-chairman, presets, config reset (pass --help for usage)."
    );
  }

  const dataRoot = resolveDataRoot(
    typeof flags["data-root"] === "string" &&
      flags["data-root"].trim().length > 0
      ? flags["data-root"].trim()
      : undefined,
    process.env
  );

  if (subcommand === "config") {
    if (configAction !== "reset") {
      throw new CliUsageError(
        configAction === null
          ? 'Missing action for subcommand "config". Expected: config reset.'
          : `Unknown action "${configAction}" for subcommand "config". Expected: config reset.`
      );
    }
    assertAllowedFlags("config reset", flags, ["data-root"]);
    const { backedUpTo, configPath } = resetConfigFile(dataRoot);
    writeMarkdownStdout(
      [
        "# Council Config Reset",
        "",
        `- **Backed up to:** ${backedUpTo === null ? "(none)" : `\`${backedUpTo}\``}`,
        `- **Config file:** \`${configPath}\``,
        "",
      ].join("\n")
    );
    return;
  }

  if (subcommand === "presets") {
    assertAllowedFlags("presets", flags, ["data-root"]);
    const config = loadConfig({ dataRoot, env: process.env });
    writeMarkdownStdout(formatPresetsMarkdown(config));
    return;
  }

  if (subcommand === "stats") {
    assertAllowedFlags("stats", flags, ["preset", "data-root"]);
    const presetFilter =
      typeof flags.preset === "string" && flags.preset.trim().length > 0
        ? flags.preset.trim()
        : undefined;
    const runs = loadRuns(dataRoot, {
      preset: presetFilter,
      onWarn: (warnMsg) => process.stderr.write(`[ok-council] WARN: ${warnMsg}\n`),
    });
    const summary = computeStats(runs);
    const chairmanBenchmarks = loadChairmanBenchmarks(dataRoot, {
      preset: presetFilter,
    });
    writeMarkdownStdout(
      formatStatsMarkdown(summary, presetFilter, { chairmanBenchmarks })
    );
    return;
  }

  if (subcommand === "run") {
    assertAllowedFlags("run", flags, [
      "preset",
      "chairman",
      "query",
      "query-file",
      "timeout-ms",
      "no-review",
      "progress-file",
      "data-root",
    ]);

    const apiKey = requireApiKey(process.env);

    if (flags.query !== undefined && flags["query-file"] !== undefined) {
      throw new CliUsageError("Cannot pass both --query and --query-file");
    }

    const timeoutOverride = parsePositiveIntFlag(
      flags["timeout-ms"],
      "--timeout-ms"
    );

    let queryText = "";
    if (flags.query !== undefined) {
      queryText = String(flags.query);
    } else if (flags["query-file"] !== undefined) {
      try {
        queryText = readFileSync(flags["query-file"], "utf8");
      } catch (err) {
        throw new Error(
          `Failed to read --query-file "${flags["query-file"]}": ${err.message}`
        );
      }
    } else {
      queryText = await readStdinText();
    }

    if (queryText.trim().length === 0) {
      throw new CliUsageError(
        "Empty query: pass --query <text>, --query-file <path>, or pipe non-empty text via stdin."
      );
    }

    const config = loadConfig({ dataRoot, env: process.env });
    const preset = resolvePreset(config, flags.preset);

    const result = await runCouncil({
      query: queryText,
      preset,
      dataRoot,
      apiKey,
      baseUrl: config.baseUrl,
      timeoutMs: timeoutOverride ?? config.timeoutMs,
      chairmanOverride: flags.chairman,
      skipReview: Boolean(flags["no-review"]),
      onProgress: makeLogProgress(
        typeof flags["progress-file"] === "string"
          ? flags["progress-file"]
          : undefined
      ),
    });

    writeMarkdownStdout(result.markdown);
    return;
  }

  if (subcommand === "benchmark-chairman") {
    assertAllowedFlags("benchmark-chairman", flags, [
      "run",
      "last",
      "preset",
      "timeout-ms",
      "data-root",
    ]);

    const apiKey = requireApiKey(process.env);

    if (flags.run !== undefined && flags.last !== undefined) {
      throw new CliUsageError("Cannot combine --run and --last");
    }

    const lastN = parsePositiveIntFlag(flags.last, "--last");
    const timeoutOverride = parsePositiveIntFlag(
      flags["timeout-ms"],
      "--timeout-ms"
    );

    const config = loadConfig({ dataRoot, env: process.env });
    const result = await benchmarkChairman({
      dataRoot,
      config,
      runId: flags.run,
      last: lastN,
      presetName: flags.preset,
      apiKey,
      baseUrl: config.baseUrl,
      timeoutMs: timeoutOverride ?? config.timeoutMs,
      onProgress: makeLogProgress(),
    });

    writeMarkdownStdout(result.markdown);
    return;
  }

  throw new CliUsageError(
    `Unknown subcommand "${subcommand}". Expected one of: run, stats, benchmark-chairman, presets, config reset.`
  );
}

main().catch((err) => {
  const code =
    typeof err?.exitCode === "number" && Number.isInteger(err.exitCode)
      ? err.exitCode
      : 1;
  const message = err?.message || String(err);
  process.stderr.write(`[ok-council] ERROR: ${message}\n`);
  process.exit(code);
});
