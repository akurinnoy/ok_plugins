import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BUILTIN_PRESETS, CONFIG_TEMPLATE } from "../lib/config.mjs";
import { runCli } from "../scripts/issue-cycle.mjs";

function sink() {
  const chunks = [];
  return {
    write: (chunk) => chunks.push(String(chunk)),
    text: () => chunks.join(""),
  };
}

function withDir(fn) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "ok-issue-cycle-cli-"));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

function deps(dataRoot, extra = {}) {
  const { env = {}, ...otherDeps } = extra;
  return {
    env: { ...env, OK_ISSUE_CYCLE_HOME: dataRoot },
    stdout: sink(),
    stderr: sink(),
    ...otherDeps,
  };
}

const VALID_PLAN = [
  "# Demo Plan",
  "",
  "### Task 1: Add widget",
  "",
  "- [ ] Write the failing test first",
  "- [ ] Implement the minimal change",
  '- [ ] Commit with `git commit -s -m "feat: widget"`',
].join("\n");

const CHANGES_VERDICT = {
  verdict: "changes-requested",
  findings: [],
  summary: "Review needs changes.",
};

test(
  "presets Markdown lists all presets and role models without an API key",
  withDir(async (dir) => {
    const io = deps(join(dir, "data"));
    const code = await runCli(["presets"], io);
    const output = io.stdout.text();

    assert.equal(code, 0);
    for (const name of ["hosted", "anthropic", "openai", "google"]) {
      assert.match(output, new RegExp(`## \`${name}\``));
    }
    for (const roleModel of [
      "inkling-2-small",
      "gpt-6-luna",
      "claude-opus-5.5",
      "gemini-4-carbon",
    ]) {
      assert.ok(output.includes(roleModel), `expected ${roleModel} in presets`);
    }
    assert.match(output, /Default Preset:/);
    assert.match(output, /Data Root:/);
    assert.match(output, /Gateway:/);
    assert.match(output, /Default Timeout:/);
    assert.equal(io.stderr.text(), "");
  })
);

test(
  "presets Markdown notes a config override and JSON exposes role schema",
  withDir(async (dir) => {
    const dataRoot = join(dir, "data");
    const configPath = join(dataRoot, "config.json");
    const io = deps(dataRoot);
    const defaultCode = await runCli(["presets"], io);
    assert.equal(defaultCode, 0);
    writeFileSync(configPath, '{ "defaultPreset": "google" }\n');

    const overridden = deps(dataRoot);
    assert.equal(await runCli(["presets"], overridden), 0);
    assert.match(
      overridden.stdout.text(),
      /Overridden by config\.json:\*\* defaultPreset/
    );
    assert.match(overridden.stdout.text(), /Default Preset:\*\* `google`/);

    const json = deps(dataRoot);
    assert.equal(await runCli(["presets", "--json"], json), 0);
    const parsed = JSON.parse(json.stdout.text());
    assert.deepEqual(parsed.overrides, ["defaultPreset"]);
    assert.deepEqual(Object.keys(parsed.presets), Object.keys(BUILTIN_PRESETS));
    for (const preset of Object.values(parsed.presets)) {
      assert.deepEqual(Object.keys(preset), ["name", "planner", "implementer", "tester", "reviewer"]);
      for (const role of ["planner", "implementer", "tester", "reviewer"]) {
        assert.ok(preset[role].name);
        assert.ok(preset[role].modelId);
        assert.ok(preset[role].protocol);
      }
    }
  })
);

test(
  "--help succeeds, while unknown subcommands and malformed flags exit 2",
  withDir(async (dir) => {
    const help = deps(join(dir, "help-data"));
    assert.equal(await runCli(["--help"], help), 0);
    assert.match(help.stdout.text(), /Usage:/);
    assert.match(help.stdout.text(), /spec --repo/);

    const invalidArgs = [
      ["nonesuch"],
      ["spec", "--repo", dir],
      [
        "plan",
        "--repo",
        dir,
        "--spec",
        "s.md",
        "--issue",
        "i.md",
        "--out",
        "p.md",
      ],
    ];
    for (const [index, args] of invalidArgs.entries()) {
      const io = deps(join(dir, `data-${index}`));
      assert.equal(await runCli(args, io), 2, args.join(" "));
      assert.ok(io.stderr.text().length > 0);
    }
  })
);

test(
  "unknown preset reports its name as a usage error",
  withDir(async (dir) => {
    const io = deps(join(dir, "data"));
    const code = await runCli(
      [
        "plan",
        "--repo",
        dir,
        "--issue",
        join(dir, "issue.md"),
        "--out",
        join(dir, "plan.md"),
        "--preset",
        "missing",
      ],
      io
    );
    assert.equal(code, 2);
    assert.match(io.stderr.text(), /Unknown preset "missing"/);
  })
);

test(
  "plan dispatches to planner and returns the stage result",
  withDir(async (dir) => {
    const dataRoot = join(dir, "data");
    const issueFile = join(dir, "issue.md");
    const outFile = join(dir, "plan.md");
    writeFileSync(issueFile, "# Issue\nMake a widget.");
    let queriedModel;
    const io = deps(dataRoot, {
      queryFn: async (model) => {
        queriedModel = model;
        return { text: VALID_PLAN };
      },
    });

    const code = await runCli(
      ["plan", "--repo", dir, "--issue", issueFile, "--out", outFile],
      io
    );
    assert.equal(code, 0);
    assert.equal(queriedModel.name, BUILTIN_PRESETS.hosted.planner.name);
    assert.equal(readFileSync(outFile, "utf8").trim(), VALID_PLAN);
    assert.equal(io.stdout.text().trim(), VALID_PLAN);
  })
);

