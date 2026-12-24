import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BUILTIN_PRESETS, CONFIG_TEMPLATE } from "../lib/config.mjs";
import { runCli } from "../scripts/prerelease.mjs";

function sink() {
  const chunks = [];
  return {
    write: (chunk) => chunks.push(String(chunk)),
    text: () => chunks.join(""),
  };
}

function withDir(fn) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "ok-prerelease-cli-"));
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
    env: { ...env, OK_PRERELEASE_VERIFICATION_HOME: dataRoot },
    stdout: sink(),
    stderr: sink(),
    ...otherDeps,
  };
}

const PR_JSON = {
  title: "Fix the widget attribute",
  body: "The widget drops its attribute.\n\nFixes #100",
  files: [{ path: "pkg/controller/widget.go" }],
  baseRefName: "main",
};

const DIFF = "+diff text";

const VALID_CHECKLIST = [
  "## Pre-Release Verification: PR #123 — Fix the widget attribute",
  "",
  "**Issue**: #100 The widget drops its attribute",
  "**What was fixed**: The widget now preserves its attribute across reconcile",
  "**Verification approach**: Check the attribute on the workspace Deployment",
  "",
  "### Step 1: Confirm Pre-Release DWO is Running",
  "",
  "```bash",
  "oc get deploy -n openshift-operators devworkspace-controller-manager",
  "```",
].join("\n");

function fakeExecFn() {
  return async (cmd, args) => {
    const joined = args.join(" ");
    if (joined.includes("pr view")) {
      return { stdout: JSON.stringify({ ...PR_JSON, labels: [], comments: [] }) };
    }
    if (joined.includes("pr diff")) {
      return { stdout: DIFF };
    }
    if (joined.includes("issue view")) {
      return { stdout: "#100 The widget drops its attribute" };
    }
    throw new Error(`unexpected exec: ${cmd} ${joined}`);
  };
}

