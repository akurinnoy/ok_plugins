import { DEFAULT_COMMENT_BUDGET } from "./config.mjs";

const SUMMARY_DIFF_LIMIT = 30_000;
const DIFF_TRUNCATION_NOTICE = "(Diff truncated - too large for full analysis)";
export const MAX_STAGE_DIFF_CHARS = 200_000;
const STAGE_DIFF_TRUNCATION_NOTICE =
  "(Diff truncated at 200000 characters — use read_file / search_code on mounted roots to inspect remaining files; in draft, place findings for truncated hunks as **General** comments.)";

function truncateStageDiff(diffText) {
  if (typeof diffText !== "string") {
    return "";
  }
  if (diffText.length > MAX_STAGE_DIFF_CHARS) {
    return `${diffText.slice(0, MAX_STAGE_DIFF_CHARS)}\n\n${STAGE_DIFF_TRUNCATION_NOTICE}`;
  }
  return diffText;
}

export const COMMENT_STYLE_RULES = [
  "Comment Style Rules (hard constraints):",
  "- Keep every sentence short (<= 20 words) with one idea per sentence.",
  "- Use active voice and simple present or simple past tense.",
  "- Start directly with the technical finding; skip preambles and filler.",
  "- Write plain English at B2 level or below.",
  "- Use a regular hyphen (`-`) only; NEVER use an em dash (`—`).",
  "- Do not use contractions (write `do not`, `cannot`, `is not`, `does not`).",
  "- Wrap all code symbols, identifiers, file paths, CLI flags, and config keys in backticks.",
  '- Use collaborative, direct phrasing ("Can we ...?", "Consider ...", "Does it make sense to ...?", "Please ..."); never ask rhetorical questions.',
  "- State only claims verified in the code, diff, or discussion.",
  '- NEVER state that an inaccessible link, issue, PR, or document "does not exist"; state that you could not open it.',
  "- NEVER expose restricted Jira ticket keys or internal Jira summaries in public GitHub review comments.",
].join("\n");

export function extractTrailingJson(text) {
  if (typeof text !== "string") {
    return { markdown: "", data: null };
  }

  const fenceRe = /```json\b\s*([\s\S]*?)```/gi;
  const matches = [...text.matchAll(fenceRe)];
  if (matches.length > 0) {
    const last = matches[matches.length - 1];
    const before = text.slice(0, last.index);
    const after = text.slice(last.index + last[0].length);
    if (after.trim().length === 0) {
      const candidate = last[1].trim();
      try {
        const parsed = JSON.parse(candidate);
        if (parsed !== null && typeof parsed === "object") {
          return {
            markdown: before.trim(),
            data: parsed,
          };
        }
      } catch {
        // Fall through if the trailing json fence was invalid JSON.
      }
    }
  }

  const trimmed = text.trim();
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed !== null && typeof parsed === "object") {
        return { markdown: "", data: parsed };
      }
    } catch {
      // Not valid bare JSON; return plain markdown below.
    }
  }

  return { markdown: trimmed, data: null };
}

export function isDocsOnlyFileList(filesText) {
  if (typeof filesText !== "string") {
    return false;
  }
  const paths = filesText
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/\s+\([^()]*,\s*\+\d+\s+-\d+\)\s*$/, "")
        .trim()
        .replace(/^(?:\.\/|\/)+/, "")
    )
    .filter((entry) => entry.length > 0);

  if (paths.length === 0) {
    return false;
  }

  return paths.every(
    (filePath) =>
      filePath.startsWith("docs/") || /\.(?:md|rst|txt)$/i.test(filePath)
  );
}

function prLabel(pr) {
  return `${pr?.owner ?? "unknown"}/${pr?.repo ?? "unknown"}#${pr?.number ?? 0}`;
}

function artifactPathsGuidance(pr) {
  const n = pr?.number ?? 0;
  return `Key files in \`artifacts\`: \`${n}-linked-context.md\`, \`${n}-raw/metadata.json\`, \`${n}-raw/overview.txt\`, \`${n}-raw/comments.txt\`, \`${n}-raw/inline-comments.json\`, \`${n}-raw/commits.json\` (pass \`directory: "${n}-raw"\` when calling \`list_files\` on \`artifacts\` to avoid walking \`${n}-check/\`).`;
}

