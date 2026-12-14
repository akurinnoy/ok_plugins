import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_BASE_URL,
  DEFAULT_TIMEOUT_MS,
  BUILTIN_PRESETS,
  resolveDataRoot,
  loadConfig,
  resolvePreset,
} from "../lib/config.mjs";

test("defaults: 600s timeout, ~/.ok-council root, balanced default, exact wire IDs", () => {
  assert.equal(DEFAULT_BASE_URL, "https://api.enmaas.devshift.net");
  assert.equal(DEFAULT_TIMEOUT_MS, 600_000);
  assert.match(resolveDataRoot({}), /\.ok-council$/);
  assert.equal(resolveDataRoot({ OK_COUNCIL_HOME: "/tmp/custom" }), "/tmp/custom");

  const cfg = loadConfig({ dataRoot: "/tmp/nonexistent-ok-council", env: {} });
  assert.equal(cfg.defaultPreset, "balanced");
  assert.equal(cfg.baseUrl, "https://api.enmaas.devshift.net");
  assert.equal(cfg.timeoutMs, 600_000);

  assert.equal(BUILTIN_PRESETS.hosted.chairman, "rotate");
  assert.deepEqual(
    BUILTIN_PRESETS.hosted.models.map((m) => ({
      name: m.name,
      modelId: m.modelId,
      protocol: m.protocol,
      effort: m.effort,
    })),
    [
      {
        name: "inkling-2-small",
        modelId: "rits/thinkingmachines/Inkling-2-Small",
        protocol: "openai-chat",
        effort: "xhigh",
      },
      {
        name: "muse-spark-open",
        modelId: "rits/meta-models/Muse-Spark-Open-816B-A42B-NVFP4",
        protocol: "openai-chat",
        effort: undefined,
      },
      {
        name: "glm-5.3",
        modelId: "rits/zai-org/glm-5-3",
        protocol: "openai-chat",
        effort: undefined,
      },
    ]
  );

  assert.equal(BUILTIN_PRESETS.balanced.chairman, "rotate");
  assert.deepEqual(
    BUILTIN_PRESETS.balanced.models.map((m) => ({
      name: m.name,
      modelId: m.modelId,
      protocol: m.protocol,
      effort: m.effort,
    })),
    [
      {
        name: "claude-sonnet-5.5",
        modelId: "claude-sonnet-5-5",
        protocol: "anthropic-messages",
        effort: "high",
      },
      {
        name: "gpt-6-luna",
        modelId: "gpt-6-luna",
        protocol: "openai-responses",
        effort: "xhigh",
      },
      {
        name: "gemini-4-neon",
        modelId: "gemini-4-neon",
        protocol: "openai-chat",
        effort: undefined,
      },
      {
        name: "inkling-2-small",
        modelId: "rits/thinkingmachines/Inkling-2-Small",
        protocol: "openai-chat",
        effort: "xhigh",
      },
    ]
  );

  assert.equal(BUILTIN_PRESETS.frontier.chairman, "rotate");
  assert.deepEqual(
    BUILTIN_PRESETS.frontier.models.map((m) => ({
      name: m.name,
      modelId: m.modelId,
      protocol: m.protocol,
      effort: m.effort,
    })),
    [
      {
        name: "claude-opus-5.5",
        modelId: "claude-opus-5-5",
        protocol: "anthropic-messages",
        effort: "medium",
      },
      {
        name: "gpt-6.2-astra",
        modelId: "gpt-6.2-astra",
        protocol: "openai-responses",
        effort: "high",
      },
      {
        name: "gemini-4-carbon",
        modelId: "gemini-4-carbon",
        protocol: "openai-chat",
        effort: undefined,
      },
      {
        name: "muse-spark-open",
        modelId: "rits/meta-models/Muse-Spark-Open-816B-A42B-NVFP4",
        protocol: "openai-chat",
        effort: undefined,
      },
    ]
  );
});

