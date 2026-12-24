import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PLUGIN_VERSION, loadConfig, resolvePreset } from "../lib/config.mjs";
import { CRITERIA } from "../lib/prompts.mjs";
import * as stages from "../lib/stages.mjs";

const { runVerifyStage, runReadinessStage, parsePrRef, fetchPrInputs } = stages;

const preset = resolvePreset(
  loadConfig({
    env: { OK_PRERELEASE_VERIFICATION_HOME: join(tmpdir(), "ok-prerelease-none") },
    stderr: () => {},
  })
);

const PR_JSON = {
  title: "Fix the widget attribute",
  body: "The widget drops its attribute.\n\nFixes #100",
  files: [{ path: "pkg/controller/widget.go" }],
  baseRefName: "main",
};
const DIFF = "+diff text";
const ISSUE_BODY = "#100 The widget drops its attribute";
const PR_URL = "https://github.com/devfile/devworkspace-operator/pull/123";

function makeDir(prefix = "ok-prerelease-stage-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeVerdict(patches = {}, kind = "normal") {
  return {
    kind,
    criteria: CRITERIA.map((c) => ({
      id: c.id,
      name: c.name,
      verdict: "pass",
      notes: `notes for criterion ${c.id}`,
      ...(patches[c.id] ?? {}),
    })),
    missing_information: [],
    whats_good: [],
  };
}

const asFence = (value) =>
  `Assessment preamble.\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;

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
  "",
  "### Step 2: Create Test Namespace",
  "",
  "```bash",
  "oc new-project issue-123",
  "```",
].join("\n");

const BAD_CHECKLIST = VALID_CHECKLIST.replace(
  "oc new-project issue-123",
  "oc apply -f <path-to-yaml>"
);

function makeExecFn({
  prJson,
  diff,
  issueBody,
  comments,
  failPrView = false,
} = {}) {
  return async (cmd, args) => {
    const joined = args.join(" ");
    if (joined.includes("pr view")) {
      if (failPrView) {
        throw Object.assign(new Error("gh exited with 1"), {
          code: 1,
          stderr: "HTTP 404: Not Found",
        });
      }
      return {
        stdout: JSON.stringify(prJson ?? { ...PR_JSON, ...(comments ? { labels: [], comments } : {}) }),
      };
    }
    if (joined.includes("pr diff")) {
      return { stdout: diff ?? DIFF };
    }
    if (joined.includes("issue view")) {
      if (issueBody === null) {
        throw Object.assign(new Error("gh exited with 1"), {
          code: 1,
          stderr: "HTTP 404: Not Found",
        });
      }
      return { stdout: issueBody ?? ISSUE_BODY };
    }
    throw new Error(`unexpected exec: ${cmd} ${joined}`);
  };
}

function baseOpts(dir, overrides = {}) {
  const logs = [];
  const opts = {
    prRef: PR_URL,
    preset,
    baseUrl: "https://mock.enmaas.local",
    apiKey: "test-key",
    timeoutMs: 60_000,
    outFile: join(dir, "out.md"),
    stdout: () => {},
    stderr: () => {},
    log: (msg) => logs.push(msg),
    ...overrides,
  };
  return { opts, logs };
}

