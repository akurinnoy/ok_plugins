import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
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
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { CONFIG_TEMPLATE } from "../lib/config.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const POST_SCRIPT = join(__dirname, "..", "scripts", "post-comments.sh");
const CLI_MODULE_URL = new URL("../scripts/pr-review.mjs", import.meta.url);

function makeTempDir(t, prefix = "ok-pr-review-post-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function makeFakeGhBin(dir, headSha = "deadbeef1234") {
  const binDir = join(dir, "fake-bin");
  const logFile = join(dir, "gh-calls.log");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(logFile, "", "utf8");

  const ghPath = join(binDir, "gh");
  const script = [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    `LOG_FILE=${JSON.stringify(logFile)}`,
    'echo "ARGS: $*" >> "$LOG_FILE"',
    'if [[ "$*" == *"--input -"* ]]; then',
    '  STDIN_DATA="$(cat)"',
    '  echo "STDIN: $STDIN_DATA" >> "$LOG_FILE"',
    "fi",
    'if [[ "${1:-}" == "api" && "${2:-}" == "repos/"*"/pulls/"* && "$*" != *"--method POST"* ]]; then',
    `  echo "${headSha}"`,
    "  exit 0",
    "fi",
    'if [[ "$*" == *"--method POST"* && "$*" == *"/events"* ]]; then',
    '  echo \'{"id":777,"state":"CHANGES_REQUESTED"}\'',
    "  exit 0",
    "fi",
    'echo "Unexpected gh invocation: $*" >&2',
    "exit 99",
    "",
  ].join("\n");

  writeFileSync(ghPath, script, "utf8");
  chmodSync(ghPath, 0o755);

  return { binDir, logFile };
}

