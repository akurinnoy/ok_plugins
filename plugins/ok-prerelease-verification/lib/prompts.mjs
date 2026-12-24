// Prompt builders, format contracts, and the deterministic readiness verdict
// for the verify and readiness stages. extractTrailingJson is copied verbatim
// from ok-issue-cycle/lib/prompts.mjs (same trailing-fence semantics).

export const CRITERIA = Object.freeze([
  Object.freeze({ id: 1, name: "Problem Statement" }),
  Object.freeze({ id: 2, name: "Reproduction Steps" }),
  Object.freeze({ id: 3, name: "Expected Behavior After Fix" }),
  Object.freeze({ id: 4, name: "Scope of Changes" }),
  Object.freeze({ id: 5, name: "Test Evidence" }),
  Object.freeze({ id: 6, name: "Deployment & Verification Notes" }),
]);

export const KINDS = Object.freeze(["normal", "trivial", "refactor"]);
export const CRITERION_VERDICTS = Object.freeze(["pass", "warn", "fail"]);

export const MAX_DIFF_CHARS = 60_000;
export const MAX_COMMENTS_CHARS = 30_000;
export const MAX_ISSUE_CHARS = 30_000;
export const MAX_PR_BODY_CHARS = 30_000;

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

function repoNote(repoAvailable, unavailableNote) {
  return repoAvailable
    ? ""
    : `The repository is not available for this run. ${unavailableNote}`;
}

const VERIFY_RULES = [
  "Checklist Format Contract (hard constraints):",
  "- Start with the header block: `## Pre-Release Verification: PR #<number> — <title>` followed by `**Issue**:`, `**What was fixed**:`, and `**Verification approach**:` lines.",
  "- Then `### Step N:` sections numbered sequentially from 1, each with a concrete terminal command or a specific observation to make.",
  "- Every command must be copy-pasteable as-is: the namespace is `issue-<the real PR number>` with the number filled in, and resource names come from the PR.",
  "- Include registry login/setup steps ONLY if the fix involves image push or pull.",
  "- The user's shell is fish: use `oc apply -f <file>` instead of heredocs.",
  "- No unresolved `<placeholder>` tokens anywhere in bash code fences.",
  "- Keep the whole checklist readable in about two minutes.",
  "",
  "Checklist skeleton (adapt steps to the PR; keep the order, merge or drop a step only when the fix clearly does not need it):",
  "1. Confirm the pre-release DWO is running (`oc get deploy -n openshift-operators devworkspace-controller-manager`).",
  "2. Create the test namespace (`oc new-project issue-<the real PR number>`).",
  "3. [Only if the fix involves image push or pull] Internal registry setup (expose the default route, log in with podman).",
  "4. Apply the test workload (an existing sample, or a minimal DevWorkspace written to a temp file).",
  "5. Trigger the relevant behavior (start/stop the workspace, wait for the phase).",
  "6. Verify the fix (the concrete observation(s) proving the fixed behavior).",
  "7. Verify no regression (a second DevWorkspace with a normal configuration).",
  "8. Clean up (`oc delete project issue-<the real PR number>`).",
].join("\n");

const READINESS_JSON_CONTRACT = [
  "Verdict Format Contract (hard constraints):",
  "- End your response with a single fenced JSON block containing only the verdict object.",
  "- `kind` is one of \"normal\", \"trivial\", \"refactor\".",
  "- `criteria` holds exactly six entries, ids 1-6 in ascending order, names exactly:",
  ...CRITERIA.map((c) => `  - ${c.id}: "${c.name}"`),
  "- Each criterion's `verdict` is one of \"pass\", \"warn\", \"fail\"; `notes` is a non-empty string.",
  "- `missing_information` and `whats_good` are arrays of strings (possibly empty).",
  "",
  "```json",
  "{",
  "  \"kind\": \"normal\",",
  "  \"criteria\": [",
  ...CRITERIA.map(
    (c) =>
      `    { \"id\": ${c.id}, \"name\": \"${c.name}\", \"verdict\": \"pass\", \"notes\": \"...\" }${c.id === 6 ? "" : ","}`
  ),
  "  ],",
  "  \"missing_information\": [\"...\"],",
  "  \"whats_good\": [\"...\"]",
  "}",
  "```",
].join("\n");

