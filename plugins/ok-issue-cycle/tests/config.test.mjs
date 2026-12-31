import test from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUILTIN_PRESETS,
  CONFIG_TEMPLATE,
  DEFAULT_BASE_URL,
  DEFAULT_TIMEOUT_MS,
  MODEL_CATALOG,
  PLUGIN_VERSION,
  ensureConfigFile,
  loadConfig,
  resetConfigFile,
  resolveDataRoot,
  resolvePreset,
  stripJsoncComments,
} from "../lib/config.mjs";

function makeDir(prefix = "ok-issue-cycle-config-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

function captureStderr() {
  const chunks = [];
  return {
    stderr: { write(chunk) { chunks.push(String(chunk)); } },
    text: () => chunks.join(""),
  };
}

test("catalog and presets expose the required frozen role mappings", () => {
  assert.equal(Object.isFrozen(MODEL_CATALOG), true);
  assert.equal(Object.isFrozen(MODEL_CATALOG["glm-5.3"]), true);
  assert.equal(Object.isFrozen(BUILTIN_PRESETS), true);
  assert.deepEqual(Object.keys(MODEL_CATALOG), [
    "glm-5.3",
    "inkling-2-small",
    "ergo",
    "claude-sonnet-5.5",
    "claude-opus-5.5",
    "gpt-6-luna",
    "gpt-6.2-astra",
    "gemini-4-neon",
    "gemini-4-carbon",
  ]);
  assert.deepEqual(MODEL_CATALOG, {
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

  assert.deepEqual(Object.keys(BUILTIN_PRESETS), [
    "hosted",
    "anthropic",
    "openai",
    "google",
  ]);
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(BUILTIN_PRESETS).map(([key, preset]) => [
        key,
        {
          name: preset.name,
          planner: preset.planner.name,
          implementer: preset.implementer.name,
          tester: preset.tester.name,
          reviewer: preset.reviewer.name,
        },
      ])
    ),
    {
      hosted: {
        name: "hosted",
        planner: "glm-5.3",
        implementer: "ergo",
        tester: "inkling-2-small",
        reviewer: "glm-5.3",
      },
      anthropic: {
        name: "anthropic",
        planner: "claude-sonnet-5.5",
        implementer: "claude-sonnet-5.5",
        tester: "claude-sonnet-5.5",
        reviewer: "claude-opus-5.5",
      },
      openai: {
        name: "openai",
        planner: "gpt-6-luna",
        implementer: "gpt-6-luna",
        tester: "gpt-6-luna",
        reviewer: "gpt-6.2-astra",
      },
      google: {
        name: "google",
        planner: "gemini-4-neon",
        implementer: "gemini-4-neon",
        tester: "gemini-4-neon",
        reviewer: "gemini-4-carbon",
      },
    }
  );
  for (const preset of Object.values(BUILTIN_PRESETS)) {
    assert.notEqual(preset.implementer.name, preset.reviewer.name);
    assert.notEqual(preset.tester.name, preset.reviewer.name);
    assert.equal(Object.isFrozen(preset), true);
    assert.equal(Object.isFrozen(preset.planner), true);
    assert.equal(Object.isFrozen(preset.tester), true);
  }
});

test("template parses as shipped and with its defaultPreset setting enabled", () => {
  assert.equal(PLUGIN_VERSION, "2.3.0");
  assert.equal(DEFAULT_BASE_URL, "https://api.enmaas.devshift.net");
  assert.equal(DEFAULT_TIMEOUT_MS, 600_000);
  assert.equal(
    CONFIG_TEMPLATE,
    `// ok-issue-cycle configuration.
// The only setting is the default preset: hosted | anthropic | openai | google.
// Defaults live in the plugin code. Other keys are ignored with a warning.
// Regenerate with: node scripts/issue-cycle.mjs config reset
{
  // "defaultPreset": "hosted",
  "$generatedBy": "ok-issue-cycle@2.3.0"
}
`
  );
  assert.deepEqual(JSON.parse(stripJsoncComments(CONFIG_TEMPLATE)), {
    $generatedBy: "ok-issue-cycle@2.3.0",
  });

  const enabled = CONFIG_TEMPLATE.replace(
    '// "defaultPreset": "hosted",',
    '"defaultPreset": "hosted",'
  );
  assert.deepEqual(JSON.parse(stripJsoncComments(enabled)), {
    defaultPreset: "hosted",
    $generatedBy: "ok-issue-cycle@2.3.0",
  });
});

test("comment stripping preserves URLs and escaped quotes and removes EOF comments", () => {
  const source = [
    "{",
    '  "url": "https://example.test/a//b", // trailing comment',
    '  "text": "escaped \\"quote\\" and // literal"',
    "}",
    "// eof comment",
  ].join("\n");
  assert.deepEqual(JSON.parse(stripJsoncComments(source)), {
    url: "https://example.test/a//b",
    text: 'escaped "quote" and // literal',
  });
  assert.deepEqual(JSON.parse(stripJsoncComments('{"value": 1} // eof')), {
    value: 1,
  });
});

test("ensureConfigFile creates once, preserves existing bytes, and returns write errors", () => {
  const dir = makeDir();
  try {
    const configPath = join(dir, "config.json");
    assert.deepEqual(ensureConfigFile(dir), { created: true, configPath });
    assert.equal(readFileSync(configPath, "utf8"), CONFIG_TEMPLATE);

    const contents = '{ "defaultPreset": "google" }\n';
    writeFileSync(configPath, contents);
    assert.deepEqual(ensureConfigFile(dir), { created: false, configPath });
    assert.equal(readFileSync(configPath, "utf8"), contents);

    const blockedRoot = join(dir, "not-a-directory");
    writeFileSync(blockedRoot, "file");
    const failed = ensureConfigFile(blockedRoot);
    assert.equal(failed.created, false);
    assert.equal(failed.configPath, join(blockedRoot, "config.json"));
    assert.ok(failed.error);

    if (process.getuid && process.getuid() !== 0) {
      const readOnlyRoot = join(dir, "read-only");
      mkdirSync(readOnlyRoot);
      chmodSync(readOnlyRoot, 0o500);
      try {
        const degraded = ensureConfigFile(readOnlyRoot);
        assert.equal(degraded.created, false);
        assert.ok(degraded.error);
        assert.equal(existsSync(join(readOnlyRoot, "config.json")), false);
      } finally {
        chmodSync(readOnlyRoot, 0o700);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resetConfigFile backs up with collision suffixes and throws if rewrite fails", () => {
  const dir = makeDir();
  try {
    const configPath = join(dir, "config.json");
    const dateStamp = new Date().toISOString().slice(0, 10).replaceAll("-", "");
    const firstBackup = `${configPath}.bak-${dateStamp}`;
    const secondBackup = `${configPath}.bak-${dateStamp}-2`;
    writeFileSync(configPath, "original config");
    writeFileSync(firstBackup, "older backup");

    const result = resetConfigFile(dir);
    assert.deepEqual(result, { backedUpTo: secondBackup, configPath });
    assert.equal(readFileSync(secondBackup, "utf8"), "original config");
    assert.equal(readFileSync(firstBackup, "utf8"), "older backup");
    assert.equal(readFileSync(configPath, "utf8"), CONFIG_TEMPLATE);

    const secondReset = resetConfigFile(dir);
    assert.deepEqual(secondReset, {
      backedUpTo: `${configPath}.bak-${dateStamp}-3`,
      configPath,
    });
    assert.equal(
      readFileSync(`${configPath}.bak-${dateStamp}-3`, "utf8"),
      CONFIG_TEMPLATE
    );
    assert.equal(readFileSync(configPath, "utf8"), CONFIG_TEMPLATE);

    const emptyRoot = join(dir, "empty");
    const freshReset = resetConfigFile(emptyRoot);
    assert.deepEqual(freshReset, {
      backedUpTo: null,
      configPath: join(emptyRoot, "config.json"),
    });
    assert.equal(
      readFileSync(join(emptyRoot, "config.json"), "utf8"),
      CONFIG_TEMPLATE
    );

    const blockedRoot = join(dir, "not-a-directory");
    writeFileSync(blockedRoot, "file");
    const failingConfigPath = join(dir, "separate-config.json");
    writeFileSync(failingConfigPath, "keep backup");
    assert.throws(
      () => resetConfigFile(blockedRoot, { configPath: failingConfigPath }),
      /EEXIST|not a directory/i
    );
    assert.equal(existsSync(`${failingConfigPath}.bak-${dateStamp}`), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveDataRoot: overrideDir > OK_ISSUE_CYCLE_HOME > OK_PLUGINS_HOME > ~/.ok-plugins/ok-issue-cycle", () => {
  assert.equal(
    resolveDataRoot("/override", { OK_ISSUE_CYCLE_HOME: "/env", OK_PLUGINS_HOME: "/shared" }, "/home/user"),
    "/override"
  );
  assert.equal(
    resolveDataRoot(undefined, { OK_ISSUE_CYCLE_HOME: "/env", OK_PLUGINS_HOME: "/shared" }, "/home/user"),
    "/env"
  );
  assert.equal(
    resolveDataRoot(undefined, { OK_ISSUE_CYCLE_HOME: "~/cycle" }, "/home/user"),
    join("/home/user", "cycle")
  );
  assert.equal(
    resolveDataRoot(undefined, { OK_PLUGINS_HOME: "/shared/root" }, "/home/user"),
    join("/shared/root", "ok-issue-cycle")
  );
  assert.equal(
    resolveDataRoot(undefined, { OK_PLUGINS_HOME: "shared" }, "/home/user"),
    join("shared", "ok-issue-cycle")
  );
  assert.equal(
    resolveDataRoot(undefined, { OK_PLUGINS_HOME: "~/shared" }, "/home/user"),
    join("/home/user", "shared", "ok-issue-cycle")
  );
  assert.equal(
    resolveDataRoot(undefined, { OK_PLUGINS_HOME: "~" }, "/home/user"),
    join("/home/user", "ok-issue-cycle")
  );
  assert.equal(
    resolveDataRoot(undefined, { OK_PLUGINS_HOME: "   " }, "/home/user"),
    join("/home/user", ".ok-plugins", "ok-issue-cycle")
  );
  assert.equal(
    resolveDataRoot(undefined, {}, "/home/user"),
    join("/home/user", ".ok-plugins", "ok-issue-cycle")
  );
});

test("loadConfig accepts only defaultPreset, honors environment base URL, and notes old stamps", () => {
  const dir = makeDir();
  try {
    const configPath = join(dir, "config.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        defaultPreset: "google",
        presets: {},
        timeoutMs: 1,
        $generatedBy: "ok-issue-cycle@1.0.0",
        $private: true,
      })
    );
    const { stderr, text } = captureStderr();
    const config = loadConfig({
      dataRoot: dir,
      env: { ENMAAS_BASE_URL: "https://mock.enmaas.local" },
      stderr,
    });
    assert.deepEqual(config, {
      defaultPreset: "google",
      dataRoot: dir,
      baseUrl: "https://mock.enmaas.local",
      timeoutMs: 600_000,
      overrides: ["defaultPreset"],
    });
    assert.match(text(), /unknown config\.json key "presets"/);
    assert.match(text(), /unknown config\.json key "timeoutMs"/);
    assert.match(text(), /generated by ok-issue-cycle@1\.0\.0/);
    assert.doesNotMatch(text(), /"\$private"/);

    writeFileSync(
      configPath,
      JSON.stringify({ $generatedBy: "ok-issue-cycle@2.3.0", $extra: true })
    );
    const clean = captureStderr();
    const defaultConfig = loadConfig({
      dataRoot: dir,
      env: {},
      stderr: clean.stderr,
    });
    assert.equal(defaultConfig.defaultPreset, "hosted");
    assert.equal(defaultConfig.baseUrl, DEFAULT_BASE_URL);
    assert.deepEqual(defaultConfig.overrides, []);
    assert.equal(clean.text(), "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadConfig bootstraps silently and rejects malformed config or unknown presets", () => {
  const dir = makeDir();
  try {
    const fresh = join(dir, "fresh");
    const captured = captureStderr();
    const config = loadConfig({
      dataRoot: fresh,
      env: {},
      stderr: captured.stderr,
    });
    assert.equal(config.defaultPreset, "hosted");
    assert.equal(readFileSync(join(fresh, "config.json"), "utf8"), CONFIG_TEMPLATE);
    assert.equal(captured.text(), "");

    const configPath = join(dir, "config.json");
    writeFileSync(configPath, "{ invalid");
    assert.throws(() => loadConfig({ dataRoot: dir, env: {} }), /Invalid JSON/);
    writeFileSync(configPath, JSON.stringify({ defaultPreset: "missing" }));
    assert.throws(
      () => loadConfig({ dataRoot: dir, env: {} }),
      /Unknown defaultPreset "missing"\. Available presets: hosted, anthropic, openai, google/
    );
    writeFileSync(configPath, JSON.stringify({ defaultPreset: 42 }));
    assert.throws(
      () => loadConfig({ dataRoot: dir, env: {} }),
      /"defaultPreset" must be a non-empty string/
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolvePreset selects roles and reports available names for unknown presets", () => {
  const config = { defaultPreset: "hosted" };
  assert.deepEqual(resolvePreset(config), {
    name: "hosted",
    planner: {
      name: "glm-5.3",
      modelId: "rits/zai-org/glm-5-3",
      provider: "zai",
      protocol: "openai-chat",
    },
    implementer: {
      name: "ergo",
      modelId: "rits/Amazon-FMR/Ergo",
      provider: "amazon-fmr",
      protocol: "openai-chat",
    },
    tester: {
      name: "inkling-2-small",
      modelId: "rits/thinkingmachines/Inkling-2-Small",
      provider: "thinkingmachines",
      protocol: "openai-chat",
      effort: "xhigh",
    },
    reviewer: {
      name: "glm-5.3",
      modelId: "rits/zai-org/glm-5-3",
      provider: "zai",
      protocol: "openai-chat",
    },
  });
  assert.equal(resolvePreset(config, "anthropic").name, "anthropic");
  assert.throws(
    () => resolvePreset(config, "missing"),
    /Unknown preset "missing"\. Available presets: hosted, anthropic, openai, google/
  );
});
