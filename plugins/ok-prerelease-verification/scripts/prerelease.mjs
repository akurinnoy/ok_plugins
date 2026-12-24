#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  BUILTIN_PRESETS,
  loadConfig,
  resetConfigFile,
  resolveDataRoot,
  resolvePreset,
} from "../lib/config.mjs";
import { createProgressLogger } from "../lib/progress.mjs";
import {
  runReadinessStage,
  runVerifyStage,
} from "../lib/stages.mjs";

const SUBCOMMANDS = new Set(["presets", "config", "verify", "readiness"]);
const VALUE_FLAGS = new Set([
  "data-root",
  "pr",
  "repo",
  "preset",
  "out",
  "timeout-ms",
  "progress-file",
]);
const BOOLEAN_FLAGS = new Set(["json"]);

const USAGE_TEXT = [
  "# ok-prerelease-verification CLI",
  "",
  "Usage:",
  "  node scripts/prerelease.mjs presets [--json]",
  "  node scripts/prerelease.mjs config reset [--data-root <dir>]",
  "  node scripts/prerelease.mjs verify --pr <url|owner/repo#N> --out <file> [--repo <path>] [--preset <name>] [--timeout-ms <ms>] [--progress-file <path>]",
  "  node scripts/prerelease.mjs readiness --pr <url|owner/repo#N> --out <file> [--repo <path>] [--preset <name>] [--timeout-ms <ms>] [--progress-file <path>]",
  "  node scripts/prerelease.mjs --help",
  "",
  "Stage options:",
  "  --progress-file <path>  Write timestamped progress events to <path> (re-created on each run; always mirrored to stderr)",
  "",
  "Environment:",
  "  ENMAAS_API_KEY       Required for EnMaaS-backed stages",
  "  ENMAAS_BASE_URL      Optional EnMaaS gateway URL override",
  "  OK_PRERELEASE_VERIFICATION_HOME  Optional data directory (default: ${OK_PLUGINS_HOME:-~/.ok-plugins}/ok-prerelease-verification)",
  "  OK_PLUGINS_HOME      Shared root for all ok-* plugins (default: ~/.ok-plugins); ok-prerelease-verification data lives at <root>/ok-prerelease-verification",
  "",
].join("\n");