export function buildVerifyPrompt({
  prJson,
  issues,
  diff,
  tools,
  repoAvailable,
} = {}) {
  const verbosity = repoAvailable
    ? "Log verbosity check: search the changed controller logger for `.V(1)`. If it logs at `.V(1)`, info-level messages are invisible at default verbosity — the checklist must verify absence of errors or absence of unexpected resources, NOT presence of info messages."
    : "The repository is not available for this run: skip code-level searches (including the log-verbosity check) and build the checklist from the PR data alone.";
  const issuesBlock =
    Array.isArray(issues) && issues.length > 0
      ? issues
          .map((issue) => `#### Issue #${issue.number}\n${asText(issue.text)}`)
          .join("\n\n")
      : "(none linked or not accessible)";
  return [
    "You generate a manual, ready-to-run verification checklist for a DWO (DevWorkspace Operator) pre-release build. The user executes the steps themselves in their terminal against a cluster running the pre-release build — you do NOT run anything on the cluster.",
    toolsSection(tools),
    verbosity,
    "Verify claims with the tools before writing them into the checklist; do not include commands or resource names you have not confirmed.",
    "",
    "Derive the verification criteria from the diff:",
    "1. What Kubernetes resource changed (init container, ownerReference, label/annotation, controller behavior)?",
    "2. What should exist — or NOT exist — after the fix (a resource field, absence of an error log, absence of a leftover resource)?",
    "3. What DevWorkspace configuration triggers the fix (an attribute, a workspace state, an annotation)?",
    "",
    VERIFY_RULES,
    "",
    "Your final message must be the complete checklist document only: no preamble, no closing remarks, and do not wrap it in a code fence.",
    "",
    `### Pull Request\n${asText(prJson) || "(empty)"}`,
    `### Linked Issues\n${issuesBlock}`,
    `### Unified Diff\n${asText(diff) || "(empty diff)"}`,
  ]
    .filter((part) => part !== "")
    .join("\n\n");
}

export function buildReadinessPrompt({
  prJson,
  issues,
  comments,
  diff,
  tools,
  repoAvailable,
} = {}) {
  const unavailable = repoNote(
    repoAvailable,
    "Assess from the PR data, linked issues, comments, and diff alone."
  );
  const issuesBlock =
    Array.isArray(issues) && issues.length > 0
      ? issues
          .map((issue) => `#### Issue #${issue.number}\n${asText(issue.text)}`)
          .join("\n\n")
      : "(none linked or not accessible)";
  const commentsBlock =
    typeof comments === "string" && comments.trim().length > 0
      ? comments
      : "(no comments)";
  return [
    "You assess whether a GitHub pull request contains enough information for someone to reproduce the problem and verify the fix. You produce the assessment only — you do NOT generate verification steps.",
    toolsSection(tools),
    unavailable,
    "Verify claims with the tools before reporting them; do not report issues you have not confirmed.",
    "",
    "First classify the PR kind:",
    "- \"normal\": a behavior change or feature.",
    "- \"trivial\": typo, dependency bump, or generated code update — relax Criteria 2 and 5: they cannot produce a \"fail\" verdict.",
    "- \"refactor\": no behavior change — Criterion 3 reads \"confirm no behavior change\" instead of describing new behavior.",
    "",
    "Then assess each criterion with a verdict of \"pass\", \"warn\", or \"fail\":",
    "1. Problem Statement: is it clear what problem the PR solves? FAIL if neither the PR body nor a linked issue describes what was wrong.",
    "2. Reproduction Steps: can someone reproduce the original problem? WARN if reproduction is implied but not explicit; FAIL if no reproduction path is described anywhere.",
    "3. Expected Behavior After Fix: is the desired outcome clearly stated? FAIL if there is no description of what \"fixed\" looks like.",
    "4. Scope of Changes: can a reviewer understand what changed and why? WARN if a large diff has minimal explanation; FAIL if changes touch multiple subsystems with no rationale.",
    "5. Test Evidence: is there evidence the fix works (new/updated tests in the diff, test results in comments, manual testing notes)? WARN if only unit tests cover a behavior change that warrants integration or manual testing; FAIL if there are no tests and no manual evidence.",
    "6. Deployment & Verification Notes: can someone verify this fix in a real environment? WARN if partially present; FAIL if a behavior change has zero verification guidance.",
    "",
    "Be constructive: list specific actionable requests under `missing_information` and credit what the PR does well under `whats_good`.",
    "",
    READINESS_JSON_CONTRACT,
    "",
    `### Pull Request\n${asText(prJson) || "(empty)"}`,
    `### Linked Issues\n${issuesBlock}`,
    `### PR Comments\n${commentsBlock}`,
    `### Unified Diff\n${asText(diff) || "(empty diff)"}`,
  ]
    .filter((part) => part !== "")
    .join("\n\n");
}

