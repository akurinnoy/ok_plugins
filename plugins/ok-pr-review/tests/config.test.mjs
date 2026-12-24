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
  DEFAULT_BASE_URL,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_COMMENT_BUDGET,
  PLUGIN_VERSION,
  CONFIG_TEMPLATE,
  stripJsoncComments,
  ensureConfigFile,
  MODEL_CATALOG,
  BUILTIN_PRESETS,
  resolveDataRoot,
  resolveVoiceProfilePath,
  loadConfig,
  resolvePreset,
} from "../lib/config.mjs";

function makeDataRoot(prefix = "ok-pr-review-cfg-") {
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

test("constants and deep-frozen catalog/presets", () => {
  assert.equal(DEFAULT_BASE_URL, "https://api.enmaas.devshift.net");
  assert.equal(DEFAULT_TIMEOUT_MS, 600_000);
  assert.equal(DEFAULT_COMMENT_BUDGET, 12);

  assert.equal(Object.isFrozen(MODEL_CATALOG), true);
  assert.equal(Object.isFrozen(MODEL_CATALOG["claude-opus-5.5"]), true);
  assert.equal(Object.isFrozen(BUILTIN_PRESETS), true);
  assert.equal(Object.isFrozen(BUILTIN_PRESETS.mix), true);
  assert.equal(Object.isFrozen(BUILTIN_PRESETS.mix.reviewers), true);
  assert.equal(Object.isFrozen(BUILTIN_PRESETS.mix.reviewers[0]), true);
  assert.equal(Object.isFrozen(BUILTIN_PRESETS.mix.deepReview), true);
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

test("BUILTIN_PRESETS matches all 5 criticality-tiered stage mappings", () => {
  assert.deepEqual(Object.keys(BUILTIN_PRESETS), [
    "mix",
    "hosted",
    "anthropic",
    "openai",
    "google",
  ]);

  assert.equal(BUILTIN_PRESETS.mix.reviewers.length, 3);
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

  assert.deepEqual(summarize(BUILTIN_PRESETS.mix), {
    name: "mix",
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

  const dir = makeDataRoot("ok-pr-review-builtin-");
  try {
    const cfg = loadConfig({ dataRoot: dir, env: {}, homeDir: dir });
    assert.equal(cfg.defaultPreset, "hosted");
    assert.deepEqual(cfg.overrides, []);
    assert.equal(resolvePreset(cfg).name, "hosted");
    assert.equal(resolvePreset(cfg, "mix").name, "mix");
    assert.throws(() => resolvePreset(cfg, "nonexistent"), /Unknown preset/);

    // The removed "default" preset name fails loudly with a rename hint
    assert.throws(
      () => resolvePreset(cfg, "default"),
      /Unknown preset "default"\. The "default" preset was renamed to "mix" in 2\.4\.0\. Available presets: mix, hosted, anthropic, openai, google/
    );

    // Mutating resolved preset or config must not mutate BUILTIN_PRESETS
    const resolved = resolvePreset(cfg, "mix");
    resolved.reviewers.pop();
    resolved.deepReview.effort = "low";
    assert.equal(BUILTIN_PRESETS.mix.reviewers.length, 3);
    assert.equal(BUILTIN_PRESETS.mix.deepReview.effort, "medium");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveDataRoot: overrideDir > OK_PR_REVIEW_HOME > OK_PLUGINS_HOME > ~/.ok-plugins/ok-pr-review", () => {
  assert.equal(
    resolveDataRoot("/override/dir", { OK_PR_REVIEW_HOME: "/env/dir", OK_PLUGINS_HOME: "/shared" }, "/home/alice"),
    "/override/dir"
  );
  assert.equal(
    resolveDataRoot("", { OK_PR_REVIEW_HOME: "/env/dir", OK_PLUGINS_HOME: "/shared" }, "/home/alice"),
    "/env/dir"
  );
  assert.equal(
    resolveDataRoot("~/custom-review", { OK_PR_REVIEW_HOME: "/env/dir" }, "/home/alice"),
    join("/home/alice", "custom-review")
  );
  assert.equal(
    resolveDataRoot(undefined, { OK_PR_REVIEW_HOME: "/env/dir", OK_PLUGINS_HOME: "/shared" }, "/home/alice"),
    "/env/dir"
  );
  assert.equal(
    resolveDataRoot(undefined, { OK_PLUGINS_HOME: "/shared/root" }, "/home/alice"),
    join("/shared/root", "ok-pr-review")
  );
  assert.equal(
    resolveDataRoot(undefined, { OK_PLUGINS_HOME: "shared" }, "/home/alice"),
    join("shared", "ok-pr-review")
  );
  assert.equal(
    resolveDataRoot(undefined, { OK_PLUGINS_HOME: "~/shared" }, "/home/alice"),
    join("/home/alice", "shared", "ok-pr-review")
  );
  assert.equal(
    resolveDataRoot(undefined, { OK_PLUGINS_HOME: "~" }, "/home/alice"),
    join("/home/alice", "ok-pr-review")
  );
  assert.equal(
    resolveDataRoot(undefined, { OK_PLUGINS_HOME: "   " }, "/home/alice"),
    join("/home/alice", ".ok-plugins", "ok-pr-review")
  );
  assert.equal(
    resolveDataRoot(undefined, {}, "/home/alice"),
    join("/home/alice", ".ok-plugins", "ok-pr-review")
  );
});

test("PLUGIN_VERSION matches package.json", () => {
  const pkg = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8")
  );
  assert.equal(PLUGIN_VERSION, "2.4.0");
  assert.equal(pkg.version, "2.4.0");
  assert.equal(pkg.version, PLUGIN_VERSION);
});

test("README version literals stay in sync with PLUGIN_VERSION", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  assert.match(
    readme,
    new RegExp(`\\(\\\`v${PLUGIN_VERSION.replace(/\./g, "\\.")}\\\`\\)`),
    "README title version must match PLUGIN_VERSION"
  );
  const stamps = readme.match(/ok-pr-review@\d+\.\d+\.\d+/g) ?? [];
  assert.ok(stamps.length > 0, "expected ok-pr-review@<version> stamps in README");
  for (const stamp of stamps) {
    assert.equal(stamp, `ok-pr-review@${PLUGIN_VERSION}`);
  }
  const manifestComments = readme.match(/manifest \(v\d+\.\d+\.\d+\)/g) ?? [];
  assert.ok(manifestComments.length > 0, "expected manifest version comments in README");
  for (const comment of manifestComments) {
    assert.equal(comment, `manifest (v${PLUGIN_VERSION})`);
  }
});

test("CONFIG_TEMPLATE round-trips: as-shipped parses to the stamp only; uncommented line parses with defaultPreset", () => {
  // As shipped: the only active key is the version stamp; the commented
  // defaultPreset line (trailing comma inside the comment) must strip away.
  assert.deepEqual(JSON.parse(stripJsoncComments(CONFIG_TEMPLATE)), {
    $generatedBy: "ok-pr-review@2.4.0",
  });

  // Uncommenting the single template line must yield valid JSON, because the
  // trailing comma lives inside the comment and precedes the active stamp.
  const uncommented = CONFIG_TEMPLATE.replace(
    '// "defaultPreset": "mix",',
    '"defaultPreset": "mix",'
  );
  assert.notEqual(uncommented, CONFIG_TEMPLATE);
  assert.deepEqual(JSON.parse(stripJsoncComments(uncommented)), {
    defaultPreset: "mix",
    $generatedBy: "ok-pr-review@2.4.0",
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
  const dir = makeDataRoot("ok-pr-review-ensure-");
  try {
    const configPath = join(dir, "config.json");

    // Missing -> created with the template content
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

  // Read-only data root -> { created: false, error } without throwing
  const roDir = makeDataRoot("ok-pr-review-readonly-");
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

    // Read-only parent -> mkdir failure is also captured, never thrown
    const nested = ensureConfigFile(join(roDir, "nested"));
    assert.equal(nested.created, false);
    assert.ok(typeof nested.error === "string" && nested.error.length > 0);
    assert.equal(existsSync(join(roDir, "nested")), false);
  } finally {
    chmodSync(roDir, 0o700);
    rmSync(roDir, { recursive: true, force: true });
  }
});

test("resolveVoiceProfilePath follows priority chain (env > dataRoot > home) and skips missing/unreadable paths", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ok-pr-review-voice-"));
  try {
    const homeDir = join(tmp, "home");
    const dataRoot = join(tmp, "data");
    const envVoice = join(tmp, "env-voice.md");
    const dataVoice = join(dataRoot, "voice-profile.md");
    const claudeVoice = join(homeDir, ".claude", "voice", "profile.md");

    mkdirSync(join(homeDir, ".claude", "voice"), { recursive: true });
    mkdirSync(dataRoot, { recursive: true });

    // None exist -> null
    assert.equal(resolveVoiceProfilePath(dataRoot, {}, homeDir), null);

    // 3rd fallback: ~/.claude/voice/profile.md
    writeFileSync(claudeVoice, "# claude voice\n");
    assert.equal(resolveVoiceProfilePath(dataRoot, {}, homeDir), claudeVoice);

    // ~ in the env var expands against the resolved home
    assert.equal(
      resolveVoiceProfilePath(
        dataRoot,
        { OK_PR_REVIEW_VOICE_PROFILE: "~/.claude/voice/profile.md" },
        homeDir
      ),
      claudeVoice
    );

    // 2nd fallback overrides 3rd: <dataRoot>/voice-profile.md
    writeFileSync(dataVoice, "# data voice\n");
    assert.equal(resolveVoiceProfilePath(dataRoot, {}, homeDir), dataVoice);

    // 1st overrides all: env.OK_PR_REVIEW_VOICE_PROFILE
    writeFileSync(envVoice, "# env voice\n");
    assert.equal(
      resolveVoiceProfilePath(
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
        dataRoot,
        { OK_PR_REVIEW_VOICE_PROFILE: dirCandidate },
        homeDir
      ),
      dataVoice
    );

    // Unreadable file (when non-root) falls through
    if (process.getuid && process.getuid() !== 0) {
      chmodSync(envVoice, 0o000);
      try {
        assert.equal(
          resolveVoiceProfilePath(
            dataRoot,
            { OK_PR_REVIEW_VOICE_PROFILE: envVoice },
            homeDir
          ),
          dataVoice
        );
      } finally {
        chmodSync(envVoice, 0o600);
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("loadConfig honors defaultPreset and keeps strict validation", () => {
  const dir = makeDataRoot("ok-pr-review-onekey-");
  try {
    // User-set defaultPreset is honored and recorded in overrides
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({ defaultPreset: "hosted" })
    );
    const cfg = loadConfig({ dataRoot: dir, env: {}, homeDir: dir });
    assert.equal(cfg.defaultPreset, "hosted");
    assert.deepEqual(cfg.overrides, ["defaultPreset"]);
    assert.equal(resolvePreset(cfg).name, "hosted");

    // "mix" now names the preset directly
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({ defaultPreset: "mix" })
    );
    const mixCfg = loadConfig({ dataRoot: dir, env: {}, homeDir: dir });
    assert.equal(mixCfg.defaultPreset, "mix");
    assert.deepEqual(mixCfg.overrides, ["defaultPreset"]);
    assert.equal(resolvePreset(mixCfg).name, "mix");

    // The removed "default" preset value fails loudly with a rename hint
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({ defaultPreset: "default" })
    );
    assert.throws(
      () => loadConfig({ dataRoot: dir, env: {}, homeDir: dir }),
      /Unknown defaultPreset "default"\. The "default" preset was renamed to "mix" in 2\.4\.0\. Available presets: mix, hosted, anthropic, openai, google/
    );

    // Unknown preset value still throws the descriptive error listing presets
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({ defaultPreset: "bogus" })
    );
    assert.throws(
      () => loadConfig({ dataRoot: dir, env: {}, homeDir: dir }),
      /Unknown defaultPreset "bogus"\. Available presets: mix, hosted, anthropic, openai, google/
    );

    // Non-string defaultPreset still throws
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({ defaultPreset: 42 })
    );
    assert.throws(
      () => loadConfig({ dataRoot: dir, env: {}, homeDir: dir }),
      /"defaultPreset" must be a non-empty string/
    );

    // Missing config -> built-in defaults, no overrides, template bootstrapped silently
    const fresh = makeDataRoot("ok-pr-review-bootstrap-");
    try {
      const { stderr, text } = captureStderr();
      const freshCfg = loadConfig({
        dataRoot: fresh,
        env: {},
        homeDir: fresh,
        stderr,
      });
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
  const dir = makeDataRoot("ok-pr-review-legacy-");
  try {
    // A 2.0.0-era config full of now-removed keys
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        presets: { hosted: { synthesis: "glm-5.3" } },
        timeoutMs: 1,
        commentBudget: 3,
        baseUrl: "https://example.invalid",
        voiceProfilePath: "/tmp/x.md",
      })
    );
    const { stderr, text } = captureStderr();
    const cfg = loadConfig({ dataRoot: dir, env: {}, homeDir: dir, stderr });
    assert.equal(cfg.timeoutMs, DEFAULT_TIMEOUT_MS);
    assert.equal(cfg.commentBudget, DEFAULT_COMMENT_BUDGET);
    assert.equal(cfg.baseUrl, DEFAULT_BASE_URL);
    assert.deepEqual(cfg.overrides, []);
    assert.deepEqual(cfg.presets, BUILTIN_PRESETS);

    // The config-file voiceProfilePath candidate is gone: with no env var and
    // no <dataRoot>/voice-profile.md, resolution falls through to the
    // (missing) home candidate -> null.
    assert.equal(cfg.voiceProfilePath, null);

    const errText = text();
    assert.ok(
      errText.includes(
        '[ok-pr-review] warning: config.json key "presets" is no longer supported; use --preset <name> per run, or open a PR to change preset contents (ignored)'
      ),
      `Expected presets hint in stderr, got: ${errText}`
    );
    assert.ok(
      errText.includes(
        '[ok-pr-review] warning: config.json key "timeoutMs" is no longer supported; use --timeout-ms (ignored)'
      ),
      `Expected timeoutMs hint in stderr, got: ${errText}`
    );
    assert.ok(
      errText.includes(
        '[ok-pr-review] warning: config.json key "commentBudget" is no longer supported; use --budget (ignored)'
      ),
      `Expected commentBudget hint in stderr, got: ${errText}`
    );
    assert.ok(
      errText.includes(
        '[ok-pr-review] warning: config.json key "baseUrl" is no longer supported; use the ENMAAS_BASE_URL environment variable (ignored)'
      ),
      `Expected baseUrl hint in stderr, got: ${errText}`
    );
    assert.ok(
      errText.includes(
        '[ok-pr-review] warning: config.json key "voiceProfilePath" is no longer supported; use the OK_PR_REVIEW_VOICE_PROFILE environment variable (ignored)'
      ),
      `Expected voiceProfilePath hint in stderr, got: ${errText}`
    );

    // ENMAAS_BASE_URL still wins over the (now ignored) config baseUrl
    const envCfg = loadConfig({
      dataRoot: dir,
      env: { ENMAAS_BASE_URL: "https://mock.enmaas.local" },
      homeDir: dir,
      stderr,
    });
    assert.equal(envCfg.baseUrl, "https://mock.enmaas.local");

    // OK_PR_REVIEW_VOICE_PROFILE still resolves the voice profile
    const voicePath = join(dir, "custom-voice.md");
    writeFileSync(voicePath, "# voice\n");
    const voiceCfg = loadConfig({
      dataRoot: dir,
      env: { OK_PR_REVIEW_VOICE_PROFILE: voicePath },
      homeDir: dir,
      stderr,
    });
    assert.equal(voiceCfg.voiceProfilePath, voicePath);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadConfig warns on unknown keys and stays silent on $-metadata", () => {
  const dir = makeDataRoot("ok-pr-review-unknown-");
  try {
    // Unknown key warns; mismatched $generatedBy stamp notes; neither throws
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({ bogus: 1, $generatedBy: "ok-pr-review@2.0.0" })
    );
    const { stderr, text } = captureStderr();
    const cfg = loadConfig({ dataRoot: dir, env: {}, homeDir: dir, stderr });
    assert.equal(cfg.defaultPreset, "hosted");
    assert.deepEqual(cfg.overrides, []);

    const errText = text();
    assert.ok(
      errText.includes(
        '[ok-pr-review] warning: unknown config.json key "bogus" (supported keys: defaultPreset) (ignored)'
      ),
      `Expected unknown-key warning in stderr, got: ${errText}`
    );
    assert.ok(
      errText.includes(
        "[ok-pr-review] note: config.json was generated by ok-pr-review@2.0.0; this is ok-pr-review@2.4.0. Run `node scripts/pr-review.mjs config reset` to regenerate."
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
      JSON.stringify({ $generatedBy: "ok-pr-review@2.4.0", $extra: "meta" })
    );
    const { stderr: stderr2, text: text2 } = captureStderr();
    const cfg2 = loadConfig({ dataRoot: dir, env: {}, homeDir: dir, stderr: stderr2 });
    assert.equal(text2(), "");
    assert.deepEqual(cfg2.overrides, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadConfig throws descriptive errors on malformed JSON, non-object JSON, or invalid defaultPreset", () => {
  const dir = makeDataRoot("ok-pr-review-cfg-err-");
  const cfgPath = join(dir, "config.json");
  try {
    // 1. Invalid JSON
    writeFileSync(cfgPath, "{ broken json");
    assert.throws(
      () => loadConfig({ dataRoot: dir, env: {}, homeDir: dir }),
      /Invalid JSON/i
    );

    // 2. Non-object JSON
    writeFileSync(cfgPath, JSON.stringify(["not", "an", "object"]));
    assert.throws(
      () => loadConfig({ dataRoot: dir, env: {}, homeDir: dir }),
      /must be a JSON object/
    );

    // 3. defaultPreset with wrong type
    writeFileSync(cfgPath, JSON.stringify({ defaultPreset: 42 }));
    assert.throws(
      () => loadConfig({ dataRoot: dir, env: {}, homeDir: dir }),
      /"defaultPreset" must be a non-empty string/
    );

    // 4. Unknown defaultPreset value
    writeFileSync(cfgPath, JSON.stringify({ defaultPreset: "nope" }));
    assert.throws(
      () => loadConfig({ dataRoot: dir, env: {}, homeDir: dir }),
      /Unknown defaultPreset "nope"\. Available presets: mix, hosted, anthropic, openai, google/
    );

    // 5. JSONC comments in an otherwise valid config parse fine
    writeFileSync(
      cfgPath,
      [
        "{",
        "  // pick the default preset",
        '  "defaultPreset": "google",',
        '  "$generatedBy": "ok-pr-review@2.4.0"',
        "}",
      ].join("\n")
    );
    const cfg = loadConfig({ dataRoot: dir, env: {}, homeDir: dir });
    assert.equal(cfg.defaultPreset, "google");
    assert.deepEqual(cfg.overrides, ["defaultPreset"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ENMAAS_BASE_URL override and BUILTIN_PRESETS immutability", () => {
  const dir = makeDataRoot("ok-pr-review-cfg-extra-");
  try {
    const envCfg = loadConfig({
      dataRoot: dir,
      env: { ENMAAS_BASE_URL: "https://mock.enmaas.local" },
      homeDir: dir,
    });
    assert.equal(envCfg.baseUrl, "https://mock.enmaas.local");

    // Mutating returned config or resolved preset must not mutate BUILTIN_PRESETS
    envCfg.presets.mix.reviewers.pop();
    envCfg.presets.mix.deepReview.effort = "low";
    const resolved = resolvePreset(envCfg, "hosted");
    resolved.reviewers.pop();

    assert.equal(BUILTIN_PRESETS.mix.reviewers.length, 3);
    assert.equal(BUILTIN_PRESETS.mix.deepReview.effort, "medium");
    assert.equal(BUILTIN_PRESETS.hosted.reviewers.length, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
