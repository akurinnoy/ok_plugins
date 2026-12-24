import test from "node:test";
import assert from "node:assert/strict";
import {
  CRITERIA,
  CRITERION_VERDICTS,
  KINDS,
  MAX_COMMENTS_CHARS,
  MAX_DIFF_CHARS,
  MAX_ISSUE_CHARS,
  aggregateVerdict,
  buildReadinessFormatRetryPrompt,
  buildReadinessPrompt,
  buildVerifyFormatRetryPrompt,
  buildVerifyPrompt,
  extractTrailingJson,
  parseReadinessVerdict,
  renderReadinessReport,
  validateChecklist,
} from "../lib/prompts.mjs";

const PR_JSON = {
  title: "Fix the widget attribute",
  body: "The widget drops its attribute on reconcile.\n\nFixes #100",
  files: [{ path: "pkg/controller/widget.go" }],
  baseRefName: "main",
  labels: [{ name: "kind/bug" }],
};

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

test("constants pin the rubric", () => {
  assert.deepEqual(
    CRITERIA.map((c) => c.id),
    [1, 2, 3, 4, 5, 6]
  );
  assert.deepEqual(
    CRITERIA.map((c) => c.name),
    [
      "Problem Statement",
      "Reproduction Steps",
      "Expected Behavior After Fix",
      "Scope of Changes",
      "Test Evidence",
      "Deployment & Verification Notes",
    ]
  );
  assert.equal(Object.isFrozen(CRITERIA), true);
  assert.deepEqual(KINDS, ["normal", "trivial", "refactor"]);
  assert.deepEqual(CRITERION_VERDICTS, ["pass", "warn", "fail"]);
  assert.equal(MAX_DIFF_CHARS, 60_000);
  assert.equal(MAX_COMMENTS_CHARS, 30_000);
  assert.equal(MAX_ISSUE_CHARS, 30_000);
});

test("aggregateVerdict is fail-closed and deterministic", () => {
  assert.equal(aggregateVerdict(makeVerdict()), "READY");
  assert.equal(
    aggregateVerdict(makeVerdict({ 2: { verdict: "warn" } })),
    "READY"
  );
  assert.equal(
    aggregateVerdict(
      makeVerdict({ 1: { verdict: "warn" }, 6: { verdict: "warn" } })
    ),
    "NEEDS WORK"
  );
  for (const id of [1, 2, 3, 5]) {
    assert.equal(
      aggregateVerdict(makeVerdict({ [id]: { verdict: "fail" } })),
      "NOT READY"
    );
  }
  assert.equal(
    aggregateVerdict(
      makeVerdict({ 4: { verdict: "fail" }, 6: { verdict: "fail" } })
    ),
    "NOT READY"
  );
  assert.equal(
    aggregateVerdict(makeVerdict({ 4: { verdict: "fail" } })),
    "NEEDS WORK"
  );
  assert.equal(
    aggregateVerdict(makeVerdict({ 6: { verdict: "fail" } })),
    "NEEDS WORK"
  );
  assert.equal(
    aggregateVerdict(
      makeVerdict({ 5: { verdict: "fail" }, 1: { verdict: "warn" } })
    ),
    "NOT READY"
  );
  assert.equal(
    aggregateVerdict(
      makeVerdict({ 4: { verdict: "fail" }, 2: { verdict: "warn" } })
    ),
    "NEEDS WORK"
  );
});

test("parseReadinessVerdict accepts a valid fenced payload", () => {
  const verdict = makeVerdict({ 5: { verdict: "warn" } }, "trivial");
  verdict.missing_information = ["Add reproduction steps"];
  verdict.whats_good = ["Clear problem statement"];
  const parsed = parseReadinessVerdict(asFence(verdict));
  assert.deepEqual(parsed, { ok: true, verdict });
});

