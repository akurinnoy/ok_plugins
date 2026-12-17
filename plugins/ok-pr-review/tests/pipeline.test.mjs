import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { BUILTIN_PRESETS } from "../lib/config.mjs";
import {
  COMMENT_STYLE_RULES,
  buildCrossCheckPrompt,
  buildDeepReviewPrompt,
  buildDraftPrompt,
  buildImpactPrompt,
  buildReviewPrompt,
  buildSummaryPrompt,
  buildVerifyClaimPrompt,
  extractTrailingJson,
  isDocsOnlyFileList,
} from "../lib/prompts.mjs";
import {
  runDeepReviewStage,
  runDraftStage,
  runFactCheckStage,
  runFullPipeline,
  runImpactStage,
  runLearnRepoStage,
  runReviewStage,
  runSummaryStage,
} from "../lib/pipeline.mjs";

function makeFixture(opts = {}) {
  const root = mkdtempSync(join(tmpdir(), "ok-pr-review-pipeline-"));
  const pr = opts.pr ?? { owner: "owner", repo: "repo", number: 42 };
  const repoDir = join(root, "repos", pr.owner, pr.repo);
  const rawDir = join(repoDir, `${pr.number}-raw`);
  const checkDir = join(repoDir, `${pr.number}-check`);
  const roots = {
    pr: join(checkDir, "pr"),
    base: join(checkDir, "base"),
    main: join(checkDir, "main"),
  };

  mkdirSync(rawDir, { recursive: true });
  for (const dir of Object.values(roots)) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "src.js"), "export const x = 1;\n", "utf8");
  }
  writeFileSync(join(checkDir, "CHECKOUTS.md"), "# Pinned Checkouts\n", "utf8");

  writeFileSync(
    join(rawDir, "metadata.json"),
    JSON.stringify({
      title: "Fix reconciler timeout handling",
      body: "Fixes #10",
      author: { login: opts.authorLogin ?? "alice" },
      changedFiles: 2,
      additions: 20,
      deletions: 4,
    }),
    "utf8"
  );
  writeFileSync(
    join(rawDir, "files.txt"),
    opts.filesText ?? "pkg/reconciler.go (modified, +18 -3)\npkg/reconciler_test.go (modified, +2 -1)\n",
    "utf8"
  );
  writeFileSync(
    join(rawDir, "diff.txt"),
    opts.diffText ??
      "diff --git a/pkg/reconciler.go b/pkg/reconciler.go\n@@ -10,4 +10,6 @@\n func Reconcile() {\n+\tctx, cancel := context.WithTimeout(ctx, 5*time.Second)\n+\tdefer cancel()\n }\n",
    "utf8"
  );
  writeFileSync(join(rawDir, "inline-comments.json"), "[]", "utf8");
  writeFileSync(join(rawDir, "commits.json"), "[]", "utf8");
  writeFileSync(
    join(repoDir, `${pr.number}-linked-context.md`),
    "# Linked Context\n\n### GitHub Issue owner/repo#10: Timeout handling\n",
    "utf8"
  );

  const checkouts =
    opts.checkouts !== undefined
      ? opts.checkouts
      : {
          ok: true,
          checkDir,
          headSha: "1111111",
          baseSha: "2222222",
          mergeBaseSha: "2222222",
          mainSha: "3333333",
          roots,
        };

  return {
    root,
    pr,
    repoDir,
    rawDir,
    checkouts,
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function okReply(modelSpec, content) {
  return {
    ok: true,
    model: modelSpec.name,
    modelId: modelSpec.modelId,
    content,
    latencyMs: 12,
    toolCallsCount: 0,
    error: null,
  };
}

function failReply(modelSpec, error = "HTTP 502: upstream error") {
  return {
    ok: false,
    model: modelSpec.name,
    modelId: modelSpec.modelId,
    content: "",
    latencyMs: 5,
    toolCallsCount: 0,
    error,
  };
}

describe("prompts & structured parsers", () => {
  it("COMMENT_STYLE_RULES and buildDraftPrompt enforce voice, budget, diff-hunk anchors, no em dash, and Jira/link rules", () => {
    assert.match(COMMENT_STYLE_RULES, /20/);
    assert.match(COMMENT_STYLE_RULES, /B2/i);
    assert.match(COMMENT_STYLE_RULES, /em dash/i);
    assert.match(COMMENT_STYLE_RULES, /contractions/i);
    assert.match(COMMENT_STYLE_RULES, /backtick/i);
    assert.match(COMMENT_STYLE_RULES, /does not exist/i);
    assert.match(COMMENT_STYLE_RULES, /Jira/i);

    const defaultPrompt = buildDraftPrompt({
      pr: { owner: "org", repo: "srv", number: 7 },
      summaryText: "Summary",
      reviewText: "Review finding",
      deepReviewText: "Deep finding",
      impactText: "Impact finding",
      linkedContextText: "Issue #3",
      inlineCommentsText: "[]",
      diffText: "@@ -1,2 +1,3 @@\n+const a = 1;",
      voiceProfileText: "Prefer direct questions starting with Can we.",
    });

    assert.match(defaultPrompt, /Prefer direct questions starting with Can we\./);
    assert.match(defaultPrompt, /\b12\b/);
    assert.match(defaultPrompt, /\*\*File:\*\*/);
    assert.match(defaultPrompt, /\*\*General\*\*/);
    assert.match(defaultPrompt, /Dropped for budget:/);
    assert.match(defaultPrompt, /em dash/i);
    assert.match(defaultPrompt, /Jira/i);

    const customBudgetPrompt = buildDraftPrompt({
      pr: { owner: "org", repo: "srv", number: 7 },
      summaryText: "Summary",
      reviewText: "Review finding",
      diffText: "+const a = 1;",
      commentBudget: 5,
    });
    assert.match(customBudgetPrompt, /\b5\b/);
  });

  it("extractTrailingJson strips only the final fenced json block or parses bare JSON", () => {
    const withSuggestion = [
      "## 1. Guard nil pointer",
      "**File:** `pkg/a.go:12`",
      "",
      "```suggestion",
      "if req == nil { return nil }",
      "```",
      "",
      '```json\n{"inlineComments":1,"generalComments":0}\n```',
    ].join("\n");

    const parsed = extractTrailingJson(withSuggestion);
    assert.deepEqual(parsed.data, { inlineComments: 1, generalComments: 0 });
    assert.match(parsed.markdown, /```suggestion/);
    assert.doesNotMatch(parsed.markdown, /inlineComments/);

    const bare = extractTrailingJson('  [{"id":"c1-1","kind":"pr-code"}]  ');
    assert.equal(bare.markdown, "");
    assert.deepEqual(bare.data, [{ id: "c1-1", kind: "pr-code" }]);

    const plain = extractTrailingJson("# Plain markdown without json");
    assert.equal(plain.markdown, "# Plain markdown without json");
    assert.equal(plain.data, null);
  });

  it("isDocsOnlyFileList handles formatted files.txt lines and rejects code files", () => {
    assert.equal(isDocsOnlyFileList(""), false);
    assert.equal(
      isDocsOnlyFileList(
        "README.md (modified, +5 -1)\ndocs/guide.rst (added, +40 -0)\nNOTES.txt (modified, +1 -0)\n"
      ),
      true
    );
    assert.equal(
      isDocsOnlyFileList("README.md\ndocs/sub/arch.png (added, +0 -0)\n"),
      true
    );
    assert.equal(
      isDocsOnlyFileList("README.md (modified, +2 -0)\nsrc/index.mjs (modified, +1 -1)\n"),
      false
    );
  });

  it("buildSummaryPrompt truncates diffs over 30,000 chars and selects author vs reviewer perspective", async () => {
    const hugeDiff = "a".repeat(31_500);
    const authorPrompt = buildSummaryPrompt({
      pr: { owner: "o", repo: "r", number: 1 },
      metadata: { author: { login: "Octocat" }, title: "T" },
      filesText: "a.go",
      diffText: hugeDiff,
      linkedContextText: "",
      githubUser: "octocat",
    });
    assert.match(authorPrompt, /\(Diff truncated - too large for full analysis\)/);
    assert.match(authorPrompt, /author/i);

    const summaryFx = makeFixture({ authorLogin: "bob" });
    try {
      const res = await runSummaryStage({
        pr: summaryFx.pr,
        preset: BUILTIN_PRESETS.default,
        dataRoot: summaryFx.root,
        repoDir: summaryFx.repoDir,
        rawDir: summaryFx.rawDir,
        githubUser: "alice",
        queryFn: async (modelSpec) =>
          okReply(
            modelSpec,
            '## Summary\n\nFocused fix.\n\n```json\n{"perspective":"reviewer","scope":{"runDeepReview":false,"runImpact":true,"reason":"Touches timeout config"}}\n```'
          ),
      });
      assert.equal(res.perspective, "reviewer");
      assert.deepEqual(res.scope, {
        runDeepReview: false,
        runImpact: true,
        reason: "Touches timeout config",
      });
      const saved = readFileSync(res.filePath, "utf8");
      assert.match(saved, /Focused fix\./);
      assert.doesNotMatch(saved, /runDeepReview/);
    } finally {
      summaryFx.cleanup();
    }
  });
});

describe("ensemble review, degradation & stage prerequisites", () => {
  it("runs 3 parallel reviewers + 1 reconcile on default preset and mounts jailed roots", async () => {
    const fx = makeFixture();
    const calls = [];
    try {
      writeFileSync(join(fx.repoDir, "42-summary.md"), "## Summary\n", "utf8");
      const res = await runReviewStage({
        pr: fx.pr,
        preset: BUILTIN_PRESETS.default,
        dataRoot: fx.root,
        repoDir: fx.repoDir,
        rawDir: fx.rawDir,
        checkouts: fx.checkouts,
        queryFn: async (modelSpec, _prompt, qOpts) => {
          calls.push({ model: modelSpec.name, stage: qOpts?.stage, hasTools: Boolean(qOpts?.toolExecutor) });
          if (qOpts?.stage === "review") {
            const rootEnum = qOpts.toolExecutor.definitions[0].parameters.properties.root.enum;
            assert.deepEqual(rootEnum.sort(), ["artifacts", "base", "main", "pr"]);
            return okReply(
              modelSpec,
              `## Findings from ${modelSpec.name}\n\n- Check context cancellation.\n\n\`\`\`json\n{"verdict":"comment","criticalCount":0,"warningCount":1,"suggestionCount":0}\n\`\`\``
            );
          }
          assert.equal(qOpts?.stage, "reconcile");
          return okReply(
            modelSpec,
            `# Reconciled Review\n\n- Check context cancellation. (Models: claude-opus-5.5, gpt-6.2-astra, gemini-4-carbon)\n\n\`\`\`json\n{"verdict":"request-changes","criticalCount":0,"warningCount":1,"suggestionCount":2}\n\`\`\``
          );
        },
      });

      assert.equal(res.degraded, false);
      assert.equal(res.verdict, "request-changes");
      assert.equal(res.warningCount, 1);
      assert.equal(res.suggestionCount, 2);
      assert.equal(calls.filter((c) => c.stage === "review").length, 3);
      assert.equal(calls.filter((c) => c.stage === "reconcile").length, 1);
      assert.ok(calls.filter((c) => c.stage === "review").every((c) => c.hasTools));

      assert.ok(existsSync(join(fx.repoDir, "42-review-claude-opus-5-5.md")));
      assert.ok(existsSync(join(fx.repoDir, "42-review-gpt-6-2-astra.md")));
      assert.ok(existsSync(join(fx.repoDir, "42-review-gemini-4-carbon.md")));

      const canonical = readFileSync(res.filePath, "utf8");
      assert.match(canonical, /Reconciled Review/);
      assert.match(canonical.trim(), /STANDARD_REVIEW_COMPLETE: owner\/repo#42$/);
    } finally {
      fx.cleanup();
    }
  });

  it("degrades gracefully when 2 of 3 ensemble reviewers fail without calling reconcile", async () => {
    const fx = makeFixture();
    const stages = [];
    try {
      const res = await runReviewStage({
        pr: fx.pr,
        preset: BUILTIN_PRESETS.default,
        dataRoot: fx.root,
        repoDir: fx.repoDir,
        rawDir: fx.rawDir,
        checkouts: fx.checkouts,
        queryFn: async (modelSpec, _prompt, qOpts) => {
          stages.push({ model: modelSpec.name, stage: qOpts?.stage });
          if (modelSpec.name === "gemini-4-carbon") {
            return okReply(
              modelSpec,
              '## Surviving Review\n\n1 warning found.\n\n```json\n{"verdict":"comment","criticalCount":0,"warningCount":1,"suggestionCount":0}\n```'
            );
          }
          return failReply(modelSpec, "Timeout");
        },
      });

      assert.equal(res.degraded, true);
      assert.equal(res.verdict, "comment");
      assert.equal(res.warningCount, 1);
      assert.equal(stages.filter((s) => s.stage === "reconcile").length, 0);

      const canonical = readFileSync(res.filePath, "utf8");
      assert.match(canonical, /Surviving Review/);
      assert.match(canonical.trim(), /STANDARD_REVIEW_COMPLETE: owner\/repo#42$/);
    } finally {
      fx.cleanup();
    }
  });

  it("makes 1 review call and 0 reconcile calls on single-reviewer presets", async () => {
    const fx = makeFixture();
    const stages = [];
    try {
      const res = await runReviewStage({
        pr: fx.pr,
        preset: BUILTIN_PRESETS.anthropic,
        dataRoot: fx.root,
        repoDir: fx.repoDir,
        rawDir: fx.rawDir,
        checkouts: fx.checkouts,
        queryFn: async (modelSpec, _prompt, qOpts) => {
          stages.push(qOpts?.stage);
          return okReply(
            modelSpec,
            '## Single Model Review\n\nLooks clean.\n\n```json\n{"verdict":"approve","criticalCount":0,"warningCount":0,"suggestionCount":1}\n```'
          );
        },
      });

      assert.equal(res.degraded, false);
      assert.equal(res.verdict, "approve");
      assert.deepEqual(stages, ["review"]);
    } finally {
      fx.cleanup();
    }
  });

  it("enforces {pr}-review.md prerequisite on standalone deep-review and impact, and skips docs-only impact", async () => {
    const fx = makeFixture({
      filesText: "README.md (modified, +4 -1)\ndocs/guide.rst (added, +12 -0)\n",
    });
    try {
      await assert.rejects(
        () =>
          runDeepReviewStage({
            pr: fx.pr,
            preset: BUILTIN_PRESETS.default,
            dataRoot: fx.root,
            repoDir: fx.repoDir,
            rawDir: fx.rawDir,
            checkouts: fx.checkouts,
            queryFn: async () => {
              throw new Error("should not call LLM");
            },
          }),
        /42-review\.md/
      );

      await assert.rejects(
        () =>
          runImpactStage({
            pr: fx.pr,
            preset: BUILTIN_PRESETS.default,
            dataRoot: fx.root,
            repoDir: fx.repoDir,
            rawDir: fx.rawDir,
            checkouts: fx.checkouts,
            queryFn: async () => {
              throw new Error("should not call LLM");
            },
          }),
        /42-review\.md/
      );

      writeFileSync(
        join(fx.repoDir, "42-review.md"),
        "## Review\n\nSTANDARD_REVIEW_COMPLETE: owner/repo#42\n",
        "utf8"
      );

      let llmCalls = 0;
      const impactRes = await runImpactStage({
        pr: fx.pr,
        preset: BUILTIN_PRESETS.default,
        dataRoot: fx.root,
        repoDir: fx.repoDir,
        rawDir: fx.rawDir,
        checkouts: fx.checkouts,
        queryFn: async () => {
          llmCalls += 1;
          throw new Error("should not call LLM on docs-only PR");
        },
      });

      assert.equal(impactRes.skippedDocsOnly, true);
      assert.equal(llmCalls, 0);
      assert.match(readFileSync(impactRes.filePath, "utf8"), /docs|documentation/i);
    } finally {
      fx.cleanup();
    }
  });
});

