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
import { CONFIG_TEMPLATE } from "../lib/config.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, "..");
const REPO_ROOT = resolve(PLUGIN_ROOT, "../..");

function walkFiles(dir) {
  if (!existsSync(dir)) {
    return [];
  }
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".DS_Store" || entry.name === "node_modules") {
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

test("parseSkillMarkdown handles single-pass backslash unescaping, block scalars, continuations, BOM/CRLF, and plain markdown", () => {
  const singlePass = parseSkillMarkdown(
    [
      "---",
      "name: ok-pr-review",
      'description: "foo\\\\nbar and quote \\"ok\\", tab \\t, newline \\n works"',
      "---",
      "",
      "# Body",
    ].join("\n")
  );
  assert.equal(singlePass.frontmatter.name, "ok-pr-review");
  assert.equal(
    singlePass.frontmatter.description,
    'foo\\nbar and quote "ok", tab \t, newline \n works'
  );
  assert.equal(singlePass.content, "# Body");

  const blockScalars = parseSkillMarkdown(
    "\uFEFF---\r\nname: 'ok-single''quote'\r\ndescription: >\r\n  First\r\n  second\r\nliteral: |\r\n  line 1\r\n  line 2\r\n---\r\nContent"
  );
  assert.equal(blockScalars.frontmatter.name, "ok-single'quote");
  assert.equal(blockScalars.frontmatter.description, "First second");
  assert.equal(blockScalars.frontmatter.literal, "line 1\nline 2");
  assert.equal(blockScalars.content, "Content");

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

test("loadSkills skips unreadable SKILL.md directories and plugin.setup isolates malformed or throwing ctx", async () => {
  assert.equal(plugin.id, "ok-pr-review");
  assert.equal(typeof plugin.setup, "function");

  await assert.doesNotReject(() => plugin.setup());
  await assert.doesNotReject(() => plugin.setup(null));
  await assert.doesNotReject(() => plugin.setup({}));
  await assert.doesNotReject(() => plugin.setup({ skill: {} }));
  await assert.doesNotReject(() => plugin.setup({ skill: { transform: 42 } }));

  const tmpSkills = mkdtempSync(join(tmpdir(), "ok-pr-review-skills-"));
  // Point OK_PR_REVIEW_HOME at a temp dir so setup()'s config bootstrap
  // never writes into the real ~/.ok-plugins/ok-pr-review/.
  const tmpHome = mkdtempSync(join(tmpdir(), "ok-pr-review-home-"));
  const previousHome = process.env.OK_PR_REVIEW_HOME;
  process.env.OK_PR_REVIEW_HOME = tmpHome;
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
    assert.deepEqual(
      loaded.map((s) => s.id),
      ["ok-valid"]
    );
    assert.equal(loaded[0].name, "ok-valid");
    assert.equal(loaded[0].description, "Valid skill");
    assert.equal(loaded[0].content, "# Valid\n");
    assert.equal(errors.length, 1);
    assert.match(errors[0], /\[ok-pr-review\].*ok-broken/);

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
      delete process.env.OK_PR_REVIEW_HOME;
    } else {
      process.env.OK_PR_REVIEW_HOME = previousHome;
    }
    rmSync(tmpSkills, { recursive: true, force: true });
    rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("plugin.setup registers ok-pr-review with required presets, subcommands, timeout guidance, and human confirmation gate", async (t) => {
  const registered = [];
  let transformCalls = 0;

  // Point OK_PR_REVIEW_HOME at a temp dir so setup()'s config bootstrap
  // never writes into the real ~/.ok-plugins/ok-pr-review/.
  const tmpHome = mkdtempSync(join(tmpdir(), "ok-pr-review-home-"));
  const previousHome = process.env.OK_PR_REVIEW_HOME;
  process.env.OK_PR_REVIEW_HOME = tmpHome;
  t.after(() => {
    if (previousHome === undefined) {
      delete process.env.OK_PR_REVIEW_HOME;
    } else {
      process.env.OK_PR_REVIEW_HOME = previousHome;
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
  assert.deepEqual(registered.map((s) => s.id), [
    "ok-pr-review",
    "ok-pr-review-comments-triage",
    "ok-pr-review-draft-walkthrough",
  ]);

  const [skill] = registered;
  assert.equal(skill.name, "ok-pr-review");
  assert.equal(typeof skill.description, "string");
  assert.ok(skill.description.length > 30);
  assert.ok(
    !skill.description.startsWith('"') && !skill.description.endsWith('"'),
    "Expected outer quotes stripped from description"
  );

  for (const descToken of [
    "pr review",
    "summary",
    "deep review",
    "impact review",
    "domain profiling",
    "fact-checked comment drafting",
    "--mix",
    "--hosted",
    "--anthropic",
    "--openai",
    "--google",
  ]) {
    assert.ok(
      skill.description.toLowerCase().includes(descToken.toLowerCase()),
      `Expected skill.description to mention "${descToken}"`
    );
  }

  assert.ok(existsSync(skill.path));
  assert.ok(skill.path.endsWith(join("skills", "ok-pr-review", "SKILL.md")));
  assert.ok(!skill.content.trimStart().startsWith("---"));

  for (const requiredToken of [
    "../../scripts/pr-review.mjs",
    "--mix",
    "--hosted",
    "--anthropic",
    "--openai",
    "--google",
    "run",
    "summary",
    "review",
    "deep-review",
    "impact",
    "draft",
    "comment",
    "post",
    "submit",
    "learn-repo",
    "presets",
    "600000",
    "900000",
    "dangerouslyDisableSandbox",
    "{pr}-comment.md",
    "{pr}-fact-check.md",
    "Dropped for budget",
    "Needs a human decision",
    "pending",
    "request-changes",
    "approve",
  ]) {
    assert.ok(
      skill.content.includes(requiredToken),
      `Expected SKILL.md content to include "${requiredToken}"`
    );
  }

  const walkthrough = registered.find(
    (s) => s.id === "ok-pr-review-draft-walkthrough"
  );
  assert.ok(walkthrough, "expected ok-pr-review-draft-walkthrough to be registered");
  assert.equal(walkthrough.name, "ok-pr-review-draft-walkthrough");
  assert.ok(walkthrough.description.length > 30);
  // The description must disambiguate from the incoming-comments skill.
  assert.ok(
    walkthrough.description.includes("ok-pr-review-comments-triage"),
    "Expected walkthrough skill description to name ok-pr-review-comments-triage as the sibling skill"
  );
  for (const requiredToken of [
    "{pr}-comment.md",
    "pulls/<n>/reviews",
    '"event": "COMMENT"',
    "per_page=100",
    "--paginate",
    "pulls/comments/<id>",
  ]) {
    assert.ok(
      walkthrough.content.includes(requiredToken),
      `Expected walkthrough SKILL.md content to include "${requiredToken}"`
    );
  }

  const triage = registered.find(
    (s) => s.id === "ok-pr-review-comments-triage"
  );
  assert.ok(triage, "expected ok-pr-review-comments-triage to be registered");
  assert.equal(triage.name, "ok-pr-review-comments-triage");
  assert.ok(triage.description.length > 30);
  // Bidirectional disambiguation: the triage skill must name its siblings.
  assert.ok(
    triage.description.includes("ok-pr-review-draft-walkthrough"),
    "Expected triage skill description to name ok-pr-review-draft-walkthrough as the sibling skill"
  );
  for (const requiredToken of [
    "headRefOid",
    "reviewThreads",
    "resolveReviewThread",
    "isResolved",
    "git commit -s",
  ]) {
    assert.ok(
      triage.content.includes(requiredToken),
      `Expected triage SKILL.md content to include "${requiredToken}"`
    );
  }

  // Verify draft.add throwing on registered skill logs and resolves cleanly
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
    // One logged failure per registered skill; setup still resolves.
    assert.equal(logged.length, 3);
    for (const entry of logged) {
      assert.match(entry, /\[ok-pr-review\]/);
    }
  } finally {
    console.error = origError;
  }
});

test("setup() bootstraps a stamped config template under OK_PR_REVIEW_HOME and never overwrites a hand-edited config", async () => {
  const tmpHome = mkdtempSync(join(tmpdir(), "ok-pr-review-setup-bootstrap-"));
  const previousHome = process.env.OK_PR_REVIEW_HOME;
  process.env.OK_PR_REVIEW_HOME = tmpHome;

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
      "Expected setup() to bootstrap config.json under OK_PR_REVIEW_HOME"
    );
    const bootstrapped = readFileSync(configPath, "utf8");
    assert.ok(
      bootstrapped.includes("$generatedBy"),
      "Expected the bootstrapped config to carry the $generatedBy stamp"
    );
    assert.equal(bootstrapped, CONFIG_TEMPLATE);

    // A hand-edited config must survive a second setup() call byte-identically.
    const handEdited = '{ "defaultPreset": "hosted" }\n';
    writeFileSync(configPath, handEdited, "utf8");
    await plugin.setup(mockCtx);
    assert.equal(readFileSync(configPath, "utf8"), handEdited);
  } finally {
    if (previousHome === undefined) {
      delete process.env.OK_PR_REVIEW_HOME;
    } else {
      process.env.OK_PR_REVIEW_HOME = previousHome;
    }
    rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("legacy cleanup, forbidden references, and v2.4.0 manifest parity across harnesses", () => {
  // Retired files/directories must not exist
  for (const retiredRel of [
    "PR_REVIEW_WORKFLOW.md",
    "commands",
    "commands/comment.md",
    "commands/deep-review.md",
    "commands/impact.md",
    "commands/learn-repo.md",
    "commands/review.md",
    "commands/summary.md",
    "workflows",
    "workflows/ci.js",
    "workflows/flow.js",
  ]) {
    assert.equal(
      existsSync(join(PLUGIN_ROOT, retiredRel)),
      false,
      `Expected retired path ${retiredRel} to be removed`
    );
  }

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

  assert.equal(pkg.name, "ok-pr-review");
  assert.equal(pkg.version, "2.4.0");
  assert.equal(pkg.type, "module");
  assert.equal(pkg.main, "index.js");
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);

  assert.equal(claudeManifest.name, "ok-pr-review");
  assert.equal(claudeManifest.version, "2.4.0");
  assert.ok(
    typeof claudeManifest.description === "string" &&
      claudeManifest.description.length > 20
  );

  assert.equal(codexManifest.name, "ok-pr-review");
  assert.equal(codexManifest.version, "2.4.0");
  assert.equal(codexManifest.skills, "./skills/");
  assert.deepEqual(codexManifest.hooks, {});

  const marketEntry = marketplace.plugins.find((p) => p.name === "ok-pr-review");
  assert.ok(marketEntry, "Expected ok-pr-review in .claude-plugin/marketplace.json");
  assert.equal(marketEntry.source, "./plugins/ok-pr-review");
  assert.equal(
    marketEntry.homepage,
    "https://github.com/akurinnoy/ok_plugins/tree/main/plugins/ok-pr-review"
  );
  assert.match(marketEntry.description, /EnMaaS/i);
  assert.match(marketEntry.description, /fact-check/i);

  const skillsRoot = join(PLUGIN_ROOT, "skills");
  const skillDirs = readdirSync(skillsRoot).filter(
    (name) =>
      name !== ".DS_Store" &&
      name !== "node_modules" &&
      statSync(join(skillsRoot, name)).isDirectory()
  );
  assert.deepEqual(skillDirs, [
    "ok-pr-review",
    "ok-pr-review-comments-triage",
    "ok-pr-review-draft-walkthrough",
  ]);

  for (const dirName of skillDirs) {
    assert.ok(dirName.startsWith("ok-"));
    const rawMd = readFileSync(join(skillsRoot, dirName, "SKILL.md"), "utf8");
    assert.match(rawMd, new RegExp(`^name:\\s*${dirName}\\s*$`, "m"));
    assert.match(rawMd, /^description:\s*"(?:\\.|[^"\\\r\n])+"\s*$/m);
  }

  const checkedFiles = [
    join(PLUGIN_ROOT, "skills", "ok-pr-review", "SKILL.md"),
    join(PLUGIN_ROOT, "skills", "ok-pr-review-comments-triage", "SKILL.md"),
    join(PLUGIN_ROOT, "skills", "ok-pr-review-draft-walkthrough", "SKILL.md"),
    join(PLUGIN_ROOT, "README.md"),
    ...walkFiles(join(PLUGIN_ROOT, "scripts")),
    ...walkFiles(join(PLUGIN_ROOT, "lib")),
  ];

  const forbiddenPatterns = [
    /(?:~|\$HOME|\$\{HOME\})\/\.claude\/ok-pr-review/,
    /\$\{CLAUDE_PLUGIN_ROOT\}/,
    /\bOK_PR_REVIEW_AUTO_POST\b/,
  ];

  for (const filePath of checkedFiles) {
    const text = readFileSync(filePath, "utf8");
    for (const pattern of forbiddenPatterns) {
      assert.doesNotMatch(
        text,
        pattern,
        `File ${filePath} must not match forbidden legacy pattern ${pattern}`
      );
    }
  }

  assert.match(rootReadme, /ok-pr-review@ok-plugins/);
  assert.match(rootReadme, /codex plugin add ok-pr-review@ok-plugins/);
  assert.match(rootReadme, /path:plugins\/ok-pr-review/);
});
