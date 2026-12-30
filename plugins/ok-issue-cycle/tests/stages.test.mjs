import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, resolvePreset } from "../lib/config.mjs";
import {
  MAX_REVIEW_DIFF_CHARS,
  PLAN_FORMAT_CONTRACT,
  buildPlanPrompt,
  buildReviewPrompt,
  buildSpecPrompt,
  buildTestReviewPrompt,
  extractTrailingJson,
  parseVerdict,
  validatePlan,
} from "../lib/prompts.mjs";
import * as stages from "../lib/stages.mjs";

const { runPlanStage, runReviewStage, runSpecStage, runTestReviewStage } = stages;

const preset = resolvePreset(
  loadConfig({ env: { OK_ISSUE_CYCLE_HOME: join(tmpdir(), "ok-issue-cycle-none") }, stderr: () => {} })
);

const VALID_PLAN = [
  "# Demo Implementation Plan",
  "",
  "## Global Constraints",
  "- Sign every commit.",
  "",
  "### Task 1: Add widget",
  "",
  "- [ ] **Step 1: Write the failing test**",
  "- [ ] **Step 2: Run the test to verify it fails**",
  "- [ ] **Step 3: Implement the minimal code**",
  "- [ ] **Step 4: Run the test to verify it passes**",
  '- [ ] **Step 5: Commit** — `git commit -s -m "feat: widget"`',
].join("\n");

const APPROVE = {
  verdict: "approve",
  findings: [],
  summary: "Looks good.",
};
const CHANGES = {
  verdict: "changes-requested",
  findings: [
    {
      severity: "important",
      file: "src/a.js",
      line: 3,
      issue: "Missing null check",
      suggestion: "Guard the input",
    },
  ],
  summary: "One issue.",
};
const asFence = (obj) => `Review notes.\n\`\`\`json\n${JSON.stringify(obj)}\n\`\`\``;

function sink() {
  const chunks = [];
  return { write: (s) => chunks.push(s), text: () => chunks.join("") };
}