describe("two-pass adversarial fact-check stage", () => {
  const ORIGINAL_DRAFT = [
    "## 1. Timeout handling in reconciler",
    "**File:** `pkg/reconciler.go:11`",
    "",
    "The new `WithTimeout` call sets a 5 second deadline. Previously `base` used a 30 second timeout.",
    "",
    "## 2. Main branch behaviour",
    "**General**",
    "",
    "Current `main` deletes the finalizer before updating status.",
    "",
    "## 3. Scope note",
    "**General**",
    "",
    "Issue #10 requested configurable timeouts.",
    "",
  ].join("\n");

  const FOUR_CLAIMS = {
    claims: [
      {
        id: "c1-1",
        comment: "1. Timeout handling in reconciler",
        quote: "The new `WithTimeout` call sets a 5 second deadline.",
        kind: "pr-code",
      },
      {
        id: "c1-2",
        comment: "1. Timeout handling in reconciler",
        quote: "Previously `base` used a 30 second timeout.",
        kind: "base-code",
      },
      {
        id: "c2-1",
        comment: "2. Main branch behaviour",
        quote: "Current `main` deletes the finalizer before updating status.",
        kind: "main-code",
      },
      {
        id: "c3-1",
        comment: "3. Scope note",
        quote: "Issue #10 requested configurable timeouts.",
        kind: "discussion",
      },
    ],
  };

  it("backs up precheck draft, routes models per pass, turns disagreements into SPLIT, and lists SPLIT under Needs a human decision", async () => {
    const fx = makeFixture();
    const pass1Calls = [];
    const pass2Calls = [];
    let applyPromptSeen = "";
    let precheckExistedDuringApply = false;

    try {
      const commentPath = join(fx.repoDir, "42-comment.md");
      const precheckPath = join(fx.repoDir, "42-comment-precheck.md");
      writeFileSync(commentPath, ORIGINAL_DRAFT, "utf8");

      const preset = BUILTIN_PRESETS.default;
      const res = await runFactCheckStage({
        pr: fx.pr,
        preset,
        dataRoot: fx.root,
        repoDir: fx.repoDir,
        rawDir: fx.rawDir,
        checkouts: fx.checkouts,
        queryFn: async (modelSpec, prompt, qOpts) => {
          if (qOpts?.stage === "split-claims") {
            assert.equal(modelSpec.name, preset.mechanical.name);
            return okReply(modelSpec, `\`\`\`json\n${JSON.stringify(FOUR_CLAIMS)}\n\`\`\``);
          }
          if (qOpts?.stage === "verify-claim") {
            assert.ok(qOpts.toolExecutor);
            const idMatch = prompt.match(/"id"\s*:\s*"([^"]+)"/) ?? prompt.match(/\b(c\d-\d)\b/);
            const claimId = idMatch[1];
            pass1Calls.push({ claimId, model: modelSpec.name });
            if (claimId === "c1-1") {
              return okReply(
                modelSpec,
                '```json\n{"id":"c1-1","verdict":"CONFIRMED","evidence":"pr:pkg/reconciler.go:11","correction":""}\n```'
              );
            }
            if (claimId === "c1-2") {
              return okReply(
                modelSpec,
                '```json\n{"id":"c1-2","verdict":"WRONG","evidence":"base:pkg/reconciler.go:10 had no timeout","correction":"Previously `base` did not set a timeout."}\n```'
              );
            }
            if (claimId === "c2-1") {
              return okReply(
                modelSpec,
                '```json\n{"id":"c2-1","verdict":"UNSUPPORTED","evidence":"No finalizer logic found","correction":""}\n```'
              );
            }
            if (claimId === "c3-1") {
              return okReply(
                modelSpec,
                '```json\n{"id":"c3-1","verdict":"CONFIRMED","evidence":"artifacts:42-linked-context.md","correction":""}\n```'
              );
            }
          }
          if (qOpts?.stage === "cross-check") {
            assert.equal(modelSpec.name, preset.crossChecker.name);
            assert.ok(qOpts.toolExecutor);
            const idMatch = prompt.match(/"id"\s*:\s*"([^"]+)"/) ?? prompt.match(/\b(c\d-\d)\b/);
            const claimId = idMatch[1];
            pass2Calls.push({ claimId, model: modelSpec.name });
            if (claimId === "c1-2") {
              return okReply(
                modelSpec,
                '```json\n{"id":"c1-2","verdict":"WRONG","evidence":"Confirmed no timeout in base","correction":"Previously `base` did not set a timeout."}\n```'
              );
            }
            if (claimId === "c2-1") {
              return okReply(
                modelSpec,
                '```json\n{"id":"c2-1","verdict":"CONFIRMED","evidence":"main:pkg/finalizer.go:44","correction":""}\n```'
              );
            }
          }
          if (qOpts?.stage === "apply-facts") {
            assert.equal(modelSpec.name, preset.synthesis.name);
            precheckExistedDuringApply =
              existsSync(precheckPath) &&
              readFileSync(precheckPath, "utf8") === ORIGINAL_DRAFT &&
              readFileSync(commentPath, "utf8") === ORIGINAL_DRAFT;
            applyPromptSeen = prompt;
            return okReply(
              modelSpec,
              [
                "## 1. Timeout handling in reconciler",
                "**File:** `pkg/reconciler.go:11`",
                "",
                "The new `WithTimeout` call sets a 5 second deadline. Previously `base` did not set a timeout.",
                "",
                "## 2. Main branch behaviour",
                "**General**",
                "",
                "Current `main` deletes the finalizer before updating status.",
                "",
                "## 3. Scope note",
                "**General**",
                "",
                "Issue #10 requested configurable timeouts.",
                "",
                '```json\n{"inlineComments":1,"generalComments":2,"corrected":1,"dropped":0}\n```',
              ].join("\n")
            );
          }
          throw new Error(`Unexpected stage: ${qOpts?.stage}`);
        },
      });

      assert.equal(precheckExistedDuringApply, true);
      assert.equal(readFileSync(precheckPath, "utf8"), ORIGINAL_DRAFT);

      const p1Map = Object.fromEntries(pass1Calls.map((c) => [c.claimId, c.model]));
      assert.equal(p1Map["c1-1"], preset.verifyCode.name);
      assert.equal(p1Map["c1-2"], preset.verifyCode.name);
      assert.equal(p1Map["c2-1"], preset.verifyCode.name);
      assert.equal(p1Map["c3-1"], preset.mechanical.name);

      assert.deepEqual(
        pass2Calls.map((c) => c.claimId).sort(),
        ["c1-2", "c2-1"]
      );

      assert.match(applyPromptSeen, /c2-1/);
      assert.match(applyPromptSeen, /SPLIT/);

      assert.equal(res.skipped, false);
      assert.equal(res.claimsTotal, 4);
      assert.equal(res.confirmed, 2);
      assert.equal(res.corrected, 1);
      assert.equal(res.dropped, 0);
      assert.equal(res.needHuman, 1);

      const finalComment = readFileSync(commentPath, "utf8");
      assert.match(finalComment, /Previously `base` did not set a timeout\./);
      assert.match(finalComment, /Current `main` deletes the finalizer before updating status\./);
      assert.doesNotMatch(finalComment, /inlineComments/);

      const report = readFileSync(res.reportPath, "utf8");
      assert.match(report, /Needs a human decision/);
      const humanSection = report.split(/Needs a human decision/)[1] ?? "";
      assert.match(humanSection, /c2-1/);
    } finally {
      fx.cleanup();
    }
  });

  it("preserves {pr}-comment.md untouched if apply-facts fails or returns empty markdown", async () => {
    for (const mode of ["fail", "empty"]) {
      const fx = makeFixture();
      try {
        const commentPath = join(fx.repoDir, "42-comment.md");
        writeFileSync(commentPath, ORIGINAL_DRAFT, "utf8");

        await runFactCheckStage({
          pr: fx.pr,
          preset: BUILTIN_PRESETS.default,
          dataRoot: fx.root,
          repoDir: fx.repoDir,
          rawDir: fx.rawDir,
          checkouts: fx.checkouts,
          queryFn: async (modelSpec, _prompt, qOpts) => {
            if (qOpts?.stage === "split-claims") {
              return okReply(
                modelSpec,
                JSON.stringify({
                  claims: [FOUR_CLAIMS.claims[1]],
                })
              );
            }
            if (qOpts?.stage === "verify-claim" || qOpts?.stage === "cross-check") {
              return okReply(
                modelSpec,
                '{"id":"c1-2","verdict":"WRONG","evidence":"base","correction":"Fixed."}'
              );
            }
            if (qOpts?.stage === "apply-facts") {
              return mode === "fail"
                ? failReply(modelSpec, "HTTP 500")
                : okReply(modelSpec, '```json\n{"inlineComments":0,"generalComments":0}\n```');
            }
            throw new Error(`Unexpected stage ${qOpts?.stage}`);
          },
        });

        assert.equal(readFileSync(commentPath, "utf8"), ORIGINAL_DRAFT);
      } finally {
        fx.cleanup();
      }
    }
  });

  it("caps verify/cross-check concurrency at 4 and skips cleanly when disabled or checkouts fail", async () => {
    const fx = makeFixture();
    try {
      const skippedFlag = await runFactCheckStage({
        pr: fx.pr,
        preset: BUILTIN_PRESETS.default,
        dataRoot: fx.root,
        repoDir: fx.repoDir,
        rawDir: fx.rawDir,
        checkouts: fx.checkouts,
        flags: { noFactCheck: true },
      });
      assert.equal(skippedFlag.skipped, true);

      const skippedCheckouts = await runFactCheckStage({
        pr: fx.pr,
        preset: BUILTIN_PRESETS.default,
        dataRoot: fx.root,
        repoDir: fx.repoDir,
        rawDir: fx.rawDir,
        checkouts: { ok: false, error: "fork deleted", roots: {} },
      });
      assert.equal(skippedCheckouts.skipped, true);
      assert.match(skippedCheckouts.reason, /fork deleted/);

      writeFileSync(join(fx.repoDir, "42-comment.md"), ORIGINAL_DRAFT, "utf8");
      let inFlight = 0;
      let maxInFlight = 0;
      const sevenClaims = Array.from({ length: 7 }, (_, i) => ({
        id: `c1-${i + 1}`,
        comment: "1. Timeout",
        quote: `Claim ${i + 1}`,
        kind: "pr-code",
      }));

      await runFactCheckStage({
        pr: fx.pr,
        preset: BUILTIN_PRESETS.default,
        dataRoot: fx.root,
        repoDir: fx.repoDir,
        rawDir: fx.rawDir,
        checkouts: fx.checkouts,
        queryFn: async (modelSpec, prompt, qOpts) => {
          if (qOpts?.stage === "split-claims") {
            return okReply(modelSpec, JSON.stringify({ claims: sevenClaims }));
          }
          if (qOpts?.stage === "verify-claim") {
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            await new Promise((r) => setTimeout(r, 10));
            inFlight -= 1;
            const idMatch = prompt.match(/"id"\s*:\s*"([^"]+)"/);
            return okReply(
              modelSpec,
              JSON.stringify({ id: idMatch[1], verdict: "CONFIRMED", evidence: "ok", correction: "" })
            );
          }
          throw new Error(`Unexpected stage ${qOpts?.stage}`);
        },
      });

      assert.ok(maxInFlight >= 2 && maxInFlight <= 4, `expected 2..4 concurrent calls, got ${maxInFlight}`);
    } finally {
      fx.cleanup();
    }
  });
});

