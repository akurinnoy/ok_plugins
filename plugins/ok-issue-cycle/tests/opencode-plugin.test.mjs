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
      "name: ok-issue-cycle",
      'description: "Path \\\\n stays literal, quote \\"ok\\", tab \\t, newline \\n works"',
      "---",
      "",
      "# Body",
    ].join("\n")
  );
  assert.equal(escaped.frontmatter.name, "ok-issue-cycle");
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
      "allowed-tools:",
      "  - Read",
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
  assert.equal(plugin.id, "ok-issue-cycle");
  assert.equal(typeof plugin.setup, "function");

  await assert.doesNotReject(() => plugin.setup());
  await assert.doesNotReject(() => plugin.setup(null));
  await assert.doesNotReject(() => plugin.setup({}));
  await assert.doesNotReject(() => plugin.setup({ skill: {} }));
  await assert.doesNotReject(() => plugin.setup({ skill: { transform: 42 } }));

  const tmpSkills = mkdtempSync(join(tmpdir(), "ok-issue-cycle-skills-"));
  // Point OK_ISSUE_CYCLE_HOME at a temp dir so setup()'s config bootstrap
  // never writes into the real ~/.ok-plugins/ok-issue-cycle/.
  const tmpHome = mkdtempSync(join(tmpdir(), "ok-issue-cycle-home-"));
  const previousHome = process.env.OK_ISSUE_CYCLE_HOME;
  process.env.OK_ISSUE_CYCLE_HOME = tmpHome;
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
      delete process.env.OK_ISSUE_CYCLE_HOME;
    } else {
      process.env.OK_ISSUE_CYCLE_HOME = previousHome;
    }
    rmSync(tmpSkills, { recursive: true, force: true });
    rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("plugin.setup registers ok-issue-cycle with valid metadata, workflow invariants, and draft.add error isolation", async (t) => {
  const registered = [];
  let transformCalls = 0;

  // Point OK_ISSUE_CYCLE_HOME at a temp dir so setup()'s config bootstrap
  // never writes into the real ~/.ok-plugins/ok-issue-cycle/.
  const tmpHome = mkdtempSync(join(tmpdir(), "ok-issue-cycle-home-"));
  const previousHome = process.env.OK_ISSUE_CYCLE_HOME;
  process.env.OK_ISSUE_CYCLE_HOME = tmpHome;
  t.after(() => {
    if (previousHome === undefined) {
      delete process.env.OK_ISSUE_CYCLE_HOME;
    } else {
      process.env.OK_ISSUE_CYCLE_HOME = previousHome;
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
    ["ok-issue-cycle"]
  );

  const [skill] = registered;
  assert.equal(skill.name, "ok-issue-cycle");
  assert.equal(typeof skill.description, "string");
  assert.ok(skill.description.length > 20);
  assert.ok(
    !skill.description.startsWith('"') && !skill.description.endsWith('"'),
    "Expected outer quotes stripped from description"
  );
  assert.ok(existsSync(skill.path));
  assert.ok(skill.path.endsWith(join("skills", "ok-issue-cycle", "SKILL.md")));
  assert.ok(!skill.content.trimStart().startsWith("---"));

  // Spec & Global Constraints invariants on registered skill payload
  for (const requiredToken of [
    "simple",
    "medium",
    "architectural",
    "ok-council",
    "brainstorming",
    "--preset <name>",
    "--council-preset <hosted|balanced|frontier>",
    "--council",
    "--no-council",
    "--brainstorm",
    "--skip-design",
    "--chairman",
    "--no-review",
    "runs/issue-",
    "issue-cycle.mjs presets",
    "issue-cycle.mjs spec",
    "issue-cycle.mjs plan",
    "issue-cycle.mjs review",
    "issue-cycle.mjs test-review",
    "mkdir -p",
    "ergo/Ergo",
    "rits/Amazon-FMR/Ergo",
    "anthropic/claude-sonnet-5-5",
    "openai/gpt-6-luna",
    "google/gemini-4-neon",
    "gemini-4-neon",
    "attempt-and-catch",
    "model-not-found",
    "CLAUDE.md",
    "AGENTS.md",
    "proceed",
    "push",
    "create",
    "git commit -s",
  ]) {
    assert.ok(
      skill.content.includes(requiredToken),
      `Expected skill content to include "${requiredToken}"`
    );
  }
  const forbiddenRetiredCouncil = new RegExp(["llm-council", "crossmodel"].join("-"));
  assert.doesNotMatch(skill.content, forbiddenRetiredCouncil);
  assert.doesNotMatch(skill.content, /Never commit[^\r\n]*superpowers/i);
  assert.doesNotMatch(skill.content, /--hosted/);
  assert.doesNotMatch(skill.content, /--balanced/);
  assert.doesNotMatch(skill.content, /--frontier/);
  assert.doesNotMatch(skill.content, /subagent-driven-development/);
  assert.doesNotMatch(skill.content, /gh issue view <#issue>/);
  assert.match(skill.content, /gh issue view <N>/);
  assert.match(skill.content, /300000/);

  const phase1bSection = skill.content.split("### Phase 1b")[1]?.split("## Phase 2:")[0] ?? "";
  assert.match(phase1bSection, /git commit -s/);
  assert.match(phase1bSection, /Runtime Wiring/);
  assert.match(phase1bSection, /issue-cycle\.mjs plan/);
  assert.match(phase1bSection, /writing-plans/);
  assert.match(phase1bSection, /replaces/);

  assert.match(
    skill.content,
    /Dispatch with the harness-specific ID from the table when the cell names one; otherwise attempt the implementer's wire ID/
  );
  assert.match(
    skill.content,
    /\| `hosted` \| `ergo` \| `ergo\/Ergo` \| `rits\/Amazon-FMR\/Ergo` \(add to picker\) \| `rits\/Amazon-FMR\/Ergo` \(add to picker\) \|/
  );
  assert.doesNotMatch(skill.content, /`hosted` \| `inkling-2-small`/);
  assert.match(phase1bSection, /git check-ignore -q/);
  assert.match(phase1bSection, /regardless of whether a commit happened/);
  assert.doesNotMatch(phase1bSection, /approved spec is committed/);
  assert.doesNotMatch(phase1bSection, /record the committed spec path/);
  const phase4Section = skill.content.split("## Phase 4: Execute")[1]?.split("## Phase 5:")[0] ?? "";
  assert.match(phase4Section, /every worktree/);
  assert.match(phase4Section, /once per affected worktree/);
  assert.match(phase4Section, /every affected worktree/);
  assert.match(phase4Section, /--repo <worktree-path> --range <per-worktree-range>/);
  assert.match(phase4Section, /task-<K>\.md/);
  assert.match(phase4Section, /--task "\$\(cat <run-dir>\/task-<K>\.md\)"/);
  assert.match(phase4Section, /uncommitted changes \(with or without new commits\)/);
  assert.match(phase4Section, /branch-point commit/);
  assert.match(phase4Section, /test-review/);
  assert.match(phase4Section, /merged findings/i);
  assert.match(phase4Section, /dedup/i);
  const phase0Section = skill.content.split("## Phase 0:")[1]?.split("## Phase 1:")[0] ?? "";
  assert.match(phase0Section, /STOP[^\n]*Unknown preset|Unknown preset[^\n]*STOP/);
  assert.match(phase0Section, /removed 1\.0\.0 standalone preset flags/);
  assert.match(phase0Section, /--council-preset <name>/);
  assert.match(phase0Section, /tester `<model>`/);
  assert.match(skill.content, /treat as `3`/);
  assert.match(skill.content, /`124`/);
  assert.match(skill.content, /council\.mjs run --preset <council-preset>/);
  assert.doesNotMatch(skill.content, /committed spec; no/);
  assert.match(skill.content, /provably precede execution/);
  assert.match(skill.content, /never blind-retry/i);
  assert.doesNotMatch(skill.content, /retry once, then report/);
  assert.match(skill.content, /STOP/);
  assert.match(skill.content, /harness default/);
  assert.ok(
    existsSync(join(tmpHome, "config.json")),
    "setup() should bootstrap config.json under OK_ISSUE_CYCLE_HOME"
  );
  assert.match(
    readFileSync(join(tmpHome, "config.json"), "utf8"),
    /"\$generatedBy": "ok-issue-cycle@2\.3\.0"/
  );

  // Verify draft.add throwing on a real registered skill logs and resolves cleanly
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
    assert.equal(logged.length, 1);
    assert.match(logged[0], /ok-issue-cycle/);
  } finally {
    console.error = origError;
  }
});

test("manifests, marketplace registration, frontmatter single-line description, and zero legacy paths", () => {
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

  assert.equal(pkg.name, "ok-issue-cycle");
  assert.equal(pkg.version, "2.3.0");
  assert.equal(pkg.type, "module");
  assert.equal(pkg.main, "index.js");
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);

  assert.equal(claudeManifest.name, "ok-issue-cycle");
  assert.equal(claudeManifest.version, "2.3.0");
  assert.ok(typeof claudeManifest.description === "string" && claudeManifest.description.length > 10);

  assert.equal(codexManifest.name, "ok-issue-cycle");
  assert.equal(codexManifest.version, "2.3.0");
  assert.equal(codexManifest.skills, "./skills/");
  assert.deepEqual(codexManifest.hooks, {});

  const marketEntry = marketplace.plugins.find((p) => p.name === "ok-issue-cycle");
  assert.ok(marketEntry, "Expected ok-issue-cycle in .claude-plugin/marketplace.json");
  assert.equal(marketEntry.source, "./plugins/ok-issue-cycle");
  assert.equal(
    marketEntry.homepage,
    "https://github.com/akurinnoy/ok_plugins/tree/main/plugins/ok-issue-cycle"
  );

  const skillsRoot = join(PLUGIN_ROOT, "skills");
  const skillDirs = readdirSync(skillsRoot).filter((name) =>
    statSync(join(skillsRoot, name)).isDirectory()
  );
  assert.deepEqual(skillDirs, ["ok-issue-cycle"]);

  for (const dirName of skillDirs) {
    assert.ok(dirName.startsWith("ok-"));
    const rawMd = readFileSync(join(skillsRoot, dirName, "SKILL.md"), "utf8");
    assert.match(rawMd, new RegExp(`^name:\\s*${dirName}\\s*$`, "m"));
    assert.match(rawMd, /^description:\s*"[^"\r\n]+"\s*$/m);
  }

  const forbiddenLegacyPath = /(?:~|\$HOME)\/\.claude(?:\b|\/|$)/;
  const forbiddenRetiredCouncil = new RegExp(["llm-council", "crossmodel"].join("-"));
  for (const filePath of walkFiles(PLUGIN_ROOT)) {
    const text = readFileSync(filePath, "utf8");
    assert.doesNotMatch(
      text,
      forbiddenLegacyPath,
      `File ${filePath} must not reference legacy home .claude directory`
    );
    assert.doesNotMatch(
      text,
      forbiddenRetiredCouncil,
      `File ${filePath} must not reference retired v1 council skill`
    );
  }

  assert.match(rootReadme, /ok-issue-cycle@ok-plugins/);
  assert.match(rootReadme, /codex plugin add ok-issue-cycle@ok-plugins/);
  assert.match(rootReadme, /path:plugins\/ok-issue-cycle/);
});
