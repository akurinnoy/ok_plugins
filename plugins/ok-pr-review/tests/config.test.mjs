import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_BASE_URL,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_COMMENT_BUDGET,
  MODEL_CATALOG,
  BUILTIN_PRESETS,
  resolveDataRoot,
  resolveVoiceProfilePath,
  loadConfig,
  resolvePreset,
} from "../lib/config.mjs";

test("constants and deep-frozen catalog/presets", () => {
  assert.equal(DEFAULT_BASE_URL, "https://api.enmaas.devshift.net");
  assert.equal(DEFAULT_TIMEOUT_MS, 600_000);
  assert.equal(DEFAULT_COMMENT_BUDGET, 12);

  assert.equal(Object.isFrozen(MODEL_CATALOG), true);
  assert.equal(Object.isFrozen(MODEL_CATALOG["claude-opus-5.5"]), true);
  assert.equal(Object.isFrozen(BUILTIN_PRESETS), true);
  assert.equal(Object.isFrozen(BUILTIN_PRESETS.default), true);
  assert.equal(Object.isFrozen(BUILTIN_PRESETS.default.reviewers), true);
  assert.equal(Object.isFrozen(BUILTIN_PRESETS.default.reviewers[0]), true);
  assert.equal(Object.isFrozen(BUILTIN_PRESETS.default.deepReview), true);
});

test("MODEL_CATALOG matches all 13 verified EnMaaS models from Spec Section 3", () => {
  const expected = {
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
  };

  assert.deepEqual(Object.keys(MODEL_CATALOG), Object.keys(expected));
  assert.deepEqual(MODEL_CATALOG, expected);
});

test("BUILTIN_PRESETS matches all 5 criticality-tiered stage mappings and mix alias", () => {
  assert.deepEqual(Object.keys(BUILTIN_PRESETS), [
    "default",
    "hosted",
    "anthropic",
    "openai",
    "google",
  ]);

  assert.equal(BUILTIN_PRESETS.default.reviewers.length, 3);
  assert.equal(BUILTIN_PRESETS.hosted.reviewers.length, 3);
  assert.equal(BUILTIN_PRESETS.anthropic.reviewers.length, 1);
  assert.equal(BUILTIN_PRESETS.openai.reviewers.length, 1);
  assert.equal(BUILTIN_PRESETS.google.reviewers.length, 1);

  const summarize = (preset) => ({
    name: preset.name,
    reviewers: preset.reviewers.map((m) => m.name),
    deepReview: preset.deepReview.name,
    impact: preset.impact.name,
    verifyCode: preset.verifyCode.name,
    crossChecker: preset.crossChecker.name,
    synthesis: preset.synthesis.name,
    mechanical: preset.mechanical.name,
  });

  assert.deepEqual(summarize(BUILTIN_PRESETS.default), {
    name: "default",
    reviewers: ["claude-opus-5.5", "gpt-6.2-astra", "gemini-4-carbon"],
    deepReview: "claude-opus-5.5",
    impact: "gpt-6.2-astra",
    verifyCode: "gpt-6.2-astra",
    crossChecker: "claude-sonnet-5.5",
    synthesis: "claude-sonnet-5.5",
    mechanical: "gemini-3.8-flash",
  });

  assert.deepEqual(summarize(BUILTIN_PRESETS.hosted), {
    name: "hosted",
    reviewers: ["inkling-2-small", "muse-spark-open", "glm-5.3"],
    deepReview: "glm-5.3",
    impact: "glm-5.3",
    verifyCode: "glm-5.3",
    crossChecker: "inkling-2-small",
    synthesis: "glm-5.3",
    mechanical: "deepseek-flash",
  });

  assert.deepEqual(summarize(BUILTIN_PRESETS.anthropic), {
    name: "anthropic",
    reviewers: ["claude-opus-5.5"],
    deepReview: "claude-opus-5.5",
    impact: "claude-opus-5.5",
    verifyCode: "claude-opus-5.5",
    crossChecker: "claude-sonnet-5.5",
    synthesis: "claude-sonnet-5.5",
    mechanical: "claude-sonnet-5.5",
  });

  assert.deepEqual(summarize(BUILTIN_PRESETS.openai), {
    name: "openai",
    reviewers: ["gpt-6.2-astra"],
    deepReview: "gpt-6.2-astra",
    impact: "gpt-6.2-sol",
    verifyCode: "gpt-6.2-astra",
    crossChecker: "gpt-6.2-sol",
    synthesis: "gpt-6-luna",
    mechanical: "gpt-5.4-mini",
  });

  assert.deepEqual(summarize(BUILTIN_PRESETS.google), {
    name: "google",
    reviewers: ["gemini-4-carbon"],
    deepReview: "gemini-4-carbon",
    impact: "gemini-4-carbon",
    verifyCode: "gemini-4-carbon",
    crossChecker: "gemini-4-neon",
    synthesis: "gemini-4-neon",
    mechanical: "gemini-3.8-flash",
  });

  const cfg = loadConfig({
    dataRoot: "/tmp/nonexistent-ok-pr-review-root",
    env: {},
    homeDir: "/tmp/nonexistent-home",
  });
  assert.equal(cfg.defaultPreset, "default");
  assert.equal(resolvePreset(cfg).name, "default");
  assert.equal(resolvePreset(cfg, "mix").name, "default");
  assert.deepEqual(resolvePreset(cfg, "mix"), resolvePreset(cfg, "default"));
  assert.throws(() => resolvePreset(cfg, "nonexistent"), /Unknown preset/);

  // Mutating resolved preset or config must not mutate BUILTIN_PRESETS
  const resolved = resolvePreset(cfg, "default");
  resolved.reviewers.pop();
  resolved.deepReview.effort = "low";
  assert.equal(BUILTIN_PRESETS.default.reviewers.length, 3);
  assert.equal(BUILTIN_PRESETS.default.deepReview.effort, "medium");
});

