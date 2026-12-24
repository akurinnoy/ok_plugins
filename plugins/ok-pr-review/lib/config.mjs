import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const PLUGIN_VERSION = "2.4.0";

export const DEFAULT_BASE_URL = "https://api.enmaas.devshift.net";
export const DEFAULT_TIMEOUT_MS = 600_000;
export const DEFAULT_COMMENT_BUDGET = 12;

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
  mix: {
    name: "mix",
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

export const CONFIG_TEMPLATE = `// ok-pr-review configuration.
// The only setting is the default preset: mix | hosted | anthropic | openai | google.
// Defaults live in the plugin code. Other keys are ignored with a warning.
// Regenerate with: node scripts/pr-review.mjs config reset
{
  // "defaultPreset": "mix",
  "$generatedBy": "ok-pr-review@${PLUGIN_VERSION}"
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
  if (
    typeof env?.OK_PLUGINS_HOME === "string" &&
    env.OK_PLUGINS_HOME.trim().length > 0
  ) {
    return join(expandHome(env.OK_PLUGINS_HOME.trim(), home), "ok-pr-review");
  }
  return join(home, ".ok-plugins", "ok-pr-review");
}

export function resolveVoiceProfilePath(dataRoot, env = process.env, homeDir) {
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
  candidates.push(join(resolvedDataRoot, "voice-profile.md"));
  candidates.push(join(home, ".claude", "voice", "profile.md"));

  for (const candidate of candidates) {
    if (isReadableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

// Replacement hints for keys honored by <= 2.0.0 configs. Every non-defaultPreset,
// non-$-prefixed key warns to stderr and is ignored — never throws.
const REMOVED_KEY_HINTS = {
  presets: "use --preset <name> per run, or open a PR to change preset contents",
  timeoutMs: "use --timeout-ms",
  commentBudget: "use --budget",
  baseUrl: "use the ENMAAS_BASE_URL environment variable",
  voiceProfilePath: "use the OK_PR_REVIEW_VOICE_PROFILE environment variable",
};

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
    // Lazy bootstrap of the commented template; failures are ignored.
    ensureConfigFile(dataRoot, { configPath });
  }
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
      parsed = JSON.parse(stripJsoncComments(rawText));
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

  const overrides = [];
  for (const key of Object.keys(userConfig)) {
    if (key === "defaultPreset" || key.startsWith("$")) {
      continue;
    }
    const hint = REMOVED_KEY_HINTS[key];
    if (hint !== undefined) {
      emit(
        `[ok-pr-review] warning: config.json key "${key}" is no longer supported; ${hint} (ignored)`
      );
    } else {
      emit(
        `[ok-pr-review] warning: unknown config.json key "${key}" (supported keys: defaultPreset) (ignored)`
      );
    }
  }

  const rawDefaultPreset =
    userConfig.defaultPreset !== undefined
      ? userConfig.defaultPreset
      : "hosted";
  if (
    typeof rawDefaultPreset !== "string" ||
    rawDefaultPreset.trim().length === 0
  ) {
    throw new Error(`"defaultPreset" must be a non-empty string`);
  }
  const normalizedDefaultPreset = rawDefaultPreset.trim();
  if (!presets[normalizedDefaultPreset]) {
    const renameHint =
      normalizedDefaultPreset === "default"
        ? ' The "default" preset was renamed to "mix" in 2.4.0.'
        : "";
    throw new Error(
      `Unknown defaultPreset "${normalizedDefaultPreset}".${renameHint} Available presets: ${Object.keys(presets).join(", ")}`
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
        `[ok-pr-review] note: config.json was generated by ${stamp}; this is ok-pr-review@${PLUGIN_VERSION}. Run \`node scripts/pr-review.mjs config reset\` to regenerate.`
      );
    }
  }

  const baseUrl =
    typeof env?.ENMAAS_BASE_URL === "string" &&
    env.ENMAAS_BASE_URL.trim().length > 0
      ? env.ENMAAS_BASE_URL.trim()
      : DEFAULT_BASE_URL;

  const voiceProfilePath = resolveVoiceProfilePath(dataRoot, env, home);

  return {
    dataRoot,
    baseUrl,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    commentBudget: DEFAULT_COMMENT_BUDGET,
    defaultPreset: normalizedDefaultPreset,
    voiceProfilePath,
    presets,
    overrides,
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
      : config.defaultPreset ?? "hosted";
  const preset = config.presets[raw];
  if (!preset) {
    const renameHint =
      raw === "default"
        ? ' The "default" preset was renamed to "mix" in 2.4.0.'
        : "";
    throw new Error(
      `Unknown preset "${raw}".${renameHint} Available presets: ${Object.keys(config.presets).join(", ")}`
    );
  }
  return clonePreset(preset);
}
