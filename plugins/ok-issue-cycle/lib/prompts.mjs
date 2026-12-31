export const MAX_REVIEW_DIFF_CHARS = 200_000;
const REVIEW_DIFF_TRUNCATION_NOTICE = `(Diff truncated at ${MAX_REVIEW_DIFF_CHARS} characters — use read_file / search_code to inspect the remaining files; list the files you could not fully review in the summary.)`;

const VERDICT_VALUES = ["approve", "changes-requested"];
const SEVERITY_VALUES = ["critical", "important", "minor"];

export const PLAN_FORMAT_CONTRACT = [
  "Plan Format Contract (hard constraints):",
  "- Start with a `# <Feature> Implementation Plan` title, a one-paragraph `**Goal:**`, a `**Architecture:**` paragraph, and a `**Tech Stack:**` line.",
  "- Follow with a `## Global Constraints` section listing rules that bind every task (dependencies, conventions, commit rules).",
  "- Write one `### Task N: <name>` section per task, numbered from 1 with no gaps.",
  "- Every task starts with a `**Files:**` block (Create / Modify / Test, exact repo-relative paths) and an `**Interfaces:**` block (what the task consumes from earlier tasks and what it produces, with exact names and signatures).",
  "- Every task body is a list of `- [ ]` checkbox steps in strict RED -> GREEN -> COMMIT order:",
  "  1. Write the failing test (name the test file and the behaviour it asserts).",
  "  2. Run the test and verify it fails (give the exact command and the expected failure).",
  "  3. Implement the minimal code to pass.",
  "  4. Run the test and verify it passes (exact command, expected result).",
  "  5. Commit with `git commit -s -m \"<type>(<scope>): <summary>\"` (every commit is signed off).",
  "- Use exact file paths and exact commands. No placeholders such as `TBD`, `TODO`, or `similar to Task N`.",
  "- Each task must be completable by an implementer who has not seen the rest of the plan: repeat the context it needs.",
  "- Tasks are small and ordered so every task leaves the test suite green.",
  "",
  "Template for one task:",
  "",
  "### Task 1: <name>",
  "",
  "**Files:**",
  "- Create: `path/to/new-file`",
  "- Test: `tests/path/to/new-file.test`",
  "",
  "**Interfaces:**",
  "- Consumes: <names and signatures from earlier tasks, or `none`>",
  "- Produces: <exact exported names and signatures>",
  "",
  "- [ ] **Step 1: Write the failing test** — <test file, behaviour asserted>",
  "- [ ] **Step 2: Run the test to verify it fails** — `<command>`; expected: <failure message>",
  "- [ ] **Step 3: Implement the minimal code** — <what to write, where>",
  "- [ ] **Step 4: Run the test to verify it passes** — `<command>`; expected: PASS",
  "- [ ] **Step 5: Commit** — `git commit -s -m \"<type>(<scope>): <summary>\"`",
].join("\n");

const SPEC_FORMAT_CONTRACT = [
  "Spec Format Contract (hard constraints):",
  "- Markdown document with a `# <Feature> Design` title and `##` section headings.",
  "- Sections, in order: `## Goal`, `## Context` (what exists in the repository today, with file paths), `## Requirements` (numbered, testable), `## Design` (approach, interfaces, data flow, error handling), `## Non-Goals`, `## Testing` (how each requirement is verified), `## Open Questions` (or `None`).",
  "- State only facts verified in the repository or the provided inputs; mark assumptions explicitly as assumptions.",
].join("\n");

const VERDICT_SCHEMA_TEXT = [
  "Verdict JSON schema (all fields required unless marked optional):",
  "{",
  `  "verdict": ${VERDICT_VALUES.map((v) => `"${v}"`).join(" | ")},`,
  '  "findings": [',
  "    {",
  `      "severity": ${SEVERITY_VALUES.map((v) => `"${v}"`).join(" | ")},`,
  '      "file": "repo-relative/path",',
  '      "line": 42,            // optional, positive integer',
  '      "issue": "what is wrong and why it matters",',
  '      "suggestion": "concrete fix"   // optional',
  "    }",
  "  ],",
  '  "summary": "one or two sentences"',
  "}",
  "",
  "Severity definitions:",
  "- `critical`: breaks correctness, security, data integrity, or violates the task requirements or TDD discipline.",
  "- `important`: likely bug, missing edge case or error handling, missing or weak test, misleading API.",
  "- `minor`: naming, style, or small cleanups that do not affect behaviour.",
  "",
  'Use `"approve"` only when there are no `critical` or `important` findings. Use `"changes-requested"` otherwise. `findings` is an empty array when there is nothing to report.',
].join("\n");