test("loadConfig merges user config.json overrides and validates >=2 models", () => {
  const dir = mkdtempSync(join(tmpdir(), "ok-council-cfg-"));
  try {
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        defaultPreset: "frontier",
        timeoutMs: 720_000,
        presets: {
          frontier: { chairman: "claude-opus-5-5" },
        },
      })
    );
    const cfg = loadConfig({ dataRoot: dir, env: {} });
    assert.equal(cfg.defaultPreset, "frontier");
    assert.equal(cfg.timeoutMs, 720_000);
    assert.equal(resolvePreset(cfg).chairman, "claude-opus-5-5");
    assert.equal(resolvePreset(cfg, "frontier").models.length, 4);
    assert.throws(() => resolvePreset(cfg, "missing"), /Unknown preset/);

    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        presets: {
          broken: {
            models: [
              { name: "one", modelId: "x", provider: "p", protocol: "openai-chat" },
            ],
          },
        },
      })
    );
    assert.throws(() => loadConfig({ dataRoot: dir, env: {} }), /at least 2 models/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ENMAAS_BASE_URL override, protocol validation, and BUILTIN_PRESETS immutability", () => {
  const dir = mkdtempSync(join(tmpdir(), "ok-council-cfg-extra-"));
  try {
    const envCfg = loadConfig({
      dataRoot: dir,
      env: { ENMAAS_BASE_URL: "https://mock.enmaas.local" },
    });
    assert.equal(envCfg.baseUrl, "https://mock.enmaas.local");

    // Mutating returned config or resolved preset must not mutate BUILTIN_PRESETS
    envCfg.presets.frontier.chairman = "mutated-chairman";
    envCfg.presets.frontier.models[0].effort = "low";
    const resolved = resolvePreset(envCfg, "hosted");
    resolved.models.pop();

    assert.equal(BUILTIN_PRESETS.frontier.chairman, "rotate");
    assert.equal(BUILTIN_PRESETS.frontier.models[0].effort, "medium");
    assert.equal(BUILTIN_PRESETS.hosted.models.length, 3);

    // Custom configPath + baseUrl in config.json + protocol validation
    const customConfigPath = join(dir, "custom-config.json");
    writeFileSync(
      customConfigPath,
      JSON.stringify({
        baseUrl: "https://file.enmaas.local",
        presets: {
          badProto: {
            models: [
              { name: "a", modelId: "a", provider: "p", protocol: "openai-chat" },
              { name: "b", modelId: "b", provider: "p", protocol: "grpc-stream" },
            ],
          },
        },
      })
    );
    assert.throws(
      () => loadConfig({ configPath: customConfigPath, env: {} }),
      /protocol/i
    );

    writeFileSync(
      customConfigPath,
      JSON.stringify({
        baseUrl: "https://file.enmaas.local",
      })
    );
    const fileCfg = loadConfig({ configPath: customConfigPath, env: {} });
    assert.equal(fileCfg.baseUrl, "https://file.enmaas.local");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validatePreset: rejects duplicate model.name and invalid chairman pin while accepting name/modelId/rotate", () => {
  const dir = mkdtempSync(join(tmpdir(), "ok-council-cfg-preset-val-"));
  try {
    const configPath = join(dir, "config.json");

    // 1. Duplicate model.name (including whitespace-padded duplicate) throws
    writeFileSync(
      configPath,
      JSON.stringify({
        presets: {
          dupPreset: {
            chairman: "rotate",
            models: [
              {
                name: "advisor-a",
                modelId: "model-1",
                provider: "p1",
                protocol: "openai-chat",
              },
              {
                name: " advisor-a ",
                modelId: "model-2",
                provider: "p2",
                protocol: "openai-responses",
              },
            ],
          },
        },
      })
    );
    assert.throws(
      () => loadConfig({ configPath, env: {} }),
      /duplicate model name "advisor-a"/i
    );

    // 2. Invalid chairman pin on custom preset throws
    writeFileSync(
      configPath,
      JSON.stringify({
        presets: {
          badChair: {
            chairman: "nonexistent-model",
            models: [
              {
                name: "advisor-a",
                modelId: "model-1",
                provider: "p1",
                protocol: "openai-chat",
              },
              {
                name: "advisor-b",
                modelId: "model-2",
                provider: "p2",
                protocol: "openai-chat",
              },
            ],
          },
        },
      })
    );
    assert.throws(
      () => loadConfig({ configPath, env: {} }),
      /invalid chairman "nonexistent-model"/i
    );

    // 3. Invalid chairman override on built-in preset throws
    writeFileSync(
      configPath,
      JSON.stringify({
        presets: {
          hosted: {
            chairman: "claude-opus-5.5",
          },
        },
      })
    );
    assert.throws(
      () => loadConfig({ configPath, env: {} }),
      /invalid chairman "claude-opus-5\.5"/i
    );

    // 4. Valid chairman pin by model.name and by model.modelId both succeed
    writeFileSync(
      configPath,
      JSON.stringify({
        presets: {
          byName: {
            chairman: "advisor-b",
            models: [
              {
                name: "advisor-a",
                modelId: "wire-1",
                provider: "p1",
                protocol: "openai-chat",
              },
              {
                name: "advisor-b",
                modelId: "wire-2",
                provider: "p2",
                protocol: "openai-chat",
              },
            ],
          },
          byModelId: {
            chairman: "wire-1",
            models: [
              {
                name: "advisor-a",
                modelId: "wire-1",
                provider: "p1",
                protocol: "openai-chat",
              },
              {
                name: "advisor-b",
                modelId: "wire-2",
                provider: "p2",
                protocol: "openai-chat",
              },
            ],
          },
        },
      })
    );
    const validCfg = loadConfig({ configPath, env: {} });
    assert.equal(resolvePreset(validCfg, "byName").chairman, "advisor-b");
    assert.equal(resolvePreset(validCfg, "byModelId").chairman, "wire-1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