function runPostScript(args, opts = {}) {
  const res = spawnSync("bash", [POST_SCRIPT, ...args], {
    encoding: "utf8",
    env: opts.env ?? process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    status: res.status ?? 1,
    stdout: String(res.stdout ?? ""),
    stderr: String(res.stderr ?? ""),
  };
}

function createCollector() {
  let text = "";
  return {
    stream: {
      write(chunk) {
        text += String(chunk);
      },
    },
    get output() {
      return text;
    },
  };
}

function seedPrFixture(dataRoot, pr = { owner: "owner", repo: "repo", number: 42 }) {
  const repoDir = join(dataRoot, "repos", pr.owner, pr.repo);
  const rawDir = join(repoDir, `${pr.number}-raw`);
  const checkDir = join(repoDir, `${pr.number}-check`);

  mkdirSync(rawDir, { recursive: true });
  for (const name of ["pr", "base", "main"]) {
    const wt = join(checkDir, name);
    mkdirSync(wt, { recursive: true });
    writeFileSync(join(wt, "app.ts"), "export const v = 1;\n", "utf8");
  }
  writeFileSync(join(checkDir, "CHECKOUTS.md"), "# Pinned Checkouts\n", "utf8");

  writeFileSync(
    join(rawDir, "metadata.json"),
    JSON.stringify({
      title: "Add timeout guard",
      body: "Fixes #12",
      author: { login: "alice" },
    }),
    "utf8"
  );
  writeFileSync(join(rawDir, "files.txt"), "src/app.ts\n", "utf8");
  writeFileSync(
    join(rawDir, "diff.txt"),
    "diff --git a/src/app.ts b/src/app.ts\n@@ -1,2 +1,3 @@\n export const v = 1;\n+export const y = 2;\n",
    "utf8"
  );
  writeFileSync(join(rawDir, "inline-comments.json"), "[]", "utf8");
  writeFileSync(join(rawDir, "commits.json"), "[]", "utf8");
  writeFileSync(
    join(repoDir, `${pr.number}-linked-context.md`),
    "# Linked Context\n",
    "utf8"
  );
  return { repoDir, rawDir, checkDir };
}

describe("post-comments.sh", () => {
  it("parses backticked, unbackticked, and LEFT anchors, skips ADDRESSED/DROPPED/budget, and keeps fenced suggestion blocks intact in --dry-run", (t) => {
    const dir = makeTempDir(t);
    const { binDir, logFile } = makeFakeGhBin(dir, "deadbeef1234");
    const commentFile = join(dir, "42-comment.md");

    const markdown = [
      "## 1. Guard null context",
      "",
      "**File:** `src/app.ts:42`",
      "",
      "Check context before reading properties.",
      "",
      "```suggestion",
      "## fake heading",
      "**File:** fake:1",
      "**General**",
      "---",
      "if (!ctx) {",
      "  return;",
      "}",
      "```",
      "",
      "---",
      "",
      "## 2. Avoid shared config mutation",
      "",
      "**File:** src/other.ts:7",
      "",
      "Clone the options object before mutating fields.",
      "",
      "---",
      "",
      "## 3. Keep fallback cleanup on removed branch",
      "",
      "**File:** src/old.ts:9 (side LEFT)",
      "",
      "Removing this cleanup leaks file descriptors on error.",
      "",
      "---",
      "",
      "## ~~4. Old thread~~ - ADDRESSED",
      "",
      "**File:** `src/ignored.ts:10`",
      "",
      "Already fixed in latest commit.",
      "",
      "---",
      "",
      "## ~~5. Style nit~~ - DROPPED",
      "",
      "**File:** src/ignored.ts:20",
      "",
      "Not worth changing.",
      "",
      "---",
      "",
      "## 6. Cross-package error wrapping",
      "",
      "**General**",
      "",
      "Keep error wrapping consistent across handlers.",
      "",
      "---",
      "",
      "## 7. Cluster verification note",
      "",
      "**General**",
      "",
      "Run smoke tests before merging.",
      "",
      "## Dropped for budget",
      "",
      "- Minor naming nit",
      "",
      "Dropped for budget: Minor naming nit, Import order",
      "",
    ].join("\n");

    writeFileSync(commentFile, markdown, "utf8");

    const env = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
    };
    delete env.OK_PR_REVIEW_HEAD_SHA;

    // --dry-run as 5th argument (mode omitted -> defaults to pending)
    const res = execFileSync(
      "bash",
      [POST_SCRIPT, "create", "owner", "repo", "42", commentFile, "--dry-run"],
      {
        encoding: "utf8",
        env,
        stdio: ["ignore", "pipe", "pipe"],
      }
    );

    const payload = JSON.parse(res);
    assert.equal(payload.commit_id, "deadbeef1234");
    assert.equal("event" in payload, false);
    assert.equal(
      payload.body,
      "Keep error wrapping consistent across handlers.\n\nRun smoke tests before merging."
    );
    assert.ok(!payload.body.includes("Dropped for budget"));
    assert.equal(payload.comments.length, 3);

    assert.deepEqual(
      payload.comments.map((c) => ({
        path: c.path,
        line: c.line,
        side: c.side,
      })),
      [
        { path: "src/app.ts", line: 42, side: "RIGHT" },
        { path: "src/other.ts", line: 7, side: "RIGHT" },
        { path: "src/old.ts", line: 9, side: "LEFT" },
      ]
    );

    for (const c of payload.comments) {
      assert.equal("subject_type" in c, false);
      assert.ok(!c.body.includes("Dropped for budget"));
    }

    assert.ok(payload.comments[0].body.includes("```suggestion\n## fake heading\n**File:** fake:1\n**General**\n---\nif (!ctx) {"));

    const ghCalls = readFileSync(logFile, "utf8");
    assert.ok(!ghCalls.includes("--method POST"));
  });

  it("maps submitted modes to COMMENT, REQUEST_CHANGES, and APPROVE, strips subject_type from JSON input, and supports submit", (t) => {
    const dir = makeTempDir(t);
    const { binDir, logFile } = makeFakeGhBin(dir, "9999aaaa");
    const jsonFile = join(dir, "payload.json");

    writeFileSync(
      jsonFile,
      JSON.stringify({
        body: "Overall summary",
        comments: [
          {
            path: "src/index.ts",
            line: 15,
            side: "RIGHT",
            subject_type: "LINE",
            body: "Check bounds.",
          },
        ],
      }),
      "utf8"
    );

    const env = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      OK_PR_REVIEW_HEAD_SHA: "cafebabe0001",
    };

    for (const [mode, expectedEvent] of [
      ["comment", "COMMENT"],
      ["request-changes", "REQUEST_CHANGES"],
      ["approve", "APPROVE"],
    ]) {
      const res = runPostScript(
        ["create", "owner", "repo", "42", jsonFile, mode, "--dry-run"],
        { env }
      );
      assert.equal(res.status, 0);
      assert.match(res.stderr, /DRY RUN - no review API call made/);
      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.commit_id, "cafebabe0001");
      assert.equal(parsed.event, expectedEvent);
      assert.equal(parsed.comments.length, 1);
      assert.equal("subject_type" in parsed.comments[0], false);
    }

    const submitRes = runPostScript(
      ["submit", "owner", "repo", "42", "777", "request-changes"],
      { env }
    );
    assert.equal(submitRes.status, 0);
    const ghLog = readFileSync(logFile, "utf8");
    assert.match(ghLog, /repos\/owner\/repo\/pulls\/42\/reviews\/777\/events/);
    assert.match(ghLog, /"event":\s*"REQUEST_CHANGES"/);
  });
});