function toolsSection(tools) {
  if (!Array.isArray(tools) || tools.length === 0) {
    return "No repository tools are available; rely only on the inputs below.";
  }
  const lines = [
    "Read-only repository tools are available (they cannot modify anything). Use them to ground your work in the actual code instead of guessing:",
  ];
  for (const tool of tools) {
    lines.push(
      `- \`${tool.name}\`: ${tool.description}`,
      `  Input schema: ${JSON.stringify(tool.input_schema ?? {})}`
    );
  }
  lines.push(
    "Paths are relative to the repository root; paths outside it are rejected."
  );
  return lines.join("\n");
}

function asText(value) {
  if (typeof value === "string") {
    return value;
  }
  if (value === undefined || value === null) {
    return "";
  }
  return JSON.stringify(value, null, 2);
}

export function buildSpecPrompt({ issue, verdict, tools } = {}) {
  return [
    "You are the planner. Write a design specification for the GitHub issue below.",
    "Use the council verdict as the chosen direction; resolve ambiguity in favour of the verdict, and note any conflict with the issue under `## Open Questions`.",
    toolsSection(tools),
    "",
    SPEC_FORMAT_CONTRACT,
    "",
    "Your final message must be the complete specification document only: no preamble, no closing remarks, and do not wrap it in a code fence.",
    "",
    `### Issue\n${asText(issue) || "(empty)"}`,
    `### Council Verdict\n${asText(verdict) || "(empty)"}`,
  ].join("\n\n");
}

export function buildPlanPrompt({ sourceKind, sourceText, tools } = {}) {
  const fromSpec = sourceKind === "spec";
  return [
    fromSpec
      ? "You are the planner. Write a task-by-task implementation plan for the approved design specification below."
      : "You are the planner. Write a task-by-task implementation plan for the GitHub issue below. There is no separate design spec: derive the requirements from the issue and the repository.",
    "The plan will be executed by implementer agents that have no access to other planning documents, so it must be self-contained and exact.",
    toolsSection(tools),
    "",
    PLAN_FORMAT_CONTRACT,
    "",
    "Your final message must be the complete plan document only: no preamble, no closing remarks, and do not wrap it in a code fence.",
    "",
    fromSpec
      ? `### Design Specification\n${asText(sourceText) || "(empty)"}`
      : `### Issue\n${asText(sourceText) || "(empty)"}`,
  ].join("\n\n");
}

function truncateDiff(diff) {
  const text = asText(diff);
  if (text.length > MAX_REVIEW_DIFF_CHARS) {
    return `${text.slice(0, MAX_REVIEW_DIFF_CHARS)}\n\n${REVIEW_DIFF_TRUNCATION_NOTICE}`;
  }
  return text;
}

export function buildReviewPrompt({ diff, task, tools } = {}) {
  return [
    "You are the reviewer. Review the diff below against the task description it implements.",
    toolsSection(tools),
    "",
    "Review Checklist:",
    "1. Spec compliance: does the diff implement everything the task asks for, and nothing beyond it?",
    "2. Correctness: logic errors, unhandled edge cases and error paths, null/undefined safety, concurrency hazards.",
    "3. Security: injection, path traversal, secret leaks, unsafe shell or process execution.",
    "4. TDD compliance: every behaviour change must come with tests that exercise it and would fail without the change. Flag production code without tests as `critical`. Flag tests that assert nothing meaningful, only mirror the implementation, or look written after the fact to fit existing behaviour (tests-after-implementation) as `important` or `critical`.",
    "5. Code quality: names, structure, duplication, consistency with the surrounding code.",
    "",
    "Verify claims with the tools before reporting them; do not report issues you have not confirmed in the code.",
    "",
    VERDICT_SCHEMA_TEXT,
    "",
    "End your response with a single fenced JSON block containing only the verdict object:",
    "```json",
    '{"verdict":"approve","findings":[],"summary":"..."}',
    "```",
    "",
    `### Task Description\n${asText(task).trim() || "(no task description provided; review for general correctness and TDD compliance)"}`,
    `### Unified Diff\n${truncateDiff(diff) || "(empty diff)"}`,
  ].join("\n\n");
}