test("parseReadinessVerdict rejects malformed payloads", () => {
  assert.deepEqual(parseReadinessVerdict("no json here"), {
    ok: false,
    reason: "no parseable verdict JSON object found",
  });
  assert.match(
    parseReadinessVerdict(asFence([1, 2])).reason,
    /must be an object, not an array/
  );
  assert.match(
    parseReadinessVerdict(asFence(makeVerdict({}, "huge"))).reason,
    /`kind` must be one of/
  );
  assert.match(
    parseReadinessVerdict(
      asFence({ ...makeVerdict(), criteria: makeVerdict().criteria.slice(0, 5) })
    ).reason,
    /exactly 6 criteria/
  );
  const duplicated = makeVerdict();
  duplicated.criteria = [
    ...makeVerdict().criteria.slice(0, 2),
    ...makeVerdict().criteria.slice(0, 2),
    ...makeVerdict().criteria.slice(2, 4),
  ];
  assert.match(parseReadinessVerdict(asFence(duplicated)).reason, /exactly 6 criteria/);
  assert.match(
    parseReadinessVerdict(
      asFence(makeVerdict({ 3: { verdict: "maybe" } }))
    ).reason,
    /criteria\[2\]\.verdict must be one of/
  );
  assert.match(
    parseReadinessVerdict(
      asFence(makeVerdict({ 3: { notes: "  " } }))
    ).reason,
    /criteria\[2\]\.notes must be a non-empty string/
  );
  assert.match(
    parseReadinessVerdict(
      asFence({ ...makeVerdict(), missing_information: "none" })
    ).reason,
    /`missing_information` must be an array of strings/
  );
  assert.match(
    parseReadinessVerdict(
      asFence({ ...makeVerdict(), whats_good: [42] })
    ).reason,
    /`whats_good` must be an array of strings/
  );
});

test("extractTrailingJson copies the issue-cycle semantics", () => {
  const obj = { verdict: "ok" };
  assert.deepEqual(extractTrailingJson(asFence(obj)), obj);
  assert.deepEqual(extractTrailingJson(JSON.stringify(obj)), obj);
  assert.equal(extractTrailingJson("prefix ```json {\"a\":1} ``` trailing"), null);
  assert.equal(extractTrailingJson(null), null);
});