describe("pr-review.mjs CLI (runCli)", () => {
  it("lists all 5 presets via `presets` and `presets --json` offline without ENMAAS_API_KEY", async (t) => {
    const { runCli } = await import(CLI_MODULE_URL.href);
    const dataRoot = makeTempDir(t, "ok-pr-review-cli-presets-");
    const env = { OK_PR_REVIEW_HOME: dataRoot };

    const mdOut = createCollector();
    const mdErr = createCollector();
    const codeMd = await runCli(["presets"], {
      env,
      stdout: mdOut.stream,
      stderr: mdErr.stream,
    });
    assert.equal(codeMd, 0);
    for (const name of ["default", "hosted", "anthropic", "openai", "google"]) {
      assert.ok(mdOut.output.includes(name), `expected preset ${name} in markdown output`);
    }

    const jsonOut = createCollector();
    const jsonErr = createCollector();
    const codeJson = await runCli(["presets", "--json"], {
      env,
      stdout: jsonOut.stream,
      stderr: jsonErr.stream,
    });
    assert.equal(codeJson, 0);
    const parsed = JSON.parse(jsonOut.output);
    assert.deepEqual(
      Object.keys(parsed.presets).sort(),
      ["anthropic", "default", "google", "hosted", "openai"]
    );
  });

  it("`config reset` regenerates config.json offline with UTC-dated backups and `presets` highlights config overrides", async (t) => {
    const { runCli } = await import(CLI_MODULE_URL.href);
    const dataRoot = makeTempDir(t, "ok-pr-review-cli-config-reset-");
    const configPath = join(dataRoot, "config.json");
    // resetConfigFile stamps backups with the UTC date (toISOString), never local time.
    const todayStamp = new Date()
      .toISOString()
      .slice(0, 10)
      .replaceAll("-", "");
    // No ENMAAS_API_KEY anywhere: `config reset` and `presets` are offline.
    const env = { OK_PR_REVIEW_HOME: dataRoot };

    // 1. Fresh data root: exit 0, "(none)" backup, template written
    {
      const out = createCollector();
      const err = createCollector();
      const code = await runCli(["config", "reset", "--data-root", dataRoot], {
        env,
        stdout: out.stream,
        stderr: err.stream,
      });
      assert.equal(code, 0, `stderr: ${err.output}`);
      assert.match(out.output, /# PR Review Config Reset/);
      assert.match(out.output, /- \*\*Backed up to:\*\* \(none\)/);
      assert.match(out.output, /- \*\*Config file:\*\*/);
      assert.ok(
        out.output.includes(configPath),
        "stdout must mention the config file path"
      );
      assert.equal(readFileSync(configPath, "utf8"), CONFIG_TEMPLATE);
    }

    // Fresh template sets no active override: presets omits the overrides line
    {
      const out = createCollector();
      const err = createCollector();
      const code = await runCli(["presets", "--data-root", dataRoot], {
        env,
        stdout: out.stream,
        stderr: err.stream,
      });
      assert.equal(code, 0, `stderr: ${err.output}`);
      assert.doesNotMatch(out.output, /Overridden by config\.json/);
    }

    // 2. Pre-seeded config.json is backed up intact and replaced by the template
    const seededConfig = JSON.stringify({ defaultPreset: "hosted" });
    writeFileSync(configPath, seededConfig, "utf8");
    {
      const out = createCollector();
      const err = createCollector();
      const code = await runCli(["config", "reset"], {
        env,
        stdout: out.stream,
        stderr: err.stream,
      });
      assert.equal(code, 0, `stderr: ${err.output}`);
      const backupPath = `${configPath}.bak-${todayStamp}`;
      assert.equal(
        existsSync(backupPath),
        true,
        `Expected UTC-dated backup at ${backupPath}`
      );
      assert.equal(
        readFileSync(backupPath, "utf8"),
        seededConfig,
        "Backup must keep the previous config content intact"
      );
      assert.ok(
        out.output.includes(backupPath),
        "stdout must mention the backup path"
      );
      assert.equal(readFileSync(configPath, "utf8"), CONFIG_TEMPLATE);
    }

    // 3. Second same-day reset (resolved via OK_PR_REVIEW_HOME) collides → -2 suffix
    {
      const out = createCollector();
      const err = createCollector();
      const code = await runCli(["config", "reset"], {
        env,
        stdout: out.stream,
        stderr: err.stream,
      });
      assert.equal(code, 0, `stderr: ${err.output}`);
      const backupPath2 = `${configPath}.bak-${todayStamp}-2`;
      assert.equal(
        existsSync(backupPath2),
        true,
        `Expected collision-suffixed backup at ${backupPath2}`
      );
      assert.equal(readFileSync(backupPath2, "utf8"), CONFIG_TEMPLATE);
      assert.equal(readFileSync(configPath, "utf8"), CONFIG_TEMPLATE);
    }

    // 4. `config` alone, `config bogus`, and an extra positional are usage errors (exit 2)
    for (const argv of [
      ["config"],
      ["config", "bogus"],
      ["config", "reset", "extra"],
    ]) {
      const out = createCollector();
      const err = createCollector();
      const code = await runCli(argv, {
        env,
        stdout: out.stream,
        stderr: err.stream,
      });
      assert.equal(code, 2, `Expected exit 2 for: ${argv.join(" ")}`);
      assert.match(err.output, /config reset/);
    }

    // 5. --help and the unknown-subcommand error mention `config reset`
    {
      const out = createCollector();
      const err = createCollector();
      const code = await runCli(["--help"], {
        env,
        stdout: out.stream,
        stderr: err.stream,
      });
      assert.equal(code, 0);
      assert.match(out.output, /config reset/);
    }
    {
      const out = createCollector();
      const err = createCollector();
      const code = await runCli(
        ["definitely-not-a-subcommand", "--data-root", dataRoot],
        { env, stdout: out.stream, stderr: err.stream }
      );
      assert.equal(code, 2);
      assert.match(err.output, /config reset/);
    }

    // 6. presets highlights config overrides and warns about the unknown key
    writeFileSync(
      configPath,
      JSON.stringify({ defaultPreset: "hosted", bogus: 1 }),
      "utf8"
    );
    {
      const out = createCollector();
      const err = createCollector();
      const code = await runCli(["presets", "--data-root", dataRoot], {
        env,
        stdout: out.stream,
        stderr: err.stream,
      });
      assert.equal(code, 0, `stderr: ${err.output}`);
      const outLines = out.output.split("\n");
      const budgetIdx = outLines.findIndex((line) =>
        line.startsWith("- **Comment Budget:**")
      );
      assert.ok(budgetIdx !== -1, "Expected a Comment Budget line");
      assert.equal(
        outLines[budgetIdx + 1],
        "- **Overridden by config.json:** defaultPreset",
        "Overrides line must immediately follow the Comment Budget line"
      );
      assert.ok(
        err.output.includes(
          '[ok-pr-review] warning: unknown config.json key "bogus" (supported keys: defaultPreset) (ignored)'
        ),
        `Expected unknown-key warning on stderr, got: ${err.output}`
      );
    }
  });

  it("maps preset shorthand flags, validates usage errors (exit 2), and enforces ENMAAS_API_KEY on LLM commands (exit 1)", async (t) => {
    const { runCli } = await import(CLI_MODULE_URL.href);
    const dataRoot = makeTempDir(t, "ok-pr-review-cli-flags-");
    seedPrFixture(dataRoot);

    // Unknown flag -> exit 2
    {
      const out = createCollector();
      const err = createCollector();
      const code = await runCli(["presets", "--bogus-flag"], {
        env: { OK_PR_REVIEW_HOME: dataRoot },
        stdout: out.stream,
        stderr: err.stream,
      });
      assert.equal(code, 2);
      assert.match(err.output, /bogus-flag/i);
    }

    // Missing <pr-ref> -> exit 2
    {
      const out = createCollector();
      const err = createCollector();
      const code = await runCli(["summary"], {
        env: { OK_PR_REVIEW_HOME: dataRoot, ENMAAS_API_KEY: "test-key" },
        stdout: out.stream,
        stderr: err.stream,
      });
      assert.equal(code, 2);
    }

    // Missing ENMAAS_API_KEY on LLM subcommand -> exit 1
    {
      const out = createCollector();
      const err = createCollector();
      const code = await runCli(["summary", "owner/repo#42"], {
        env: { OK_PR_REVIEW_HOME: dataRoot },
        stdout: out.stream,
        stderr: err.stream,
      });
      assert.equal(code, 1);
      assert.match(err.output, /ENMAAS_API_KEY/);
    }

    // Shorthand preset flags map to expected mechanical model on `summary`
    const expectedMechanicalByFlag = [
      ["--mix", "gemini-3.8-flash"],
      ["--hosted", "deepseek-flash"],
      ["--anthropic", "claude-sonnet-5.5"],
      ["--openai", "gpt-5.4-mini"],
      ["--google", "gemini-3.8-flash"],
    ];

    for (const [flag, expectedModelName] of expectedMechanicalByFlag) {
      let seenModel = null;
      const out = createCollector();
      const err = createCollector();
      const code = await runCli(
        ["summary", "owner/repo#42", flag, "--data-root", dataRoot, "--json"],
        {
          env: { ENMAAS_API_KEY: "test-key" },
          stdout: out.stream,
          stderr: err.stream,
          queryFn: async (modelSpec) => {
            seenModel = modelSpec.name;
            return {
              ok: true,
              model: modelSpec.name,
              content:
                '# Summary\n\n```json\n{"perspective":"reviewer","scope":{"runDeepReview":false,"runImpact":false,"reason":"small"}}\n```',
            };
          },
        }
      );
      assert.equal(code, 0);
      assert.equal(seenModel, expectedModelName, `flag ${flag} should use ${expectedModelName}`);
    }
  });

  it("accepts --progress-file on stage subcommands and mirrors timestamped events to the file", async (t) => {
    const { runCli } = await import(CLI_MODULE_URL.href);
    const dataRoot = makeTempDir(t, "ok-pr-review-cli-progress-");
    seedPrFixture(dataRoot);
    const progressPath = join(dataRoot, "logs", "progress.log");
    const out = createCollector();
    const err = createCollector();

    const code = await runCli(
      ["summary", "owner/repo#42", "--progress-file", progressPath, "--data-root", dataRoot, "--json"],
      {
        env: { ENMAAS_API_KEY: "test-key" },
        stdout: out.stream,
        stderr: err.stream,
        queryFn: async (modelSpec) => ({
          ok: true,
          model: modelSpec.name,
          content:
            '# Summary\n\n```json\n{"perspective":"reviewer","scope":{"runDeepReview":false,"runImpact":false,"reason":"small"}}\n```',
        }),
      }
    );

    assert.equal(code, 0);
    assert.match(err.output, /\[ok-pr-review\] \[summary\] done in \d+s/);
    const lines = readFileSync(progressPath, "utf8").trimEnd().split("\n");
    assert.ok(lines.length >= 1, "expected at least one progress-file line");
    for (const line of lines) {
      assert.match(line, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \[ok-pr-review\] /);
    }
    assert.ok(
      lines.some((line) => /\[ok-pr-review\] \[summary\] done in \d+s$/.test(line)),
      `expected a summary completion event in the progress file, got:\n${lines.join("\n")}`
    );
  });

  it("aliases `comment` to `draft` without posting, and `post --dry-run` invokes post-comments.sh offline", async (t) => {
    const { runCli } = await import(CLI_MODULE_URL.href);
    const dataRoot = makeTempDir(t, "ok-pr-review-cli-comment-");
    const { repoDir } = seedPrFixture(dataRoot);
    writeFileSync(
      join(repoDir, "42-review.md"),
      "# Standard Review\n\n- Check nil receiver in `src/app.ts:2`.\n\nSTANDARD_REVIEW_COMPLETE: owner/repo#42\n",
      "utf8"
    );

    const execCalls = [];
    const draftOut = createCollector();
    const draftErr = createCollector();
    const draftCode = await runCli(
      ["comment", "owner/repo#42", "--anthropic", "--data-root", dataRoot, "--json"],
      {
        env: { ENMAAS_API_KEY: "test-key" },
        stdout: draftOut.stream,
        stderr: draftErr.stream,
        execFn: async (cmd, args) => {
          execCalls.push([cmd, ...args]);
          return { stdout: "", stderr: "" };
        },
        queryFn: async (modelSpec, _prompt, opts) => {
          if (opts.stage === "draft") {
            return {
              ok: true,
              model: modelSpec.name,
              content: [
                "## 1. Guard nil receiver",
                "",
                "**File:** `src/app.ts:2`",
                "",
                "Guard against nil before reading `y`.",
                "",
                "Dropped for budget: Minor style nit",
                "",
                "```json",
                '{"inlineComments":1,"generalComments":0}',
                "```",
              ].join("\n"),
            };
          }
          if (opts.stage === "split-claims") {
            return {
              ok: true,
              model: modelSpec.name,
              content: '```json\n{"claims":[]}\n```',
            };
          }
          throw new Error(`Unexpected stage ${opts.stage}`);
        },
      }
    );

    assert.equal(draftCode, 0);
    assert.equal(execCalls.length, 0, "comment alias must never invoke gh or post-comments.sh");
    assert.ok(existsSync(join(repoDir, "42-comment.md")));
    assert.ok(existsSync(join(repoDir, "42-fact-check.md")));

    // Now run `post --dry-run` without ENMAAS_API_KEY
    const postOut = createCollector();
    const postErr = createCollector();
    const postCode = await runCli(
      [
        "post",
        "owner/repo#42",
        "--mode",
        "comment",
        "--dry-run",
        "--data-root",
        dataRoot,
      ],
      {
        env: {
          PATH: process.env.PATH,
          OK_PR_REVIEW_HEAD_SHA: "deadbeef1234",
        },
        stdout: postOut.stream,
        stderr: postErr.stream,
      }
    );

    assert.equal(postCode, 0);
    assert.match(postErr.output, /DRY RUN - no review API call made/);
    const dryRunPayload = JSON.parse(postOut.output);
    assert.equal(dryRunPayload.commit_id, "deadbeef1234");
    assert.equal(dryRunPayload.event, "COMMENT");
    assert.equal(dryRunPayload.comments.length, 1);
    assert.deepEqual(dryRunPayload.comments[0], {
      path: "src/app.ts",
      line: 2,
      side: "RIGHT",
      body: "Guard against nil before reading `y`.",
    });
  });

  it("defaults subcommand to `run` on positional <pr-ref> and supports `learn-repo` keep offline", async (t) => {
    const { runCli } = await import(CLI_MODULE_URL.href);
    const dataRoot = makeTempDir(t, "ok-pr-review-cli-default-run-");
    const { repoDir } = seedPrFixture(dataRoot);
    writeFileSync(join(repoDir, "profile.md"), "# Existing Profile\n", "utf8");

    // `learn-repo` in default `keep` mode hits existing profile.md without ENMAAS_API_KEY
    const learnOut = createCollector();
    const learnErr = createCollector();
    const learnCode = await runCli(
      ["learn-repo", "owner/repo", "--data-root", dataRoot, "--json"],
      {
        env: {},
        stdout: learnOut.stream,
        stderr: learnErr.stream,
      }
    );
    assert.equal(learnCode, 0);
    assert.equal(JSON.parse(learnOut.output).action, "kept");

    // Implicit `run` when first arg is `<pr-ref>`
    const stagesSeen = [];
    const runOut = createCollector();
    const runErr = createCollector();
    const runCode = await runCli(
      ["owner/repo#42", "--google", "--no-fact-check", "--data-root", dataRoot, "--json"],
      {
        env: { ENMAAS_API_KEY: "test-key" },
        stdout: runOut.stream,
        stderr: runErr.stream,
        fetchFn: async () => {},
        queryFn: async (modelSpec, _prompt, opts) => {
          stagesSeen.push(opts.stage);
          if (opts.stage === "summary") {
            return {
              ok: true,
              model: modelSpec.name,
              content:
                '# Summary\n\n```json\n{"perspective":"reviewer","scope":{"runDeepReview":false,"runImpact":false,"reason":"focused"}}\n```',
            };
          }
          if (opts.stage === "review") {
            return {
              ok: true,
              model: modelSpec.name,
              content:
                '# Review\n\nLooks solid.\n\n```json\n{"verdict":"approve","criticalCount":0,"warningCount":0,"suggestionCount":0}\n```',
            };
          }
          if (opts.stage === "draft") {
            return {
              ok: true,
              model: modelSpec.name,
              content: '```json\n{"inlineComments":0,"generalComments":0}\n```',
            };
          }
          throw new Error(`Unexpected stage ${opts.stage}`);
        },
      }
    );
    assert.equal(runCode, 0);
    assert.deepEqual(stagesSeen, ["summary", "review", "draft"]);
    const runJson = JSON.parse(runOut.output);
    assert.equal(runJson.review.verdict, "approve");
    assert.equal(runJson.factCheck.skipped, true);
  });

  it("auto-fetches missing raw artifacts on standalone `review` and executes directly as an executable script", async (t) => {
    const { runCli } = await import(CLI_MODULE_URL.href);
    const dataRoot = makeTempDir(t, "ok-pr-review-cli-autofetch-");
    const cliPath = fileURLToPath(CLI_MODULE_URL);

    // Direct executable invocation: --help -> 0, unknown flag -> 2
    const helpProc = spawnSync(cliPath, ["--help"], {
      encoding: "utf8",
      env: { ...process.env, OK_PR_REVIEW_HOME: dataRoot },
    });
    assert.equal(helpProc.status, 0);
    assert.match(helpProc.stdout, /ok-pr-review CLI/);

    const badProc = spawnSync(cliPath, ["--not-a-flag"], {
      encoding: "utf8",
      env: { ...process.env, OK_PR_REVIEW_HOME: dataRoot },
    });
    assert.equal(badProc.status, 2);

    // Standalone `review` when `{pr}-raw/` is missing triggers fetch via execFn
    const seenCmds = [];
    const out = createCollector();
    const err = createCollector();
    const code = await runCli(
      ["review", "owner/repo#99", "--anthropic", "--data-root", dataRoot, "--json"],
      {
        env: { ENMAAS_API_KEY: "test-key" },
        stdout: out.stream,
        stderr: err.stream,
        execFn: async (cmd, args) => {
          seenCmds.push([cmd, ...(args ?? [])].join(" "));
          if (cmd === "bash" && String(args[0]).endsWith("fetch-pr-data.sh")) {
            const targetDir = args[4];
            mkdirSync(targetDir, { recursive: true });
            writeFileSync(join(targetDir, "files.txt"), "src/a.js\n", "utf8");
            writeFileSync(join(targetDir, "diff.txt"), "+const a = 1;\n", "utf8");
            writeFileSync(join(targetDir, "inline-comments.json"), "[]", "utf8");
            writeFileSync(join(targetDir, "commits.json"), "[]", "utf8");
            return { stdout: targetDir, stderr: "" };
          }
          if (cmd === "bash" && String(args[0]).endsWith("fetch-summary-data.sh")) {
            const targetDir = args[4];
            mkdirSync(targetDir, { recursive: true });
            writeFileSync(
              join(targetDir, "metadata.json"),
              JSON.stringify({ title: "PR 99", body: "", author: { login: "bob" } }),
              "utf8"
            );
            return { stdout: targetDir, stderr: "" };
          }
          if (cmd === "gh" && args[1] === "user") {
            return { stdout: "reviewer1\n", stderr: "" };
          }
          throw new Error("git clone unavailable in unit test");
        },
        queryFn: async (modelSpec) => ({
          ok: true,
          model: modelSpec.name,
          content:
            '# Review\n\nAll good.\n\n```json\n{"verdict":"approve","criticalCount":0,"warningCount":0,"suggestionCount":0}\n```',
        }),
      }
    );

    assert.equal(code, 0);
    assert.ok(seenCmds.some((c) => c.includes("fetch-pr-data.sh")));
    assert.ok(seenCmds.some((c) => c.includes("fetch-summary-data.sh")));
    assert.ok(existsSync(join(dataRoot, "repos", "owner", "repo", "99-linked-context.md")));
    assert.ok(existsSync(join(dataRoot, "repos", "owner", "repo", "99-review.md")));
  });

  it("re-runs ensurePinnedCheckouts on standalone stages when CHECKOUTS.md is missing or headRefOid mismatches", async (t) => {
    const { runCli } = await import(CLI_MODULE_URL.href);
    const dataRoot = makeTempDir(t, "ok-pr-review-cli-stale-checkouts-");
    const { rawDir, checkDir } = seedPrFixture(dataRoot);

    // Case 1: metadata.json has headRefOid "newsha9999", but CHECKOUTS.md has "oldsha1111"
    writeFileSync(
      join(rawDir, "metadata.json"),
      JSON.stringify({
        title: "Updated PR",
        body: "",
        author: { login: "alice" },
        headRefOid: "newsha9999",
      }),
      "utf8"
    );
    writeFileSync(
      join(checkDir, "CHECKOUTS.md"),
      "# Pinned Checkouts: owner/repo#42\n| `pr` | path | `oldsha1111` | head |\n",
      "utf8"
    );

    let gitRefreshTriggered = false;
    const out1 = createCollector();
    const err1 = createCollector();
    const code1 = await runCli(
      ["review", "owner/repo#42", "--anthropic", "--data-root", dataRoot, "--json"],
      {
        env: { ENMAAS_API_KEY: "test-key" },
        stdout: out1.stream,
        stderr: err1.stream,
        execFn: async (cmd, args) => {
          if (cmd === "gh" && String(args[1]).includes("/pulls/42")) {
            gitRefreshTriggered = true;
          }
          throw new Error("simulated offline failure during refresh");
        },
        queryFn: async (modelSpec) => ({
          ok: true,
          model: modelSpec.name,
          content:
            '## Review\n\n```json\n{"verdict":"approve","criticalCount":0,"warningCount":0,"suggestionCount":0}\n```',
        }),
      }
    );
    assert.equal(code1, 0);
    assert.equal(
      gitRefreshTriggered,
      true,
      "Expected standalone review to refresh checkouts when headRefOid mismatches CHECKOUTS.md"
    );
    assert.equal(
      existsSync(join(checkDir, "CHECKOUTS.md")),
      false,
      "Failed checkout refresh must remove stale CHECKOUTS.md"
    );

    // Case 2: CHECKOUTS.md is now missing -> next standalone review ALSO refreshes rather than mounting stale dirs
    let gitRefreshTriggeredMissingMd = false;
    await runCli(
      ["review", "owner/repo#42", "--anthropic", "--data-root", dataRoot, "--json"],
      {
        env: { ENMAAS_API_KEY: "test-key" },
        stdout: createCollector().stream,
        stderr: createCollector().stream,
        execFn: async (cmd, args) => {
          if (cmd === "gh" && String(args[1]).includes("/pulls/42")) {
            gitRefreshTriggeredMissingMd = true;
          }
          throw new Error("simulated offline failure");
        },
        queryFn: async (modelSpec) => ({
          ok: true,
          model: modelSpec.name,
          content:
            '## Review\n\n```json\n{"verdict":"approve","criticalCount":0,"warningCount":0,"suggestionCount":0}\n```',
        }),
      }
    );
    assert.equal(gitRefreshTriggeredMissingMd, true);
  });

  it("reports post-fact-check comment counts in standalone `draft`, validates numeric reviewId, strips .position, and ignores trailing Dropped for budget bullets", async (t) => {
    const { runCli } = await import(CLI_MODULE_URL.href);
    const dataRoot = makeTempDir(t, "ok-pr-review-cli-post-hardening-");
    const { repoDir, rawDir, checkDir } = seedPrFixture(dataRoot);
    writeFileSync(
      join(rawDir, "metadata.json"),
      JSON.stringify({ title: "PR", body: "", author: { login: "alice" }, headRefOid: "deadbeef1234" }),
      "utf8"
    );
    writeFileSync(
      join(checkDir, "CHECKOUTS.md"),
      "# Pinned Checkouts\n`deadbeef1234`\n",
      "utf8"
    );
    writeFileSync(
      join(repoDir, "42-review.md"),
      "# Review\n\nSTANDARD_REVIEW_COMPLETE: owner/repo#42\n",
      "utf8"
    );

    // 1. Standalone `draft` updates counts after apply-facts drops 1 inline comment
    const draftMdOut = createCollector();
    const draftMdCode = await runCli(
      ["draft", "owner/repo#42", "--anthropic", "--data-root", dataRoot],
      {
        env: { ENMAAS_API_KEY: "test-key" },
        stdout: draftMdOut.stream,
        stderr: createCollector().stream,
        queryFn: async (modelSpec, _prompt, opts) => {
          if (opts.stage === "draft") {
            return {
              ok: true,
              model: modelSpec.name,
              content: [
                "## 1. Keep me",
                "**File:** `src/app.ts:2`",
                "",
                "Valid finding.",
                "",
                "## 2. Drop me",
                "**File:** `src/app.ts:3`",
                "",
                "Unsupported finding.",
                "",
                '```json\n{"inlineComments":2,"generalComments":0}\n```',
              ].join("\n"),
            };
          }
          if (opts.stage === "split-claims") {
            return {
              ok: true,
              model: modelSpec.name,
              content: '{"claims":[{"id":"c2-1","comment":"2. Drop me","quote":"Unsupported finding.","kind":"pr-code"}]}',
            };
          }
          if (opts.stage === "verify-claim" || opts.stage === "cross-check") {
            return {
              ok: true,
              model: modelSpec.name,
              content: '{"id":"c2-1","verdict":"UNSUPPORTED","evidence":"none","correction":""}',
            };
          }
          if (opts.stage === "apply-facts") {
            return {
              ok: true,
              model: modelSpec.name,
              content: [
                "## 1. Keep me",
                "**File:** `src/app.ts:2`",
                "",
                "Valid finding.",
                "",
                "**Dropped for budget**:",
                "- Trailing nit 1",
                "- Trailing nit 2",
                "",
                '```json\n{"inlineComments":1,"generalComments":0,"corrected":0,"dropped":1}\n```',
              ].join("\n"),
            };
          }
          throw new Error(`Unexpected stage ${opts.stage}`);
        },
      }
    );
    assert.equal(draftMdCode, 0);
    assert.match(draftMdOut.output, /- \*\*Comments:\*\* 1 inline, 0 general/);

    // 2. Verify post-comments.sh ignores **Dropped for budget**: and trailing bullet lines without polluting comment 1 body
    const dryRes = runPostScript(
      ["create", "owner", "repo", "42", join(repoDir, "42-comment.md"), "--dry-run"],
      { env: { ...process.env, OK_PR_REVIEW_HEAD_SHA: "deadbeef1234" } }
    );
    assert.equal(dryRes.status, 0);
    const dryPayload = JSON.parse(dryRes.stdout);
    assert.equal(dryPayload.comments.length, 1);
    assert.equal(dryPayload.comments[0].body, "Valid finding.");
    assert.equal(dryPayload.body, "");

    // 3. Verify post-comments.sh strips .position alongside .subject_type on JSON input
    const jsonPayloadPath = join(dataRoot, "input-with-position.json");
    writeFileSync(
      jsonPayloadPath,
      JSON.stringify({
        body: "Summary",
        comments: [
          {
            path: "src/app.ts",
            line: 2,
            position: 4,
            subject_type: "LINE",
            side: "RIGHT",
            body: "Check null.",
          },
        ],
      }),
      "utf8"
    );
    const jsonDry = runPostScript(
      ["create", "owner", "repo", "42", jsonPayloadPath, "--dry-run"],
      { env: { ...process.env, OK_PR_REVIEW_HEAD_SHA: "deadbeef1234" } }
    );
    assert.equal(jsonDry.status, 0);
    const parsedJsonDry = JSON.parse(jsonDry.stdout);
    assert.equal("position" in parsedJsonDry.comments[0], false);
    assert.equal("subject_type" in parsedJsonDry.comments[0], false);

    // 4. Verify reviewId validation in pr-review.mjs (exit 2) and post-comments.sh (non-zero) + OWNER/REPO/PR validation
    for (const badId of ["not-a-number", "123/../../evil", "12abc"]) {
      const errCol = createCollector();
      const submitCode = await runCli(
        ["submit", "owner/repo#42", badId, "comment"],
        {
          env: {},
          stdout: createCollector().stream,
          stderr: errCol.stream,
          execFn: async () => {
            throw new Error("must not invoke post-comments.sh on invalid reviewId");
          },
        }
      );
      assert.equal(submitCode, 2, `Expected exit 2 for bad reviewId=${badId}`);
      assert.match(errCol.output, /review ID/i);

      const scriptSubmit = runPostScript(["submit", "owner", "repo", "42", badId, "comment"]);
      assert.notEqual(scriptSubmit.status, 0);
      assert.match(scriptSubmit.stderr, /\[ERROR\]/);
    }

    for (const badArgs of [
      ["submit", "../evil", "repo", "42", "777", "comment"],
      ["submit", "owner", "repo/evil", "42", "777", "comment"],
      ["submit", "owner", "repo", "abc", "777", "comment"],
    ]) {
      const badRes = runPostScript(badArgs);
      assert.notEqual(badRes.status, 0);
      assert.match(badRes.stderr, /\[ERROR\]/);
    }
  });
});
