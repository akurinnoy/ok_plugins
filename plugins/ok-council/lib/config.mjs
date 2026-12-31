import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const PLUGIN_VERSION = "2.5.0";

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

export const BUILTIN_PRESETS = deepFreeze({
  hosted: {
    name: "hosted",
    chairman: "rotate",
    models: [
      {
        name: "inkling-2-small",
        modelId: "rits/thinkingmachines/Inkling-2-Small",
        provider: "thinkingmachines",
        protocol: "openai-chat",
        effort: "xhigh",
      },
      {
        name: "muse-spark-open",
        modelId: "rits/meta-models/Muse-Spark-Open-816B-A42B-NVFP4",
        provider: "meta",
        protocol: "openai-chat",
      },
      {
        name: "glm-5.3",
        modelId: "rits/zai-org/glm-5-3",
        provider: "zai",
        protocol: "openai-chat",
      },
      {
        name: "ergo",
        modelId: "rits/Amazon-FMR/Ergo",
        provider: "amazon-fmr",
        protocol: "openai-chat",
      },
    ],
  },
  balanced: {
    name: "balanced",
    chairman: "rotate",
    models: [
      {
        name: "claude-sonnet-5.5",
        modelId: "claude-sonnet-5-5",
        provider: "anthropic",
        protocol: "anthropic-messages",
        effort: "high",
      },
      {
        name: "gpt-6-luna",
        modelId: "gpt-6-luna",
        provider: "openai",
        protocol: "openai-responses",
        effort: "xhigh",
      },
      {
        name: "gemini-4-neon",
        modelId: "gemini-4-neon",
        provider: "google",
        protocol: "openai-chat",
      },
      {
        name: "inkling-2-small",
        modelId: "rits/thinkingmachines/Inkling-2-Small",
        provider: "thinkingmachines",
        protocol: "openai-chat",
        effort: "xhigh",
      },
    ],
  },
  frontier: {
    name: "frontier",
    chairman: "rotate",
    models: [
      {
        name: "claude-opus-5.5",
        modelId: "claude-opus-5-5",
        provider: "anthropic",
        protocol: "anthropic-messages",
        effort: "medium",
      },
      {
        name: "gpt-6.2-astra",
        modelId: "gpt-6.2-astra",
        provider: "openai",
        protocol: "openai-responses",
        effort: "high",
      },
      {
        name: "gemini-4-carbon",
        modelId: "gemini-4-carbon",
        provider: "google",
        protocol: "openai-chat",
      },
      {
        name: "muse-spark-open",
        modelId: "rits/meta-models/Muse-Spark-Open-816B-A42B-NVFP4",
        provider: "meta",
        protocol: "openai-chat",
      },
    ],
  },
});

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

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

function clonePreset(preset) {
  return {
    name: preset.name,
    chairman: preset.chairman,
    models: preset.models.map(cloneModelSpec),
  };
}

export const CONFIG_TEMPLATE = `// ok-council configuration.
// The only setting is the default preset: hosted | balanced | frontier.
// Defaults live in the plugin code. Other keys are ignored with a warning.
// Regenerate with: node scripts/council.mjs config reset
{
  // "defaultPreset": "balanced",
  "$generatedBy": "ok-council@${PLUGIN_VERSION}"
}
`;

// Single-pass, string-aware // comment stripper: comment markers inside
// double-quoted strings (URLs, "//" literals) are preserved verbatim, while
// // outside strings removes everything up to (not including) the newline.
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

// Best-effort bootstrap: write the commented template when config.json is
// missing. Never overwrites and never throws — any failure is returned.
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

// Back up the existing config.json (config.json.bak-<YYYYMMDD>, with -2, -3,
// ... suffixes on same-day collisions), then write a fresh template. Unlike
// the silent bootstrap, this throws when the write fails.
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
    typeof env?.OK_COUNCIL_HOME === "string" &&
    env.OK_COUNCIL_HOME.trim().length > 0
  ) {
    return expandHome(env.OK_COUNCIL_HOME.trim(), home);
  }
  if (
    typeof env?.OK_PLUGINS_HOME === "string" &&
    env.OK_PLUGINS_HOME.trim().length > 0
  ) {
    return join(expandHome(env.OK_PLUGINS_HOME.trim(), home), "ok-council");
  }
  return join(home, ".ok-plugins", "ok-council");
}