test(
  "presets Markdown lists all presets and the analyst role without an API key",
  withDir(async (dir) => {
    const io = deps(join(dir, "data"));
    const code = await runCli(["presets"], io);
    const output = io.stdout.text();

    assert.equal(code, 0);
    for (const name of ["hosted", "anthropic", "openai", "google"]) {
      assert.match(output, new RegExp(`## \`${name}\``));
    }
    assert.match(output, /Default Preset:/);
    assert.match(output, /\*\*Default Preset:\*\* `hosted`/);
    for (const model of [
      "glm-5.3",
      "rits/zai-org/glm-5-3",
      "claude-sonnet-5.5",
      "gpt-6-luna",
      "gemini-4-neon",
    ]) {
      assert.ok(output.includes(model), `expected ${model} in presets`);
    }
    assert.match(output, /\| analyst \| `glm-5\.3` \| `rits\/zai-org\/glm-5-3` \| `openai-chat` \| — \|/);
    assert.match(output, /# ok-prerelease-verification Presets/);
  })
);

test(
  "presets --json parses and carries the full roster",
  withDir(async (dir) => {
    const io = deps(join(dir, "data"));
    const code = await runCli(["presets", "--json"], io);
    assert.equal(code, 0);
    const parsed = JSON.parse(io.stdout.text());
    assert.equal(parsed.defaultPreset, "hosted");
    assert.deepEqual(Object.keys(parsed.presets), [
      "hosted",
      "anthropic",
      "openai",
      "google",
    ]);
    assert.equal(parsed.presets.hosted.analyst.modelId, "rits/zai-org/glm-5-3");
    assert.equal(parsed.baseUrl, "https://api.enmaas.devshift.net");
    assert.equal(parsed.timeoutMs, 600_000);
  })
);

test(
  "--help prints usage with all subcommands and exits 0",
  withDir(async (dir) => {
    const io = deps(join(dir, "data"));
    const code = await runCli(["--help"], io);
    assert.equal(code, 0);
    const output = io.stdout.text();
    for (const sub of ["presets", "config reset", "verify", "readiness"]) {
      assert.ok(output.includes(sub), `expected ${sub} in usage`);
    }
    assert.match(output, /OK_PRERELEASE_VERIFICATION_HOME/);
    assert.match(output, /ENMAAS_API_KEY/);
  })
);

test(
  "unknown subcommand and unknown flag exit 2",
  withDir(async (dir) => {
    const io = deps(join(dir, "data"));
    assert.equal(await runCli(["frobnicate"], io), 2);
    assert.match(io.stderr.text(), /Unknown subcommand/);
    assert.equal(await runCli(["verify", "--pr", "a/b#1", "--issue", "x"], io), 2);
    assert.match(io.stderr.text(), /Unknown flag "--issue"/);
  })
);

test(
  "verify requires --pr and --out",
  withDir(async (dir) => {
    const io = deps(join(dir, "data"));
    assert.equal(await runCli(["verify", "--out", join(dir, "o.md")], io), 2);
    assert.match(io.stderr.text(), /Missing required --pr/);
    assert.equal(
      await runCli(["verify", "--pr", "devfile/devworkspace-operator#123"], io),
      2
    );
    assert.match(io.stderr.text(), /Missing required --out/);
  })
);

test(
  "verify happy path with fakes writes the checklist and exits 0",
  withDir(async (dir) => {
    const outFile = join(dir, "out.md");
    const io = deps(join(dir, "data"), {
      queryFn: async () => ({ text: VALID_CHECKLIST }),
      execFn: fakeExecFn(),
    });
    const code = await runCli(
      [
        "verify",
        "--pr",
        "https://github.com/devfile/devworkspace-operator/pull/123",
        "--out",
        outFile,
      ],
      io
    );
    assert.equal(code, 0);
    const written = readFileSync(outFile, "utf8");
    assert.match(written, /## Pre-Release Verification: PR #123/);
    assert.match(written, /no --repo given/);
    const progress = join(dir, "progress.log");
    const withProgress = deps(join(dir, "data"), {
      queryFn: async () => ({ text: VALID_CHECKLIST }),
      execFn: fakeExecFn(),
    });
    assert.equal(
      await runCli(
        [
          "verify",
          "--pr",
          "devfile/devworkspace-operator#123",
          "--out",
          outFile,
          "--preset",
          "google",
          "--progress-file",
          progress,
        ],
        withProgress
      ),
      0
    );
    const progressText = readFileSync(progress, "utf8");
    assert.match(progressText, /\[ok-prerelease-verification\]/);
    assert.match(progressText, /\[verify\] gemini-4-neon started/);
    assert.match(readFileSync(outFile, "utf8"), /preset: `google`, model: `gemini-4-neon`/);
  })
);

test(
  "readiness happy path with fakes exits 0 and writes the report",
  withDir(async (dir) => {
    const outFile = join(dir, "out.md");
    const verdict = {
      kind: "normal",
      criteria: [
        { id: 1, name: "Problem Statement", verdict: "pass", notes: "n1" },
        { id: 2, name: "Reproduction Steps", verdict: "pass", notes: "n2" },
        { id: 3, name: "Expected Behavior After Fix", verdict: "pass", notes: "n3" },
        { id: 4, name: "Scope of Changes", verdict: "pass", notes: "n4" },
        { id: 5, name: "Test Evidence", verdict: "pass", notes: "n5" },
        { id: 6, name: "Deployment & Verification Notes", verdict: "pass", notes: "n6" },
      ],
      missing_information: [],
      whats_good: [],
    };
    const io = deps(join(dir, "data"), {
      queryFn: async () => ({
        text: `Preamble.\n\`\`\`json\n${JSON.stringify(verdict)}\n\`\`\``,
      }),
      execFn: fakeExecFn(),
    });
    const code = await runCli(
      ["readiness", "--pr", "devfile/devworkspace-operator#123", "--out", outFile],
      io
    );
    assert.equal(code, 0);
    assert.match(readFileSync(outFile, "utf8"), /\*\*Overall\*\*: READY/);
  })
);

test(
  "unknown preset exits 2 with available names",
  withDir(async (dir) => {
    const io = deps(join(dir, "data"), {
      queryFn: async () => ({ text: VALID_CHECKLIST }),
      execFn: fakeExecFn(),
    });
    const code = await runCli(
      [
        "verify",
        "--pr",
        "devfile/devworkspace-operator#123",
        "--out",
        join(dir, "o.md"),
        "--preset",
        "frontier",
      ],
      io
    );
    assert.equal(code, 2);
    assert.match(io.stderr.text(), /Unknown preset "frontier"/);
  })
);

test(
  "config reset backs up and regenerates the template",
  withDir(async (dir) => {
    const dataRoot = join(dir, "data");
    const io = deps(dataRoot);
    const configPath = join(dataRoot, "config.json");
    mkdirSync(dataRoot, { recursive: true });
    writeFileSync(configPath, '{ "defaultPreset": "google" }\n', "utf8");
    const code = await runCli(["config", "reset"], io);
    assert.equal(code, 0);
    const output = io.stdout.text();
    assert.match(output, /# ok-prerelease-verification Config Reset/);
    assert.match(output, /Backed up to:/);
    assert.equal(readFileSync(configPath, "utf8"), CONFIG_TEMPLATE);
    const stamp = new Date().toISOString().slice(0, 10).replaceAll("-", "");
    assert.ok(existsSync(`${configPath}.bak-${stamp}`));
  })
);