function retryPrompt(intro, contract, raw, reason, finalInstruction) {
  return [
    intro,
    reason ? `Problem Detected: ${reason}` : "",
    contract,
    finalInstruction,
    `### Previous Output\n${asText(raw)}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function buildVerifyFormatRetryPrompt(raw, reason) {
  return retryPrompt(
    "Your previous output did not match the required checklist format. Rewrite it so it does.",
    VERIFY_RULES,
    raw,
    reason,
    "Return the complete corrected checklist document only, with no preamble, no closing remarks, and no code fence around it."
  );
}

export function buildReadinessFormatRetryPrompt(raw, reason) {
  return retryPrompt(
    "Your previous output did not match the required verdict format. Rewrite it so it does.",
    READINESS_JSON_CONTRACT,
    raw,
    reason,
    'Return ONLY a single fenced JSON block (```json ... ```) containing the verdict object that follows the schema exactly. Do not change your assessments: preserve the criteria verdicts, notes, and lists from your previous output.'
  );
}

export function validateChecklist(text) {
  if (typeof text !== "string" || text.trim().length === 0) {
    return { ok: false, reason: "checklist is empty" };
  }
  const raw = text.trim();
  for (const marker of [
    "**Issue**",
    "**What was fixed**",
    "**Verification approach**",
  ]) {
    if (!raw.includes(marker)) {
      return { ok: false, reason: `header must include "${marker}"` };
    }
  }
  const stepMatches = [...raw.matchAll(/^### Step (\d+):/gm)];
  const numbers = stepMatches.map((m) => Number(m[1]));
  if (numbers.length === 0) {
    return {
      ok: false,
      reason: "checklist must contain at least one '### Step N:' section",
    };
  }
  const sequential = numbers.every((n, i) => n === i + 1);
  if (!sequential) {
    return {
      ok: false,
      reason: `'### Step N:' numbers must be sequential from 1 (got ${numbers.join(", ")})`,
    };
  }
  const fences = [...raw.matchAll(/```[^\r\n]*\r?\n([\s\S]*?)```/g)].map(
    (m) => m[1]
  );
  for (const fence of fences) {
    const placeholders = fence.match(/<[A-Za-z][A-Za-z0-9 _./-]*>/g) ?? [];
    if (placeholders.length > 0) {
      const unique = [...new Set(placeholders)];
      return {
        ok: false,
        reason: `unresolved placeholder token(s) in a bash code fence: ${unique.join(", ")}`,
      };
    }
  }
  return { ok: true };
}

export function parseReadinessVerdict(text) {
  const data = extractTrailingJson(text);
  if (!data) {
    return { ok: false, reason: "no parseable verdict JSON object found" };
  }
  if (Array.isArray(data)) {
    return {
      ok: false,
      reason: "verdict JSON must be an object, not an array",
    };
  }
  if (!KINDS.includes(data.kind)) {
    return {
      ok: false,
      reason: `\`kind\` must be one of ${KINDS.map((k) => `"${k}"`).join(", ")}; got ${JSON.stringify(data.kind)}`,
    };
  }
  if (!Array.isArray(data.criteria) || data.criteria.length !== 6) {
    return {
      ok: false,
      reason: "criteria must contain exactly 6 criteria in ascending id order 1-6",
    };
  }
  const criteria = [];
  for (const [index, raw] of data.criteria.entries()) {
    const where = `criteria[${index}]`;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      return { ok: false, reason: `${where} must be an object` };
    }
    if (raw.id !== index + 1) {
      return {
        ok: false,
        reason: `${where}.id must be ${index + 1} — criteria must contain exactly 6 criteria in ascending id order 1-6`,
      };
    }
    if (raw.name !== CRITERIA[index].name) {
      return {
        ok: false,
        reason: `${where}.name must be "${CRITERIA[index].name}"`,
      };
    }
    if (!CRITERION_VERDICTS.includes(raw.verdict)) {
      return {
        ok: false,
        reason: `${where}.verdict must be one of ${CRITERION_VERDICTS.map((v) => `"${v}"`).join(", ")}`,
      };
    }
    if (typeof raw.notes !== "string" || raw.notes.trim().length === 0) {
      return {
        ok: false,
        reason: `${where}.notes must be a non-empty string`,
      };
    }
    criteria.push({
      id: raw.id,
      name: raw.name,
      verdict: raw.verdict,
      notes: raw.notes,
    });
  }
  const asStringArray = (value, label) => {
    if (!Array.isArray(value)) {
      return { ok: false, reason: `\`${label}\` must be an array of strings` };
    }
    for (const item of value) {
      if (typeof item !== "string" || item.trim().length === 0) {
        return {
          ok: false,
          reason: `\`${label}\` must be an array of strings`,
        };
      }
    }
    return { ok: true };
  };
  const missing = asStringArray(data.missing_information, "missing_information");
  if (!missing.ok) {
    return missing;
  }
  const good = asStringArray(data.whats_good, "whats_good");
  if (!good.ok) {
    return good;
  }
  return {
    ok: true,
    verdict: {
      kind: data.kind,
      criteria,
      missing_information: data.missing_information,
      whats_good: data.whats_good,
    },
  };
}