describe("runFullPipeline & runLearnRepoStage", () => {
  it("orchestrates summary -> review -> conditional parallel deep+impact -> draft -> fact-check with flag overrides and never posts", async () => {
    const fx = makeFixture();
    const stageOrder = [];
    const execCalls = [];
    try {
      const result = await runFullPipeline({
        pr: fx.pr,
        preset: BUILTIN_PRESETS.openai,
        dataRoot: fx.root,
        repoDir: fx.repoDir,
        rawDir: fx.rawDir,
        checkouts: fx.checkouts,
        skipFetch: true,
        flags: { deep: true, noImpact: true },
        execFn: async (cmd, args) => {
          execCalls.push([cmd, ...args]);
          return { stdout: "", stderr: "" };
        },
        queryFn: async (modelSpec, _prompt, qOpts) => {
          stageOrder.push(qOpts?.stage);
          if (qOpts?.stage === "summary") {
            return okReply(
              modelSpec,
              '## Summary\n\nBody.\n\n```json\n{"perspective":"reviewer","scope":{"runDeepReview":false,"runImpact":true,"reason":"auto"}}\n```'
            );
          }
          if (qOpts?.stage === "review") {
            return okReply(
              modelSpec,
              '## Review\n\nFinding 1.\n\n```json\n{"verdict":"comment","criticalCount":0,"warningCount":1,"suggestionCount":0}\n```'
            );
          }
          if (qOpts?.stage === "deep-review") {
            return okReply(modelSpec, "## Deep Review\n\nEdge case analysis.\n");
          }
          if (qOpts?.stage === "draft") {
            return okReply(
              modelSpec,
              '## 1. Handle timeout\n**File:** `pkg/reconciler.go:11`\n\nPlease check cancellation.\n\n```json\n{"inlineComments":1,"generalComments":0}\n```'
            );
          }
          if (qOpts?.stage === "split-claims") {
            return okReply(
              modelSpec,
              '{"claims":[{"id":"c1-1","comment":"1. Handle timeout","quote":"Please check cancellation.","kind":"pr-code"}]}'
            );
          }
          if (qOpts?.stage === "verify-claim") {
            return okReply(
              modelSpec,
              '{"id":"c1-1","verdict":"CONFIRMED","evidence":"pr:pkg/reconciler.go:11","correction":""}'
            );
          }
          throw new Error(`Unexpected stage in pipeline: ${qOpts?.stage}`);
        },
      });

      assert.deepEqual(stageOrder, [
        "summary",
        "review",
        "deep-review",
        "draft",
        "split-claims",
        "verify-claim",
      ]);
      assert.ok(result.deepReview);
      assert.equal(result.impact, null);
      assert.equal(result.draft.inlineComments, 1);
      assert.equal(result.factCheck.confirmed, 1);
      assert.equal(execCalls.length, 0);
    } finally {
      fx.cleanup();
    }
  });

  it("runDraftStage and runLearnRepoStage handle standalone execution and keep/regenerate/merge modes", async () => {
    const fx = makeFixture();
    try {
      writeFileSync(join(fx.repoDir, "42-summary.md"), "## Summary\n", "utf8");
      writeFileSync(
        join(fx.repoDir, "42-review.md"),
        "## Review\n\nSTANDARD_REVIEW_COMPLETE: owner/repo#42\n",
        "utf8"
      );

      const draftRes = await runDraftStage({
        pr: fx.pr,
        preset: BUILTIN_PRESETS.anthropic,
        dataRoot: fx.root,
        repoDir: fx.repoDir,
        rawDir: fx.rawDir,
        queryFn: async (modelSpec) =>
          okReply(
            modelSpec,
            '## 1. Nit\n**General**\n\nConsider simplifying.\n\n```json\n{"inlineComments":0,"generalComments":1}\n```'
          ),
      });
      assert.equal(draftRes.generalComments, 1);

      const written = await runLearnRepoStage({
        repo: { owner: "owner", repo: "repo" },
        preset: BUILTIN_PRESETS.default,
        dataRoot: fx.root,
        repoDir: fx.repoDir,
        repoContext: { readmeText: "# Repo\nGo operator." },
        flags: { mode: "regenerate" },
        queryFn: async (modelSpec) => okReply(modelSpec, "# Repository Profile\n\nGo K8s operator.\n"),
      });
      assert.equal(written.action, "written");

      const kept = await runLearnRepoStage({
        repo: { owner: "owner", repo: "repo" },
        preset: BUILTIN_PRESETS.default,
        dataRoot: fx.root,
        repoDir: fx.repoDir,
        flags: { mode: "keep" },
        queryFn: async () => {
          throw new Error("should not call LLM in keep mode");
        },
      });
      assert.equal(kept.action, "kept");

      const merged = await runLearnRepoStage({
        repo: { owner: "owner", repo: "repo" },
        preset: BUILTIN_PRESETS.default,
        dataRoot: fx.root,
        repoDir: fx.repoDir,
        repoContext: { readmeText: "# Updated Repo" },
        flags: { mode: "merge" },
        queryFn: async (modelSpec) => okReply(modelSpec, "# Merged Profile\n"),
      });
      assert.equal(merged.action, "merged-preview");
      assert.ok(existsSync(merged.filePath));
    } finally {
      fx.cleanup();
    }
  });
});

