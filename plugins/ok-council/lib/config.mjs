import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_BASE_URL = "https://api.enmaas.devshift.net";
export const DEFAULT_TIMEOUT_MS = 600_000;

const VALID_PROTOCOLS = new Set([
  "anthropic-messages",
  "openai-responses",
  "openai-chat",
]);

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

function validateModelSpec(presetName, rawModel, index) {
  if (!isPlainObject(rawModel)) {
    throw new Error(
      `Preset "${presetName}" model at index ${index} must be an object`
    );
  }
  if (typeof rawModel.name !== "string" || rawModel.name.trim().length === 0) {
    throw new Error(
      `Preset "${presetName}" model at index ${index} must define a non-empty "name"`
    );
  }
  if (
    typeof rawModel.modelId !== "string" ||
    rawModel.modelId.trim().length === 0
  ) {
    throw new Error(
      `Preset "${presetName}" model "${rawModel.name}" must define a non-empty "modelId"`
    );
  }
  const provider =
    rawModel.provider === undefined ? "custom" : rawModel.provider;
  if (typeof provider !== "string" || provider.trim().length === 0) {
    throw new Error(
      `Preset "${presetName}" model "${rawModel.name}" must define a non-empty "provider"`
    );
  }
  if (
    typeof rawModel.protocol !== "string" ||
    !VALID_PROTOCOLS.has(rawModel.protocol)
  ) {
    throw new Error(
      `Preset "${presetName}" model "${rawModel.name}" has invalid protocol "${rawModel.protocol}". Expected one of: ${[...VALID_PROTOCOLS].join(", ")}`
    );
  }

  const normalized = {
    name: rawModel.name.trim(),
    modelId: rawModel.modelId.trim(),
    provider: provider.trim(),
    protocol: rawModel.protocol,
  };

  if (rawModel.effort !== undefined) {
    if (
      typeof rawModel.effort !== "string" ||
      rawModel.effort.trim().length === 0
    ) {
      throw new Error(
        `Preset "${presetName}" model "${rawModel.name}" has invalid "effort"`
      );
    }
    normalized.effort = rawModel.effort.trim();
  }

  if (rawModel.timeoutMs !== undefined) {
    if (
      typeof rawModel.timeoutMs !== "number" ||
      !Number.isFinite(rawModel.timeoutMs) ||
      rawModel.timeoutMs <= 0
    ) {
      throw new Error(
        `Preset "${presetName}" model "${rawModel.name}" must have a positive numeric "timeoutMs"`
      );
    }
    normalized.timeoutMs = rawModel.timeoutMs;
  }

  return normalized;
}

function validatePreset(presetName, rawPreset) {
  if (!isPlainObject(rawPreset)) {
    throw new Error(`Preset "${presetName}" must be an object`);
  }
  if (
    typeof rawPreset.chairman !== "string" ||
    rawPreset.chairman.trim().length === 0
  ) {
    throw new Error(
      `Preset "${presetName}" must define a non-empty "chairman" string`
    );
  }
  if (!Array.isArray(rawPreset.models) || rawPreset.models.length < 2) {
    throw new Error(
      `Preset "${presetName}" must define at least 2 models`
    );
  }

  const chairman = rawPreset.chairman.trim();
  const seenNames = new Set();
  const models = rawPreset.models.map((m, idx) => {
    const normalized = validateModelSpec(presetName, m, idx);
    if (seenNames.has(normalized.name)) {
      throw new Error(
        `Preset "${presetName}" contains duplicate model name "${normalized.name}"`
      );
    }
    seenNames.add(normalized.name);
    return normalized;
  });

  if (
    chairman !== "rotate" &&
    !models.some((m) => m.name === chairman || m.modelId === chairman)
  ) {
    throw new Error(
      `Preset "${presetName}" has invalid chairman "${chairman}". Expected "rotate" or one of: ${models.map((m) => m.name).join(", ")}`
    );
  }

  return {
    name: presetName,
    chairman,
    models,
  };
}

export function resolveDataRoot(env = process.env) {
  if (
    typeof env?.OK_COUNCIL_HOME === "string" &&
    env.OK_COUNCIL_HOME.trim().length > 0
  ) {
    return env.OK_COUNCIL_HOME.trim();
  }
  const home =
    typeof env?.HOME === "string" && env.HOME.trim().length > 0
      ? env.HOME.trim()
      : homedir();
  return join(home, ".ok-council");
}

export function loadConfig(opts = {}) {
  const env = opts?.env ?? process.env;
  const dataRoot = opts?.dataRoot ?? resolveDataRoot(env);
  const configPath = opts?.configPath ?? join(dataRoot, "config.json");

  let userConfig = {};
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
      parsed = JSON.parse(rawText);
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

  if (userConfig.presets !== undefined) {
    if (!isPlainObject(userConfig.presets)) {
      throw new Error(`"presets" in ${configPath} must be an object`);
    }
    for (const [presetName, override] of Object.entries(userConfig.presets)) {
      if (!isPlainObject(override)) {
        throw new Error(`Preset "${presetName}" in ${configPath} must be an object`);
      }
      const base = presets[presetName];
      const merged = {
        name: presetName,
        chairman:
          override.chairman !== undefined
            ? override.chairman
            : base
              ? base.chairman
              : "rotate",
        models:
          override.models !== undefined
            ? override.models
            : base
              ? base.models
              : undefined,
      };
      presets[presetName] = validatePreset(presetName, merged);
    }
  }

  const defaultPreset =
    userConfig.defaultPreset !== undefined
      ? userConfig.defaultPreset
      : "balanced";
  if (typeof defaultPreset !== "string" || defaultPreset.trim().length === 0) {
    throw new Error(`"defaultPreset" must be a non-empty string`);
  }
  const normalizedDefaultPreset = defaultPreset.trim();
  if (!presets[normalizedDefaultPreset]) {
    throw new Error(
      `Unknown defaultPreset "${normalizedDefaultPreset}". Available presets: ${Object.keys(presets).join(", ")}`
    );
  }

  const timeoutMs =
    userConfig.timeoutMs !== undefined
      ? userConfig.timeoutMs
      : DEFAULT_TIMEOUT_MS;
  if (
    typeof timeoutMs !== "number" ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0
  ) {
    throw new Error(`"timeoutMs" must be a positive finite number`);
  }

  let baseUrl = DEFAULT_BASE_URL;
  if (userConfig.baseUrl !== undefined) {
    if (
      typeof userConfig.baseUrl !== "string" ||
      userConfig.baseUrl.trim().length === 0
    ) {
      throw new Error(`"baseUrl" must be a non-empty string`);
    }
    baseUrl = userConfig.baseUrl.trim();
  }
  if (
    typeof env?.ENMAAS_BASE_URL === "string" &&
    env.ENMAAS_BASE_URL.trim().length > 0
  ) {
    baseUrl = env.ENMAAS_BASE_URL.trim();
  }

  return {
    dataRoot,
    baseUrl,
    timeoutMs,
    defaultPreset: normalizedDefaultPreset,
    presets,
  };
}

export function resolvePreset(config, presetName) {
  if (!isPlainObject(config) || !isPlainObject(config.presets)) {
    throw new Error("Invalid council config object passed to resolvePreset");
  }
  const target =
    presetName !== undefined && presetName !== null && presetName !== ""
      ? presetName
      : config.defaultPreset ?? "balanced";
  const preset = config.presets[target];
  if (!preset) {
    throw new Error(
      `Unknown preset "${target}". Available presets: ${Object.keys(config.presets).join(", ")}`
    );
  }
  return clonePreset(preset);
}
