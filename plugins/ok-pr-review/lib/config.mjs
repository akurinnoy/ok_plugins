import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_BASE_URL = "https://api.enmaas.devshift.net";
export const DEFAULT_TIMEOUT_MS = 600_000;
export const DEFAULT_COMMENT_BUDGET = 12;

const VALID_PROTOCOLS = new Set([
  "anthropic-messages",
  "openai-responses",
  "openai-chat",
]);

const SINGLE_STAGE_ROLES = [
  "deepReview",
  "impact",
  "verifyCode",
  "crossChecker",
  "synthesis",
  "mechanical",
];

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
  "claude-opus-5.5": {
    name: "claude-opus-5.5",
    modelId: "claude-opus-5-5",
    provider: "anthropic",
    protocol: "anthropic-messages",
    effort: "medium",
  },
  "claude-sonnet-5.5": {
    name: "claude-sonnet-5.5",
    modelId: "claude-sonnet-5-5",
    provider: "anthropic",
    protocol: "anthropic-messages",
    effort: "high",
  },
  "gpt-6.2-astra": {
    name: "gpt-6.2-astra",
    modelId: "gpt-6.2-astra",
    provider: "openai",
    protocol: "openai-responses",
    effort: "high",
  },
  "gpt-6.2-sol": {
    name: "gpt-6.2-sol",
    modelId: "gpt-6.2-sol",
    provider: "openai",
    protocol: "openai-responses",
    effort: "high",
  },
  "gpt-6-luna": {
    name: "gpt-6-luna",
    modelId: "gpt-6-luna",
    provider: "openai",
    protocol: "openai-responses",
    effort: "xhigh",
  },
  "gpt-5.4-mini": {
    name: "gpt-5.4-mini",
    modelId: "gpt-5.4-mini",
    provider: "openai",
    protocol: "openai-responses",
  },
  "gemini-4-carbon": {
    name: "gemini-4-carbon",
    modelId: "gemini-4-carbon",
    provider: "google",
    protocol: "openai-chat",
  },
  "gemini-4-neon": {
    name: "gemini-4-neon",
    modelId: "gemini-4-neon",
    provider: "google",
    protocol: "openai-chat",
  },
  "gemini-3.8-flash": {
    name: "gemini-3.8-flash",
    modelId: "gemini-3.8-flash",
    provider: "google",
    protocol: "openai-chat",
  },
  "glm-5.3": {
    name: "glm-5.3",
    modelId: "rits/zai-org/glm-5-3",
    provider: "zai",
    protocol: "openai-chat",
  },
  "muse-spark-open": {
    name: "muse-spark-open",
    modelId: "rits/meta-models/Muse-Spark-Open-816B-A42B-NVFP4",
    provider: "meta",
    protocol: "openai-chat",
  },
  "inkling-2-small": {
    name: "inkling-2-small",
    modelId: "rits/thinkingmachines/Inkling-2-Small",
    provider: "thinkingmachines",
    protocol: "openai-chat",
    effort: "xhigh",
  },
  "deepseek-flash": {
    name: "deepseek-flash",
    modelId: "rits/deepseek-ai/DeepSeek-V4.1-Flash-1017",
    provider: "deepseek",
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

function catalogModel(shortName) {
  return cloneModelSpec(MODEL_CATALOG[shortName]);
}

export const BUILTIN_PRESETS = deepFreeze({
  default: {
    name: "default",
    reviewers: [
      catalogModel("claude-opus-5.5"),
      catalogModel("gpt-6.2-astra"),
      catalogModel("gemini-4-carbon"),
    ],
    deepReview: catalogModel("claude-opus-5.5"),
    impact: catalogModel("gpt-6.2-astra"),
    verifyCode: catalogModel("gpt-6.2-astra"),
    crossChecker: catalogModel("claude-sonnet-5.5"),
    synthesis: catalogModel("claude-sonnet-5.5"),
    mechanical: catalogModel("gemini-3.8-flash"),
  },
  hosted: {
    name: "hosted",
    reviewers: [
      catalogModel("inkling-2-small"),
      catalogModel("muse-spark-open"),
      catalogModel("glm-5.3"),
    ],
    deepReview: catalogModel("glm-5.3"),
    impact: catalogModel("glm-5.3"),
    verifyCode: catalogModel("glm-5.3"),
    crossChecker: catalogModel("inkling-2-small"),
    synthesis: catalogModel("glm-5.3"),
    mechanical: catalogModel("deepseek-flash"),
  },
  anthropic: {
    name: "anthropic",
    reviewers: [catalogModel("claude-opus-5.5")],
    deepReview: catalogModel("claude-opus-5.5"),
    impact: catalogModel("claude-opus-5.5"),
    verifyCode: catalogModel("claude-opus-5.5"),
    crossChecker: catalogModel("claude-sonnet-5.5"),
    synthesis: catalogModel("claude-sonnet-5.5"),
    mechanical: catalogModel("claude-sonnet-5.5"),
  },
  openai: {
    name: "openai",
    reviewers: [catalogModel("gpt-6.2-astra")],
    deepReview: catalogModel("gpt-6.2-astra"),
    impact: catalogModel("gpt-6.2-sol"),
    verifyCode: catalogModel("gpt-6.2-astra"),
    crossChecker: catalogModel("gpt-6.2-sol"),
    synthesis: catalogModel("gpt-6-luna"),
    mechanical: catalogModel("gpt-5.4-mini"),
  },
  google: {
    name: "google",
    reviewers: [catalogModel("gemini-4-carbon")],
    deepReview: catalogModel("gemini-4-carbon"),
    impact: catalogModel("gemini-4-carbon"),
    verifyCode: catalogModel("gemini-4-carbon"),
    crossChecker: catalogModel("gemini-4-neon"),
    synthesis: catalogModel("gemini-4-neon"),
    mechanical: catalogModel("gemini-3.8-flash"),
  },
});

function clonePreset(preset) {
  return {
    name: preset.name,
    reviewers: preset.reviewers.map(cloneModelSpec),
    deepReview: cloneModelSpec(preset.deepReview),
    impact: cloneModelSpec(preset.impact),
    verifyCode: cloneModelSpec(preset.verifyCode),
    crossChecker: cloneModelSpec(preset.crossChecker),
    synthesis: cloneModelSpec(preset.synthesis),
    mechanical: cloneModelSpec(preset.mechanical),
  };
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

function normalizeBaseUrl(rawUrl) {
  const normalized = rawUrl
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/v1$/i, "")
    .replace(/\/+$/, "");
  if (normalized.length === 0) {
    throw new Error(`"baseUrl" must be a valid non-empty URL`);
  }
  return normalized;
}

function isReadableFile(filePath) {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) {
      return false;
    }
    accessSync(filePath, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveDataRoot(overrideDir, env = process.env, homeDir) {
  const home = resolveHomeDir(env, homeDir);
  if (typeof overrideDir === "string" && overrideDir.trim().length > 0) {
    return expandHome(overrideDir.trim(), home);
  }
  if (
    typeof env?.OK_PR_REVIEW_HOME === "string" &&
    env.OK_PR_REVIEW_HOME.trim().length > 0
  ) {
    return expandHome(env.OK_PR_REVIEW_HOME.trim(), home);
  }
  return join(home, ".ok-pr-review");
}

export function resolveVoiceProfilePath(
  config = {},
  dataRoot,
  env = process.env,
  homeDir
) {
  const home = resolveHomeDir(env, homeDir);
  const resolvedDataRoot =
    typeof dataRoot === "string" && dataRoot.trim().length > 0
      ? expandHome(dataRoot.trim(), home)
      : resolveDataRoot(undefined, env, home);

  const candidates = [];
  if (
    typeof env?.OK_PR_REVIEW_VOICE_PROFILE === "string" &&
    env.OK_PR_REVIEW_VOICE_PROFILE.trim().length > 0
  ) {
    candidates.push(expandHome(env.OK_PR_REVIEW_VOICE_PROFILE.trim(), home));
  }
  if (
    typeof config?.voiceProfilePath === "string" &&
    config.voiceProfilePath.trim().length > 0
  ) {
    candidates.push(expandHome(config.voiceProfilePath.trim(), home));
  }
  candidates.push(join(resolvedDataRoot, "voice-profile.md"));
  candidates.push(join(home, ".claude", "voice", "profile.md"));

  for (const candidate of candidates) {
    if (isReadableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

function resolveModelEntry(presetName, roleLabel, rawValue) {
  if (typeof rawValue === "string") {
    const key = rawValue.trim();
    if (key.length === 0) {
      throw new Error(
        `Preset "${presetName}" ${roleLabel} model reference cannot be empty`
      );
    }
    if (Object.hasOwn(MODEL_CATALOG, key)) {
      return cloneModelSpec(MODEL_CATALOG[key]);
    }
    const byModelId = Object.values(MODEL_CATALOG).find(
      (entry) => entry.modelId === key
    );
    if (byModelId) {
      return cloneModelSpec(byModelId);
    }
    throw new Error(
      `Preset "${presetName}" ${roleLabel} references unknown catalog model "${key}". Available models: ${Object.keys(MODEL_CATALOG).join(", ")}`
    );
  }

  if (!isPlainObject(rawValue)) {
    throw new Error(
      `Preset "${presetName}" ${roleLabel} must be a catalog model name or ModelSpec object`
    );
  }

  if (typeof rawValue.name !== "string" || rawValue.name.trim().length === 0) {
    throw new Error(
      `Preset "${presetName}" ${roleLabel} model must define a non-empty "name"`
    );
  }
  if (
    typeof rawValue.modelId !== "string" ||
    rawValue.modelId.trim().length === 0
  ) {
    throw new Error(
      `Preset "${presetName}" ${roleLabel} model "${rawValue.name}" must define a non-empty "modelId"`
    );
  }
  const provider =
    rawValue.provider === undefined ? "custom" : rawValue.provider;
  if (typeof provider !== "string" || provider.trim().length === 0) {
    throw new Error(
      `Preset "${presetName}" ${roleLabel} model "${rawValue.name}" must define a non-empty "provider"`
    );
  }
  if (
    typeof rawValue.protocol !== "string" ||
    !VALID_PROTOCOLS.has(rawValue.protocol)
  ) {
    throw new Error(
      `Preset "${presetName}" ${roleLabel} model "${rawValue.name}" has unknown protocol "${rawValue.protocol}". Expected one of: ${[...VALID_PROTOCOLS].join(", ")}`
    );
  }

  const normalized = {
    name: rawValue.name.trim(),
    modelId: rawValue.modelId.trim(),
    provider: provider.trim(),
    protocol: rawValue.protocol,
  };

  if (rawValue.effort !== undefined) {
    if (
      typeof rawValue.effort !== "string" ||
      rawValue.effort.trim().length === 0
    ) {
      throw new Error(
        `Preset "${presetName}" ${roleLabel} model "${rawValue.name}" has invalid "effort"`
      );
    }
    normalized.effort = rawValue.effort.trim();
  }

  if (rawValue.timeoutMs !== undefined) {
    if (
      typeof rawValue.timeoutMs !== "number" ||
      !Number.isFinite(rawValue.timeoutMs) ||
      rawValue.timeoutMs <= 0
    ) {
      throw new Error(
        `Preset "${presetName}" ${roleLabel} model "${rawValue.name}" must have a positive numeric "timeoutMs"`
      );
    }
    normalized.timeoutMs = rawValue.timeoutMs;
  }

  return normalized;
}

function validatePreset(presetName, override, basePreset) {
  if (!isPlainObject(override)) {
    throw new Error(`Preset "${presetName}" must be an object`);
  }

  const rawReviewers =
    override.reviewers !== undefined ? override.reviewers : basePreset?.reviewers;
  if (!Array.isArray(rawReviewers) || rawReviewers.length === 0) {
    throw new Error(
      `Preset "${presetName}" has empty "reviewers": must define at least 1 reviewer`
    );
  }

  const seenNames = new Set();
  const reviewers = rawReviewers.map((entry, idx) => {
    const spec = resolveModelEntry(presetName, `reviewers[${idx}]`, entry);
    if (seenNames.has(spec.name)) {
      throw new Error(
        `Preset "${presetName}" contains duplicate reviewer name "${spec.name}"`
      );
    }
    seenNames.add(spec.name);
    return spec;
  });

  const resolved = {
    name: presetName,
    reviewers,
  };

  for (const role of SINGLE_STAGE_ROLES) {
    if (override[role] !== undefined) {
      resolved[role] = resolveModelEntry(presetName, role, override[role]);
    } else if (basePreset?.[role]) {
      resolved[role] = cloneModelSpec(basePreset[role]);
    } else {
      resolved[role] = cloneModelSpec(BUILTIN_PRESETS.default[role]);
    }
  }

  return resolved;
}

export function loadConfig(opts = {}) {
  const env = opts?.env ?? process.env;
  const home = resolveHomeDir(env, opts?.homeDir);
  const dataRoot = resolveDataRoot(opts?.dataRoot, env, home);
  const configPath = opts?.configPath ?? join(dataRoot, "config.json");

  let userConfig = {};
  if (existsSync(configPath)) {
    let rawText;
    try {
      rawText = readFileSync(configPath, "utf8");
    } catch (err) {
      throw new Error(
        `Failed to read ok-pr-review config at ${configPath}: ${err.message}`
      );
    }
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      throw new Error(
        `Invalid JSON in ok-pr-review config at ${configPath}: ${err.message}`
      );
    }
    if (!isPlainObject(parsed)) {
      throw new Error(
        `ok-pr-review config at ${configPath} must be a JSON object`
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
    for (const [rawPresetName, override] of Object.entries(userConfig.presets)) {
      const presetName = rawPresetName === "mix" ? "default" : rawPresetName;
      presets[presetName] = validatePreset(
        presetName,
        override,
        presets[presetName]
      );
    }
  }

  const rawDefaultPreset =
    userConfig.defaultPreset !== undefined
      ? userConfig.defaultPreset
      : "default";
  if (
    typeof rawDefaultPreset !== "string" ||
    rawDefaultPreset.trim().length === 0
  ) {
    throw new Error(`"defaultPreset" must be a non-empty string`);
  }
  const trimmedDefault = rawDefaultPreset.trim();
  const normalizedDefaultPreset =
    trimmedDefault === "mix" && !presets.mix ? "default" : trimmedDefault;
  if (!presets[normalizedDefaultPreset]) {
    throw new Error(
      `Unknown defaultPreset "${trimmedDefault}". Available presets: ${Object.keys(presets).join(", ")}`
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

  const commentBudget =
    userConfig.commentBudget !== undefined
      ? userConfig.commentBudget
      : DEFAULT_COMMENT_BUDGET;
  if (
    typeof commentBudget !== "number" ||
    !Number.isInteger(commentBudget) ||
    commentBudget < 1
  ) {
    throw new Error(`"commentBudget" must be a positive integer`);
  }

  if (
    userConfig.voiceProfilePath !== undefined &&
    userConfig.voiceProfilePath !== null &&
    typeof userConfig.voiceProfilePath !== "string"
  ) {
    throw new Error(`"voiceProfilePath" must be a string`);
  }

  let baseUrl = DEFAULT_BASE_URL;
  if (userConfig.baseUrl !== undefined) {
    if (
      typeof userConfig.baseUrl !== "string" ||
      userConfig.baseUrl.trim().length === 0
    ) {
      throw new Error(`"baseUrl" must be a non-empty string`);
    }
    baseUrl = normalizeBaseUrl(userConfig.baseUrl);
  }
  if (
    typeof env?.ENMAAS_BASE_URL === "string" &&
    env.ENMAAS_BASE_URL.trim().length > 0
  ) {
    baseUrl = normalizeBaseUrl(env.ENMAAS_BASE_URL);
  }

  const voiceProfilePath = resolveVoiceProfilePath(
    userConfig,
    dataRoot,
    env,
    home
  );

  return {
    dataRoot,
    baseUrl,
    timeoutMs,
    commentBudget,
    defaultPreset: normalizedDefaultPreset,
    voiceProfilePath,
    presets,
  };
}

export function resolvePreset(config, presetName) {
  if (!isPlainObject(config) || !isPlainObject(config.presets)) {
    throw new Error("Invalid ok-pr-review config object passed to resolvePreset");
  }
  if (
    presetName !== undefined &&
    presetName !== null &&
    typeof presetName !== "string"
  ) {
    throw new Error(`Preset name must be a string`);
  }
  const raw =
    typeof presetName === "string" && presetName.trim().length > 0
      ? presetName.trim()
      : config.defaultPreset ?? "default";
  const target = raw === "mix" && !config.presets.mix ? "default" : raw;
  const preset = config.presets[target];
  if (!preset) {
    throw new Error(
      `Unknown preset "${raw}". Available presets: ${Object.keys(config.presets).join(", ")}`
    );
  }
  return clonePreset(preset);
}