describe("Fix Round 1 regressions", () => {
  it("Finding 1: extractTrailingJson keeps inline json fences and prose-only stages keep trailing json fences verbatim", async () => {
    const inlineExample = [
      "## Payload Example",
      "",
      '```json\n{"apiVersion":"v1","kind":"ConfigMap"}\n```',
      "",
      "Ensure this ConfigMap is reconciled on startup.",
    ].join("\n");

    const extracted = extractTrailingJson(inlineExample);
    assert.equal(extracted.data, null);
    assert.equal(extracted.markdown, inlineExample);

    const fx = makeFixture();
    try {
      writeFileSync(
        join(fx.repoDir, "42-review.md"),
        "## Review\n\nSTANDARD_REVIEW_COMPLETE: owner/repo#42\n",
        "utf8"
      );

      const trailingSnippet = [
        "## Example CRD Fragment",
        "",
        '```json\n{"spec":{"replicas":3}}\n```',
      ].join("\n");

      const deepRes = await runDeepReviewStage({
        pr: fx.pr,
        preset: BUILTIN_PRESETS.default,
        dataRoot: fx.root,
        repoDir: fx.repoDir,
        rawDir: fx.rawDir,
        checkouts: fx.checkouts,
        queryFn: async (modelSpec) => okReply(modelSpec, trailingSnippet),
      });
      assert.match(readFileSync(deepRes.filePath, "utf8"), /"replicas":3/);

      const impactRes = await runImpactStage({
        pr: fx.pr,
        preset: BUILTIN_PRESETS.default,
        dataRoot: fx.root,
        repoDir: fx.repoDir,
        rawDir: fx.rawDir,
        checkouts: fx.checkouts,
        queryFn: async (modelSpec) => okReply(modelSpec, trailingSnippet),
      });
      assert.match(readFileSync(impactRes.filePath, "utf8"), /"replicas":3/);

      const profileRes = await runLearnRepoStage({
        repo: { owner: "owner", repo: "repo" },
        preset: BUILTIN_PRESETS.default,
        dataRoot: fx.root,
        repoDir: fx.repoDir,
        repoContext: { readmeText: "# Repo" },
        flags: { mode: "regenerate" },
        queryFn: async (modelSpec) => okReply(modelSpec, trailingSnippet),
      });
      assert.match(readFileSync(profileRes.filePath, "utf8"), /"replicas":3/);
    } finally {
      fx.cleanup();
    }
  });

  it("Finding 2: runReviewStage uses Promise.allSettled on throwing reviewers and prepends degraded-ensemble note only for multi-reviewer presets", async () => {
    const fx = makeFixture();
    try {
      const res = await runReviewStage({
        pr: fx.pr,
        preset: BUILTIN_PRESETS.default,
        dataRoot: fx.root,
        repoDir: fx.repoDir,
        rawDir: fx.rawDir,
        checkouts: fx.checkouts,
        queryFn: async (modelSpec) => {
          if (modelSpec.name === "claude-opus-5.5") {
            throw new Error("socket hang up");
          }
          if (modelSpec.name === "gpt-6.2-astra") {
            return failReply(modelSpec, "HTTP 503");
          }
          return okReply(
            modelSpec,
            '## Findings\n\nOne warning.\n\n```json\n{"verdict":"comment","criticalCount":0,"warningCount":1,"suggestionCount":0}\n```'
          );
        },
      });

      assert.equal(res.degraded, true);
      const degradedBody = readFileSync(res.filePath, "utf8");
      assert.match(degradedBody, /Degraded ensemble review \(1\/3 reviewers succeeded/i);
      assert.match(degradedBody.trim(), /STANDARD_REVIEW_COMPLETE: owner\/repo#42$/);

      const singleRes = await runReviewStage({
        pr: fx.pr,
        preset: BUILTIN_PRESETS.anthropic,
        dataRoot: fx.root,
        repoDir: fx.repoDir,
        rawDir: fx.rawDir,
        checkouts: fx.checkouts,
        queryFn: async (modelSpec) =>
          okReply(
            modelSpec,
            '## Single\n\nClean.\n\n```json\n{"verdict":"approve","criticalCount":0,"warningCount":0,"suggestionCount":0}\n```'
          ),
      });
      assert.equal(singleRes.degraded, false);
      assert.doesNotMatch(readFileSync(singleRes.filePath, "utf8"), /Degraded ensemble review/i);
    } finally {
      fx.cleanup();
    }
  });

  it("Finding 3: split-claims preserves 1-element bare JSON arrays wrapped in surrounding prose", async () => {
    const fx = makeFixture();
    try {
      writeFileSync(
        join(fx.repoDir, "42-comment.md"),
        "## 1. Timeout\n**File:** `pkg/reconciler.go:11`\n\nSets a 5 second timeout.\n",
        "utf8"
      );

      const res = await runFactCheckStage({
        pr: fx.pr,
        preset: BUILTIN_PRESETS.default,
        dataRoot: fx.root,
        repoDir: fx.repoDir,
        rawDir: fx.rawDir,
        checkouts: fx.checkouts,
        queryFn: async (modelSpec, _prompt, qOpts) => {
          if (qOpts?.stage === "split-claims") {
            return okReply(
              modelSpec,
              'Extracted claims:\n[{"id":"c1-1","comment":"1. Timeout","quote":"Sets a 5 second timeout.","kind":"pr-code"}]\nDone.'
            );
          }
          if (qOpts?.stage === "verify-claim") {
            return okReply(
              modelSpec,
              '{"id":"c1-1","verdict":"CONFIRMED","evidence":"pr:pkg/reconciler.go:11","correction":""}'
            );
          }
          throw new Error(`Unexpected stage ${qOpts?.stage}`);
        },
      });

      assert.equal(res.claimsTotal, 1);
      assert.equal(res.confirmed, 1);
    } finally {
      fx.cleanup();
    }
  });

  it("Finding 4: fact-check prompts name exact relative artifact paths and cross-check runs on Pass-1 UNVERIFIED claims", async () => {
    const claim = {
      id: "c1-1",
      comment: "1. Discussion claim",
      quote: "Author noted in PR comments that retries are disabled.",
      kind: "discussion",
    };
    const verifyPrompt = buildVerifyClaimPrompt({
      pr: { owner: "owner", repo: "repo", number: 42 },
      claim,
      commentDraftText: "Draft",
    });
    const crossPrompt = buildCrossCheckPrompt({
      pr: { owner: "owner", repo: "repo", number: 42 },
      claim,
      pass1Result: { verdict: "UNVERIFIED", evidence: "timeout" },
      commentDraftText: "Draft",
    });

    for (const p of [verifyPrompt, crossPrompt]) {
      assert.match(p, /42-linked-context\.md/);
      assert.match(p, /42-raw\/metadata\.json/);
      assert.match(p, /42-raw\/overview\.txt/);
      assert.match(p, /42-raw\/comments\.txt/);
      assert.match(p, /42-raw\/inline-comments\.json/);
      assert.match(p, /42-raw\/commits\.json/);
      assert.match(p, /42-raw/);
    }

    const fx = makeFixture();
    let crossCheckCalled = false;
    try {
      writeFileSync(
        join(fx.repoDir, "42-comment.md"),
        "## 1. Discussion claim\n**General**\n\nAuthor noted in PR comments that retries are disabled.\n",
        "utf8"
      );

      const res = await runFactCheckStage({
        pr: fx.pr,
        preset: BUILTIN_PRESETS.default,
        dataRoot: fx.root,
        repoDir: fx.repoDir,
        rawDir: fx.rawDir,
        checkouts: fx.checkouts,
        queryFn: async (modelSpec, _prompt, qOpts) => {
          if (qOpts?.stage === "split-claims") {
            return okReply(modelSpec, JSON.stringify({ claims: [claim] }));
          }
          if (qOpts?.stage === "verify-claim") {
            return failReply(modelSpec, "Timeout on pass 1");
          }
          if (qOpts?.stage === "cross-check") {
            crossCheckCalled = true;
            return okReply(
              modelSpec,
              '{"id":"c1-1","verdict":"CONFIRMED","evidence":"artifacts:42-raw/comments.txt:8","correction":""}'
            );
          }
          if (qOpts?.stage === "apply-facts") {
            return okReply(
              modelSpec,
              '## 1. Discussion claim\n**General**\n\nAuthor noted in PR comments that retries are disabled.\n\n```json\n{"inlineComments":0,"generalComments":1,"corrected":0,"dropped":0}\n```'
            );
          }
          throw new Error(`Unexpected stage ${qOpts?.stage}`);
        },
      });

      assert.equal(crossCheckCalled, true);
      assert.equal(res.needHuman, 1);
      const report = readFileSync(res.reportPath, "utf8");
      const humanSection = report.split(/Needs a human decision/)[1] ?? "";
      assert.match(humanSection, /c1-1/);
      assert.match(humanSection, /CONFIRMED/);
      assert.match(humanSection, /42-raw\/comments\.txt:8/);
    } finally {
      fx.cleanup();
    }
  });
});

describe("Final Review Fix Wave regressions", () => {
  it("scopes pipeline `artifacts` root to profile.md, {pr}-raw/**, and {pr}-*.md only", async () => {
    const fx = makeFixture();
    try {
      mkdirSync(join(fx.repoDir, "_git-cache"), { recursive: true });
      mkdirSync(join(fx.repoDir, "99-raw"), { recursive: true });
      writeFileSync(join(fx.repoDir, "profile.md"), "# Profile\nALLOWED_ARTIFACT\n", "utf8");
      writeFileSync(join(fx.repoDir, "42-summary.md"), "## Summary\nALLOWED_ARTIFACT\n", "utf8");
      writeFileSync(join(fx.repoDir, "_git-cache", "config"), "LEAKED_CACHE_SECRET\n", "utf8");
      writeFileSync(join(fx.repoDir, "99-review.md"), "LEAKED_OTHER_PR\n", "utf8");
      writeFileSync(join(fx.repoDir, "99-raw", "diff.txt"), "LEAKED_OTHER_RAW\n", "utf8");
      writeFileSync(join(fx.checkouts.roots.pr, "leak.js"), "LEAKED_CHECKOUT_VIA_ARTIFACTS\n", "utf8");

      let listOut = "";
      let searchOut = "";
      const blockedReads = [];

      await runReviewStage({
        pr: fx.pr,
        preset: BUILTIN_PRESETS.anthropic,
        dataRoot: fx.root,
        repoDir: fx.repoDir,
        rawDir: fx.rawDir,
        checkouts: fx.checkouts,
        queryFn: async (modelSpec, _prompt, qOpts) => {
          const exec = qOpts.toolExecutor;
          listOut = await exec.execute("list_files", { root: "artifacts" });
          searchOut = await exec.execute("search_code", {
            root: "artifacts",
            pattern: "ALLOWED_ARTIFACT|LEAKED_",
          });
          for (const p of ["_git-cache/config", "99-review.md", "99-raw/diff.txt", "42-check/pr/leak.js"]) {
            blockedReads.push(await exec.execute("read_file", { root: "artifacts", path: p }));
          }
          return okReply(
            modelSpec,
            '## Clean\n\n```json\n{"verdict":"approve","criticalCount":0,"warningCount":0,"suggestionCount":0}\n```'
          );
        },
      });

      assert.doesNotMatch(listOut, /_git-cache|42-check|99-/);
      assert.match(listOut, /profile\.md/);
      assert.match(listOut, /42-raw\/metadata\.json/);
      assert.match(listOut, /42-summary\.md/);

      assert.doesNotMatch(searchOut, /LEAKED_/);
      assert.match(searchOut, /ALLOWED_ARTIFACT/);

      for (const r of blockedReads) {
        assert.match(r, /^ERROR:/);
      }
    } finally {
      fx.cleanup();
    }
  });

  it("gates deltaOnly in runFullPipeline on flags.delta && existsSync(rawDir/overview.txt)", async () => {
    const fx = makeFixture();
    try {
      const seenPrFetchCalls = [];
      const mockExecFn = async (cmd, args) => {
        if (cmd === "bash" && String(args[0]).endsWith("fetch-pr-data.sh")) {
          seenPrFetchCalls.push([...args]);
        }
        if (cmd === "gh" && args[1] === "user") {
          return { stdout: "reviewer\n", stderr: "" };
        }
        if (cmd === "git" || cmd === "bash") {
          return { stdout: "", stderr: "" };
        }
        throw new Error("no remote git");
      };
      const stubQueryFn = async (modelSpec, _prompt, qOpts) => {
        if (qOpts?.stage === "summary") {
          return okReply(
            modelSpec,
            '## Summary\n\n```json\n{"perspective":"reviewer","scope":{"runDeepReview":false,"runImpact":false,"reason":"small"}}\n```'
          );
        }
        if (qOpts?.stage === "review") {
          return okReply(
            modelSpec,
            '## Review\n\n```json\n{"verdict":"approve","criticalCount":0,"warningCount":0,"suggestionCount":0}\n```'
          );
        }
        if (qOpts?.stage === "draft") {
          return okReply(modelSpec, '```json\n{"inlineComments":0,"generalComments":0}\n```');
        }
        throw new Error(`Unexpected stage: ${qOpts?.stage}`);
      };

      // 1. overview.txt does NOT exist yet -> must NOT pass --delta-only even when flags.delta=true
      await runFullPipeline({
        pr: fx.pr,
        preset: BUILTIN_PRESETS.anthropic,
        dataRoot: fx.root,
        repoDir: fx.repoDir,
        rawDir: fx.rawDir,
        skipFetch: false,
        flags: { delta: true, noFactCheck: true },
        execFn: mockExecFn,
        queryFn: stubQueryFn,
      });
      assert.equal(seenPrFetchCalls.length, 1);
      assert.equal(
        seenPrFetchCalls[0].includes("--delta-only"),
        false,
        "Must not pass --delta-only when overview.txt is missing"
      );

      // 2. overview.txt exists -> passes --delta-only when flags.delta=true
      writeFileSync(join(fx.rawDir, "overview.txt"), "PR Overview\n", "utf8");
      await runFullPipeline({
        pr: fx.pr,
        preset: BUILTIN_PRESETS.anthropic,
        dataRoot: fx.root,
        repoDir: fx.repoDir,
        rawDir: fx.rawDir,
        skipFetch: false,
        flags: { delta: true, noFactCheck: true },
        execFn: mockExecFn,
        queryFn: stubQueryFn,
      });
      assert.equal(seenPrFetchCalls.length, 2);
      assert.equal(
        seenPrFetchCalls[1].includes("--delta-only"),
        true,
        "Should pass --delta-only when overview.txt exists and flags.delta=true"
      );
    } finally {
      fx.cleanup();
    }
  });

  it("removes stale deep-review/impact artifacts when skipped and updates draft counts after fact-check", async () => {
    const fx = makeFixture();
    let draftPromptSeen = "";
    try {
      // Seed stale deep-review and impact files from a prior run
      writeFileSync(join(fx.repoDir, "42-deep-review.md"), "STALE_DEEP_REVIEW_LEAK\n", "utf8");
      writeFileSync(join(fx.repoDir, "42-impact.md"), "STALE_IMPACT_LEAK\n", "utf8");

      const result = await runFullPipeline({
        pr: fx.pr,
        preset: BUILTIN_PRESETS.anthropic,
        dataRoot: fx.root,
        repoDir: fx.repoDir,
        rawDir: fx.rawDir,
        checkouts: fx.checkouts,
        skipFetch: true,
        queryFn: async (modelSpec, prompt, qOpts) => {
          if (qOpts?.stage === "summary") {
            return okReply(
              modelSpec,
              '## Summary\n\n```json\n{"perspective":"reviewer","scope":{"runDeepReview":false,"runImpact":false,"reason":"focused"}}\n```'
            );
          }
          if (qOpts?.stage === "review") {
            return okReply(
              modelSpec,
              '## Review\n\nTwo warnings.\n\n```json\n{"verdict":"comment","criticalCount":0,"warningCount":2,"suggestionCount":0}\n```'
            );
          }
          if (qOpts?.stage === "draft") {
            draftPromptSeen = prompt;
            return okReply(
              modelSpec,
              [
                "## 1. Real issue",
                "**File:** `pkg/reconciler.go:11`",
                "",
                "Cancel context on return.",
                "",
                "## 2. Hallucinated issue",
                "**File:** `pkg/reconciler.go:12`",
                "",
                "Non-existent helper panics.",
                "",
                "## 3. General note",
                "**General**",
                "",
                "Consider adding unit tests.",
                "",
                '```json\n{"inlineComments":2,"generalComments":1}\n```',
              ].join("\n")
            );
          }
          if (qOpts?.stage === "split-claims") {
            return okReply(
              modelSpec,
              JSON.stringify({
                claims: [
                  {
                    id: "c2-1",
                    comment: "2. Hallucinated issue",
                    quote: "Non-existent helper panics.",
                    kind: "pr-code",
                  },
                ],
              })
            );
          }
          if (qOpts?.stage === "verify-claim" || qOpts?.stage === "cross-check") {
            return okReply(
              modelSpec,
              '{"id":"c2-1","verdict":"UNSUPPORTED","evidence":"not in pr","correction":""}'
            );
          }
          if (qOpts?.stage === "apply-facts") {
            return okReply(
              modelSpec,
              [
                "## 1. Real issue",
                "**File:** `pkg/reconciler.go:11`",
                "",
                "Cancel context on return.",
                "",
                "## 2. General note",
                "**General**",
                "",
                "Consider adding unit tests.",
                "",
                "Dropped for budget: Minor style nit",
                "",
                '```json\n{"inlineComments":1,"generalComments":1,"corrected":0,"dropped":1}\n```',
              ].join("\n")
            );
          }
          throw new Error(`Unexpected stage: ${qOpts?.stage}`);
        },
      });

      assert.doesNotMatch(draftPromptSeen, /STALE_DEEP_REVIEW_LEAK/);
      assert.doesNotMatch(draftPromptSeen, /STALE_IMPACT_LEAK/);
      assert.equal(existsSync(join(fx.repoDir, "42-deep-review.md")), false);
      assert.equal(existsSync(join(fx.repoDir, "42-impact.md")), false);

      // Post-fact-check counts must reflect the rewritten 42-comment.md (1 inline, 1 general), NOT pre-check 2 inline!
      assert.equal(result.draft.inlineComments, 1);
      assert.equal(result.draft.generalComments, 1);
      assert.equal(result.factCheck.inlineComments, 1);
      assert.equal(result.factCheck.generalComments, 1);
    } finally {
      fx.cleanup();
    }
  });

  it("caps diffText at 200,000 chars across review, deep-review, impact, and draft prompts", () => {
    const pr = { owner: "org", repo: "srv", number: 42 };
    const oversizedDiff = `${"d".repeat(200_000)}TAIL_BEYOND_CAP_XYZ`;
    const expectedNotice =
      "(Diff truncated at 200000 characters — use read_file / search_code on mounted roots to inspect remaining files; in draft, place findings for truncated hunks as **General** comments.)";

    const prompts = [
      ["review", buildReviewPrompt({ pr, diffText: oversizedDiff })],
      ["deep-review", buildDeepReviewPrompt({ pr, reviewText: "ok", diffText: oversizedDiff })],
      ["impact", buildImpactPrompt({ pr, reviewText: "ok", diffText: oversizedDiff })],
      ["draft", buildDraftPrompt({ pr, reviewText: "ok", diffText: oversizedDiff })],
    ];

    for (const [stage, built] of prompts) {
      assert.ok(
        built.includes(expectedNotice),
        `Expected 200k truncation notice in ${stage} prompt`
      );
      assert.equal(
        built.includes("TAIL_BEYOND_CAP_XYZ"),
        false,
        `Expected ${stage} prompt to strip diff characters past 200,000`
      );
    }
  });
});

describe("progress narration events", () => {
  function captureLogFn() {
    const lines = [];
    return { lines, logFn: (msg) => lines.push(String(msg)) };
  }

  function baseCtx(fx, extra = {}) {
    return {
      pr: fx.pr,
      preset: BUILTIN_PRESETS.anthropic,
      dataRoot: fx.root,
      repoDir: fx.repoDir,
      rawDir: fx.rawDir,
      checkouts: fx.checkouts,
      ...extra,
    };
  }

  it("emits one started and one done-in-Xs event per ensemble reviewer", async () => {
    const fx = makeFixture();
    const { lines, logFn } = captureLogFn();
    const preset = BUILTIN_PRESETS.default;
    try {
      writeFileSync(join(fx.repoDir, "42-summary.md"), "## Summary\n", "utf8");

      const res = await runReviewStage(
        baseCtx(fx, {
          preset,
          logFn,
          queryFn: async (modelSpec, _prompt, qOpts) => {
            if (qOpts?.stage === "review") {
              return okReply(
                modelSpec,
                `## Findings from ${modelSpec.name}\n\n- Check context cancellation.\n\n\`\`\`json\n{"verdict":"comment","criticalCount":0,"warningCount":1,"suggestionCount":0}\n\`\`\``
              );
            }
            assert.equal(qOpts?.stage, "reconcile");
            return okReply(
              modelSpec,
              '## Reconciled\n\n- Check context cancellation.\n\n```json\n{"verdict":"comment","criticalCount":0,"warningCount":1,"suggestionCount":0}\n```'
            );
          },
        })
      );

      assert.equal(res.degraded, false);
      for (const spec of preset.reviewers) {
        assert.equal(
          lines.filter((line) => line === `[review] ${spec.name} started`).length,
          1,
          `expected one started event for ${spec.name}; got:\n${lines.join("\n")}`
        );
        assert.equal(
          lines.filter(
            (line) =>
              line.startsWith(`[review] ${spec.name} `) &&
              /^\[review\] .+ done in \d+s$/.test(line)
          ).length,
          1,
          `expected one done event for ${spec.name}; got:\n${lines.join("\n")}`
        );
      }
      assert.equal(
        lines.filter((line) => /^\[review\] .+ failed in \d+s: /.test(line)).length,
        0
      );
    } finally {
      fx.cleanup();
    }
  });

  it("emits failed-in-Xs review events with the failure reason for throwing and erroring reviewers", async () => {
    const fx = makeFixture();
    const { lines, logFn } = captureLogFn();
    const preset = BUILTIN_PRESETS.default;
    const [throwing, erroring, surviving] = preset.reviewers;
    try {
      const res = await runReviewStage(
        baseCtx(fx, {
          preset,
          logFn,
          queryFn: async (modelSpec, _prompt, qOpts) => {
            assert.equal(qOpts?.stage, "review");
            if (modelSpec.name === throwing.name) {
              throw new Error("socket hang up");
            }
            if (modelSpec.name === erroring.name) {
              return failReply(modelSpec, "HTTP 503");
            }
            return okReply(
              modelSpec,
              '## Surviving Review\n\nOne warning.\n\n```json\n{"verdict":"comment","criticalCount":0,"warningCount":1,"suggestionCount":0}\n```'
            );
          },
        })
      );

      assert.equal(res.degraded, true);
      assert.ok(lines.includes(`[review] ${throwing.name} started`));
      assert.ok(lines.includes(`[review] ${erroring.name} started`));
      assert.ok(
        lines.some(
          (line) =>
            line.startsWith(`[review] ${throwing.name} failed in `) &&
            line.endsWith("s: socket hang up") &&
            /^\[review\] .+ failed in \d+s: socket hang up$/.test(line)
        ),
        `expected throwing reviewer failure event; got:\n${lines.join("\n")}`
      );
      assert.ok(
        lines.some(
          (line) =>
            line.startsWith(`[review] ${erroring.name} failed in `) &&
            line.endsWith("s: HTTP 503") &&
            /^\[review\] .+ failed in \d+s: HTTP 503$/.test(line)
        ),
        `expected erroring reviewer failure event; got:\n${lines.join("\n")}`
      );
      assert.ok(
        lines.some(
          (line) =>
            line.startsWith(`[review] ${surviving.name} `) &&
            /^\[review\] .+ done in \d+s$/.test(line)
        ),
        `expected surviving reviewer done event; got:\n${lines.join("\n")}`
      );
    } finally {
      fx.cleanup();
    }
  });

  it("logs a terminal review failure event when every reviewer fails", async () => {
    const fx = makeFixture();
    const { lines, logFn } = captureLogFn();
    const preset = BUILTIN_PRESETS.default;
    try {
      await assert.rejects(
        () =>
          runReviewStage(
            baseCtx(fx, {
              preset,
              logFn,
              queryFn: async (modelSpec) => failReply(modelSpec, "HTTP 503"),
            })
          ),
        /All reviewers failed/
      );
      assert.equal(
        lines.filter((line) => /^\[review\] failed in \d+s: all reviewers failed$/.test(line)).length,
        1,
        `expected one terminal review failure event; got:\n${lines.join("\n")}`
      );
      assert.equal(
        lines.filter((line) => /^\[review\] done in \d+s$/.test(line)).length,
        0,
        `expected no review done event on total failure; got:\n${lines.join("\n")}`
      );
    } finally {
      fx.cleanup();
    }
  });

  it("logs a terminal reconcile failure event when synthesis fails", async () => {
    const fx = makeFixture();
    const { lines, logFn } = captureLogFn();
    const preset = BUILTIN_PRESETS.default;
    try {
      const res = await runReviewStage(
        baseCtx(fx, {
          preset,
          logFn,
          queryFn: async (modelSpec, _prompt, qOpts) => {
            if (qOpts?.stage === "review") {
              return okReply(
                modelSpec,
                '## Review\n\nFinding.\n\n```json\n{"verdict":"comment","criticalCount":0,"warningCount":1,"suggestionCount":0}\n```'
              );
            }
            assert.equal(qOpts?.stage, "reconcile");
            return failReply(modelSpec, "HTTP 503");
          },
        })
      );
      assert.equal(res.degraded, true);
      assert.ok(
        lines.some((line) => /^\[reconcile\] failed in \d+s: /.test(line)),
        `expected reconcile failure event; got:\n${lines.join("\n")}`
      );
      assert.equal(
        lines.filter((line) => /^\[reconcile\] done in \d+s$/.test(line)).length,
        0,
        `expected no reconcile done event on failure; got:\n${lines.join("\n")}`
      );
    } finally {
      fx.cleanup();
    }
  });

  it("emits done-in-Xs completion events for summary, deep-review, impact, draft, and learn-repo", async () => {
    const fx = makeFixture();
    const { lines, logFn } = captureLogFn();
    try {
      await runSummaryStage(
        baseCtx(fx, {
          logFn,
          queryFn: async (modelSpec) =>
            okReply(
              modelSpec,
              '## Summary\n\nFocused fix.\n\n```json\n{"perspective":"reviewer","scope":{"runDeepReview":false,"runImpact":false,"reason":"small"}}\n```'
            ),
        })
      );

      writeFileSync(
        join(fx.repoDir, "42-review.md"),
        "## Review\n\nSTANDARD_REVIEW_COMPLETE: owner/repo#42\n",
        "utf8"
      );

      await runDeepReviewStage(
        baseCtx(fx, {
          logFn,
          queryFn: async (modelSpec) => okReply(modelSpec, "## Deep Review\n\nEdge cases.\n"),
        })
      );
      await runImpactStage(
        baseCtx(fx, {
          logFn,
          queryFn: async (modelSpec) => okReply(modelSpec, "## Impact\n\nNo system impact.\n"),
        })
      );
      await runDraftStage(
        baseCtx(fx, {
          logFn,
          queryFn: async (modelSpec) =>
            okReply(modelSpec, '```json\n{"inlineComments":0,"generalComments":0}\n```'),
        })
      );
      await runLearnRepoStage(
        baseCtx(fx, {
          repo: { owner: "owner", repo: "repo" },
          repoContext: { readmeText: "# Repo\nGo operator." },
          flags: { mode: "regenerate" },
          logFn,
          queryFn: async (modelSpec) => okReply(modelSpec, "# Repository Profile\n\nGo operator.\n"),
        })
      );

      for (const stage of ["summary", "deep-review", "impact", "draft", "learn-repo"]) {
        assert.equal(
          lines.filter(
            (line) =>
              line.startsWith(`[${stage}] `) && /^\[[a-z-]+\] done in \d+s$/.test(line)
          ).length,
          1,
          `expected one "${stage} done" event; got:\n${lines.join("\n")}`
        );
      }
    } finally {
      fx.cleanup();
    }
  });

  it("emits split-claims, per-claim verification, and completion events in the fact-check stage", async () => {
    const fx = makeFixture();
    const { lines, logFn } = captureLogFn();
    const claims = [1, 2, 3].map((n) => ({
      id: `c1-${n}`,
      comment: "1. Timeout",
      quote: `Claim ${n}`,
      kind: "pr-code",
    }));
    try {
      writeFileSync(
        join(fx.repoDir, "42-comment.md"),
        "## 1. Timeout\n**File:** `pkg/reconciler.go:11`\n\nSets a 5 second timeout.\n",
        "utf8"
      );

      const res = await runFactCheckStage(
        baseCtx(fx, {
          logFn,
          queryFn: async (modelSpec, prompt, qOpts) => {
            if (qOpts?.stage === "split-claims") {
              return okReply(modelSpec, JSON.stringify({ claims }));
            }
            if (qOpts?.stage === "verify-claim") {
              const idMatch = prompt.match(/"id"\s*:\s*"([^"]+)"/);
              return okReply(
                modelSpec,
                JSON.stringify({
                  id: idMatch[1],
                  verdict: "CONFIRMED",
                  evidence: "pr:pkg/reconciler.go:11",
                  correction: "",
                })
              );
            }
            throw new Error(`Unexpected stage ${qOpts?.stage}`);
          },
        })
      );

      assert.equal(res.confirmed, 3);
      assert.ok(lines.includes(`[fact-check] split ${claims.length} claims`));
      for (let i = 0; i < claims.length; i += 1) {
        assert.equal(
          lines.filter((line) => line === `[fact-check] verifying claim ${i + 1}/${claims.length}...`)
            .length,
          1,
          `expected verifying event ${i + 1}/${claims.length}; got:\n${lines.join("\n")}`
        );
      }
      assert.equal(
        lines.filter((line) => /^\[fact-check\] done in \d+s$/.test(line)).length,
        1,
        `expected one fact-check done event; got:\n${lines.join("\n")}`
      );
    } finally {
      fx.cleanup();
    }
  });

  it("emits started and done events for every run-mode stage of runFullPipeline", async () => {
    const fx = makeFixture();
    const { lines, logFn } = captureLogFn();
    const preset = BUILTIN_PRESETS.default;
    try {
      await runFullPipeline(
        baseCtx(fx, {
          preset,
          skipFetch: true,
          flags: { deep: true, impact: true },
          logFn,
          queryFn: async (modelSpec, _prompt, qOpts) => {
            if (qOpts?.stage === "summary") {
              return okReply(
                modelSpec,
                '## Summary\n\nBody.\n\n```json\n{"perspective":"reviewer","scope":{"runDeepReview":true,"runImpact":true,"reason":"broad"}}\n```'
              );
            }
            if (qOpts?.stage === "review" || qOpts?.stage === "reconcile") {
              return okReply(
                modelSpec,
                '## Review\n\nFinding 1.\n\n```json\n{"verdict":"comment","criticalCount":0,"warningCount":1,"suggestionCount":0}\n```'
              );
            }
            if (qOpts?.stage === "deep-review") {
              return okReply(modelSpec, "## Deep Review\n\nEdge case analysis.\n");
            }
            if (qOpts?.stage === "impact") {
              return okReply(modelSpec, "## Impact\n\nNo system impact.\n");
            }
            if (qOpts?.stage === "draft") {
              return okReply(
                modelSpec,
                '## 1. Handle timeout\n**File:** `pkg/reconciler.go:11`\n\nPlease check cancellation.\n\n```json\n{"inlineComments":1,"generalComments":0}\n```'
              );
            }
            if (qOpts?.stage === "split-claims") {
              return okReply(
                modelSpec,
                '{"claims":[{"id":"c1-1","comment":"1. Handle timeout","quote":"Please check cancellation.","kind":"pr-code"}]}'
              );
            }
            if (qOpts?.stage === "verify-claim") {
              return okReply(
                modelSpec,
                '{"id":"c1-1","verdict":"CONFIRMED","evidence":"pr:pkg/reconciler.go:11","correction":""}'
              );
            }
            throw new Error(`Unexpected stage in pipeline: ${qOpts?.stage}`);
          },
        })
      );

      for (const stage of ["summary", "deep-review", "impact", "draft", "fact-check"]) {
        assert.equal(
          lines.filter((line) => line === `[${stage}] started`).length,
          1,
          `expected one "${stage} started" event; got:\n${lines.join("\n")}`
        );
        assert.equal(
          lines.filter((line) => new RegExp(`^\\[${stage}\\] done in \\d+s$`).test(line)).length,
          1,
          `expected one "${stage} done" event; got:\n${lines.join("\n")}`
        );
      }
      for (const spec of preset.reviewers) {
        assert.equal(
          lines.filter((line) => line === `[review] ${spec.name} started`).length,
          1,
          `expected one started event for ${spec.name}; got:\n${lines.join("\n")}`
        );
        assert.equal(
          lines.filter(
            (line) =>
              line.startsWith(`[review] ${spec.name} `) &&
              /^\[review\] .+ done in \d+s$/.test(line)
          ).length,
          1,
          `expected one done event for ${spec.name}; got:\n${lines.join("\n")}`
        );
      }
      assert.equal(
        lines.filter((line) => /^\[review\] done in \d+s$/.test(line)).length,
        1,
        `expected one aggregate review done event; got:\n${lines.join("\n")}`
      );
      assert.equal(
        lines.filter((line) => line === "[reconcile] started").length,
        1,
        `expected one reconcile started event; got:\n${lines.join("\n")}`
      );
      assert.equal(
        lines.filter((line) => /^\[reconcile\] done in \d+s$/.test(line)).length,
        1,
        `expected one reconcile done event; got:\n${lines.join("\n")}`
      );
    } finally {
      fx.cleanup();
    }
  });
});