const CHECKLIST = [
  "## Pre-Release Verification: PR #123 — Fix the widget attribute",
  "",
  "**Issue**: #100 The widget drops its attribute on reconcile",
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

test("validateChecklist accepts a well-formed checklist", () => {
  assert.deepEqual(validateChecklist(CHECKLIST), { ok: true });
  const withShellVars = CHECKLIST.replace(
    "oc new-project issue-123",
    'REGISTRY=$(oc get route default-route -n openshift-image-registry -o jsonpath=\'{.spec.host}\')\noc new-project issue-123'
  );
  assert.deepEqual(validateChecklist(withShellVars), { ok: true });
});

test("validateChecklist rejects broken checklists", () => {
  assert.match(
    validateChecklist(CHECKLIST.replace("**What was fixed**:", "**Note**")).reason,
    /header must include/
  );
  const skipped = CHECKLIST.replace("### Step 2:", "### Step 3:");
  assert.match(validateChecklist(skipped).reason, /sequential/);
  const placeholder = CHECKLIST.replace(
    "oc new-project issue-123",
    "oc apply -f <path-to-your-yaml>"
  );
  assert.match(validateChecklist(placeholder).reason, /unresolved placeholder/);
});

test("renderReadinessReport renders the table, verdict, and sections", () => {
  const verdict = makeVerdict({ 5: { verdict: "warn" } });
  verdict.missing_information = ["Describe the exact config that triggers the bug"];
  verdict.whats_good = ["Clear linked issue"];
  const report = renderReadinessReport({
    verdict,
    overall: "NEEDS WORK",
    owner: "devfile",
    repo: "devworkspace-operator",
    number: 123,
    title: "Fix the widget attribute",
    linkedIssues: [{ number: 100 }],
  });
  assert.match(report, /## PR Readiness Assessment: PR #123 — Fix the widget attribute/);
  assert.match(report, /\*\*Repository\*\*: `devfile\/devworkspace-operator`/);
  assert.match(report, /#100/);
  assert.match(report, /\| 1 \| Problem Statement \| PASS \|/);
  assert.match(report, /\| 5 \| Test Evidence \| WARN \|/);
  assert.match(report, /\| 6 \| Deployment & Verification Notes \| PASS \|/);
  assert.match(report, /\*\*Overall\*\*: NEEDS WORK/);
  assert.match(report, /### Missing Information/);
  assert.match(report, /Describe the exact config that triggers the bug/);
  assert.match(report, /### What's Good/);
  assert.match(report, /Clear linked issue/);
});

test("renderReadinessReport escapes pipes and newlines in model text", () => {
  const verdict = makeVerdict({
    5: { verdict: "warn", notes: "runs `oc get pods | grep x`\nsecond line" },
  });
  verdict.missing_information = ["step one\nstep two"];
  verdict.whats_good = ["a | b"];
  const report = renderReadinessReport({
    verdict,
    overall: "NEEDS WORK",
    owner: "devfile",
    repo: "devworkspace-operator",
    number: 123,
    title: "Fix the widget attribute",
    linkedIssues: [],
  });
  const rowLine = report.split("\n").find((l) => l.startsWith("| 5 |"));
  assert.ok(rowLine, "expected the criterion 5 row");
  assert.match(rowLine, /runs `oc get pods \\\| grep x` second line/);
  const missingLine = report
    .split("\n")
    .find((l) => l.startsWith("- step one"));
  assert.ok(missingLine, "expected a single-line missing-information bullet");
  assert.equal(missingLine, "- step one step two");
  assert.match(report, /- a \\\| b/);
});

test("renderReadinessReport omits empty sections", () => {
  const report = renderReadinessReport({
    verdict: makeVerdict(),
    overall: "READY",
    owner: "devfile",
    repo: "devworkspace-operator",
    number: 123,
    title: "Fix the widget attribute",
    linkedIssues: [],
  });
  assert.doesNotMatch(report, /### Missing Information/);
  assert.doesNotMatch(report, /### What's Good/);
});

test("buildVerifyPrompt embeds the DWO methodology and tool contract", () => {
  const prompt = buildVerifyPrompt({
    prJson: PR_JSON,
    issues: [{ number: 100, text: "Original bug report body" }],
    diff: "+diff text",
    tools: [{ name: "read_file" }, { name: "search_code" }, { name: "list_files" }],
    repoAvailable: true,
  });
  assert.match(prompt, /\.V\(1\)/);
  assert.match(prompt, /read_file/);
  assert.match(prompt, /verify claims with the tools/i);
  assert.match(prompt, /Fix the widget attribute/);
  assert.match(prompt, /\+diff text/);
  assert.match(prompt, /#### Issue #100/);
  assert.match(prompt, /Original bug report body/);
  assert.match(prompt, /fish/i);

  const degraded = buildVerifyPrompt({
    prJson: PR_JSON,
    issues: [],
    diff: "+diff text",
    tools: [],
    repoAvailable: false,
  });
  assert.match(degraded, /repository is not available/i);
  assert.doesNotMatch(degraded, /\.V\(1\)/);
});

test("buildVerifyPrompt carries the canonical 8-step checklist skeleton", () => {
  const prompt = buildVerifyPrompt({
    prJson: PR_JSON,
    issues: [],
    diff: "+diff text",
    tools: [],
    repoAvailable: true,
  });
  const skeletonTokens = [
    "Confirm the pre-release DWO is running",
    "Create the test namespace",
    "Internal registry setup",
    "Apply the test workload",
    "Trigger the relevant behavior",
    "Verify the fix",
    "Verify no regression",
    "Clean up",
    "oc delete project issue-",
  ];
  for (const token of skeletonTokens) {
    assert.ok(prompt.includes(token), `verify prompt must include "${token}"`);
  }
});

test("validateChecklist rejects placeholders in any fenced code block", () => {
  const withUntagged = CHECKLIST.replace(
    "```bash\noc new-project issue-123\n```",
    "```\noc apply -f <path-to-yaml>\n```"
  );
  assert.match(validateChecklist(withUntagged).reason, /unresolved placeholder/);
  const withSh = CHECKLIST.replace(
    "```bash\noc new-project issue-123\n```",
    "```sh\noc apply -f <another-placeholder>\n```"
  );
  assert.match(validateChecklist(withSh).reason, /unresolved placeholder/);
});

test("buildReadinessPrompt embeds the six-criterion rubric and JSON contract", () => {
  const prompt = buildReadinessPrompt({
    prJson: PR_JSON,
    issues: [],
    comments: '[{"body": "CI is green"}]',
    diff: "+diff text",
    tools: [],
    repoAvailable: true,
  });
  for (const criterion of CRITERIA) {
    assert.match(prompt, new RegExp(criterion.name.replace(/&/g, "\\&")));
  }
  assert.match(prompt, /trivial/);
  assert.match(prompt, /refactor/);
  assert.match(prompt, /missing_information/);
  assert.match(prompt, /```json/);
  assert.match(prompt, /\+diff text/);
  assert.match(prompt, /CI is green/);

  const degraded = buildReadinessPrompt({
    prJson: PR_JSON,
    issues: [],
    comments: "",
    diff: "+diff text",
    tools: [],
    repoAvailable: false,
  });
  assert.match(degraded, /repository is not available/i);
});

test("format retry prompts quote the failed output and the contract", () => {
  const verifyRetry = buildVerifyFormatRetryPrompt("raw output", "unresolved placeholder");
  assert.match(verifyRetry, /previous output did not match/i);
  assert.match(verifyRetry, /unresolved placeholder/);
  assert.match(verifyRetry, /raw output/);

  const readinessRetry = buildReadinessFormatRetryPrompt("raw output", "bad kind");
  assert.match(readinessRetry, /previous output did not match/i);
  assert.match(readinessRetry, /bad kind/);
  assert.match(readinessRetry, /```json/);
  assert.match(readinessRetry, /raw output/);
});