test("stage header stamps the current PLUGIN_VERSION", async () => {
  const dir = makeDir();
  try {
    const { opts } = baseOpts(dir, {
      execFn: makeExecFn(),
      queryFn: async () => ({ text: VALID_CHECKLIST }),
    });
    const result = await runVerifyStage(opts);
    assert.equal(result.exitCode, 0);
    const written = readFileSync(opts.outFile, "utf8");
    assert.match(
      written,
      new RegExp(
        `ok-prerelease-verification@${PLUGIN_VERSION.replace(/\./g, "\\.")}`
      ),
      "the stage header must carry the live PLUGIN_VERSION, not a frozen literal"
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parsePrRef accepts url and shorthand, rejects garbage", () => {
  assert.deepEqual(parsePrRef(PR_URL), {
    owner: "devfile",
    repo: "devworkspace-operator",
    number: 123,
  });
  assert.deepEqual(parsePrRef(`${PR_URL}/`), {
    owner: "devfile",
    repo: "devworkspace-operator",
    number: 123,
  });
  assert.deepEqual(parsePrRef("devfile/devworkspace-operator#123"), {
    owner: "devfile",
    repo: "devworkspace-operator",
    number: 123,
  });
  for (const garbage of [
    "https://github.com/devfile/devworkspace-operator",
    "devfile#123",
    "",
    "not a ref",
    null,
    undefined,
    "https://gitlab.com/devfile/devworkspace-operator/pull/123",
  ]) {
    assert.equal(parsePrRef(garbage), null, `expected null for ${garbage}`);
  }
});

test("verify happy path writes the checklist and logs progress", async () => {
  const dir = makeDir();
  try {
    const prompts = [];
    const { opts, logs } = baseOpts(dir, {
      execFn: makeExecFn(),
      queryFn: async (model, prompt) => {
        prompts.push({ model, prompt });
        return { text: VALID_CHECKLIST };
      },
    });
    const result = await runVerifyStage(opts);
    assert.equal(result.exitCode, 0);
    const written = readFileSync(opts.outFile, "utf8");
    assert.match(written, /## Pre-Release Verification: PR #123/);
    assert.match(written, /oc new-project issue-123/);
    assert.match(
      written,
      /preset: `hosted`, model: `glm-5\.3`/
    );
    assert.ok(
      logs.some((l) => l.includes("[verify] glm-5.3 started")),
      `expected start log, got: ${logs.join(" | ")}`
    );
    assert.ok(logs.some((l) => l.includes("[verify] done in")));
    assert.ok(prompts[0].prompt.includes("+diff text"));
    assert.ok(prompts[0].prompt.includes("#100 The widget drops its attribute"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readiness happy path renders the report and exits 0 on READY", async () => {
  const dir = makeDir();
  try {
    const { opts } = baseOpts(dir, {
      execFn: makeExecFn({ comments: [{ body: "CI is green" }] }),
      queryFn: async () => ({ text: asFence(makeVerdict()) }),
    });
    const result = await runReadinessStage(opts);
    assert.equal(result.exitCode, 0);
    const written = readFileSync(opts.outFile, "utf8");
    assert.match(written, /## PR Readiness Assessment: PR #123/);
    assert.match(written, /\*\*Overall\*\*: READY/);
    assert.match(written, /#100/);
    assert.match(written, /preset: `hosted`, model: `glm-5\.3`/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readiness NOT READY is a result, not a failure: exit 0", async () => {
  const dir = makeDir();
  try {
    const { opts } = baseOpts(dir, {
      execFn: makeExecFn({ comments: [] }),
      queryFn: async () => ({
        text: asFence(makeVerdict({ 2: { verdict: "fail" } })),
      }),
    });
    const result = await runReadinessStage(opts);
    assert.equal(result.exitCode, 0);
    const written = readFileSync(opts.outFile, "utf8");
    assert.match(written, /\*\*Overall\*\*: NOT READY/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readiness caps comments payload with truncation note", async () => {
  const dir = makeDir();
  try {
    const prompts = [];
    const { opts } = baseOpts(dir, {
      execFn: makeExecFn({
        comments: [{ body: "x".repeat(40_000) }, { body: "y".repeat(20_000) }],
      }),
      queryFn: async (model, prompt) => {
        prompts.push(prompt);
        return { text: asFence(makeVerdict()) };
      },
    });
    const result = await runReadinessStage(opts);
    assert.equal(result.exitCode, 0);
    assert.match(prompts[0], /\[truncated at 30000 chars\]/);
    assert.ok(prompts[0].length < 80_000, "prompt should stay bounded");
    const written = readFileSync(opts.outFile, "utf8");
    assert.match(written, /comments payload truncated/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stage continues with warning when linked issue fetch fails", async () => {
  const dir = makeDir();
  try {
    const prompts = [];
    const { opts } = baseOpts(dir, {
      execFn: makeExecFn({ issueBody: null, comments: [] }),
      queryFn: async (model, prompt) => {
        prompts.push(prompt);
        return { text: asFence(makeVerdict()) };
      },
    });
    const result = await runReadinessStage(opts);
    assert.equal(result.exitCode, 0);
    const written = readFileSync(opts.outFile, "utf8");
    assert.match(written, /linked issue #100 could not be fetched/);
    assert.match(prompts[0], /\(none linked or not accessible\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verify rejects empty diff", async () => {
  const dir = makeDir();
  try {
    const { opts } = baseOpts(dir, {
      execFn: makeExecFn({ diff: "" }),
      queryFn: async () => ({ text: VALID_CHECKLIST }),
    });
    const result = await runVerifyStage(opts);
    assert.equal(result.exitCode, 2);
    assert.match(result.output, /empty diff/i);
    assert.match(result.output, /nothing to verify/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readiness proceeds on empty diff", async () => {
  const dir = makeDir();
  try {
    const { opts } = baseOpts(dir, {
      execFn: makeExecFn({ diff: "", comments: [] }),
      queryFn: async () => ({ text: asFence(makeVerdict()) }),
    });
    const result = await runReadinessStage(opts);
    assert.equal(result.exitCode, 0);
    assert.equal(typeof readFileSync(opts.outFile, "utf8"), "string");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verify retries once on placeholder checklist then exits 3", async () => {
  const dir = makeDir();
  try {
    const outputs = [BAD_CHECKLIST, BAD_CHECKLIST];
    let calls = 0;
    const { opts, logs } = baseOpts(dir, {
      execFn: makeExecFn(),
      queryFn: async () => {
        calls += 1;
        return { text: outputs[calls - 1] };
      },
    });
    const result = await runVerifyStage(opts);
    assert.equal(result.exitCode, 3);
    assert.equal(calls, 2);
    assert.match(result.output, /--- Raw output \(first attempt\) ---/);
    assert.match(result.output, /--- Raw output \(after format retry\) ---/);
    assert.match(result.output, /unresolved placeholder/);
    assert.ok(logs.some((l) => l.includes("[verify] failed in")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verify format retry succeeding exits 0", async () => {
  const dir = makeDir();
  try {
    const outputs = [BAD_CHECKLIST, VALID_CHECKLIST];
    let calls = 0;
    const { opts } = baseOpts(dir, {
      repoPath: dir,
      execFn: makeExecFn(),
      queryFn: async (model, prompt, queryOpts) => {
        calls += 1;
        assert.equal(
          Array.isArray(queryOpts.tools),
          calls === 1,
          "retry must run without tools"
        );
        return { text: outputs[calls - 1] };
      },
    });
    const result = await runVerifyStage(opts);
    assert.equal(result.exitCode, 0);
    assert.equal(calls, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("missing output parent directory exits 2", async () => {
  const dir = makeDir();
  try {
    const { opts } = baseOpts(dir, {
      outFile: join(dir, "missing-dir", "out.md"),
      execFn: makeExecFn(),
      queryFn: async () => ({ text: VALID_CHECKLIST }),
    });
    const result = await runVerifyStage(opts);
    assert.equal(result.exitCode, 2);
    assert.match(result.output, /Output directory does not exist/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("missing ENMAAS_API_KEY exits 3", async () => {
  const dir = makeDir();
  try {
    const { opts } = baseOpts(dir, {
      apiKey: undefined,
      execFn: makeExecFn(),
    });
    const result = await runVerifyStage(opts);
    assert.equal(result.exitCode, 3);
    assert.match(result.output, /Missing ENMAAS_API_KEY/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("invalid --pr ref exits 2 with accepted forms listed", async () => {
  const dir = makeDir();
  try {
    const { opts } = baseOpts(dir, {
      prRef: "https://github.com/devfile/devworkspace-operator",
      execFn: makeExecFn(),
      queryFn: async () => ({ text: VALID_CHECKLIST }),
    });
    const result = await runVerifyStage(opts);
    assert.equal(result.exitCode, 2);
    assert.match(result.output, /Invalid --pr/);
    assert.match(result.output, /<owner>\/<repo>#<number>/);
    const readiness = await runReadinessStage({
      ...opts,
      execFn: makeExecFn({ comments: [] }),
      queryFn: async () => ({ text: asFence(makeVerdict()) }),
    });
    assert.equal(readiness.exitCode, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("missing gh surfaces an actionable message", async () => {
  const dir = makeDir();
  try {
    const { opts } = baseOpts(dir, {
      execFn: async () => {
        throw Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" });
      },
      queryFn: async () => ({ text: VALID_CHECKLIST }),
    });
    const result = await runVerifyStage(opts);
    assert.equal(result.exitCode, 3);
    assert.match(result.output, /gh pr view failed: gh is not installed or not on PATH/);
    assert.match(result.output, /cli\.github\.com/);
    assert.match(result.output, /gh auth login/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gh core fetch failure exits 3 with stderr relayed", async () => {
  const dir = makeDir();
  try {
    const { opts } = baseOpts(dir, {
      execFn: makeExecFn({ failPrView: true }),
      queryFn: async () => ({ text: VALID_CHECKLIST }),
    });
    const result = await runVerifyStage(opts);
    assert.equal(result.exitCode, 3);
    assert.match(result.output, /gh pr view failed/);
    assert.match(result.output, /HTTP 404: Not Found/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("jail absent adds the degraded-mode note to the written file", async () => {
  const dir = makeDir();
  try {
    const prompts = [];
    const { opts } = baseOpts(dir, {
      execFn: makeExecFn(),
      queryFn: async (model, prompt, queryOpts) => {
        prompts.push({ prompt, queryOpts });
        return { text: VALID_CHECKLIST };
      },
    });
    const result = await runVerifyStage(opts);
    assert.equal(result.exitCode, 0);
    const written = readFileSync(opts.outFile, "utf8");
    assert.match(written, /no --repo given/);
    assert.match(written, /\.V\(1\)/);
    assert.match(prompts[0].prompt, /repository is not available for this run/);
    assert.equal(prompts[0].queryOpts.tools, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fetchPrInputs strips comments from prJson and caps payloads", async () => {
  const execFn = makeExecFn({
    comments: [{ body: "c".repeat(35_000) }],
    diff: "d".repeat(70_000),
  });
  const inputs = await fetchPrInputs({
    ref: { owner: "devfile", repo: "devworkspace-operator", number: 123 },
    withComments: true,
    execFn,
  });
  assert.equal(inputs.prJson.comments, undefined);
  assert.match(inputs.comments, /\[truncated at 30000 chars\]/);
  assert.match(inputs.diff, /\[truncated at 60000 chars\]/);
  assert.deepEqual(
    inputs.warnings.filter((w) => w.includes("truncated")).length,
    2
  );
  assert.deepEqual(inputs.issues, [
    { number: 100, text: ISSUE_BODY },
  ]);
});

test("parseLinkedIssues accepts all GitHub closing-keyword forms", async () => {
  const execFn = makeExecFn({
    prJson: {
      ...PR_JSON,
      body: "Fixed: #200\n\nclose #201 and Resolved #202.\n\nFixes #100",
    },
  });
  const inputs = await fetchPrInputs({
    ref: { owner: "devfile", repo: "devworkspace-operator", number: 123 },
    withComments: false,
    execFn,
  });
  assert.deepEqual(
    inputs.issues.map((i) => i.number).sort((a, b) => a - b),
    [100, 200, 201, 202]
  );
});

test("capText places the truncation note on the cut side", async () => {
  const execFn = makeExecFn({
    comments: [{ body: "A".repeat(40_000) }],
    diff: "d".repeat(70_000),
  });
  const inputs = await fetchPrInputs({
    ref: { owner: "devfile", repo: "devworkspace-operator", number: 123 },
    withComments: true,
    execFn,
  });
  // tail mode (comments): the cut is at the start, so the note leads the kept text
  assert.match(
    inputs.comments,
    /^\.\.\. \[truncated at 30000 chars\]\n/
  );
  // head mode (diff): the cut is at the end, so the note trails the kept text
  assert.match(
    inputs.diff,
    /\n\.\.\. \[truncated at 60000 chars\]$/
  );
});

test("fetchPrInputs caps the PR body after parsing linked issues", async () => {
  const longBody = `Huge body.\n\nFixes #100\n\n${"bloat ".repeat(10_000)}`;
  const execFn = makeExecFn({
    prJson: { ...PR_JSON, body: longBody },
    comments: [],
  });
  const inputs = await fetchPrInputs({
    ref: { owner: "devfile", repo: "devworkspace-operator", number: 123 },
    withComments: false,
    execFn,
  });
  assert.ok(inputs.prJson.body.length <= 31_000, "body must be capped");
  assert.match(inputs.prJson.body, /\[truncated at 30000 chars\]/);
  assert.ok(
    inputs.warnings.some((w) => w.includes("PR body truncated")),
    "expected a body-truncation warning"
  );
  assert.deepEqual(
    inputs.issues.map((i) => i.number),
    [100],
    "linked issues must be parsed from the raw body before the cap"
  );
});

test("fetchPrInputs caps the linked-issue count and warns about the rest", async () => {
  const references = [100, 101, 102, 103, 104, 105, 106]
    .map((n) => `Fixes #${n}`)
    .join("\n");
  const seenIssues = [];
  const execFn = async (cmd, args) => {
    const joined = args.join(" ");
    if (joined.includes("pr view")) {
      return {
        stdout: JSON.stringify({ ...PR_JSON, body: references }),
      };
    }
    if (joined.includes("pr diff")) {
      return { stdout: DIFF };
    }
    if (joined.includes("issue view")) {
      seenIssues.push(Number(args[2]));
      return { stdout: `issue body ${args[2]}` };
    }
    throw new Error(`unexpected exec: ${cmd} ${joined}`);
  };
  const inputs = await fetchPrInputs({
    ref: { owner: "devfile", repo: "devworkspace-operator", number: 123 },
    withComments: false,
    execFn,
  });
  assert.deepEqual(seenIssues, [100, 101, 102, 103, 104]);
  assert.equal(inputs.issues.length, 5);
  assert.ok(
    inputs.warnings.some((w) => /linked issues.*capped at 5/i.test(w)),
    "expected a linked-issue count warning"
  );
  assert.match(
    inputs.warnings.find((w) => /capped at 5/i.test(w)),
    /#105|#106/
  );
});