test("resolveDataRoot prefers overrideDir > env.OK_PR_REVIEW_HOME > join(homeDir, '.ok-pr-review')", () => {
  assert.equal(
    resolveDataRoot("/override/dir", { OK_PR_REVIEW_HOME: "/env/dir" }, "/home/alice"),
    "/override/dir"
  );
  assert.equal(
    resolveDataRoot(undefined, { OK_PR_REVIEW_HOME: "/env/dir" }, "/home/alice"),
    "/env/dir"
  );
  assert.equal(
    resolveDataRoot("", { OK_PR_REVIEW_HOME: "/env/dir" }, "/home/alice"),
    "/env/dir"
  );
  assert.equal(
    resolveDataRoot(undefined, {}, "/home/alice"),
    join("/home/alice", ".ok-pr-review")
  );
  assert.equal(
    resolveDataRoot("~/custom-review", {}, "/home/alice"),
    join("/home/alice", "custom-review")
  );
});

test("resolveVoiceProfilePath follows priority chain and skips missing/unreadable paths", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ok-pr-review-voice-"));
  try {
    const homeDir = join(tmp, "home");
    const dataRoot = join(tmp, "data");
    const envVoice = join(tmp, "env-voice.md");
    const cfgVoice = join(tmp, "cfg-voice.md");
    const dataVoice = join(dataRoot, "voice-profile.md");
    const claudeVoice = join(homeDir, ".claude", "voice", "profile.md");

    mkdirSync(join(homeDir, ".claude", "voice"), { recursive: true });
    mkdirSync(dataRoot, { recursive: true });

    // None exist -> null
    assert.equal(resolveVoiceProfilePath({}, dataRoot, {}, homeDir), null);

    // 4th fallback: ~/.claude/voice/profile.md
    writeFileSync(claudeVoice, "# claude voice\n");
    assert.equal(resolveVoiceProfilePath({}, dataRoot, {}, homeDir), claudeVoice);

    // 3rd fallback overrides 4th: <dataRoot>/voice-profile.md
    writeFileSync(dataVoice, "# data voice\n");
    assert.equal(resolveVoiceProfilePath({}, dataRoot, {}, homeDir), dataVoice);

    // 2nd overrides 3rd: config.voiceProfilePath (missing path falls through!)
    assert.equal(
      resolveVoiceProfilePath({ voiceProfilePath: cfgVoice }, dataRoot, {}, homeDir),
      dataVoice
    );
    writeFileSync(cfgVoice, "# cfg voice\n");
    assert.equal(
      resolveVoiceProfilePath({ voiceProfilePath: cfgVoice }, dataRoot, {}, homeDir),
      cfgVoice
    );

    // 1st overrides all: env.OK_PR_REVIEW_VOICE_PROFILE
    writeFileSync(envVoice, "# env voice\n");
    assert.equal(
      resolveVoiceProfilePath(
        { voiceProfilePath: cfgVoice },
        dataRoot,
        { OK_PR_REVIEW_VOICE_PROFILE: envVoice },
        homeDir
      ),
      envVoice
    );

    // Directory path is not treated as readable file
    const dirCandidate = join(tmp, "not-a-file");
    mkdirSync(dirCandidate);
    assert.equal(
      resolveVoiceProfilePath(
        { voiceProfilePath: cfgVoice },
        dataRoot,
        { OK_PR_REVIEW_VOICE_PROFILE: dirCandidate },
        homeDir
      ),
      cfgVoice
    );

    // Unreadable file (when non-root) falls through
    if (process.getuid && process.getuid() !== 0) {
      chmodSync(envVoice, 0o000);
      try {
        assert.equal(
          resolveVoiceProfilePath(
            { voiceProfilePath: cfgVoice },
            dataRoot,
            { OK_PR_REVIEW_VOICE_PROFILE: envVoice },
            homeDir
          ),
          cfgVoice
        );
      } finally {
        chmodSync(envVoice, 0o600);
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("loadConfig merges config.json overrides (catalog name, catalog modelId, full ModelSpec, custom preset, budget, timeout)", () => {
  const dir = mkdtempSync(join(tmpdir(), "ok-pr-review-cfg-"));
  try {
    const voicePath = join(dir, "voice-profile.md");
    writeFileSync(voicePath, "# voice\n");

    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        defaultPreset: "custom-fast",
        timeoutMs: 300_000,
        commentBudget: 8,
        baseUrl: "https://custom.enmaas.example/v1/",
        presets: {
          default: {
            synthesis: "glm-5.3",
            mechanical: "rits/deepseek-ai/DeepSeek-V4.1-Flash-1017",
          },
          "custom-fast": {
            reviewers: [
              "glm-5.3",
              "claude-opus-5-5",
              {
                name: "custom-reviewer",
                modelId: "rits/custom/model-v1",
                provider: "custom",
                protocol: "openai-chat",
                effort: "high",
                timeoutMs: 120_000,
              },
            ],
            deepReview: "glm-5.3",
            impact: "claude-sonnet-5-5",
            verifyCode: {
              name: "verifier-x",
              modelId: "gpt-6.2-sol",
              provider: "openai",
              protocol: "openai-responses",
              effort: "high",
            },
            crossChecker: "inkling-2-small",
            synthesis: "glm-5.3",
            mechanical: "deepseek-flash",
          },
        },
      })
    );

    const cfg = loadConfig({ dataRoot: dir, env: {}, homeDir: dir });
    assert.equal(cfg.dataRoot, dir);
    assert.equal(cfg.baseUrl, "https://custom.enmaas.example");
    assert.equal(cfg.timeoutMs, 300_000);
    assert.equal(cfg.commentBudget, 8);
    assert.equal(cfg.defaultPreset, "custom-fast");
    assert.equal(cfg.voiceProfilePath, voicePath);

    // ENMAAS_BASE_URL overrides config.json baseUrl
    const envOverrideCfg = loadConfig({
      dataRoot: dir,
      env: { ENMAAS_BASE_URL: "https://env.enmaas.example/v1" },
      homeDir: dir,
    });
    assert.equal(envOverrideCfg.baseUrl, "https://env.enmaas.example");

    // Built-in preset partial override preserved untouched roles
    const defPreset = resolvePreset(cfg, "default");
    assert.equal(defPreset.reviewers.length, 3);
    assert.equal(defPreset.synthesis.modelId, "rits/zai-org/glm-5-3");
    assert.equal(
      defPreset.mechanical.modelId,
      "rits/deepseek-ai/DeepSeek-V4.1-Flash-1017"
    );
    assert.equal(defPreset.deepReview.modelId, "claude-opus-5-5");

    // Custom preset resolved by default
    const custom = resolvePreset(cfg);
    assert.equal(custom.name, "custom-fast");
    assert.equal(custom.reviewers.length, 3);
    assert.equal(custom.reviewers[0].modelId, "rits/zai-org/glm-5-3");
    assert.equal(custom.reviewers[1].name, "claude-opus-5.5");
    assert.equal(custom.reviewers[1].modelId, "claude-opus-5-5");
    assert.deepEqual(custom.reviewers[2], {
      name: "custom-reviewer",
      modelId: "rits/custom/model-v1",
      provider: "custom",
      protocol: "openai-chat",
      effort: "high",
      timeoutMs: 120_000,
    });
    assert.equal(custom.impact.name, "claude-sonnet-5.5");
    assert.equal(custom.verifyCode.name, "verifier-x");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadConfig throws descriptive errors on unknown protocol, empty reviewers, unknown model, or invalid JSON", () => {
  const dir = mkdtempSync(join(tmpdir(), "ok-pr-review-cfg-err-"));
  const cfgPath = join(dir, "config.json");
  try {
    // 1. Invalid JSON
    writeFileSync(cfgPath, "{ broken json");
    assert.throws(
      () => loadConfig({ dataRoot: dir, env: {}, homeDir: dir }),
      /Invalid JSON/i
    );

    // 2. Empty reviewers array on built-in override
    writeFileSync(
      cfgPath,
      JSON.stringify({
        presets: {
          default: { reviewers: [] },
        },
      })
    );
    assert.throws(
      () => loadConfig({ dataRoot: dir, env: {}, homeDir: dir }),
      /reviewers/i
    );

    // 3. Empty reviewers array on custom preset
    writeFileSync(
      cfgPath,
      JSON.stringify({
        presets: {
          emptyCustom: { reviewers: [] },
        },
      })
    );
    assert.throws(
      () => loadConfig({ dataRoot: dir, env: {}, homeDir: dir }),
      /reviewers/i
    );

    // 4. Unknown protocol on ModelSpec object
    writeFileSync(
      cfgPath,
      JSON.stringify({
        presets: {
          default: {
            synthesis: {
              name: "bad-proto",
              modelId: "some-model",
              provider: "custom",
              protocol: "grpc-v2",
            },
          },
        },
      })
    );
    assert.throws(
      () => loadConfig({ dataRoot: dir, env: {}, homeDir: dir }),
      /protocol/i
    );

    // 5. Unknown catalog model shorthand
    writeFileSync(
      cfgPath,
      JSON.stringify({
        presets: {
          default: {
            deepReview: "not-in-catalog",
          },
        },
      })
    );
    assert.throws(
      () => loadConfig({ dataRoot: dir, env: {}, homeDir: dir }),
      /unknown catalog model/i
    );

    // 6. Invalid commentBudget / timeoutMs
    writeFileSync(cfgPath, JSON.stringify({ commentBudget: 0 }));
    assert.throws(
      () => loadConfig({ dataRoot: dir, env: {}, homeDir: dir }),
      /commentBudget/i
    );

    writeFileSync(cfgPath, JSON.stringify({ timeoutMs: -5 }));
    assert.throws(
      () => loadConfig({ dataRoot: dir, env: {}, homeDir: dir }),
      /timeoutMs/i
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
