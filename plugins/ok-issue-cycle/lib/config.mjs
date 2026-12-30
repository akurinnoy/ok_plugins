import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const PLUGIN_VERSION = "2.3.0";

export const DEFAULT_BASE_URL = "https://api.enmaas.devshift.net";
export const DEFAULT_TIMEOUT_MS = 600_000;

function deepFreeze(value) {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const child of Object.values(value)) {
      deepFreeze(child);
    }
  }
  return value;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export const MODEL_CATALOG = deepFreeze({
  "glm-5.3": {
    name: "glm-5.3",
    modelId: "rits/zai-org/glm-5-3",
    provider: "zai",
    protocol: "openai-chat",
  },
  "inkling-2-small": {
    name: "inkling-2-small",
    modelId: "rits/thinkingmachines/Inkling-2-Small",
    provider: "thinkingmachines",
    protocol: "openai-chat",
    effort: "xhigh",
  },
  "ergo": {
    name: "ergo",
    modelId: "rits/Amazon-FMR/Ergo",
    provider: "amazon-fmr",
    protocol: "openai-chat",
  },
  "claude-sonnet-5.5": {
    name: "claude-sonnet-5.5",
    modelId: "claude-sonnet-5-5",
    provider: "anthropic",
    protocol: "anthropic-messages",
    effort: "high",
  },
  "claude-opus-5.5": {
    name: "claude-opus-5.5",
    modelId: "claude-opus-5-5",
    provider: "anthropic",
    protocol: "anthropic-messages",
    effort: "medium",
  },
  "gpt-6-luna": {
    name: "gpt-6-luna",
    modelId: "gpt-6-luna",
    provider: "openai",
    protocol: "openai-responses",
    effort: "xhigh",
  },
  "gpt-6.2-astra": {
    name: "gpt-6.2-astra",
    modelId: "gpt-6.2-astra",
    provider: "openai",
    protocol: "openai-responses",
    effort: "high",
  },
  "gemini-4-neon": {
    name: "gemini-4-neon",
    modelId: "gemini-4-neon",
    provider: "google",
    protocol: "openai-chat",
  },
  "gemini-4-carbon": {
    name: "gemini-4-carbon",
    modelId: "gemini-4-carbon",
    provider: "google",
    protocol: "openai-chat",
  },
});

function cloneModelSpec(model) {
  const copy = {
    name: model.name,
    modelId: model.modelId,
    provider: model.provider,
    protocol: model.protocol,
  };
  if (model.effort !== undefined) {
    copy.effort = model.effort;
  }
  if (model.timeoutMs !== undefined) {
    copy.timeoutMs = model.timeoutMs;
  }
  return copy;
}

function catalogModel(name) {
  return cloneModelSpec(MODEL_CATALOG[name]);
}

function clonePreset(preset) {
  return {
    name: preset.name,
    planner: cloneModelSpec(preset.planner),
    implementer: cloneModelSpec(preset.implementer),
    tester: cloneModelSpec(preset.tester),
    reviewer: cloneModelSpec(preset.reviewer),
  };
}

export const BUILTIN_PRESETS = deepFreeze({
  hosted: {
    name: "hosted",
    planner: catalogModel("glm-5.3"),
    implementer: catalogModel("ergo"),
    tester: catalogModel("inkling-2-small"),
    reviewer: catalogModel("glm-5.3"),
  },
  anthropic: {
    name: "anthropic",
    planner: catalogModel("claude-sonnet-5.5"),
    implementer: catalogModel("claude-sonnet-5.5"),
    tester: catalogModel("claude-sonnet-5.5"),
    reviewer: catalogModel("claude-opus-5.5"),
  },
  openai: {
    name: "openai",
    planner: catalogModel("gpt-6-luna"),
    implementer: catalogModel("gpt-6-luna"),
    tester: catalogModel("gpt-6-luna"),
    reviewer: catalogModel("gpt-6.2-astra"),
  },
  google: {
    name: "google",
    planner: catalogModel("gemini-4-neon"),
    implementer: catalogModel("gemini-4-neon"),
    tester: catalogModel("gemini-4-neon"),
    reviewer: catalogModel("gemini-4-carbon"),
  },
});

