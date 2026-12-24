import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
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

import plugin, { loadSkills, parseSkillMarkdown } from "../index.js";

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

test("parseSkillMarkdown handles single-pass escapes, block scalars, continuations, BOM/CRLF, and plain markdown", () => {
  const escaped = parseSkillMarkdown(
    [
      "---",
      "name: ok-prerelease-verification",
      'description: "Path \\\\n stays literal, quote \\"ok\\", tab \\t, newline \\n works"',
      "---",
      "",
      "# Body",
    ].join("\n")
  );
  assert.equal(escaped.frontmatter.name, "ok-prerelease-verification");
  assert.equal(
    escaped.frontmatter.description,
    'Path \\n stays literal, quote "ok", tab \t, newline \n works'
  );
  assert.equal(escaped.content, "# Body");

  const folded = parseSkillMarkdown(
    "\uFEFF---\r\nname: 'ok-single''quote'\r\ndescription: >\r\n  First\r\n  second\r\nliteral: |\r\n  line 1\r\n  line 2\r\n---\r\nContent"
  );
  assert.equal(folded.frontmatter.name, "ok-single'quote");
  assert.equal(folded.frontmatter.description, "First second");
  assert.equal(folded.frontmatter.literal, "line 1\nline 2");
  assert.equal(folded.content, "Content");

  const continuation = parseSkillMarkdown(
    [
      "---",
      "# comment line",
      "name: ok-cont",
      "description: First part",
      "  second part",
      "---",
      "Body text",
    ].join("\n")
  );
  assert.equal(continuation.frontmatter.name, "ok-cont");
  assert.equal(continuation.frontmatter.description, "First part second part");
  assert.equal(continuation.content, "Body text");

  const plain = parseSkillMarkdown("# No Frontmatter\nText");
  assert.deepEqual(plain.frontmatter, {});
  assert.equal(plain.content, "# No Frontmatter\nText");
});

