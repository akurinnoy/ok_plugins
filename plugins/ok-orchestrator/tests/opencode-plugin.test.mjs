import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import plugin, { parseSkillMarkdown } from "../index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, "..");
const REPO_ROOT = resolve(PLUGIN_ROOT, "../..");

function walkFiles(dir) {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

test("index.js exports OpenCode v2 plugin { id: 'ok-orchestrator', setup } and registers ok-* skills", async () => {
  assert.ok(plugin && typeof plugin === "object");
  assert.equal(plugin.id, "ok-orchestrator");
  assert.equal(typeof plugin.setup, "function");

  const registered = [];
  let transformCalls = 0;

  const mockCtx = {
    skill: {
      async transform(fn) {
        transformCalls += 1;
        fn({
          add(skill) {
            registered.push(skill);
          },
        });
      },
    },
  };

  await plugin.setup(mockCtx);

  assert.equal(transformCalls, 1);
  assert.ok(
    registered.length >= 1,
    "expected at least one registered skill"
  );
  for (const skill of registered) {
    assert.equal(typeof skill.id, "string");
    assert.equal(typeof skill.content, "string");
    assert.ok(skill.content.length > 0, `skill "${skill.id}" has content`);
  }
  assert.ok(
    registered.some((s) => s.id === "ok-orchestrator"),
    "the ok-orchestrator skill is registered"
  );
});

test("setup is a no-op without a skill transform context", async () => {
  await plugin.setup(undefined);
  await plugin.setup({});
  await plugin.setup({ skill: {} });
});

test("skills directory contains exactly one skill with valid SKILL.md frontmatter", () => {
  const skillsDir = join(PLUGIN_ROOT, "skills");
  assert.ok(existsSync(skillsDir), "skills/ exists");

  const skillDirs = readdirSync(skillsDir).filter((entry) =>
    statSync(join(skillsDir, entry)).isDirectory()
  );
  assert.deepEqual(skillDirs, ["ok-orchestrator"]);

  const skillPath = join(skillsDir, "ok-orchestrator", "SKILL.md");
  assert.ok(existsSync(skillPath), "SKILL.md exists");

  const { frontmatter, content } = parseSkillMarkdown(
    readFileSync(skillPath, "utf8")
  );

  assert.equal(frontmatter.name, "ok-orchestrator");
  assert.ok(
    typeof frontmatter.description === "string" &&
      frontmatter.description.length > 50,
    "description is present and non-trivial"
  );
  assert.match(
    frontmatter.description,
    /orchestrat/i,
    "description mentions orchestration"
  );
  assert.ok(
    typeof frontmatter["argument-hint"] === "string" &&
      frontmatter["argument-hint"].length > 0,
    "argument-hint is present"
  );
  assert.ok(content.includes("# `ok-orchestrator`"), "content has the main heading");
  assert.ok(content.includes("Harness mechanics"), "content covers harness mechanics");
});

test("manifests declare matching name and version across harnesses", () => {
  const claudeManifest = JSON.parse(
    readFileSync(join(PLUGIN_ROOT, ".claude-plugin", "plugin.json"), "utf8")
  );
  const codexManifest = JSON.parse(
    readFileSync(join(PLUGIN_ROOT, ".codex-plugin", "plugin.json"), "utf8")
  );

  assert.equal(claudeManifest.name, "ok-orchestrator");
  assert.equal(codexManifest.name, "ok-orchestrator");
  assert.equal(claudeManifest.version, codexManifest.version);
  assert.equal(codexManifest.skills, "./skills/");
  assert.equal(plugin.id, claudeManifest.name);
});

test("no stray files outside the expected plugin layout", () => {
  const pluginFiles = walkFiles(PLUGIN_ROOT).map((f) =>
    f.slice(PLUGIN_ROOT.length + 1)
  );
  const allowed = new Set([
    ".claude-plugin/plugin.json",
    ".codex-plugin/plugin.json",
    "index.js",
    "package.json",
    "README.md",
    "skills/ok-orchestrator/SKILL.md",
    "tests/opencode-plugin.test.mjs",
  ]);

  const unexpected = pluginFiles.filter((f) => !allowed.has(f));
  assert.deepEqual(
    unexpected,
    [],
    `unexpected files in plugin: ${unexpected.join(", ")}`
  );
});

test("marketplace.json registers the plugin", () => {
  const marketplace = JSON.parse(
    readFileSync(join(REPO_ROOT, ".claude-plugin", "marketplace.json"), "utf8")
  );

  const entry = marketplace.plugins.find(
    (p) => p.name === "ok-orchestrator"
  );
  assert.ok(entry, "ok-orchestrator is registered in the marketplace");
  assert.equal(entry.source, "./plugins/ok-orchestrator");
  assert.ok(
    entry.description && entry.description.length > 50,
    "marketplace entry has a non-trivial description"
  );
});