// Replacement hints for keys honored by <= 2.0.0 configs. Every non-defaultPreset,
// non-$-prefixed key warns to stderr and is ignored — never throws.
const REMOVED_KEY_HINTS = {
  presets: "use --preset <name> per run, or open a PR to change preset contents",
  timeoutMs: "use --timeout-ms",
  baseUrl: "use the ENMAAS_BASE_URL environment variable",
};

export function loadConfig(opts = {}) {
  const env = opts?.env ?? process.env;
  const dataRoot = resolveDataRoot(opts?.dataRoot, env, opts?.homeDir);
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
    // Lazy bootstrap of the commented template; failures are ignored.
    ensureConfigFile(dataRoot, { configPath });
  }
  if (existsSync(configPath)) {
    let rawText;
    try {
      rawText = readFileSync(configPath, "utf8");
    } catch (err) {
      throw new Error(
        `Failed to read council config at ${configPath}: ${err.message}`
      );
    }
    let parsed;
    try {
      parsed = JSON.parse(stripJsoncComments(rawText));
    } catch (err) {
      throw new Error(
        `Invalid JSON in council config at ${configPath}: ${err.message}`
      );
    }
    if (!isPlainObject(parsed)) {
      throw new Error(
        `Council config at ${configPath} must be a JSON object`
      );
    }
    userConfig = parsed;
  }

  const presets = {};
  for (const [key, preset] of Object.entries(BUILTIN_PRESETS)) {
    presets[key] = clonePreset(preset);
  }

  const overrides = [];
  for (const key of Object.keys(userConfig)) {
    if (key === "defaultPreset" || key.startsWith("$")) {
      continue;
    }
    const hint = REMOVED_KEY_HINTS[key];
    if (hint !== undefined) {
      emit(
        `[ok-council] warning: config.json key "${key}" is no longer supported; ${hint} (ignored)`
      );
    } else {
      emit(
        `[ok-council] warning: unknown config.json key "${key}" (supported keys: defaultPreset) (ignored)`
      );
    }
  }

  const defaultPreset =
    userConfig.defaultPreset !== undefined
      ? userConfig.defaultPreset
      : "hosted";
  if (typeof defaultPreset !== "string" || defaultPreset.trim().length === 0) {
    throw new Error(`"defaultPreset" must be a non-empty string`);
  }
  const normalizedDefaultPreset = defaultPreset.trim();
  if (!presets[normalizedDefaultPreset]) {
    throw new Error(
      `Unknown defaultPreset "${normalizedDefaultPreset}". Available presets: ${Object.keys(presets).join(", ")}`
    );
  }
  if (userConfig.defaultPreset !== undefined) {
    overrides.push("defaultPreset");
  }

  const stamp = userConfig.$generatedBy;
  if (typeof stamp === "string") {
    const atIndex = stamp.lastIndexOf("@");
    const stampVersion = atIndex === -1 ? stamp : stamp.slice(atIndex + 1);
    if (stampVersion !== PLUGIN_VERSION) {
      emit(
        `[ok-council] note: config.json was generated by ${stamp}; this is ok-council@${PLUGIN_VERSION}. Run \`node scripts/council.mjs config reset\` to regenerate.`
      );
    }
  }

  const baseUrl =
    typeof env?.ENMAAS_BASE_URL === "string" &&
    env.ENMAAS_BASE_URL.trim().length > 0
      ? env.ENMAAS_BASE_URL.trim()
      : DEFAULT_BASE_URL;

  return {
    dataRoot,
    baseUrl,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    defaultPreset: normalizedDefaultPreset,
    presets,
    overrides,
  };
}

export function resolvePreset(config, presetName) {
  if (!isPlainObject(config) || !isPlainObject(config.presets)) {
    throw new Error("Invalid council config object passed to resolvePreset");
  }
  const target =
    presetName !== undefined && presetName !== null && presetName !== ""
      ? presetName
      : config.defaultPreset ?? "hosted";
  const preset = config.presets[target];
  if (!preset) {
    throw new Error(
      `Unknown preset "${target}". Available presets: ${Object.keys(config.presets).join(", ")}`
    );
  }
  return clonePreset(preset);
}
