import test from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_BASE_URL,
  DEFAULT_TIMEOUT_MS,
  BUILTIN_PRESETS,
  PLUGIN_VERSION,
  CONFIG_TEMPLATE,
  stripJsoncComments,
  ensureConfigFile,
  resolveDataRoot,
  loadConfig,
  resolvePreset,
} from "../lib/config.mjs";

function makeDataRoot(prefix = "ok-council-cfg-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

function captureStderr() {
  const chunks = [];
  return {
    stderr: {
      write(chunk) {
        chunks.push(String(chunk));
      },
    },
    text: () => chunks.join(""),
  };
}

test("resolveDataRoot: overrideDir > OK_COUNCIL_HOME > OK_PLUGINS_HOME > ~/.ok-plugins/ok-council", () => {
  assert.equal(
    resolveDataRoot("/override", { OK_COUNCIL_HOME: "/env", OK_PLUGINS_HOME: "/shared" }, "/home/user"),
    "/override"
  );
  assert.equal(
    resolveDataRoot(undefined, { OK_COUNCIL_HOME: "/env", OK_PLUGINS_HOME: "/shared" }, "/home/user"),
    "/env"
  );
  assert.equal(
    resolveDataRoot(undefined, { OK_COUNCIL_HOME: "~/council" }, "/home/user"),
    join("/home/user", "council")
  );
  assert.equal(
    resolveDataRoot(undefined, { OK_PLUGINS_HOME: "/shared/root" }, "/home/user"),
    join("/shared/root", "ok-council")
  );
  assert.equal(
    resolveDataRoot(undefined, { OK_PLUGINS_HOME: "shared" }, "/home/user"),
    join("shared", "ok-council")
  );
  assert.equal(
    resolveDataRoot(undefined, { OK_PLUGINS_HOME: "~/shared" }, "/home/user"),
    join("/home/user", "shared", "ok-council")
  );
  assert.equal(
    resolveDataRoot(undefined, { OK_PLUGINS_HOME: "~" }, "/home/user"),
    join("/home/user", "ok-council")
  );
  assert.equal(
    resolveDataRoot(undefined, { OK_PLUGINS_HOME: "   " }, "/home/user"),
    join("/home/user", ".ok-plugins", "ok-council")
  );
  assert.equal(
    resolveDataRoot(undefined, {}, "/home/user"),
    join("/home/user", ".ok-plugins", "ok-council")
  );
});

test("defaults: 600s timeout, hosted default, exact wire IDs", () => {
  assert.equal(DEFAULT_BASE_URL, "https://api.enmaas.devshift.net");
  assert.equal(DEFAULT_TIMEOUT_MS, 600_000);

  const dir = makeDataRoot();
  try {
    const cfg = loadConfig({ dataRoot: dir, env: {} });
    assert.equal(cfg.defaultPreset, "hosted");
    assert.equal(cfg.baseUrl, "https://api.enmaas.devshift.net");
    assert.equal(cfg.timeoutMs, 600_000);
    assert.deepEqual(cfg.overrides, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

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
      {
        name: "ergo",
        modelId: "rits/Amazon-FMR/Ergo",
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

test("PLUGIN_VERSION matches package.json", () => {
  const pkg = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8")
  );
  assert.equal(PLUGIN_VERSION, "2.5.0");
  assert.equal(pkg.version, "2.5.0");
  assert.equal(pkg.version, PLUGIN_VERSION);
});

test("CONFIG_TEMPLATE round-trips: as-shipped parses to the stamp only; uncommented line parses with defaultPreset", () => {
  // As shipped: the only active key is the version stamp; the commented
  // defaultPreset line (trailing comma inside the comment) must strip away.
  assert.deepEqual(JSON.parse(stripJsoncComments(CONFIG_TEMPLATE)), {
    $generatedBy: "ok-council@2.5.0",
  });

  // Uncommenting the single template line must yield valid JSON, because the
  // trailing comma lives inside the comment and precedes the active stamp.
  const uncommented = CONFIG_TEMPLATE.replace(
    '// "defaultPreset": "balanced",',
    '"defaultPreset": "balanced",'
  );
  assert.notEqual(uncommented, CONFIG_TEMPLATE);
  assert.deepEqual(JSON.parse(stripJsoncComments(uncommented)), {
    defaultPreset: "balanced",
    $generatedBy: "ok-council@2.5.0",
  });
});

test("stripJsoncComments is string-aware: URLs, escaped quotes survive; full-line, trailing, and EOF comments strip", () => {
  const jsonc = [
    "{",
    '  "baseUrl": "https://api.enmaas.devshift.net", // trailing comment',
    "  // full-line comment",
    '  "note": "contains // slashes and \\"escaped quotes\\""',
    "}",
  ].join("\n");
  assert.deepEqual(JSON.parse(stripJsoncComments(jsonc)), {
    baseUrl: "https://api.enmaas.devshift.net",
    note: 'contains // slashes and "escaped quotes"',
  });

  // An escaped backslash before the closing quote must not swallow the quote.
  assert.equal(
    stripJsoncComments(String.raw`{"path": "C:\\dir\\"}`),
    String.raw`{"path": "C:\\dir\\"}`
  );

  // Comment at EOF without a trailing newline must not crash or survive.
  assert.deepEqual(JSON.parse(stripJsoncComments('{"a": 1} // eof comment')), {
    a: 1,
  });
});

test("ensureConfigFile creates the template when missing, never overwrites, and degrades silently", () => {
  const dir = makeDataRoot("ok-council-ensure-");
  try {
    const configPath = join(dir, "config.json");

    // Missing → created with the template content
    const created = ensureConfigFile(dir);
    assert.equal(created.created, true);
    assert.equal(created.configPath, configPath);
    assert.equal(created.error, undefined);
    assert.equal(readFileSync(configPath, "utf8"), CONFIG_TEMPLATE);

    // Pre-existing content stays byte-identical
    writeFileSync(configPath, '{ "defaultPreset": "hosted" }\n', "utf8");
    const existing = ensureConfigFile(dir);
    assert.equal(existing.created, false);
    assert.equal(existing.configPath, configPath);
    assert.equal(existing.error, undefined);
    assert.equal(readFileSync(configPath, "utf8"), '{ "defaultPreset": "hosted" }\n');

    // Custom configPath is honored
    const customPath = join(dir, "custom-config.json");
    const custom = ensureConfigFile(dir, { configPath: customPath });
    assert.equal(custom.created, true);
    assert.equal(custom.configPath, customPath);
    assert.equal(readFileSync(customPath, "utf8"), CONFIG_TEMPLATE);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // Read-only data root → { created: false, error } without throwing
  const roDir = makeDataRoot("ok-council-readonly-");
  try {
    chmodSync(roDir, 0o500);
    const result = ensureConfigFile(roDir);
    assert.equal(result.created, false);
    assert.equal(result.configPath, join(roDir, "config.json"));
    assert.ok(
      typeof result.error === "string" && result.error.length > 0,
      "Expected a captured error message"
    );
    assert.equal(existsSync(join(roDir, "config.json")), false);

    // Read-only parent → mkdir failure is also captured, never thrown
    const nested = ensureConfigFile(join(roDir, "nested"));
    assert.equal(nested.created, false);
    assert.ok(typeof nested.error === "string" && nested.error.length > 0);
    assert.equal(existsSync(join(roDir, "nested")), false);
  } finally {
    chmodSync(roDir, 0o700);
    rmSync(roDir, { recursive: true, force: true });
  }
});

test("loadConfig honors defaultPreset and keeps strict validation", () => {
  const dir = makeDataRoot("ok-council-onekey-");
  try {
    // User-set defaultPreset is honored and recorded in overrides
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({ defaultPreset: "hosted" })
    );
    const cfg = loadConfig({ dataRoot: dir, env: {} });
    assert.equal(cfg.defaultPreset, "hosted");
    assert.deepEqual(cfg.overrides, ["defaultPreset"]);
    assert.equal(resolvePreset(cfg).name, "hosted");

    // Unknown preset value still throws the descriptive error listing presets
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({ defaultPreset: "bogus" })
    );
    assert.throws(
      () => loadConfig({ dataRoot: dir, env: {} }),
      /Unknown defaultPreset "bogus"\. Available presets: hosted, balanced, frontier/
    );

    // Non-string defaultPreset still throws
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({ defaultPreset: 42 })
    );
    assert.throws(
      () => loadConfig({ dataRoot: dir, env: {} }),
      /"defaultPreset" must be a non-empty string/
    );

    // Missing config → built-in defaults, no overrides, template bootstrapped silently
    const fresh = makeDataRoot("ok-council-bootstrap-");
    try {
      const { stderr, text } = captureStderr();
      const freshCfg = loadConfig({ dataRoot: fresh, env: {}, stderr });
      assert.equal(freshCfg.defaultPreset, "hosted");
      assert.deepEqual(freshCfg.overrides, []);
      assert.equal(
        readFileSync(join(fresh, "config.json"), "utf8"),
        CONFIG_TEMPLATE
      );
      assert.equal(text(), "");
    } finally {
      rmSync(fresh, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadConfig ignores removed keys with warning hints and uses built-in defaults", () => {
  const dir = makeDataRoot("ok-council-legacy-");
  try {
    // A 2.0.0-era config full of now-removed keys
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        presets: { balanced: { chairman: "rotate" } },
        timeoutMs: 123456,
        baseUrl: "https://example.invalid",
      })
    );
    const { stderr, text } = captureStderr();
    const cfg = loadConfig({ dataRoot: dir, env: {}, stderr });
    assert.equal(cfg.timeoutMs, DEFAULT_TIMEOUT_MS);
    assert.equal(cfg.baseUrl, DEFAULT_BASE_URL);
    assert.deepEqual(cfg.overrides, []);
    assert.deepEqual(cfg.presets, BUILTIN_PRESETS);

    const errText = text();
    assert.ok(
      errText.includes(
        '[ok-council] warning: config.json key "presets" is no longer supported; use --preset <name> per run, or open a PR to change preset contents (ignored)'
      ),
      `Expected presets hint in stderr, got: ${errText}`
    );
    assert.ok(
      errText.includes(
        '[ok-council] warning: config.json key "timeoutMs" is no longer supported; use --timeout-ms (ignored)'
      ),
      `Expected timeoutMs hint in stderr, got: ${errText}`
    );
    assert.ok(
      errText.includes(
        '[ok-council] warning: config.json key "baseUrl" is no longer supported; use the ENMAAS_BASE_URL environment variable (ignored)'
      ),
      `Expected baseUrl hint in stderr, got: ${errText}`
    );

    // ENMAAS_BASE_URL still wins over the (now ignored) config baseUrl
    const envCfg = loadConfig({
      dataRoot: dir,
      env: { ENMAAS_BASE_URL: "https://mock.enmaas.local" },
      stderr,
    });
    assert.equal(envCfg.baseUrl, "https://mock.enmaas.local");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadConfig warns on unknown keys and stays silent on $-metadata", () => {
  const dir = makeDataRoot("ok-council-unknown-");
  try {
    // Unknown key warns; mismatched $generatedBy stamp notes; neither throws
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({ bogus: 1, $generatedBy: "ok-council@1.9.0" })
    );
    const { stderr, text } = captureStderr();
    const cfg = loadConfig({ dataRoot: dir, env: {}, stderr });
    assert.equal(cfg.defaultPreset, "hosted");
    assert.deepEqual(cfg.overrides, []);

    const errText = text();
    assert.ok(
      errText.includes(
        '[ok-council] warning: unknown config.json key "bogus" (supported keys: defaultPreset) (ignored)'
      ),
      `Expected unknown-key warning in stderr, got: ${errText}`
    );
    assert.ok(
      errText.includes(
        "[ok-council] note: config.json was generated by ok-council@1.9.0; this is ok-council@2.5.0. Run `node scripts/council.mjs config reset` to regenerate."
      ),
      `Expected version-mismatch note in stderr, got: ${errText}`
    );
    assert.ok(
      !errText.includes('"$generatedBy"'),
      "$-prefixed keys must stay silent"
    );

    // A stamp matching the current version produces no note
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({ $generatedBy: "ok-council@2.5.0", $extra: "meta" })
    );
    const { stderr: stderr2, text: text2 } = captureStderr();
    const cfg2 = loadConfig({ dataRoot: dir, env: {}, stderr: stderr2 });
    assert.equal(text2(), "");
    assert.deepEqual(cfg2.overrides, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ENMAAS_BASE_URL override and BUILTIN_PRESETS immutability", () => {
  const dir = makeDataRoot("ok-council-cfg-extra-");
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
    assert.equal(BUILTIN_PRESETS.hosted.models.length, 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