test("loadSkills skips unreadable SKILL.md entries and plugin.setup handles malformed or throwing ctx", async () => {
  assert.equal(plugin.id, "ok-prerelease-verification");
  assert.equal(typeof plugin.setup, "function");

  await assert.doesNotReject(() => plugin.setup());
  await assert.doesNotReject(() => plugin.setup(null));
  await assert.doesNotReject(() => plugin.setup({}));
  await assert.doesNotReject(() => plugin.setup({ skill: {} }));
  await assert.doesNotReject(() => plugin.setup({ skill: { transform: 42 } }));

  const tmpSkills = mkdtempSync(join(tmpdir(), "ok-prerelease-skills-"));
  // Point OK_PRERELEASE_VERIFICATION_HOME at a temp dir so setup()'s config
  // bootstrap never writes into the real ~/.ok-plugins/ok-prerelease-verification/.
  const tmpHome = mkdtempSync(join(tmpdir(), "ok-prerelease-home-"));
  const previousHome = process.env.OK_PRERELEASE_VERIFICATION_HOME;
  process.env.OK_PRERELEASE_VERIFICATION_HOME = tmpHome;
  const origError = console.error;
  const errors = [];
  console.error = (...args) => errors.push(args.join(" "));
  try {
    assert.deepEqual(loadSkills(join(tmpSkills, "missing-dir")), []);

    // Directory named SKILL.md triggers EISDIR on readFileSync
    mkdirSync(join(tmpSkills, "ok-broken", "SKILL.md"), { recursive: true });
    mkdirSync(join(tmpSkills, "ok-empty"), { recursive: true });
    mkdirSync(join(tmpSkills, "ok-valid"), { recursive: true });
    writeFileSync(
      join(tmpSkills, "ok-valid", "SKILL.md"),
      '---\nname: ok-valid\ndescription: "Valid skill"\n---\n# Valid\n'
    );

    const loaded = loadSkills(tmpSkills);
    assert.deepEqual(loaded.map((s) => s.id), ["ok-valid"]);
    assert.equal(loaded[0].name, "ok-valid");
    assert.equal(loaded[0].description, "Valid skill");
    assert.equal(loaded[0].content, "# Valid\n");
    assert.equal(errors.length, 1);
    assert.match(errors[0], /ok-broken/);

    await assert.doesNotReject(() =>
      plugin.setup({
        skill: {
          async transform() {
            throw new Error("transform failed");
          },
        },
      })
    );
  } finally {
    console.error = origError;
    if (previousHome === undefined) {
      delete process.env.OK_PRERELEASE_VERIFICATION_HOME;
    } else {
      process.env.OK_PRERELEASE_VERIFICATION_HOME = previousHome;
    }
    rmSync(tmpSkills, { recursive: true, force: true });
    rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("plugin.setup registers both skills with metadata and bootstraps config", async (t) => {
  const registered = [];
  let transformCalls = 0;

  const tmpHome = mkdtempSync(join(tmpdir(), "ok-prerelease-home-"));
  const previousHome = process.env.OK_PRERELEASE_VERIFICATION_HOME;
  process.env.OK_PRERELEASE_VERIFICATION_HOME = tmpHome;
  t.after(() => {
    if (previousHome === undefined) {
      delete process.env.OK_PRERELEASE_VERIFICATION_HOME;
    } else {
      process.env.OK_PRERELEASE_VERIFICATION_HOME = previousHome;
    }
    rmSync(tmpHome, { recursive: true, force: true });
  });

  await plugin.setup({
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
  });

  assert.equal(transformCalls, 1);
  assert.deepEqual(
    registered.map((s) => s.id),
    ["ok-pr-readiness", "ok-prerelease-verification"]
  );

  for (const skill of registered) {
    assert.ok(skill.name.length > 0, `skill ${skill.id} needs a name`);
    assert.equal(typeof skill.description, "string");
    assert.ok(skill.description.length > 20);
    assert.ok(
      !skill.description.startsWith('"') && !skill.description.endsWith('"'),
      "Expected outer quotes stripped from description"
    );
    assert.ok(existsSync(skill.path));
    assert.ok(skill.path.endsWith(join("skills", skill.id, "SKILL.md")));
    assert.ok(!skill.content.trimStart().startsWith("---"));
  }

  assert.ok(
    existsSync(join(tmpHome, "config.json")),
    "setup() should bootstrap config.json under OK_PRERELEASE_VERIFICATION_HOME"
  );
  assert.match(
    readFileSync(join(tmpHome, "config.json"), "utf8"),
    /"\$generatedBy": "ok-prerelease-verification@1\.0\.0"/
  );

  // draft.add throwing on a real registered skill logs and resolves cleanly
  const origError = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args.join(" "));
  try {
    await assert.doesNotReject(() =>
      plugin.setup({
        skill: {
          async transform(fn) {
            fn({
              add() {
                throw new Error("duplicate skill");
              },
            });
          },
        },
      })
    );
    assert.equal(logged.length, 2);
    for (const line of logged) {
      assert.match(line, /ok-prerelease-verification/);
    }
  } finally {
    console.error = origError;
  }
});

test("manifests, marketplace registration, and zero legacy paths", () => {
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
  const rootReadme = readFileSync(join(REPO_ROOT, "README.md"), "utf8");

  assert.equal(pkg.name, "ok-prerelease-verification");
  assert.equal(pkg.version, "1.0.0");
  assert.equal(pkg.type, "module");
  assert.equal(pkg.main, "index.js");
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);

  assert.equal(claudeManifest.name, "ok-prerelease-verification");
  assert.equal(claudeManifest.version, "1.0.0");
  assert.ok(
    typeof claudeManifest.description === "string" &&
      claudeManifest.description.length > 10
  );

  assert.equal(codexManifest.name, "ok-prerelease-verification");
  assert.equal(codexManifest.version, "1.0.0");
  assert.equal(codexManifest.skills, "./skills/");
  assert.deepEqual(codexManifest.hooks, {});

  const marketEntry = marketplace.plugins.find(
    (p) => p.name === "ok-prerelease-verification"
  );
  assert.ok(
    marketEntry,
    "Expected ok-prerelease-verification in .claude-plugin/marketplace.json"
  );
  assert.equal(marketEntry.source, "./plugins/ok-prerelease-verification");
  assert.equal(
    marketEntry.homepage,
    "https://github.com/akurinnoy/ok_plugins/tree/main/plugins/ok-prerelease-verification"
  );

  const skillsRoot = join(PLUGIN_ROOT, "skills");
  const skillDirs = readdirSync(skillsRoot)
    .filter((name) => statSync(join(skillsRoot, name)).isDirectory())
    .sort((a, b) => a.localeCompare(b));
  assert.deepEqual(skillDirs, ["ok-pr-readiness", "ok-prerelease-verification"]);

  for (const dirName of skillDirs) {
    assert.ok(dirName.startsWith("ok-"));
    const rawMd = readFileSync(join(skillsRoot, dirName, "SKILL.md"), "utf8");
    assert.match(rawMd, new RegExp(`^name:\\s*${dirName}\\s*$`, "m"));
    assert.match(rawMd, /^description:\s*\S/m);
  }

  const forbiddenLegacyPath = /(?:~|\$HOME)\/\.claude(?:\b|\/|$)/;
  for (const filePath of walkFiles(PLUGIN_ROOT)) {
    const text = readFileSync(filePath, "utf8");
    assert.doesNotMatch(
      text,
      forbiddenLegacyPath,
      `File ${filePath} must not reference legacy home .claude directory`
    );
  }

  assert.match(rootReadme, /ok-prerelease-verification@ok-plugins/);
  assert.match(rootReadme, /path:plugins\/ok-prerelease-verification/);
});