function makeEnv(fn) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "ok-issue-cycle-stages-"));
    try {
      writeFileSync(join(dir, "issue.json"), '{"number":7,"title":"Do it"}');
      writeFileSync(join(dir, "verdict.md"), "# Verdict\nGo with A.");
      writeFileSync(join(dir, "spec.md"), "# Spec\nBody");
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

function scripted(responses) {
  const calls = [];
  const queryFn = async (model, prompt, qopts) => {
    calls.push({ model, prompt, qopts });
    const next = responses[Math.min(calls.length - 1, responses.length - 1)];
    if (next instanceof Error) {
      throw next;
    }
    return { text: next };
  };
  return { queryFn, calls };
}

function base(dir, extra = {}) {
  return {
    repoPath: dir,
    preset,
    baseUrl: "https://example.invalid",
    apiKey: "k",
    timeoutMs: 1000,
    stdout: sink(),
    stderr: sink(),
    ...extra,
  };
}

test("PLAN_FORMAT_CONTRACT itself satisfies validatePlan", () => {
  assert.deepEqual(validatePlan(PLAN_FORMAT_CONTRACT), { ok: true });
  assert.deepEqual(validatePlan(VALID_PLAN), { ok: true });
});

test("validatePlan names the missing structural element", () => {
  assert.match(validatePlan("nothing here").reason, /Task N/);
  assert.match(validatePlan("### Task 1: x\nno steps").reason, /checkbox/);
  assert.match(validatePlan("### Task 1: x\n- [ ] do it").reason, /failing-test-first/);
  assert.match(
    validatePlan("### Task 1: x\n- [ ] write failing test").reason,
    /git commit -s/
  );
});

test("validatePlan failing-test marker uses word boundaries", () => {
  const steps = [
    "### Task 1: x",
    "- [ ] Add a hundred items and handle the redirect for the sacred path",
    '- [ ] Commit with `git commit -s -m "x"`',
  ].join("\n");
  const rejected = validatePlan(steps);
  assert.equal(rejected.ok, false);
  assert.match(rejected.reason, /failing-test-first/);

  const red = [
    "### Task 1: x",
    "- [ ] RED: run it to verify it fails",
    '- [ ] Commit with `git commit -s -m "x"`',
  ].join("\n");
  assert.deepEqual(validatePlan(red), { ok: true });
  assert.deepEqual(validatePlan(red.replace("RED", "red")), { ok: true });

  const failingTest = steps.replace(
    "Add a hundred items",
    "Write the failing test, then add a hundred items"
  );
  assert.deepEqual(validatePlan(failingTest), { ok: true });
});

test("extractTrailingJson handles fenced, bare and absent JSON", () => {
  assert.deepEqual(extractTrailingJson('text\n```json\n{"a":1}\n```\n'), { a: 1 });
  assert.deepEqual(extractTrailingJson('{"a":2}'), { a: 2 });
  assert.equal(extractTrailingJson("plain text"), null);
  assert.equal(extractTrailingJson('```json\n{"a":1}\n```\ntrailing prose'), null);
  assert.equal(extractTrailingJson('```json\n{bad\n```'), null);
});

test("extractTrailingJson ignores earlier tagged code blocks before the final json block", () => {
  const text = [
    "Example of the problem:",
    "```js",
    "const x = 1;",
    "```",
    "Some prose between blocks.",
    "```json",
    JSON.stringify(APPROVE),
    "```",
    "",
  ].join("\n");
  assert.deepEqual(extractTrailingJson(text), APPROVE);
  assert.equal(parseVerdict(text).ok, true);
  const untaggedFirst = "```\nplain\n```\ntext\n```json\n" + JSON.stringify(APPROVE) + "\n```";
  assert.deepEqual(extractTrailingJson(untaggedFirst), APPROVE);
  assert.equal(extractTrailingJson("```js\n{\"a\":1}\n```"), null);
});

test("parseVerdict accepts valid shapes and rejects wrong ones", () => {
  assert.equal(parseVerdict(asFence(APPROVE)).ok, true);
  assert.deepEqual(parseVerdict(asFence(CHANGES)).verdict, CHANGES);
  const bad = (patch) => parseVerdict(asFence({ ...APPROVE, ...patch }));
  assert.equal(bad({ verdict: "approved" }).ok, false);
  assert.equal(bad({ findings: {} }).ok, false);
  assert.equal(bad({ summary: undefined }).ok, false);
  assert.equal(bad({ findings: [{ severity: "major", file: "a", issue: "x" }] }).ok, false);
  assert.equal(bad({ findings: [{ severity: "minor", file: "a", issue: "x", line: 0 }] }).ok, false);
  assert.equal(bad({ findings: ["nope"] }).ok, false);
});

test("prompts embed jail tool descriptions and the verdict schema", () => {
  const tools = [
    { name: "read_file", description: "Read a file.", input_schema: { type: "object" } },
  ];
  assert.match(buildSpecPrompt({ issue: "I", verdict: "V", tools }), /`read_file`: Read a file\./);
  assert.match(buildPlanPrompt({ sourceKind: "issue", sourceText: "S", tools }), /no separate design spec/);
  assert.match(buildPlanPrompt({ sourceKind: "spec", sourceText: "S", tools }), /### Design Specification/);
  const review = buildReviewPrompt({ diff: "d", task: "T", tools });
  assert.match(review, /changes-requested/);
  assert.match(review, /tests-after-implementation/);
  assert.match(review, /### Task Description\nT/);
});

test(
  "runPlanStage happy path writes outFile and echoes content",
  makeEnv(async (dir) => {
    const { queryFn, calls } = scripted([VALID_PLAN]);
    const outFile = join(dir, "plan.md");
    const opts = base(dir, { specFile: join(dir, "spec.md"), outFile, queryFn });
    const res = await runPlanStage(opts);
    assert.equal(res.exitCode, 0);
    assert.equal(readFileSync(outFile, "utf8").trim(), VALID_PLAN);
    assert.equal(opts.stdout.text().trim(), VALID_PLAN);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].model, preset.planner);
    assert.equal(calls[0].qopts.tools.length, 3);
    assert.equal(typeof calls[0].qopts.executeTool, "function");
    assert.match(calls[0].prompt, /### Design Specification\n# Spec/);
  })
);

test(
  "runPlanStage with --issue derives sourceKind issue and strips an outer fence",
  makeEnv(async (dir) => {
    const { queryFn, calls } = scripted(["```markdown\n" + VALID_PLAN + "\n```"]);
    const outFile = join(dir, "plan.md");
    const res = await runPlanStage(base(dir, { issueFile: join(dir, "issue.json"), outFile, queryFn }));
    assert.equal(res.exitCode, 0);
    assert.match(calls[0].prompt, /### Issue\n\{"number":7/);
    assert.equal(readFileSync(outFile, "utf8").trim(), VALID_PLAN);
  })
);

test(
  "runPlanStage retries once with the raw output, then succeeds",
  makeEnv(async (dir) => {
    const lacking = "### Task 1: x\nWrite a failing test and git commit -s it.";
    const { queryFn, calls } = scripted([lacking, VALID_PLAN]);
    const outFile = join(dir, "plan.md");
    const res = await runPlanStage(base(dir, { specFile: join(dir, "spec.md"), outFile, queryFn }));
    assert.equal(res.exitCode, 0);
    assert.equal(calls.length, 2);
    assert.match(calls[1].prompt, /did not match the required plan format/);
    assert.ok(calls[1].prompt.includes(lacking));
    assert.match(calls[1].prompt, /checkbox/);
    assert.equal(calls[1].qopts.tools, undefined);
    assert.equal(readFileSync(outFile, "utf8").trim(), VALID_PLAN);
  })
);

test(
  "runPlanStage exits 3 with raw output after retry is exhausted and writes nothing",
  makeEnv(async (dir) => {
    const { queryFn, calls } = scripted(["FIRST-RAW", "SECOND-RAW"]);
    const outFile = join(dir, "plan.md");
    const opts = base(dir, { specFile: join(dir, "spec.md"), outFile, queryFn });
    const res = await runPlanStage(opts);
    assert.equal(res.exitCode, 3);
    assert.equal(calls.length, 2);
    assert.match(res.output, /FIRST-RAW/);
    assert.match(res.output, /SECOND-RAW/);
    assert.match(opts.stderr.text(), /SECOND-RAW/);
    assert.equal(existsSync(outFile), false);
  })
);

test(
  "runPlanStage requires exactly one of --spec / --issue",
  makeEnv(async (dir) => {
    const { queryFn, calls } = scripted([VALID_PLAN]);
    const neither = await runPlanStage(base(dir, { outFile: join(dir, "p.md"), queryFn }));
    assert.equal(neither.exitCode, 2);
    const both = await runPlanStage(
      base(dir, {
        specFile: join(dir, "spec.md"),
        issueFile: join(dir, "issue.json"),
        outFile: join(dir, "p.md"),
        queryFn,
      })
    );
    assert.equal(both.exitCode, 2);
    assert.equal(calls.length, 0);
  })
);

test(
  "runPlanStage exits 2 naming an unreadable input file",
  makeEnv(async (dir) => {
    const missing = join(dir, "nope.md");
    const { queryFn, calls } = scripted([VALID_PLAN]);
    const res = await runPlanStage(base(dir, { specFile: missing, outFile: join(dir, "p.md"), queryFn }));
    assert.equal(res.exitCode, 2);
    assert.ok(res.output.includes(missing));
    assert.equal(calls.length, 0);
  })
);

test(
  "document stages exit 3 without a key when no queryFn is injected, and on transport failure",
  makeEnv(async (dir) => {
    const noKey = await runPlanStage(
      base(dir, { specFile: join(dir, "spec.md"), outFile: join(dir, "p.md"), apiKey: "" })
    );
    assert.equal(noKey.exitCode, 3);
    assert.match(noKey.output, /ENMAAS_API_KEY/);

    const { queryFn } = scripted([new Error("EnMaaS request to x failed: HTTP 502")]);
    const down = await runPlanStage(
      base(dir, { specFile: join(dir, "spec.md"), outFile: join(dir, "p.md"), queryFn })
    );
    assert.equal(down.exitCode, 3);
    assert.match(down.output, /HTTP 502/);
  })
);

test(
  "runSpecStage happy path writes outFile and echoes content",
  makeEnv(async (dir) => {
    const spec = "# Demo Design\n\n## Goal\nDo the thing.";
    const { queryFn, calls } = scripted([spec]);
    const outFile = join(dir, "spec-out.md");
    const opts = base(dir, {
      issueFile: join(dir, "issue.json"),
      verdictFile: join(dir, "verdict.md"),
      outFile,
      queryFn,
    });
    const res = await runSpecStage(opts);
    assert.equal(res.exitCode, 0);
    assert.equal(readFileSync(outFile, "utf8").trim(), spec);
    assert.equal(opts.stdout.text().trim(), spec);
    assert.equal(calls[0].model, preset.planner);
    assert.match(calls[0].prompt, /### Council Verdict\n# Verdict/);
    assert.match(calls[0].prompt, /"title":"Do it"/);
  })
);

test(
  "runSpecStage narrates model start and completion through the log option",
  makeEnv(async (dir) => {
    const spec = "# Demo Design\n\n## Goal\nDo the thing.";
    const { queryFn } = scripted([spec]);
    const events = [];
    const res = await runSpecStage(
      base(dir, {
        issueFile: join(dir, "issue.json"),
        verdictFile: join(dir, "verdict.md"),
        outFile: join(dir, "spec-out.md"),
        queryFn,
        log: (msg) => events.push(msg),
      })
    );
    assert.equal(res.exitCode, 0);
    assert.equal(events.length, 2);
    assert.equal(events[0], `[spec] ${preset.planner.name} started`);
    assert.match(events[1], /^\[spec\] done in \d+s$/);
  })
);

test(
  "runSpecStage exits 2 on a missing verdict file and 3 on a heading-less spec",
  makeEnv(async (dir) => {
    const { queryFn } = scripted(["no headings at all"]);
    const missing = join(dir, "no-verdict.md");
    const res = await runSpecStage(
      base(dir, { issueFile: join(dir, "issue.json"), verdictFile: missing, outFile: join(dir, "s.md"), queryFn })
    );
    assert.equal(res.exitCode, 2);
    assert.ok(res.output.includes(missing));

    const bad = await runSpecStage(
      base(dir, {
        issueFile: join(dir, "issue.json"),
        verdictFile: join(dir, "verdict.md"),
        outFile: join(dir, "s.md"),
        queryFn,
      })
    );
    assert.equal(bad.exitCode, 3);
  })
);

const gitReturning = (diff) => async (cmd, args, o) => {
  assert.equal(cmd, "git");
  assert.equal(args[0], "diff");
  assert.ok(args.includes("main..HEAD"));
  assert.ok(o.cwd);
  return { stdout: diff, stderr: "" };
};

test(
  "runReviewStage approve exits 0 and prints verdict JSON; changes-requested exits 1",
  makeEnv(async (dir) => {
    const approve = scripted([asFence(APPROVE)]);
    const opts = base(dir, {
      range: "main..HEAD",
      task: "Add widget",
      queryFn: approve.queryFn,
      execFn: gitReturning("diff --git a/x b/x\n+x"),
    });
    const res = await runReviewStage(opts);
    assert.equal(res.exitCode, 0);
    assert.deepEqual(JSON.parse(opts.stdout.text()), APPROVE);
    assert.equal(approve.calls[0].model, preset.reviewer);
    assert.match(approve.calls[0].prompt, /Add widget/);
    assert.match(approve.calls[0].prompt, /\+x/);

    const changes = scripted([asFence(CHANGES)]);
    const opts2 = base(dir, {
      range: "main..HEAD",
      queryFn: changes.queryFn,
      execFn: gitReturning("diff --git a/x b/x\n+x"),
    });
    const res2 = await runReviewStage(opts2);
    assert.equal(res2.exitCode, 1);
    assert.deepEqual(JSON.parse(opts2.stdout.text()), CHANGES);
  })
);

test(
  "runReviewStage narrates reviewer start and completion through the log option",
  makeEnv(async (dir) => {
    const { queryFn } = scripted([asFence(APPROVE)]);
    const events = [];
    const res = await runReviewStage(
      base(dir, {
        range: "main..HEAD",
        queryFn,
        execFn: gitReturning("diff --git a/x b/x\n+x"),
        log: (msg) => events.push(msg),
      })
    );
    assert.equal(res.exitCode, 0);
    assert.equal(events.length, 2);
    assert.equal(events[0], `[review] ${preset.reviewer.name} started`);
    assert.match(events[1], /^\[review\] done in \d+s$/);
  })
);

test(
  "runReviewStage narrates a failed review with elapsed time before exiting 3",
  makeEnv(async (dir) => {
    const wrong = asFence({ ...APPROVE, verdict: "approved" });
    const { queryFn } = scripted([wrong, wrong]);
    const events = [];
    const res = await runReviewStage(
      base(dir, {
        range: "main..HEAD",
        queryFn,
        execFn: gitReturning("diff --git a/x b/x\n+x"),
        log: (msg) => events.push(msg),
      })
    );
    assert.equal(res.exitCode, 3);
    assert.equal(events.length, 2);
    assert.equal(events[0], `[review] ${preset.reviewer.name} started`);
    assert.match(events[1], /^\[review\] failed in \d+s: /);
  })
);

test(
  "runReviewStage retries a parseable-but-wrong verdict, then exits 3",
  makeEnv(async (dir) => {
    const wrong = asFence({ ...APPROVE, verdict: "approved" });
    const { queryFn, calls } = scripted([wrong, wrong]);
    const opts = base(dir, {
      range: "main..HEAD",
      queryFn,
      execFn: gitReturning("diff --git a/x b/x\n+x"),
    });
    const res = await runReviewStage(opts);
    assert.equal(res.exitCode, 3);
    assert.equal(calls.length, 2);
    assert.ok(calls[1].prompt.includes('"verdict":"approved"'));
    assert.match(calls[1].prompt, /verdict/);
    assert.match(res.output, /approved/);
    assert.equal(opts.stdout.text(), "");
  })
);

test(
  "runReviewStage recovers when the retry yields a valid verdict",
  makeEnv(async (dir) => {
    const { queryFn, calls } = scripted([
      asFence({ ...APPROVE, findings: {} }),
      asFence(APPROVE),
    ]);
    const res = await runReviewStage(
      base(dir, { range: "main..HEAD", queryFn, execFn: gitReturning("d\n+x") })
    );
    assert.equal(res.exitCode, 0);
    assert.equal(calls.length, 2);
  })
);

test(
  "runReviewStage shares one deadline across the first query and the format retry",
  makeEnv(async (dir) => {
    const seen = [];
    let n = 0;
    const queryFn = async (model, prompt, qopts) => {
      seen.push(qopts.timeoutMs);
      n += 1;
      if (n === 1) {
        await new Promise((r) => setTimeout(r, 120));
        return { text: asFence({ ...APPROVE, findings: {} }) };
      }
      return { text: asFence(APPROVE) };
    };
    const res = await runReviewStage(
      base(dir, { range: "main..HEAD", queryFn, execFn: gitReturning("d\n+x"), timeoutMs: 1000 })
    );
    assert.equal(res.exitCode, 0);
    assert.equal(seen.length, 2);
    assert.equal(seen[0], 1000);
    assert.ok(seen[1] <= 880, `retry timeout ${seen[1]} should be reduced by elapsed time`);
    assert.ok(seen[1] > 0);
  })
);

test(
  "runReviewStage exits 3 without a retry when the first query consumed the whole budget",
  makeEnv(async (dir) => {
    let n = 0;
    const queryFn = async () => {
      n += 1;
      await new Promise((r) => setTimeout(r, 60));
      return { text: asFence({ ...APPROVE, findings: {} }) };
    };
    const res = await runReviewStage(
      base(dir, { range: "main..HEAD", queryFn, execFn: gitReturning("d\n+x"), timeoutMs: 30 })
    );
    assert.equal(res.exitCode, 3);
    assert.match(res.output, /timed out/);
    assert.equal(n, 1);
  })
);

test(
  "runReviewStage exits 2 on an empty diff and on a failing git diff",
  makeEnv(async (dir) => {
    const { queryFn, calls } = scripted([asFence(APPROVE)]);
    const empty = await runReviewStage(
      base(dir, { range: "main..HEAD", queryFn, execFn: async () => "" })
    );
    assert.equal(empty.exitCode, 2);
    assert.match(empty.output, /No changes in range main\.\.HEAD/);

    const broken = await runReviewStage(
      base(dir, {
        range: "main..HEAD",
        queryFn,
        execFn: async () => {
          throw Object.assign(new Error("exit 128"), { code: 128, stderr: "bad revision" });
        },
      })
    );
    assert.equal(broken.exitCode, 2);
    assert.match(broken.output, /bad revision/);

    const flag = await runReviewStage(
      base(dir, { range: "--output=x", queryFn, execFn: async () => "d" })
    );
    assert.equal(flag.exitCode, 2);
    assert.equal(calls.length, 0);
  })
);

test(
  "runReviewStage caps an oversized diff with a truncation notice",
  makeEnv(async (dir) => {
    const { queryFn, calls } = scripted([asFence(APPROVE)]);
    const huge = `diff --git a/x b/x\n${"+".repeat(MAX_REVIEW_DIFF_CHARS + 5000)}TAIL-MARKER`;
    const res = await runReviewStage(
      base(dir, { range: "main..HEAD", queryFn, execFn: gitReturning(huge) })
    );
    assert.equal(res.exitCode, 0);
    assert.match(calls[0].prompt, /Diff truncated at 200000 characters/);
    assert.equal(calls[0].prompt.includes("TAIL-MARKER"), false);
    assert.ok(calls[0].prompt.length < MAX_REVIEW_DIFF_CHARS + 20_000);

    const small = scripted([asFence(APPROVE)]);
    await runReviewStage(
      base(dir, { range: "main..HEAD", queryFn: small.queryFn, execFn: gitReturning("d\n+x") })
    );
    assert.equal(/Diff truncated/.test(small.calls[0].prompt), false);
  })
);

test(
  "runReviewStage exits 3 on transport failure and timeout",
  makeEnv(async (dir) => {
    for (const message of [
      "EnMaaS request to m failed: connect ECONNREFUSED",
      "EnMaaS request to m failed: The operation timed out after 1000ms",
    ]) {
      const { queryFn, calls } = scripted([new Error(message)]);
      const opts = base(dir, {
        range: "main..HEAD",
        queryFn,
        execFn: gitReturning("d\n+x"),
      });
      const res = await runReviewStage(opts);
      assert.equal(res.exitCode, 3);
      assert.ok(res.output.includes(message));
      assert.equal(calls.length, 1);
      assert.equal(opts.stdout.text(), "");
    }
  })
);

test(
  "runReviewStage exits 2 for an unusable repo path",
  async () => {
    const res = await runReviewStage({
      repoPath: join(tmpdir(), "ok-issue-cycle-does-not-exist"),
      range: "a..b",
      preset,
      queryFn: async () => ({ text: "" }),
      execFn: async () => "d",
      stdout: sink(),
      stderr: sink(),
    });
    assert.equal(res.exitCode, 2);
  }
);

const gitDiff = async () => ({ stdout: "diff --git a/x b/x\n+x", stderr: "" });
const finding = (severity) => ({
  severity,
  file: "src/a.js",
  line: 1,
  issue: `${severity} issue`,
});

test("parseVerdict coerces approve with critical/important findings", () => {
  for (const severity of ["critical", "important"]) {
    const parsed = parseVerdict(
      asFence({ ...APPROVE, findings: [finding(severity), finding("minor")] })
    );
    assert.equal(parsed.ok, true);
    assert.equal(parsed.verdict.verdict, "changes-requested");
    assert.equal(parsed.verdict.findings.length, 2);
    assert.match(
      parsed.note,
      /approve verdict contradicts 1 critical\/important findings; treating as changes-requested/
    );
  }
  const two = parseVerdict(
    asFence({ ...APPROVE, findings: [finding("critical"), finding("important")] })
  );
  assert.match(two.note, /contradicts 2 critical/);
});

test("parseVerdict leaves approve with minors only, and changes-requested, unchanged", () => {
  const minors = parseVerdict(asFence({ ...APPROVE, findings: [finding("minor")] }));
  assert.equal(minors.verdict.verdict, "approve");
  assert.equal(minors.note, undefined);
  const none = parseVerdict(asFence(APPROVE));
  assert.equal(none.verdict.verdict, "approve");
  assert.equal(none.note, undefined);
  const cr = parseVerdict(
    asFence({ ...CHANGES, findings: [finding("critical")] })
  );
  assert.equal(cr.verdict.verdict, "changes-requested");
  assert.equal(cr.note, undefined);
});

test(
  "runReviewStage treats approve + critical/important as changes-requested with a stderr note",
  makeEnv(async (dir) => {
    for (const severity of ["critical", "important"]) {
      const payload = { ...APPROVE, findings: [finding(severity)] };
      const { queryFn, calls } = scripted([asFence(payload)]);
      const opts = base(dir, { range: "main..HEAD", queryFn, execFn: gitDiff });
      const res = await runReviewStage(opts);
      assert.equal(res.exitCode, 1);
      assert.equal(calls.length, 1);
      assert.equal(JSON.parse(opts.stdout.text()).verdict, "changes-requested");
      assert.match(
        opts.stderr.text(),
        /approve verdict contradicts 1 critical\/important findings; treating as changes-requested/
      );
    }
  })
);

test(
  "runReviewStage keeps approve with minors only and prints no note",
  makeEnv(async (dir) => {
    const { queryFn } = scripted([asFence({ ...APPROVE, findings: [finding("minor")] })]);
    const opts = base(dir, { range: "main..HEAD", queryFn, execFn: gitDiff });
    const res = await runReviewStage(opts);
    assert.equal(res.exitCode, 0);
    assert.equal(JSON.parse(opts.stdout.text()).verdict, "approve");
    assert.equal(opts.stderr.text(), "");
  })
);

test(
  "runReviewStage changes-requested + critical is unchanged and prints no note",
  makeEnv(async (dir) => {
    const { queryFn } = scripted([asFence({ ...CHANGES, findings: [finding("critical")] })]);
    const opts = base(dir, { range: "main..HEAD", queryFn, execFn: gitDiff });
    const res = await runReviewStage(opts);
    assert.equal(res.exitCode, 1);
    assert.equal(opts.stderr.text(), "");
  })
);

test(
  "runReviewStage takes a verdict that follows an earlier code example without a retry",
  makeEnv(async (dir) => {
    const text = `Example:\n\`\`\`js\nconst x = 1;\n\`\`\`\n${asFence(APPROVE)}`;
    const { queryFn, calls } = scripted([text]);
    const res = await runReviewStage(
      base(dir, { range: "main..HEAD", queryFn, execFn: gitDiff })
    );
    assert.equal(res.exitCode, 0);
    assert.equal(calls.length, 1);
  })
);

test(
  "document stages leave a missing output directory untouched and exit 2 naming it",
  makeEnv(async (dir) => {
    const missingDir = join(dir, "not", "yet");
    const outFile = join(missingDir, "out.md");
    const plan = scripted([VALID_PLAN]);
    const planRes = await runPlanStage(
      base(dir, { specFile: join(dir, "spec.md"), outFile, queryFn: plan.queryFn })
    );
    assert.equal(planRes.exitCode, 2);
    assert.ok(planRes.output.includes(missingDir));
    assert.equal(plan.calls.length, 0);

    const spec = scripted(["# Spec\nBody"]);
    const specRes = await runSpecStage(
      base(dir, {
        issueFile: join(dir, "issue.json"),
        verdictFile: join(dir, "verdict.md"),
        outFile,
        queryFn: spec.queryFn,
      })
    );
    assert.equal(specRes.exitCode, 2);
    assert.ok(specRes.output.includes(missingDir));
    assert.equal(spec.calls.length, 0);
    assert.equal(existsSync(join(dir, "not")), false);
  })
);

test(
  "document stages exit 2 when the output parent is a file, not a directory",
  makeEnv(async (dir) => {
    const { queryFn, calls } = scripted([VALID_PLAN]);
    const res = await runPlanStage(
      base(dir, {
        specFile: join(dir, "spec.md"),
        outFile: join(dir, "spec.md", "plan.md"),
        queryFn,
      })
    );
    assert.equal(res.exitCode, 2);
    assert.equal(calls.length, 0);
  })
);

test(
  "runReviewStage separates git exit failures (2) from git execution failures (3)",
  makeEnv(async (dir) => {
    const { queryFn, calls } = scripted([asFence(APPROVE)]);
    const run = (err) =>
      runReviewStage(
        base(dir, {
          range: "main..HEAD",
          queryFn,
          execFn: async () => {
            throw err;
          },
        })
      );
    const badRevision = await run(
      Object.assign(new Error("exit 128"), { code: 128, stderr: "bad revision" })
    );
    assert.equal(badRevision.exitCode, 2);

    const timeout = await run(
      Object.assign(new Error("git timed out after 60000ms"), {
        killed: true,
        signal: "SIGTERM",
        code: null,
      })
    );
    assert.equal(timeout.exitCode, 3);
    assert.match(timeout.output, /timed out/);

    const missingGit = await run(
      Object.assign(new Error("spawn git ENOENT"), { code: "ENOENT" })
    );
    assert.equal(missingGit.exitCode, 3);
    assert.match(missingGit.output, /ENOENT/);
    assert.equal(calls.length, 0);
  })
);

function nodeExec(script, opts = {}) {
  return stages.defaultExecFn(process.execPath, ["-e", script], opts);
}

test("defaultExecFn retains only the stdout prefix, drains the rest, and checks exit status", async () => {
  assert.equal(typeof stages.defaultExecFn, "function");
  const flood = "process.stdout.write('x'.repeat(5_000_000));";
  const ok = await nodeExec(flood, { maxStdoutChars: 1000 });
  assert.equal(ok.stdout.length, 1000);

  const full = await nodeExec("process.stdout.write('abc')");
  assert.equal(full.stdout, "abc");

  await assert.rejects(
    nodeExec(`${flood}process.stderr.write('boom');process.exitCode=3;`, { maxStdoutChars: 10 }),
    (err) => err.code === 3 && /boom/.test(err.stderr)
  );
  await assert.rejects(
    nodeExec("setInterval(() => {}, 1000)", { timeout: 150 }),
    (err) => err.killed === true && /timed out/.test(err.message)
  );
  await assert.rejects(
    stages.defaultExecFn("ok-issue-cycle-no-such-binary", []),
    (err) => err.code === "ENOENT"
  );
});

function makeGitRepo(dir) {
  const git = (...args) =>
    execFileSync(
      "git",
      ["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args],
      { cwd: dir, stdio: "pipe" }
    );
  git("init", "-q");
  writeFileSync(join(dir, "seed.txt"), "seed\n");
  git("add", ".");
  git("commit", "-q", "-m", "seed");
  return git;
}

test(
  "runReviewStage streams a huge real git diff, retaining only the capped prefix",
  makeEnv(async (dir) => {
    const git = makeGitRepo(dir);
    const lines = Array.from({ length: 12_000 }, (_, i) => `line-${i}-${"y".repeat(60)}`);
    lines.push("TAIL-MARKER");
    writeFileSync(join(dir, "big.txt"), `${lines.join("\n")}\n`);
    git("add", ".");
    git("commit", "-q", "-m", "big");

    let captured = null;
    const execFn = async (cmd, args, o) => {
      assert.equal(o.maxStdoutChars, MAX_REVIEW_DIFF_CHARS + 1);
      captured = await stages.defaultExecFn(cmd, args, o);
      return captured;
    };
    const { queryFn, calls } = scripted([asFence(APPROVE)]);
    const res = await runReviewStage(
      base(dir, { range: "HEAD~1..HEAD", queryFn, execFn })
    );
    assert.equal(res.exitCode, 0);
    assert.equal(captured.stdout.length, MAX_REVIEW_DIFF_CHARS + 1);
    assert.match(calls[0].prompt, /Diff truncated at 200000 characters/);
    assert.equal(calls[0].prompt.includes("TAIL-MARKER"), false);
  })
);

test(
  "runReviewStage with the default git runner: bad revision exits 2, no changes exits 2",
  makeEnv(async (dir) => {
    makeGitRepo(dir);
    const { queryFn, calls } = scripted([asFence(APPROVE)]);
    const bad = await runReviewStage(
      base(dir, { range: "no-such-rev..HEAD", queryFn })
    );
    assert.equal(bad.exitCode, 2);
    const same = await runReviewStage(base(dir, { range: "HEAD..HEAD", queryFn }));
    assert.equal(same.exitCode, 2);
    assert.match(same.output, /No changes in range HEAD\.\.HEAD/);
    assert.equal(calls.length, 0);
  })
);

test("buildTestReviewPrompt scopes the tester to test quality only", () => {
  const tools = [
    { name: "read_file", description: "Read a file", usage: "read_file <path>" },
  ];
  const prompt = buildTestReviewPrompt({ diff: "d", task: "T", tools });
  assert.match(prompt, /You are the tester/);
  assert.match(prompt, /Assess ONLY the test quality/);
  assert.match(prompt, /acceptance criteri/i);
  assert.match(prompt, /Edge-case coverage/);
  assert.match(prompt, /RED/);
  assert.doesNotMatch(prompt, /Spec compliance/);
  assert.doesNotMatch(prompt, /Security: injection/);
  assert.match(prompt, /read_file/);
  assert.match(prompt, /### Task Description\nT/);
  assert.match(prompt, /### Unified Diff\nd/);
  assert.match(
    prompt,
    /```json\n\n\{"verdict":"approve","findings":\[\],"summary":"\.\.\."\}\n\n```/
  );
  const oversized = buildTestReviewPrompt({
    diff: "x".repeat(MAX_REVIEW_DIFF_CHARS + 10),
    task: "T",
    tools: [],
  });
  assert.match(oversized, /Diff truncated at/);
});

test(
  "runTestReviewStage approve exits 0 and prints verdict JSON; changes-requested exits 1",
  makeEnv(async (dir) => {
    const approve = scripted([asFence(APPROVE)]);
    const opts = base(dir, {
      range: "main..HEAD",
      task: "Add widget",
      queryFn: approve.queryFn,
      execFn: gitReturning("diff --git a/x b/x\n+x"),
    });
    const res = await runTestReviewStage(opts);
    assert.equal(res.exitCode, 0);
    assert.deepEqual(JSON.parse(opts.stdout.text()), APPROVE);
    assert.equal(approve.calls[0].model, preset.tester);
    assert.match(approve.calls[0].prompt, /Add widget/);
    assert.match(approve.calls[0].prompt, /\+x/);

    const changes = scripted([asFence(CHANGES)]);
    const opts2 = base(dir, {
      range: "main..HEAD",
      queryFn: changes.queryFn,
      execFn: gitReturning("diff --git a/x b/x\n+x"),
    });
    const res2 = await runTestReviewStage(opts2);
    assert.equal(res2.exitCode, 1);
    assert.deepEqual(JSON.parse(opts2.stdout.text()), CHANGES);
  })
);

test(
  "runTestReviewStage narrates tester start/done; empty range exits 2 before querying",
  makeEnv(async (dir) => {
    let queryCount = 0;
    const { queryFn } = scripted([asFence(APPROVE)]);
    const counted = async (model, prompt, qopts) => {
      queryCount += 1;
      return queryFn(model, prompt, qopts);
    };
    const events = [];

    const empty = await runTestReviewStage(
      base(dir, {
        range: "main..HEAD",
        queryFn: counted,
        execFn: gitReturning("   "),
        log: (msg) => events.push(msg),
      })
    );
    assert.equal(empty.exitCode, 2);
    assert.match(empty.output, /No changes in range main\.\.HEAD/);
    assert.equal(queryCount, 0);

    const res = await runTestReviewStage(
      base(dir, {
        range: "main..HEAD",
        queryFn: counted,
        execFn: gitReturning("diff --git a/x b/x\n+x"),
        log: (msg) => events.push(msg),
      })
    );
    assert.equal(res.exitCode, 0);
    assert.equal(events[0], `[test-review] ${preset.tester.name} started`);
    assert.match(events[1], /^\[test-review\] done in \d+s$/);
  })
);

test(
  "runTestReviewStage retries a malformed verdict once, then exits 3",
  makeEnv(async (dir) => {
    const wrong = asFence({ ...APPROVE, verdict: "approved" });
    const { queryFn, calls } = scripted([wrong, wrong]);
    const opts = base(dir, {
      range: "main..HEAD",
      queryFn,
      execFn: gitReturning("diff --git a/x b/x\n+x"),
    });
    const res = await runTestReviewStage(opts);
    assert.equal(res.exitCode, 3);
    assert.equal(calls.length, 2);
    assert.ok(calls[1].prompt.includes('"verdict":"approved"'));
    assert.match(calls[1].prompt, /You are the tester/);
    assert.equal(opts.stdout.text(), "");
  })
);

test(
  "runTestReviewStage recovers when the retry yields a valid verdict",
  makeEnv(async (dir) => {
    const { queryFn, calls } = scripted([
      asFence({ ...APPROVE, findings: {} }),
      asFence(APPROVE),
    ]);
    const res = await runTestReviewStage(
      base(dir, { range: "main..HEAD", queryFn, execFn: gitReturning("d\n+x") })
    );
    assert.equal(res.exitCode, 0);
    assert.equal(calls.length, 2);
  })
);