export function buildTestReviewPrompt({ diff, task, tools } = {}) {
  return [
    "You are the tester. Assess ONLY the test quality of the diff below: whether the tests actually verify the task's acceptance criteria. Do not review production-code correctness, security, or style — a separate reviewer stage owns those.",
    toolsSection(tools),
    "",
    "Test-Quality Checklist:",
    "1. Acceptance-criteria coverage: every behaviour the task asks for is exercised by a test that would fail without the change. Flag acceptance criteria with no failing-first test as `critical`.",
    "2. Edge-case coverage: boundary inputs, error paths, and empty/oversized/malformed inputs are exercised by tests, not only the happy path.",
    "3. Meaningful assertions (RED→GREEN evidence): tests assert observable behaviour, would fail before the change, and do not merely mirror the implementation. Flag tests that assert nothing meaningful or look written after the fact as `important` or `critical`.",
    "4. Test structure quality: naming, arrangement, assertion strength, duplication.",
    "",
    "Verify claims with the tools before reporting them; do not report issues you have not confirmed in the code.",
    "",
    VERDICT_SCHEMA_TEXT,
    "",
    "End your response with a single fenced JSON block containing only the verdict object:",
    "```json",
    '{"verdict":"approve","findings":[],"summary":"..."}',
    "```",
    "",
    `### Task Description\n${asText(task).trim() || "(no task description provided; review the tests for general coverage and meaningfulness)"}`,
    `### Unified Diff\n${truncateDiff(diff) || "(empty diff)"}`,
  ].join("\n\n");
}

function retryPrompt(intro, contract, raw, reason, finalInstruction) {
  return [
    intro,
    reason ? `Problem detected: ${reason}` : "",
    contract,
    finalInstruction,
    `### Previous Output\n${asText(raw)}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function buildSpecFormatRetryPrompt(raw, reason) {
  return retryPrompt(
    "Your previous output did not match the required specification format. Rewrite it so it does.",
    SPEC_FORMAT_CONTRACT,
    raw,
    reason,
    "Return the complete corrected specification document only, with no preamble and no code fence around it. Keep all substantive content."
  );
}

export function buildPlanFormatRetryPrompt(raw, reason) {
  return retryPrompt(
    "Your previous output did not match the required plan format. Rewrite it so it does.",
    PLAN_FORMAT_CONTRACT,
    raw,
    reason,
    "Return the complete corrected plan document only, with no preamble and no code fence around it. Keep all substantive content."
  );
}

export function buildReviewFormatRetryPrompt(raw, reason) {
  return retryPrompt(
    "Your previous review output did not contain a valid verdict JSON block. Re-emit the verdict.",
    VERDICT_SCHEMA_TEXT,
    raw,
    reason,
    'Return ONLY a single fenced JSON block (```json ... ```) containing the verdict object that follows this schema exactly. Do not use any other `verdict` or `severity` value. Preserve the findings from your previous output.'
  );
}

export function buildTestReviewFormatRetryPrompt(raw, reason) {
  return retryPrompt(
    "You are the tester. Your previous output did not contain a valid verdict JSON block. Re-emit the verdict.",
    VERDICT_SCHEMA_TEXT,
    raw,
    reason,
    'Return ONLY a single fenced JSON block (```json ... ```) containing the verdict object that follows this schema exactly. Do not use any other `verdict` or `severity` value. Preserve the findings from your previous output.'
  );
}

function parseJsonObject(candidate) {
  try {
    const parsed = JSON.parse(candidate);
    return parsed !== null && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function extractTrailingJson(text) {
  if (typeof text !== "string") {
    return null;
  }

  // Parse the final block from its closing fence: the nearest preceding fence
  // line is its opening, so earlier code examples cannot be mistaken for it.
  const lines = text.split(/\r?\n/);
  const fenceIdx = [];
  lines.forEach((line, i) => {
    if (/^\s{0,3}```/.test(line)) {
      fenceIdx.push(i);
    }
  });
  if (fenceIdx.length >= 2) {
    const close = fenceIdx[fenceIdx.length - 1];
    const open = fenceIdx[fenceIdx.length - 2];
    const trailingBlank = lines.slice(close + 1).every((l) => l.trim() === "");
    if (
      trailingBlank &&
      /^\s{0,3}```\s*$/.test(lines[close]) &&
      /^\s{0,3}```\s*(?:json)?\s*$/i.test(lines[open])
    ) {
      const parsed = parseJsonObject(lines.slice(open + 1, close).join("\n").trim());
      if (parsed) {
        return parsed;
      }
    }
  }

  const trimmed = text.trim();
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    return parseJsonObject(trimmed);
  }
  return null;
}