function toolGuidance(hasCheckoutTools, checkoutsMd, pr) {
  const artifactsNote = artifactPathsGuidance(pr);
  if (hasCheckoutTools) {
    return [
      "Read-only tools are mounted for `pr`, `base`, `main`, and `artifacts` (`read_file`, `search_code`, `list_files`).",
      "Use `pr` to inspect PR head code, `base` for pre-existing merge-base code, `main` for current default-branch code, and `artifacts` for saved review artifacts.",
      artifactsNote,
      "Never assume behaviour outside the diff without checking the relevant root.",
      checkoutsMd ? `\n${checkoutsMd.trim()}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }
  return `Pinned git worktrees are unavailable; only the \`artifacts\` read-only root is mounted. ${artifactsNote} Rely on the diff and fetched PR artifacts.`;
}

export function buildSummaryPrompt({
  pr,
  metadata = {},
  filesText = "",
  diffText = "",
  linkedContextText = "",
  githubUser = null,
}) {
  const authorLogin = String(metadata?.author?.login ?? "").trim();
  const viewerLogin = String(githubUser ?? "").trim();
  const isAuthor =
    Boolean(authorLogin) &&
    Boolean(viewerLogin) &&
    authorLogin.toLowerCase() === viewerLogin.toLowerCase();
  const perspective = isAuthor ? "author" : "reviewer";

  const truncatedDiff =
    diffText.length > SUMMARY_DIFF_LIMIT
      ? `${diffText.slice(0, SUMMARY_DIFF_LIMIT)}\n${DIFF_TRUNCATION_NOTICE}`
      : diffText;

  const headingsHint = isAuthor
    ? "Write from the `author` perspective using `## Summary`, `## Key Areas`, and `## Suggestions`."
    : "Write from the `reviewer` perspective using `## Summary`, `## Key Review Areas`, and `## Potential Risks`.";

  return [
    `Create a pre-flight orientation map (not a line-by-line code review) for PR ${prLabel(pr)}.`,
    headingsHint,
    "Check the linked context for scope gaps between linked issues/tickets and this PR. Never claim an inaccessible link or ticket does not exist.",
    "",
    "Scope selection rules for downstream stages:",
    "- Set `runDeepReview: true` for design complexity, multiple abstractions, major test changes, or 10+ changed files.",
    "- Set `runImpact: true` for infrastructure, deployment, RBAC, supply chain, Kubernetes operator/CRDs/reconcilers, API contracts, or dependency changes.",
    "- Set both `false` for focused changes touching fewer than 5 files without system-level risk.",
    "",
    `End your response with a single fenced JSON block:\n\`\`\`json\n{"perspective":"${perspective}","scope":{"runDeepReview":false,"runImpact":false,"reason":"brief rationale"}}\n\`\`\``,
    "",
    `### PR Metadata\n${JSON.stringify(metadata, null, 2)}`,
    `### Linked Context\n${linkedContextText || "(none)"}`,
    `### Changed Files\n${filesText || "(none)"}`,
    `### Unified Diff\n${truncatedDiff || "(empty diff)"}`,
  ].join("\n\n");
}

export function buildReviewPrompt({
  pr,
  summaryText = "",
  linkedContextText = "",
  profileText = "",
  filesText = "",
  diffText = "",
  inlineCommentsText = "",
  commitsText = "",
  priorReviewText = "",
  deltaMode = false,
  hasCheckoutTools = false,
  checkoutsMd = "",
}) {
  const deltaSection =
    deltaMode && priorReviewText
      ? [
          "### Re-Review (`--delta`) Mode",
          "Inspect new commits in `commits.json` and compare against the prior review below.",
          "Mark each prior finding as `ADDRESSED` or still open, and evaluate any newly introduced defects.",
          priorReviewText,
        ].join("\n\n")
      : "";

  return [
    `Perform a thorough code review of PR ${prLabel(pr)}.`,
    toolGuidance(hasCheckoutTools, checkoutsMd, pr),
    "",
    "Review Checklist:",
    "1. Security: injection, authn/authz bypass, path traversal, secret leaks, unsafe shell/process execution.",
    "2. Correctness vs linked-issue requirements: verify edge cases, error paths, and explicitly flag partial scope if linked requirements remain unaddressed (never claim inaccessible links or Jira tickets do not exist).",
    "3. Code quality: control flow clarity, error handling, nil/null safety, concurrency hazards.",
    "4. Naming & comments: propose concrete rewrites for misleading names or stale comments.",
    "5. Performance: avoidable O(N^2) loops, unbounded allocations, blocking I/O on hot paths.",
    "6. Kubernetes operator specifics (if applicable): reconciler idempotency, requeue/backoff, status conditions, finalizers, RBAC markers, watch predicates.",
    "7. Existing threads: cross-reference `inline-comments.json` so already-discussed items are noted rather than duplicated.",
    "",
    "Group findings under `## Critical`, `## Warnings`, and `## Suggestions` with exact `path:line` citations.",
    'End your response with a fenced JSON block:\n```json\n{"verdict":"approve|request-changes|comment","criticalCount":0,"warningCount":0,"suggestionCount":0}\n```',
    profileText ? `### Repository Profile\n${profileText}` : "",
    summaryText ? `### PR Summary\n${summaryText}` : "",
    `### Linked Context\n${linkedContextText || "(none)"}`,
    deltaSection,
    `### Commits\n${commitsText || "[]"}`,
    `### Existing Inline Comments\n${inlineCommentsText || "[]"}`,
    `### Changed Files\n${filesText || "(none)"}`,
    `### Unified Diff\n${truncateStageDiff(diffText) || "(empty diff)"}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function buildReconcilePrompt({ pr, reviews = [] }) {
  const rendered = reviews
    .map(
      (rev, idx) =>
        `### Reviewer ${idx + 1}: ${rev.model}\n\n${String(rev.content ?? "").trim()}`
    )
    .join("\n\n---\n\n");

  return [
    `Reconcile ${reviews.length} independent code reviews for PR ${prLabel(pr)} into one canonical review.`,
    "Reconciliation Rules:",
    "- Deduplicate findings that describe the same underlying issue.",
    "- Record `Models: <comma-separated model names>` on every finding reported by 2 or more reviewers.",
    "- Keep single-reviewer findings when technically valid and tag them with `[single-model: <name>]`.",
    "- Select the strictest evidence-backed verdict (`request-changes` > `comment` > `approve`).",
    "- Group findings under `## Critical`, `## Warnings`, and `## Suggestions` with `path:line` anchors.",
    'End your response with a fenced JSON block:\n```json\n{"verdict":"approve|request-changes|comment","criticalCount":0,"warningCount":0,"suggestionCount":0}\n```',
    "",
    rendered,
  ].join("\n\n");
}

export function buildDeepReviewPrompt({
  pr,
  summaryText = "",
  reviewText = "",
  linkedContextText = "",
  profileText = "",
  filesText = "",
  diffText = "",
  hasCheckoutTools = false,
  checkoutsMd = "",
}) {
  return [
    `Perform a deep architectural and runtime-behaviour review of PR ${prLabel(pr)}.`,
    "Build on the standard review below WITHOUT repeating any finding already covered in it.",
    toolGuidance(hasCheckoutTools, checkoutsMd, pr),
    "",
    "Deep Review Checklist:",
    "1. Design & abstraction quality: module boundaries, coupling, leaky abstractions.",
    "2. Runtime behaviour-difference analysis (`base` vs `pr` per changed code path): trace inputs, state transitions, error propagation, and subtle regressions.",
    "3. Code thoughtfulness & invariant preservation.",
    "4. Testing rigor: missing edge-case coverage, weak assertions, over-mocking.",
    "5. Language & framework anti-patterns.",
    "6. Deep security & performance analysis across callers.",
    "7. Integration contracts: inspect callers and interfaces in `pr`, `base`, and `main`.",
    profileText ? `### Repository Profile\n${profileText}` : "",
    summaryText ? `### PR Summary\n${summaryText}` : "",
    `### Standard Review (do not repeat)\n${reviewText}`,
    `### Linked Context\n${linkedContextText || "(none)"}`,
    `### Changed Files\n${filesText || "(none)"}`,
    `### Unified Diff\n${truncateStageDiff(diffText) || "(empty diff)"}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function buildImpactPrompt({
  pr,
  summaryText = "",
  reviewText = "",
  linkedContextText = "",
  profileText = "",
  filesText = "",
  diffText = "",
  hasCheckoutTools = false,
  checkoutsMd = "",
}) {
  return [
    `Perform a system-level operational and architectural impact review for PR ${prLabel(pr)}.`,
    "Do NOT repeat findings already covered in the standard review.",
    toolGuidance(hasCheckoutTools, checkoutsMd, pr),
    "",
    "Impact Checklist:",
    "- Tier 1 (always evaluate on code PRs): observability (logs, metrics, actionable errors), failure handling & blast radius, resource cleanup/finalizers/leaks, network/timeouts/retries/TLS, and secret handling.",
    "- Tier 2 (evaluate triggered areas): supply chain (Dockerfiles, images, CI workflows), RBAC/permissions/SCC, state management, API contracts/schemas, database changes, dependencies, backward/upgrade compatibility, Kubernetes operator CRDs/webhooks/reconcilers, configuration defaults, and PII/compliance.",
    "- Tier 3: long-term evolvability and operational maintenance cost.",
    profileText ? `### Repository Profile\n${profileText}` : "",
    summaryText ? `### PR Summary\n${summaryText}` : "",
    `### Standard Review (do not repeat)\n${reviewText}`,
    `### Linked Context\n${linkedContextText || "(none)"}`,
    `### Changed Files\n${filesText || "(none)"}`,
    `### Unified Diff\n${truncateStageDiff(diffText) || "(empty diff)"}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function buildDraftPrompt({
  pr,
  summaryText = "",
  reviewText = "",
  deepReviewText = "",
  impactText = "",
  linkedContextText = "",
  inlineCommentsText = "",
  diffText = "",
  commentBudget = DEFAULT_COMMENT_BUDGET,
  voiceProfileText = "",
}) {
  const budget =
    typeof commentBudget === "number" && commentBudget > 0
      ? commentBudget
      : DEFAULT_COMMENT_BUDGET;

  return [
    `Draft human-ready GitHub review comments for PR ${prLabel(pr)}.`,
    "Filtering & Deduplication:",
    "- Merge overlapping points across summary, review, deep-review, and impact.",
    "- Skip any finding marked `ADDRESSED` or `DROPPED`, and skip issues already covered in `inline-comments.json`.",
    "",
    "Formatting & Diff-Hunk Line Anchoring:",
    "- Number each comment sequentially as `## 1. <Title>`, `## 2. <Title>`, etc.",
    "- Immediately under the heading, place `**File:** `path:line`` ONLY when `line` is a right-side line actually present inside a `diff.txt` hunk.",
    "- Use `**General**` under the heading for cross-cutting concerns or findings on lines outside `diff.txt` hunks.",
    "",
    `Comment Budget (hard cap <= ${budget} inline comments, scaled down naturally on small PRs):`,
    "- Rank candidates: correctness/security > design/tests > style.",
    "- Merge minor nits touching the same file.",
    "- If any worthwhile findings are cut to stay within budget, append `Dropped for budget: <comma-separated titles>` at the end of the markdown.",
    "",
    COMMENT_STYLE_RULES,
    voiceProfileText?.trim()
      ? `Author Voice Profile (adapt tone while obeying all hard constraints above):\n${voiceProfileText.trim()}`
      : "",
    'End your response with a fenced JSON block (it will be stripped before saving):\n```json\n{"inlineComments":0,"generalComments":0}\n```',
    summaryText ? `### Summary\n${summaryText}` : "",
    `### Standard Review\n${reviewText}`,
    deepReviewText ? `### Deep Review\n${deepReviewText}` : "",
    impactText ? `### System Impact Review\n${impactText}` : "",
    linkedContextText ? `### Linked Context\n${linkedContextText}` : "",
    `### Existing Inline Comments\n${inlineCommentsText || "[]"}`,
    `### Unified Diff\n${truncateStageDiff(diffText) || "(empty diff)"}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function buildSplitClaimsPrompt({ pr, commentDraftText = "" }) {
  return [
    `Extract every checkable factual claim from the drafted review comments for PR ${prLabel(pr)}.`,
    "Assign each claim:",
    '- `id`: `"c<commentNumber>-<claimIndex>"` (for example `"c1-1"`, `"c1-2"`, `"c2-1"`).',
    '- `comment`: comment heading such as `"1. <Title>"`.',
    "- `quote`: exact sentence or clause making the factual assertion.",
    "- `kind`: one of `pr-code`, `base-code`, `main-code`, `discussion`, `external`.",
    "",
    'Return ONLY a fenced JSON block:\n```json\n{"claims":[{"id":"c1-1","comment":"1. Title","quote":"Exact sentence.","kind":"pr-code"}]}\n```',
    "",
    `### Drafted Comments\n${commentDraftText}`,
  ].join("\n\n");
}

export function buildVerifyClaimPrompt({
  pr,
  claim,
  commentDraftText = "",
  checkoutsMd = "",
  linkedContextText = "",
}) {
  return [
    `Adversarially verify factual claim ${claim.id} for PR ${prLabel(pr)}.`,
    "Use the mounted read-only tools (`pr`, `base`, `main`, `artifacts`) according to `CHECKOUTS.md`.",
    "- `pr-code` -> verify in `pr`.",
    "- `base-code` -> verify in `base`.",
    "- `main-code` -> verify in `main`.",
    `- \`discussion\` / \`external\` -> verify in \`artifacts\` (${artifactPathsGuidance(pr)}); never claim an inaccessible link or ticket does not exist.`,
    "- Anything that cannot be verified from mounted evidence is `UNSUPPORTED`.",
    "",
    `Claim JSON:\n${JSON.stringify(claim, null, 2)}`,
    checkoutsMd ? `### CHECKOUTS.md\n${checkoutsMd}` : "",
    linkedContextText ? `### Linked Context\n${linkedContextText}` : "",
    `### Full Comment Draft Context\n${commentDraftText}`,
    "",
    'Return ONLY a fenced JSON block:\n```json\n{"id":"' +
      claim.id +
      '","verdict":"CONFIRMED|WRONG|IMPRECISE|UNSUPPORTED","evidence":"root:path:line or artifact citation","correction":"verified replacement sentence if WRONG or IMPRECISE, else empty string"}\n```',
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function buildCrossCheckPrompt({
  pr,
  claim,
  pass1Result,
  commentDraftText = "",
  checkoutsMd = "",
  linkedContextText = "",
}) {
  return [
    `Independently re-verify flagged claim ${claim.id} for PR ${prLabel(pr)} using the read-only tools.`,
    "Do not rubber-stamp Pass 1; inspect the actual files in `pr`, `base`, `main`, or `artifacts` yourself.",
    artifactPathsGuidance(pr),
    `Claim JSON:\n${JSON.stringify(claim, null, 2)}`,
    `Pass 1 Finding:\n${JSON.stringify(pass1Result, null, 2)}`,
    checkoutsMd ? `### CHECKOUTS.md\n${checkoutsMd}` : "",
    linkedContextText ? `### Linked Context\n${linkedContextText}` : "",
    `### Full Comment Draft Context\n${commentDraftText}`,
    "",
    'Return ONLY a fenced JSON block:\n```json\n{"id":"' +
      claim.id +
      '","verdict":"CONFIRMED|WRONG|IMPRECISE|UNSUPPORTED","evidence":"independent root:path:line citation","correction":"verified replacement if WRONG or IMPRECISE, else empty string"}\n```',
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function buildApplyFactsPrompt({
  pr,
  commentDraftText = "",
  verifiedClaims = [],
}) {
  return [
    `Apply verified fact-check results to the review comment draft for PR ${prLabel(pr)}.`,
    "Rewrite Rules:",
    "- `CONFIRMED`: keep intact.",
    "- `WRONG` or `IMPRECISE`: replace the inaccurate statement using `correction` and verified `evidence`.",
    "- `UNSUPPORTED`: remove the unsupported statement, or drop the entire comment if no verified point remains (renumber remaining `## N. <Title>` sections sequentially).",
    "- `SPLIT` or `UNVERIFIED`: keep the original sentence intact in the comment draft so a human reviewer can decide.",
    "",
    COMMENT_STYLE_RULES,
    "",
    `### Verified Claims\n${JSON.stringify(verifiedClaims, null, 2)}`,
    `### Pre-Check Comment Draft\n${commentDraftText}`,
    "",
    'End your response with a fenced JSON block:\n```json\n{"inlineComments":0,"generalComments":0,"corrected":0,"dropped":0}\n```',
  ].join("\n\n");
}

export function buildLearnRepoPrompt({
  repo,
  repoMetadataText = "",
  readmeText = "",
  manifestsText = "",
  dockerfilesText = "",
  workflowsText = "",
  existingProfileText = "",
  mode = "regenerate",
}) {
  const repoName = `${repo?.owner ?? "unknown"}/${repo?.repo ?? "unknown"}`;
  return [
    `Generate a concise ` +
      "`profile.md`" +
      ` domain & architecture profile for repository ${repoName}.`,
    mode === "merge" && existingProfileText
      ? "Merge new repository findings with the existing profile below, preserving valid human notes."
      : "Synthesize the repository artifacts below into a clean Markdown profile.",
    "Include sections for: Project Type & Purpose, Languages & Frameworks, Build & Deployment Architecture, State Management, Security & Auth/RBAC Model, Key Integrations, and PR Review Focus Areas.",
    existingProfileText ? `### Existing Profile\n${existingProfileText}` : "",
    repoMetadataText ? `### Repository Metadata\n${repoMetadataText}` : "",
    readmeText ? `### README\n${readmeText}` : "",
    manifestsText ? `### Manifests\n${manifestsText}` : "",
    dockerfilesText ? `### Dockerfiles\n${dockerfilesText}` : "",
    workflowsText ? `### CI Workflows\n${workflowsText}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}