export const CONFIG_TEMPLATE = `// ok-issue-cycle configuration.
// The only setting is the default preset: hosted | anthropic | openai | google.
// Defaults live in the plugin code. Other keys are ignored with a warning.
// Regenerate with: node scripts/issue-cycle.mjs config reset
{
  // "defaultPreset": "hosted",
  "$generatedBy": "ok-issue-cycle@${PLUGIN_VERSION}"
}
`;

// Single-pass, string-aware // comment stripper.
export function stripJsoncComments(text) {
  if (typeof text !== "string") {
    return text;
  }
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (ch === "\\") {
        if (i + 1 < text.length) {
          out += text[i + 1];
          i += 1;
        }
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") {
        i += 1;
      }
      if (i < text.length) {
        out += "\n";
      }
      continue;
    }
    out += ch;
  }
  return out;
}

// Best-effort bootstrap: never overwrites and never throws.
export function ensureConfigFile(dataRoot, opts = {}) {
  const configPath = opts?.configPath ?? join(dataRoot, "config.json");
  try {
    if (existsSync(configPath)) {
      return { created: false, configPath };
    }
    mkdirSync(dataRoot, { recursive: true });
    writeFileSync(configPath, CONFIG_TEMPLATE, "utf8");
    return { created: true, configPath };
  } catch (err) {
    return {
      created: false,
      configPath,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// Back up config.json with a same-day collision suffix, then write a fresh
// template. Unlike bootstrap, reset reports write failures by throwing.
export function resetConfigFile(dataRoot, opts = {}) {
  const configPath = opts?.configPath ?? join(dataRoot, "config.json");
  let backedUpTo = null;
  if (existsSync(configPath)) {
    const stamp = new Date().toISOString().slice(0, 10).replaceAll("-", "");
    let candidate = `${configPath}.bak-${stamp}`;
    let suffix = 2;
    while (existsSync(candidate)) {
      candidate = `${configPath}.bak-${stamp}-${suffix}`;
      suffix += 1;
    }
    renameSync(configPath, candidate);
    backedUpTo = candidate;
  }
  mkdirSync(dataRoot, { recursive: true });
  writeFileSync(configPath, CONFIG_TEMPLATE, "utf8");
  return { backedUpTo, configPath };
}

function resolveHomeDir(env = process.env, homeDir) {
  if (typeof homeDir === "string" && homeDir.trim().length > 0) {
    return homeDir.trim();
  }
  if (typeof env?.HOME === "string" && env.HOME.trim().length > 0) {
    return env.HOME.trim();
  }
  return homedir();
}

function expandHome(targetPath, home) {
  if (targetPath === "~") {
    return home;
  }
  if (targetPath.startsWith("~/")) {
    return join(home, targetPath.slice(2));
  }
  return targetPath;
}

export function resolveDataRoot(overrideDir, env = process.env, homeDir) {
  const home = resolveHomeDir(env, homeDir);
  if (typeof overrideDir === "string" && overrideDir.trim().length > 0) {
    return expandHome(overrideDir.trim(), home);
  }
  if (
    typeof env?.OK_ISSUE_CYCLE_HOME === "string" &&
    env.OK_ISSUE_CYCLE_HOME.trim().length > 0
  ) {
    return expandHome(env.OK_ISSUE_CYCLE_HOME.trim(), home);
  }
  if (
    typeof env?.OK_PLUGINS_HOME === "string" &&
    env.OK_PLUGINS_HOME.trim().length > 0
  ) {
    return join(expandHome(env.OK_PLUGINS_HOME.trim(), home), "ok-issue-cycle");
  }
  return join(home, ".ok-plugins", "ok-issue-cycle");
}

export function loadConfig(opts = {}) {
  const env = opts?.env ?? process.env;
  const home = resolveHomeDir(env, opts?.homeDir);
  const dataRoot = resolveDataRoot(opts?.dataRoot, env, home);
  const configPath = opts?.configPath ?? join(dataRoot, "config.json");
  const stderr = opts?.stderr ?? process.stderr;

  const emit = (message) => {
    try {
      stderr.write(`${message}\n`);
    } catch {
      // Diagnostics must never break config loading.
    }
  };

  let userConfig = {};
  if (!existsSync(configPath)) {
    ensureConfigFile(dataRoot, { configPath });
  }
  if (existsSync(configPath)) {
    let rawText;
    try {
      rawText = readFileSync(configPath, "utf8");
    } catch (err) {
      throw new Error(
        `Failed to read ok-issue-cycle config at ${configPath}: ${err.message}`
      );
    }
    let parsed;
    try {
      parsed = JSON.parse(stripJsoncComments(rawText));
    } catch (err) {
      throw new Error(
        `Invalid JSON in ok-issue-cycle config at ${configPath}: ${err.message}`
      );
    }
    if (!isPlainObject(parsed)) {
      throw new Error(
        `ok-issue-cycle config at ${configPath} must be a JSON object`
      );
    }
    userConfig = parsed;
  }

  for (const key of Object.keys(userConfig)) {
    if (key === "defaultPreset" || key.startsWith("$")) {
      continue;
    }
    emit(
      `[ok-issue-cycle] warning: unknown config.json key "${key}" (supported keys: defaultPreset) (ignored)`
    );
  }

  const rawDefaultPreset =
    userConfig.defaultPreset !== undefined ? userConfig.defaultPreset : "hosted";
  if (
    typeof rawDefaultPreset !== "string" ||
    rawDefaultPreset.trim().length === 0
  ) {
    throw new Error('"defaultPreset" must be a non-empty string');
  }
  const normalizedDefaultPreset = rawDefaultPreset.trim();
  if (!BUILTIN_PRESETS[normalizedDefaultPreset]) {
    throw new Error(
      `Unknown defaultPreset "${normalizedDefaultPreset}". Available presets: ${Object.keys(BUILTIN_PRESETS).join(", ")}`
    );
  }
  const overrides =
    userConfig.defaultPreset !== undefined ? ["defaultPreset"] : [];

  const stamp = userConfig.$generatedBy;
  if (typeof stamp === "string") {
    const atIndex = stamp.lastIndexOf("@");
    const stampVersion = atIndex === -1 ? stamp : stamp.slice(atIndex + 1);
    if (stampVersion !== PLUGIN_VERSION) {
      emit(
        `[ok-issue-cycle] note: config.json was generated by ${stamp}; this is ok-issue-cycle@${PLUGIN_VERSION}. Run \`node scripts/issue-cycle.mjs config reset\` to regenerate.`
      );
    }
  }

  const baseUrl =
    typeof env?.ENMAAS_BASE_URL === "string" &&
    env.ENMAAS_BASE_URL.trim().length > 0
      ? env.ENMAAS_BASE_URL.trim()
      : DEFAULT_BASE_URL;

  return {
    defaultPreset: normalizedDefaultPreset,
    dataRoot,
    baseUrl,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    overrides,
  };
}

export function resolvePreset(config, presetName) {
  if (!isPlainObject(config)) {
    throw new Error("Invalid ok-issue-cycle config object passed to resolvePreset");
  }
  if (
    presetName !== undefined &&
    presetName !== null &&
    typeof presetName !== "string"
  ) {
    throw new Error("Preset name must be a string");
  }
  const raw =
    typeof presetName === "string" && presetName.trim().length > 0
      ? presetName.trim()
      : config.defaultPreset ?? "hosted";
  const preset = BUILTIN_PRESETS[raw];
  if (!preset) {
    throw new Error(
      `Unknown preset "${raw}". Available presets: ${Object.keys(BUILTIN_PRESETS).join(", ")}`
    );
  }
  return clonePreset(preset);
}