test(
  "plan --progress-file mirrors timestamped stage events to the file",
  withDir(async (dir) => {
    const issueFile = join(dir, "issue.md");
    const outFile = join(dir, "plan.md");
    const progressFile = join(dir, "progress.log");
    writeFileSync(issueFile, "# Issue\nMake a widget.");
    const io = deps(join(dir, "data"), {
      queryFn: async () => ({ text: VALID_PLAN }),
    });

    const code = await runCli(
      [
        "plan",
        "--repo",
        dir,
        "--issue",
        issueFile,
        "--out",
        outFile,
        "--progress-file",
        progressFile,
      ],
      io
    );
    assert.equal(code, 0);
    const progress = readFileSync(progressFile, "utf8");
    assert.match(progress, /\[ok-issue-cycle\] \[plan\] .+ started$/m);
    assert.match(progress, /\[ok-issue-cycle\] \[plan\] done in \d+s$/m);
  })
);

test(
  "review dispatches to reviewer and propagates changes-requested exit 1",
  withDir(async (dir) => {
    let queriedModel;
    const io = deps(join(dir, "data"), {
      queryFn: async (model) => {
        queriedModel = model;
        return {
          text: `Review:\n\`\`\`json\n${JSON.stringify(CHANGES_VERDICT)}\n\`\`\``,
        };
      },
      execFn: async () => ({ stdout: "diff --git a/a b/a\n+x", stderr: "" }),
    });

    const code = await runCli(
      ["review", "--repo", dir, "--range", "base..head"],
      io
    );
    assert.equal(code, 1);
    assert.equal(queriedModel.name, BUILTIN_PRESETS.hosted.reviewer.name);
    assert.deepEqual(JSON.parse(io.stdout.text()), CHANGES_VERDICT);
  })
);

test(
  "stage without queryFn and without ENMAAS_API_KEY exits 3 with guidance",
  withDir(async (dir) => {
    const dataRoot = join(dir, "data");
    const issueFile = join(dir, "issue.md");
    writeFileSync(issueFile, "# Issue\nMake a widget.");
    const io = deps(dataRoot);

    const code = await runCli(
      ["plan", "--repo", dir, "--issue", issueFile, "--out", join(dir, "plan.md")],
      io
    );
    assert.equal(code, 3);
    assert.match(io.stderr.text(), /ENMAAS_API_KEY/);
    assert.match(io.stderr.text(), /Export ENMAAS_API_KEY/);
    assert.ok(existsSync(join(dataRoot, "config.json")));
  })
);

test(
  "missing stage inputs and an empty review diff exit 2 before querying",
  withDir(async (dir) => {
    const missingIssue = join(dir, "missing-issue.md");
    const spec = deps(join(dir, "data-spec"));
    const specCode = await runCli(
      [
        "spec",
        "--repo",
        dir,
        "--issue",
        missingIssue,
        "--verdict",
        join(dir, "verdict.md"),
        "--out",
        join(dir, "spec.md"),
      ],
      spec
    );
    assert.equal(specCode, 2);
    assert.ok(spec.stderr.text().includes(missingIssue));

    let queryCount = 0;
    const review = deps(join(dir, "data-review"), {
      queryFn: async () => {
        queryCount += 1;
        return { text: "" };
      },
      execFn: async () => ({ stdout: "", stderr: "" }),
    });
    const reviewCode = await runCli(
      ["review", "--repo", dir, "--range", "base..head"],
      review
    );
    assert.equal(reviewCode, 2);
    assert.match(review.stderr.text(), /No changes in range/);
    assert.equal(queryCount, 0);
  })
);

test(
  "config reset writes the template and backs up an existing config",
  withDir(async (dir) => {
    const dataRoot = join(dir, "data");
    const configPath = join(dataRoot, "config.json");
    const oldConfig = '{ "defaultPreset": "google" }\n';
    const initial = deps(dataRoot);
    assert.equal(await runCli(["config", "reset"], initial), 0);
    assert.equal(readFileSync(configPath, "utf8"), CONFIG_TEMPLATE);

    writeFileSync(configPath, oldConfig);
    const io = deps(dataRoot);
    assert.equal(await runCli(["config", "reset"], io), 0);
    const dateStamp = new Date().toISOString().slice(0, 10).replaceAll("-", "");
    const backupPath = `${configPath}.bak-${dateStamp}`;
    assert.equal(existsSync(backupPath), true);
    assert.equal(readFileSync(backupPath, "utf8"), oldConfig);
    assert.equal(readFileSync(configPath, "utf8"), CONFIG_TEMPLATE);
  })
);

test(
  "test-review subcommand dispatches the tester model and validates flags",
  withDir(async (dir) => {
    let queriedModel = null;
    const io = deps(join(dir, "data"), {
      queryFn: async (model) => {
        queriedModel = model;
        return {
          text: `Test review:\n\`\`\`json\n${JSON.stringify(CHANGES_VERDICT)}\n\`\`\``,
        };
      },
      execFn: async () => ({ stdout: "diff --git a/a b/a\n+x", stderr: "" }),
    });

    const code = await runCli(
      ["test-review", "--repo", dir, "--range", "base..head"],
      io
    );
    assert.equal(code, 1);
    assert.equal(queriedModel.name, BUILTIN_PRESETS.hosted.tester.name);
    assert.deepEqual(JSON.parse(io.stdout.text()), CHANGES_VERDICT);

    const missing = deps(join(dir, "data-flags"));
    const missingCode = await runCli(["test-review", "--repo", dir], missing);
    assert.equal(missingCode, 2);

    const help = deps(join(dir, "data-help"));
    const helpCode = await runCli(["--help"], help);
    assert.equal(helpCode, 0);
    assert.match(help.stdout.text(), /test-review --repo/);
  })
);