export function validatePlan(text) {
  if (typeof text !== "string" || text.trim().length === 0) {
    return { ok: false, reason: "plan is empty" };
  }
  if (!/^##+\s*Task\s+\d+/m.test(text)) {
    return { ok: false, reason: "no `### Task N: <name>` sections found" };
  }
  if (!/- \[ \]/.test(text)) {
    return { ok: false, reason: "no `- [ ]` checkbox steps found" };
  }
  if (!/\bRED\b|failing test/i.test(text)) {
    return {
      ok: false,
      reason: "no failing-test-first (RED) step found",
    };
  }
  if (!/git commit -s/.test(text)) {
    return { ok: false, reason: "no `git commit -s` step found" };
  }
  return { ok: true };
}

export function validateSpec(text) {
  if (typeof text !== "string" || text.trim().length === 0) {
    return { ok: false, reason: "specification is empty" };
  }
  if (!/^#{1,6}\s+\S/m.test(text)) {
    return { ok: false, reason: "no markdown headings found" };
  }
  return { ok: true };
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

export function parseVerdict(text) {
  const data = extractTrailingJson(text);
  if (!data) {
    return { ok: false, reason: "no parseable verdict JSON object found" };
  }
  if (Array.isArray(data)) {
    return { ok: false, reason: "verdict JSON must be an object, not an array" };
  }
  if (!VERDICT_VALUES.includes(data.verdict)) {
    return {
      ok: false,
      reason: `\`verdict\` must be one of ${VERDICT_VALUES.map((v) => `"${v}"`).join(", ")}; got ${JSON.stringify(data.verdict)}`,
    };
  }
  if (!Array.isArray(data.findings)) {
    return { ok: false, reason: "`findings` must be an array" };
  }
  if (!isNonEmptyString(data.summary)) {
    return { ok: false, reason: "`summary` must be a non-empty string" };
  }

  const findings = [];
  for (const [index, raw] of data.findings.entries()) {
    const where = `findings[${index}]`;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      return { ok: false, reason: `${where} must be an object` };
    }
    if (!SEVERITY_VALUES.includes(raw.severity)) {
      return {
        ok: false,
        reason: `${where}.severity must be one of ${SEVERITY_VALUES.map((v) => `"${v}"`).join(", ")}`,
      };
    }
    if (!isNonEmptyString(raw.file)) {
      return { ok: false, reason: `${where}.file must be a non-empty string` };
    }
    if (!isNonEmptyString(raw.issue)) {
      return { ok: false, reason: `${where}.issue must be a non-empty string` };
    }
    if (
      raw.line !== undefined &&
      !(Number.isInteger(raw.line) && raw.line > 0)
    ) {
      return {
        ok: false,
        reason: `${where}.line must be a positive integer when present`,
      };
    }
    if (raw.suggestion !== undefined && typeof raw.suggestion !== "string") {
      return {
        ok: false,
        reason: `${where}.suggestion must be a string when present`,
      };
    }
    const finding = { severity: raw.severity, file: raw.file, issue: raw.issue };
    if (raw.line !== undefined) {
      finding.line = raw.line;
    }
    if (raw.suggestion !== undefined) {
      finding.suggestion = raw.suggestion;
    }
    findings.push(finding);
  }

  const verdict = { verdict: data.verdict, findings, summary: data.summary };
  const blocking = findings.filter(
    (f) => f.severity === "critical" || f.severity === "important"
  ).length;
  if (verdict.verdict === "approve" && blocking > 0) {
    verdict.verdict = "changes-requested";
    return {
      ok: true,
      verdict,
      note: `approve verdict contradicts ${blocking} critical/important findings; treating as changes-requested`,
    };
  }
  return { ok: true, verdict };
}
