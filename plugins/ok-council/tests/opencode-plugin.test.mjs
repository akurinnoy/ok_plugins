import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import plugin, { parseSkillMarkdown } from "../index.js";
import { CONFIG_TEMPLATE } from "../lib/config.mjs";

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

test("index.js exports OpenCode v2 plugin { id: 'ok-council', setup } and registers ok-* skills", async (t) => {
  assert.ok(plugin && typeof plugin === "object");
  assert.equal(plugin.id, "ok-council");
  assert.equal(typeof plugin.setup, "function");

  // Point OK_COUNCIL_HOME at a temp dir so setup()'s config bootstrap
  // never writes into the real ~/.ok-plugins/ok-council/.
  const tmpHome = mkdtempSync(join(tmpdir(), "ok-council-home-"));
  const previousHome = process.env.OK_COUNCIL_HOME;
  process.env.OK_COUNCIL_HOME = tmpHome;
  t.after(() => {
    if (previousHome === undefined) {
      delete process.env.OK_COUNCIL_HOME;
    } else {
      process.env.OK_COUNCIL_HOME = previousHome;
    }
    rmSync(tmpHome, { recursive: true, force: true });
  });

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
  assert.deepEqual(
    registered.map((s) => s.id),
    ["ok-council", "ok-council-stats"]
  );

  for (const skill of registered) {
    assert.equal(skill.name, skill.id);
    assert.equal(typeof skill.description, "string");
    assert.ok(skill.description.length > 20, `Expected non-empty description for ${skill.id}`);
    assert.ok(
      !skill.description.startsWith('"') && !skill.description.endsWith('"'),
      `Expected outer quotes stripped from description for ${skill.id}`
    );
    assert.ok(existsSync(skill.path), `Expected skill path to exist: ${skill.path}`);
    assert.ok(
      skill.path.endsWith(join("skills", skill.id, "SKILL.md")),
      `Unexpected skill path: ${skill.path}`
    );
    assert.equal(typeof skill.content, "string");
    assert.ok(skill.content.trim().length > 50);
    assert.ok(
      !skill.content.trimStart().startsWith("---"),
      `Expected YAML frontmatter to be stripped from content for ${skill.id}`
    );
  }

  const councilSkill = registered.find((s) => s.id === "ok-council");
  assert.match(councilSkill.content, /scripts\/council\.mjs/);
  assert.match(councilSkill.content, /--query-file/);
  assert.match(councilSkill.content, /timeout 1200/);
  assert.match(councilSkill.content, /balanced/);
  assert.match(councilSkill.content, /hosted/);
  assert.match(councilSkill.content, /frontier/);
  assert.doesNotMatch(
    councilSkill.content,
    /custom preset/,
    "council skill must not advertise user-defined presets removed in v2.1.0"
  );

  const bashBlocks = [...councilSkill.content.matchAll(/```bash\r?\n([\s\S]*?)```/g)].map(
    (m) => m[1]
  );
  const tmpQueryBlocks = bashBlocks.filter((block) => block.includes("$TMP_QUERY"));
  assert.equal(
    tmpQueryBlocks.length,
    1,
    "Expected $TMP_QUERY to appear in a single self-contained bash block"
  );
  assert.match(tmpQueryBlocks[0], /TMP_QUERY="\$\(mktemp\b/);
  assert.match(tmpQueryBlocks[0], /trap\s+'rm -f "\$TMP_QUERY"'\s+EXIT/);
  assert.match(tmpQueryBlocks[0], /--query-file\s+"\$TMP_QUERY"/);

  const statsSkill = registered.find((s) => s.id === "ok-council-stats");
  assert.match(statsSkill.content, /scripts\/council\.mjs/);
  assert.match(statsSkill.content, /stats/);
  assert.match(statsSkill.content, /benchmark-chairman/);
  assert.match(
    statsSkill.content,
    /--chairman/,
    "stats skill must point at the per-run --chairman flag"
  );
  assert.doesNotMatch(
    statsSkill.content,
    /"presets"/,
    'stats skill must not instruct writing the removed "presets" config key'
  );
});

test("plugin.setup fails gracefully when ctx lacks skill.transform or draft.add / transform throws", async (t) => {
  // Point OK_COUNCIL_HOME at a temp dir so setup()'s config bootstrap
  // never writes into the real ~/.ok-plugins/ok-council/.
  const tmpHome = mkdtempSync(join(tmpdir(), "ok-council-home-"));
  const previousHome = process.env.OK_COUNCIL_HOME;
  process.env.OK_COUNCIL_HOME = tmpHome;
  t.after(() => {
    if (previousHome === undefined) {
      delete process.env.OK_COUNCIL_HOME;
    } else {
      process.env.OK_COUNCIL_HOME = previousHome;
    }
    rmSync(tmpHome, { recursive: true, force: true });
  });

  await assert.doesNotReject(async () => plugin.setup());
  await assert.doesNotReject(async () => plugin.setup(null));
  await assert.doesNotReject(async () => plugin.setup({}));
  await assert.doesNotReject(async () => plugin.setup({ skill: {} }));
  await assert.doesNotReject(async () =>
    plugin.setup({ skill: { transform: "not-a-function" } })
  );

  const origError = console.error;
  const loggedErrors = [];
  console.error = (...args) => {
    loggedErrors.push(args.join(" "));
  };

  try {
    const survivors = [];
    await assert.doesNotReject(async () =>
      plugin.setup({
        skill: {
          async transform(fn) {
            let calls = 0;
            fn({
              add(skill) {
                calls += 1;
                if (calls === 1) {
                  throw new Error("duplicate skill id");
                }
                survivors.push(skill.id);
              },
            });
          },
        },
      })
    );
    assert.deepEqual(survivors, ["ok-council-stats"]);
    assert.equal(loggedErrors.length, 1);

    await assert.doesNotReject(async () =>
      plugin.setup({
        skill: {
          async transform() {
            throw new Error("transform failed");
          },
        },
      })
    );
    assert.equal(loggedErrors.length, 2);
  } finally {
    console.error = origError;
  }
});

test("setup() bootstraps a stamped config template under OK_COUNCIL_HOME and never overwrites a hand-edited config", async () => {
  const tmpHome = mkdtempSync(join(tmpdir(), "ok-council-setup-bootstrap-"));
  const previousHome = process.env.OK_COUNCIL_HOME;
  process.env.OK_COUNCIL_HOME = tmpHome;

  const mockCtx = {
    skill: {
      async transform(fn) {
        fn({
          add() {},
        });
      },
    },
  };

  try {
    await plugin.setup(mockCtx);

    const configPath = join(tmpHome, "config.json");
    assert.equal(
      existsSync(configPath),
      true,
      "Expected setup() to bootstrap config.json under OK_COUNCIL_HOME"
    );
    const bootstrapped = readFileSync(configPath, "utf8");
    assert.ok(
      bootstrapped.includes("$generatedBy"),
      "Expected the bootstrapped config to carry the $generatedBy stamp"
    );
    assert.equal(bootstrapped, CONFIG_TEMPLATE);

    // A hand-edited config must survive a second setup() call byte-identically.
    const handEdited = '{ "defaultPreset": "frontier" }\n';
    writeFileSync(configPath, handEdited, "utf8");
    await plugin.setup(mockCtx);
    assert.equal(readFileSync(configPath, "utf8"), handEdited);
  } finally {
    if (previousHome === undefined) {
      delete process.env.OK_COUNCIL_HOME;
    } else {
      process.env.OK_COUNCIL_HOME = previousHome;
    }
    rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("parseSkillMarkdown handles quoted single-line, block scalar, continuation lines, and no-frontmatter", () => {
  const singleQuoted = parseSkillMarkdown(
    [
      "---",
      "name: ok-example",
      'description: "Run council: \\"fast\\" & reliable"',
      "---",
      "",
      "# Heading",
      "Body text.",
    ].join("\n")
  );
  assert.equal(singleQuoted.frontmatter.name, "ok-example");
  assert.equal(singleQuoted.frontmatter.description, 'Run council: "fast" & reliable');
  assert.equal(singleQuoted.content, "# Heading\nBody text.");

  const blockFolded = parseSkillMarkdown(
    [
      "---",
      "name: ok-folded",
      "description: >",
      "  First line of description",
      "  second line folded.",
      "---",
      "Body only.",
    ].join("\r\n")
  );
  assert.equal(blockFolded.frontmatter.name, "ok-folded");
  assert.equal(
    blockFolded.frontmatter.description,
    "First line of description second line folded."
  );
  assert.equal(blockFolded.content, "Body only.");

  const continuation = parseSkillMarkdown(
    [
      "---",
      "name: ok-cont",
      "description: First line",
      "  continued on next line",
      "---",
      "Content.",
    ].join("\n")
  );
  assert.equal(
    continuation.frontmatter.description,
    "First line continued on next line"
  );

  const plain = parseSkillMarkdown("# Plain Markdown\nNo frontmatter here.");
  assert.deepEqual(plain.frontmatter, {});
  assert.equal(plain.content, "# Plain Markdown\nNo frontmatter here.");
});

test("manifests, ok-* skill directories, single-line descriptions, and zero legacy data paths", () => {
  const pkg = JSON.parse(readFileSync(join(PLUGIN_ROOT, "package.json"), "utf8"));
  const claudeManifest = JSON.parse(
    readFileSync(join(PLUGIN_ROOT, ".claude-plugin", "plugin.json"), "utf8")
  );
  const codexManifest = JSON.parse(
    readFileSync(join(PLUGIN_ROOT, ".codex-plugin", "plugin.json"), "utf8")
  );
  const marketplace = JSON.parse(
    readFileSync(join(REPO_ROOT, ".claude-plugin", "marketplace.json"), "utf8")
  );

  assert.equal(pkg.name, "ok-council");
  assert.equal(pkg.version, "2.3.1");
  assert.equal(pkg.type, "module");
  assert.equal(pkg.main, "index.js");
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);

  assert.equal(claudeManifest.name, "ok-council");
  assert.equal(claudeManifest.version, "2.3.1");
  assert.ok(
    typeof claudeManifest.description === "string" &&
      claudeManifest.description.length > 10
  );

  assert.equal(codexManifest.name, "ok-council");
  assert.equal(codexManifest.version, "2.3.1");
  assert.equal(codexManifest.skills, "./skills/");
  assert.deepEqual(codexManifest.hooks, {});

  const marketEntry = marketplace.plugins.find((p) => p.name === "ok-council");
  assert.ok(marketEntry, "Expected ok-council in .claude-plugin/marketplace.json");
  assert.equal(marketEntry.source, "./plugins/ok-council");
  assert.doesNotMatch(marketEntry.description, /Cursor|Gemini 3/i);

  const skillsRoot = join(PLUGIN_ROOT, "skills");
  const skillEntries = readdirSync(skillsRoot).filter((name) =>
    statSync(join(skillsRoot, name)).isDirectory()
  );
  assert.deepEqual(skillEntries.sort(), ["ok-council", "ok-council-stats"]);

  for (const dirName of skillEntries) {
    assert.ok(dirName.startsWith("ok-"), `Skill directory "${dirName}" must start with ok-`);
    const rawMd = readFileSync(join(skillsRoot, dirName, "SKILL.md"), "utf8");
    assert.match(
      rawMd,
      new RegExp(`^name:\\s*${dirName}\\s*$`, "m"),
      `Expected name: ${dirName} in ${dirName}/SKILL.md`
    );
    assert.match(
      rawMd,
      /^description:\s*(?:"[^"\r\n]+"|'[^'\r\n]+')\s*$/m,
      `Expected single-line quoted description in ${dirName}/SKILL.md`
    );
  }

  const forbiddenLegacyPath = new RegExp(["(?:~|\\$HOME)", "\\.claude(?:/|$)"].join("/"));
  for (const filePath of walkFiles(PLUGIN_ROOT)) {
    const text = readFileSync(filePath, "utf8");
    assert.doesNotMatch(
      text,
      forbiddenLegacyPath,
      `File ${filePath} must not reference legacy home .claude directory`
    );
  }
});