// Fail-closed aggregation (spec decision): criteria 1/2/3/5 are critical — a
// single FAIL on any of them, or two FAILs anywhere, is NOT READY. A single
// FAIL on the communication-quality criteria (4 or 6) is NEEDS WORK. With no
// FAILs, two or more WARNs are NEEDS WORK, otherwise READY.
export function aggregateVerdict(verdict) {
  const fails = verdict.criteria.filter((c) => c.verdict === "fail");
  const warns = verdict.criteria.filter((c) => c.verdict === "warn");
  if (fails.length >= 2) {
    return "NOT READY";
  }
  if (fails.length === 1) {
    return fails[0].id === 4 || fails[0].id === 6 ? "NEEDS WORK" : "NOT READY";
  }
  return warns.length >= 2 ? "NEEDS WORK" : "READY";
}

// Model-controlled text must not break the markdown report: escape pipes
// (GFM table column separators) and collapse newlines (row/list integrity).
function escapeCell(text) {
  return String(text).replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

export function renderReadinessReport({
  verdict,
  overall,
  owner,
  repo,
  number,
  title,
  linkedIssues,
} = {}) {
  const lines = [
    `## PR Readiness Assessment: PR #${number} — ${title}`,
    "",
    `**Repository**: \`${owner}/${repo}\``,
    `**Linked Issue**: ${
      Array.isArray(linkedIssues) && linkedIssues.length > 0
        ? linkedIssues.map((issue) => `#${issue.number}`).join(", ")
        : "None found"
    }`,
    "",
    "| # | Criterion | Verdict | Notes |",
    "|---|-----------|---------|-------|",
  ];
  for (const criterion of verdict.criteria) {
    lines.push(
      `| ${criterion.id} | ${criterion.name} | ${criterion.verdict.toUpperCase()} | ${escapeCell(criterion.notes)} |`
    );
  }
  lines.push("", `**Overall**: ${overall}`);
  if (verdict.missing_information.length > 0) {
    lines.push(
      "",
      "### Missing Information",
      ...verdict.missing_information.map((item) => `- ${escapeCell(item)}`)
    );
  }
  if (verdict.whats_good.length > 0) {
    lines.push(
      "",
      "### What's Good",
      ...verdict.whats_good.map((item) => `- ${escapeCell(item)}`)
    );
  }
  return `${lines.join("\n")}\n`;
}