class CliUsageError extends Error {
  constructor(message) {
    super(message);
    this.exitCode = 2;
  }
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

function parseArgv(rawArgs) {
  const args = Array.isArray(rawArgs) ? [...rawArgs] : [];
  const positionals = [];
  const flags = {};
  let subcommand = null;
  let help = false;

  for (let i = 0; i < args.length; ) {
    const token = String(args[i]);
    if (token === "-h" || token === "--help") {
      help = true;
      i += 1;
      continue;
    }
    if (!token.startsWith("-")) {
      if (subcommand === null && SUBCOMMANDS.has(token)) {
        subcommand = token;
      } else if (subcommand === null && positionals.length === 0) {
        throw new CliUsageError(
          `Unknown subcommand "${token}". Expected one of: presets, config reset, verify, readiness. Pass --help for usage.`
        );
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
    const name = eqIdx === -1 ? token.slice(2) : token.slice(2, eqIdx);
    const inlineValue = eqIdx === -1 ? undefined : token.slice(eqIdx + 1);
    if (BOOLEAN_FLAGS.has(name)) {
      if (inlineValue !== undefined) {
        throw new CliUsageError(`Flag "--${name}" does not take a value`);
      }
      flags[name] = true;
      i += 1;
      continue;
    }
    if (!VALUE_FLAGS.has(name)) {
      throw new CliUsageError(`Unknown flag "--${name}"`);
    }
    let value = inlineValue;
    if (value === undefined) {
      if (i + 1 >= args.length || String(args[i + 1]).startsWith("--")) {
        throw new CliUsageError(`Flag "--${name}" requires a value`);
      }
      value = String(args[i + 1]);
      i += 1;
    }
    flags[name] = value;
    i += 1;
  }

  return { help, subcommand, positionals, flags };
}

function assertAllowedFlags(subcommand, flags, allowed) {
  for (const name of Object.keys(flags)) {
    if (!allowed.includes(name)) {
      throw new CliUsageError(
        `Flag "--${name}" is not supported by "${subcommand}"`
      );
    }
  }
}

function assertNoPositionals(subcommand, positionals) {
  if (positionals.length > 0) {
    throw new CliUsageError(
      `Unexpected positional argument "${positionals[0]}" for "${subcommand}"`
    );
  }
}

function requiredFlag(flags, name) {
  const value = flags[name];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new CliUsageError(`Missing required --${name} flag`);
  }
  return value.trim();
}

function optionalFlag(flags, name) {
  const value = flags[name];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new CliUsageError(`Flag "--${name}" requires a non-empty value`);
  }
  return value.trim();
}

function parsePositiveInteger(raw, flagName) {
  if (raw === undefined) {
    return undefined;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new CliUsageError(
      `Invalid ${flagName} "${raw}": expected a positive integer`
    );
  }
  return value;
}

function resolvePresetCli(config, name) {
  try {
    return resolvePreset(config, name);
  } catch (err) {
    throw new CliUsageError(err?.message ?? String(err));
  }
}

function formatPresetsMarkdown(config) {
  const lines = [
    "# ok-prerelease-verification Presets",
    "",
    `- **Default Preset:** \`${config.defaultPreset}\``,
    `- **Data Root:** \`${config.dataRoot}\``,
    `- **Gateway:** \`${config.baseUrl}\``,
    `- **Default Timeout:** \`${config.timeoutMs}ms\``,
  ];
  if (config.overrides?.includes("defaultPreset")) {
    lines.push("- **Overridden by config.json:** defaultPreset");
  }

  for (const [name, preset] of Object.entries(BUILTIN_PRESETS)) {
    const badge = name === config.defaultPreset ? " _(default)_" : "";
    lines.push(
      "",
      `## \`${name}\`${badge}`,
      "",
      "| Role | Name | Wire ID | Protocol | Effort |",
      "| --- | --- | --- | --- | --- |",
      `| analyst | \`${preset.analyst.name}\` | \`${preset.analyst.modelId}\` | \`${preset.analyst.protocol}\` | ${preset.analyst.effort ? `\`${preset.analyst.effort}\`` : "—"} |`
    );
  }
  return `${lines.join("\n")}\n`;
}

async function runStage(subcommand, flags, deps, env, streams) {
  const allowed = ["pr", "repo", "preset", "out", "timeout-ms", "progress-file"];
  assertAllowedFlags(subcommand, flags, allowed);

  const prRef = requiredFlag(flags, "pr");
  const outFile = requiredFlag(flags, "out");
  const repoPath = optionalFlag(flags, "repo");
  const presetName = optionalFlag(flags, "preset");
  const timeoutOverride = parsePositiveInteger(flags["timeout-ms"], "--timeout-ms");
  const config = loadConfig({
    env,
    homeDir: deps.homeDir,
    stderr: streams.stderr,
  });
  const preset = resolvePresetCli(config, presetName);
  const progressFile = optionalFlag(flags, "progress-file");
  const stageLog = createProgressLogger(
    streams.stderr,
    progressFile,
    "ok-prerelease-verification"
  );
  const stageOpts = {
    prRef,
    repoPath,
    preset,
    baseUrl: config.baseUrl,
    apiKey: env?.ENMAAS_API_KEY,
    timeoutMs: timeoutOverride ?? config.timeoutMs,
    queryFn: deps.queryFn,
    execFn: deps.execFn,
    outFile,
    stdout: streams.stdout,
    stderr: streams.stderr,
    log: (msg) => stageLog(`[ok-prerelease-verification] ${msg}`),
  };

  if (subcommand === "verify") {
    return (await runVerifyStage(stageOpts)).exitCode;
  }
  return (await runReadinessStage(stageOpts)).exitCode;
}

export async function runCli(argv, deps = {}) {
  const env = deps.env ?? process.env;
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const streams = { stdout, stderr };
  try {
    const { help, subcommand, positionals, flags } = parseArgv(argv);
    if (help) {
      writeOut(stdout, USAGE_TEXT);
      return 0;
    }
    if (!subcommand) {
      throw new CliUsageError(
        "Missing subcommand. Expected one of: presets, config, verify, readiness. Pass --help for usage."
      );
    }

    if (subcommand === "presets") {
      assertAllowedFlags(subcommand, flags, ["json"]);
      assertNoPositionals(subcommand, positionals);
      const config = loadConfig({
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
              overrides: config.overrides,
              presets: BUILTIN_PRESETS,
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

    if (subcommand === "config") {
      if (positionals.length !== 1 || positionals[0] !== "reset") {
        throw new CliUsageError(
          'Expected "config reset" (optionally with --data-root <dir>)'
        );
      }
      assertAllowedFlags("config reset", flags, ["data-root"]);
      const dataRoot = resolveDataRoot(
        optionalFlag(flags, "data-root"),
        env,
        deps.homeDir
      );
      const { backedUpTo, configPath } = resetConfigFile(dataRoot);
      writeOut(
        stdout,
        [
          "# ok-prerelease-verification Config Reset",
          "",
          `- **Backed up to:** ${backedUpTo === null ? "(none)" : "`" + backedUpTo + "`"}`,
          "- **Config file:** `" + configPath + "`",
          "",
        ].join("\n")
      );
      return 0;
    }

    assertNoPositionals(subcommand, positionals);
    return await runStage(subcommand, flags, deps, env, streams);
  } catch (err) {
    const exitCode =
      Number.isInteger(err?.exitCode) && err.exitCode >= 0 && err.exitCode <= 3
        ? err.exitCode
        : 3;
    const message = err?.message || String(err);
    writeOut(stderr, `[ok-prerelease-verification] ERROR: ${message}`);
    return exitCode;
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
  process.exitCode = await runCli(process.argv.slice(2));
}
