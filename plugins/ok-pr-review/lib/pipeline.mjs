import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  DEFAULT_COMMENT_BUDGET,
  resolveDataRoot,
  resolveVoiceProfilePath,
} from "./config.mjs";
import {
  buildLinkedContext,
  defaultExecFn,
  ensureGithubUser,
  ensurePinnedCheckouts,
  fetchPrArtifacts,
} from "./context.mjs";
import { queryModel } from "./enmaas.mjs";
import {
  buildApplyFactsPrompt,
  buildCrossCheckPrompt,
  buildDeepReviewPrompt,
  buildDraftPrompt,
  buildImpactPrompt,
  buildLearnRepoPrompt,
  buildReconcilePrompt,
  buildReviewPrompt,
  buildSplitClaimsPrompt,
  buildSummaryPrompt,
  buildVerifyClaimPrompt,
  extractTrailingJson,
  isDocsOnlyFileList,
} from "./prompts.mjs";
import { createToolExecutor } from "./tools.mjs";

const FACT_CHECK_CONCURRENCY = 4;
const VALID_CLAIM_VERDICTS = new Set([
  "CONFIRMED",
  "WRONG",
  "IMPRECISE",
  "UNSUPPORTED",
]);

function elapsedSeconds(t0) {
  return Math.round((Date.now() - t0) / 1000);
}

function readOptionalFile(filePath) {
  if (!filePath || !existsSync(filePath)) {
    return "";
  }
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return "";
  }
}

function slugifyModelName(name) {
  return (
    String(name || "reviewer")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "reviewer"
  );
}

function resolvePaths(ctx) {
  const target = ctx.pr ?? ctx.repo;
  if (!target?.owner || !target?.repo) {
    throw new Error("Pipeline context requires owner and repo");
  }
  const dataRoot = ctx.dataRoot ?? ctx.config?.dataRoot ?? resolveDataRoot();
  const repoDir =
    ctx.repoDir ?? join(dataRoot, "repos", target.owner, target.repo);
  const prNum = ctx.pr?.number;
  const rawDir =
    ctx.rawDir ?? (prNum !== undefined ? join(repoDir, `${prNum}-raw`) : null);

  return {
    dataRoot,
    repoDir,
    rawDir,
    linkedContextPath: prNum !== undefined ? join(repoDir, `${prNum}-linked-context.md`) : null,
    summaryPath: prNum !== undefined ? join(repoDir, `${prNum}-summary.md`) : null,
    reviewPath: prNum !== undefined ? join(repoDir, `${prNum}-review.md`) : null,
    deepReviewPath: prNum !== undefined ? join(repoDir, `${prNum}-deep-review.md`) : null,
    impactPath: prNum !== undefined ? join(repoDir, `${prNum}-impact.md`) : null,
    commentPath: prNum !== undefined ? join(repoDir, `${prNum}-comment.md`) : null,
    commentPrecheckPath:
      prNum !== undefined ? join(repoDir, `${prNum}-comment-precheck.md`) : null,
    factCheckPath: prNum !== undefined ? join(repoDir, `${prNum}-fact-check.md`) : null,
    profilePath: join(repoDir, "profile.md"),
  };
}

function getQueryFn(ctx) {
  if (typeof ctx.queryFn === "function") {
    return (modelSpec, prompt, qOpts = {}) =>
      ctx.queryFn(modelSpec, prompt, qOpts);
  }
  return (modelSpec, prompt, qOpts = {}) =>
    queryModel(modelSpec, prompt, {
      apiKey: ctx.apiKey,
      baseUrl: ctx.config?.baseUrl,
      timeoutMs: ctx.flags?.timeoutMs ?? ctx.config?.timeoutMs,
      ...qOpts,
    });
}

function buildStageToolExecutor(ctx, repoDir) {
  mkdirSync(repoDir, { recursive: true });
  const rootsMap = {
    ...(ctx.checkouts?.ok ? ctx.checkouts.roots : {}),
    artifacts: repoDir,
  };
  const prNum = ctx.pr?.number;
  const rawPrefix = prNum !== undefined ? `${prNum}-raw` : null;
  const mdPrefix = prNum !== undefined ? `${prNum}-` : null;

  const artifactsFilter = (relPosixPath, isDir) => {
    if (relPosixPath === "profile.md") {
      return !isDir;
    }
    if (rawPrefix) {
      if (relPosixPath === rawPrefix) {
        return isDir;
      }
      if (relPosixPath.startsWith(`${rawPrefix}/`)) {
        return true;
      }
    }
    if (
      mdPrefix &&
      !isDir &&
      !relPosixPath.includes("/") &&
      relPosixPath.startsWith(mdPrefix) &&
      relPosixPath.endsWith(".md")
    ) {
      return true;
    }
    return false;
  };

  return createToolExecutor(rootsMap, {
    rootFilters: prNum !== undefined ? { artifacts: artifactsFilter } : {},
    rootExcludeGlobs: { artifacts: ["_git-cache/**", "*-check/**"] },
  });
}

function extractJsonPayload(text) {
  const { data } = extractTrailingJson(text);
  if (data !== null) {
    return data;
  }
  if (typeof text !== "string") {
    return null;
  }

  const fenceMatches = [...text.matchAll(/```json\b\s*([\s\S]*?)```/gi)];
  for (let i = fenceMatches.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(fenceMatches[i][1].trim());
      if (parsed !== null && typeof parsed === "object") {
        return parsed;
      }
    } catch {
      // Try earlier fence or bare delimiters below.
    }
  }

  const trySlice = (start, end) => {
    if (start === -1 || end <= start) {
      return null;
    }
    try {
      const parsed = JSON.parse(text.slice(start, end + 1));
      return parsed !== null && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  };

  const arrStart = text.indexOf("[");
  const arrEnd = text.lastIndexOf("]");
  const objStart = text.indexOf("{");
  const objEnd = text.lastIndexOf("}");

  if (arrStart !== -1 && (objStart === -1 || arrStart < objStart)) {
    return trySlice(arrStart, arrEnd) ?? trySlice(objStart, objEnd);
  }
  return trySlice(objStart, objEnd) ?? trySlice(arrStart, arrEnd);
}

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let nextIdx = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < items.length) {
        const idx = nextIdx;
        nextIdx += 1;
        results[idx] = await worker(items[idx], idx);
      }
    })
  );
  return results;
}

function applyScopeOverrides(scope, flags = {}) {
  let { runDeepReview, runImpact } = scope;
  if (flags?.noDeep) {
    runDeepReview = false;
  } else if (flags?.deep) {
    runDeepReview = true;
  }
  if (flags?.noImpact) {
    runImpact = false;
  } else if (flags?.impact) {
    runImpact = true;
  }
  return {
    runDeepReview: Boolean(runDeepReview),
    runImpact: Boolean(runImpact),
    reason: scope.reason ?? "",
  };
}

function ensureReviewCompleteMarker(markdown, pr) {
  const marker = `STANDARD_REVIEW_COMPLETE: ${pr.owner}/${pr.repo}#${pr.number}`;
  const trimmed = markdown.trim();
  if (trimmed.endsWith(marker)) {
    return `${trimmed}\n`;
  }
  return `${trimmed}\n\n${marker}\n`;
}

function countDraftSections(markdown) {
  if (typeof markdown !== "string" || markdown.trim().length === 0) {
    return { inlineComments: 0, generalComments: 0 };
  }
  let inlineComments = 0;
  let generalComments = 0;
  let inFence = false;
  let inSection = false;
  let skipSection = false;
  let filePath = "";
  let lineNum = 0;
  let bodyLines = [];

  const flush = () => {
    if (!inSection || skipSection) {
      return;
    }
    if (bodyLines.join("\n").trim().length === 0) {
      return;
    }
    if (filePath.length > 0 && lineNum > 0) {
      inlineComments += 1;
    } else {
      generalComments += 1;
    }
  };

  for (const rawLine of markdown.split(/\r?\n/)) {
    if (/^[ \t]*```/.test(rawLine)) {
      if (inSection && !skipSection) {
        bodyLines.push(rawLine);
      }
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      if (inSection && !skipSection) {
        bodyLines.push(rawLine);
      }
      continue;
    }
    if (/^[ \t]*(?:\*\*|_)?Dropped for budget(?:\*\*|_)?:/i.test(rawLine)) {
      flush();
      inSection = false;
      break;
    }
    if (/^## +/.test(rawLine)) {
      flush();
      inSection = true;
      skipSection = false;
      filePath = "";
      lineNum = 0;
      bodyLines = [];

      const heading = rawLine.replace(/^## +/, "");
      if (
        (heading.includes("~~") && /(?:ADDRESSED|DROPPED)/.test(heading)) ||
        /-[ \t]*(?:ADDRESSED|DROPPED)[ \t]*$/.test(heading) ||
        /^(?:\*\*|_)?Dropped for budget/i.test(heading)
      ) {
        skipSection = true;
      }
      continue;
    }
    if (!inSection || skipSection) {
      continue;
    }
    if (/^\*\*File:\*\*/.test(rawLine)) {
      let raw = rawLine.replace(/^\*\*File:\*\*[ \t]*/, "");
      raw = raw.replace(/`/g, "").trimStart().replace(/[ \t].*$/, "");
      const m = raw.match(/:(\d+)(?:-(\d+))?$/);
      if (m) {
        filePath = raw.slice(0, m.index);
        lineNum = Number.parseInt(m[2] ?? m[1], 10);
      }
      continue;
    }
    if (/^[ \t]*\*\*General\*\*[ \t]*$/.test(rawLine)) {
      continue;
    }
    if (/^[ \t]*---+[ \t]*$/.test(rawLine)) {
      continue;
    }
    bodyLines.push(rawLine);
  }
  flush();

  return { inlineComments, generalComments };
}

export async function runSummaryStage(ctx) {
  const t0 = Date.now();
  const paths = resolvePaths(ctx);
  mkdirSync(paths.repoDir, { recursive: true });
  const queryFn = getQueryFn(ctx);

  let metadata = {};
  const rawMeta = readOptionalFile(join(paths.rawDir, "metadata.json"));
  if (rawMeta) {
    try {
      metadata = JSON.parse(rawMeta);
    } catch {
      metadata = {};
    }
  }
  const filesText = readOptionalFile(join(paths.rawDir, "files.txt"));
  const diffText = readOptionalFile(join(paths.rawDir, "diff.txt"));
  const linkedContextText = readOptionalFile(paths.linkedContextPath);
  const cachedUser = readOptionalFile(join(paths.dataRoot, ".github-user")).trim();
  const githubUser = ctx.githubUser ?? (cachedUser || null);

  ctx.logFn?.("[summary] started");

  const authorLogin = String(metadata?.author?.login ?? "").trim();
  const fallbackPerspective =
    authorLogin &&
    githubUser &&
    authorLogin.toLowerCase() === String(githubUser).trim().toLowerCase()
      ? "author"
      : "reviewer";

  const prompt = buildSummaryPrompt({
    pr: ctx.pr,
    metadata,
    filesText,
    diffText,
    linkedContextText,
    githubUser,
  });

  const res = await queryFn(ctx.preset.mechanical, prompt, { stage: "summary" });
  if (!res.ok) {
    throw new Error(`Summary stage failed (${res.model}): ${res.error}`);
  }

  const { markdown, data } = extractTrailingJson(res.content);
  writeFileSync(paths.summaryPath, `${(markdown || res.content).trim()}\n`, "utf8");

  const perspective =
    data?.perspective === "author" || data?.perspective === "reviewer"
      ? data.perspective
      : fallbackPerspective;
  const rawScope = data?.scope ?? {};
  const scope = applyScopeOverrides(
    {
      runDeepReview: Boolean(rawScope.runDeepReview),
      runImpact: Boolean(rawScope.runImpact),
      reason: typeof rawScope.reason === "string" ? rawScope.reason : "",
    },
    ctx.flags
  );

  ctx.logFn?.(`[summary] done in ${elapsedSeconds(t0)}s`);

  return { filePath: paths.summaryPath, perspective, scope };
}

export async function runReviewStage(ctx) {
  const paths = resolvePaths(ctx);
  mkdirSync(paths.repoDir, { recursive: true });
  const queryFn = getQueryFn(ctx);
  const toolExecutor = buildStageToolExecutor(ctx, paths.repoDir);

  const checkoutsMd = ctx.checkouts?.checkDir
    ? readOptionalFile(join(ctx.checkouts.checkDir, "CHECKOUTS.md"))
    : "";
  const priorReviewText = ctx.flags?.delta ? readOptionalFile(paths.reviewPath) : "";

  const prompt = buildReviewPrompt({
    pr: ctx.pr,
    summaryText: readOptionalFile(paths.summaryPath),
    linkedContextText: readOptionalFile(paths.linkedContextPath),
    profileText: readOptionalFile(paths.profilePath),
    filesText: readOptionalFile(join(paths.rawDir, "files.txt")),
    diffText: readOptionalFile(join(paths.rawDir, "diff.txt")),
    inlineCommentsText: readOptionalFile(join(paths.rawDir, "inline-comments.json")),
    commitsText: readOptionalFile(join(paths.rawDir, "commits.json")),
    priorReviewText,
    deltaMode: Boolean(ctx.flags?.delta),
    hasCheckoutTools: Boolean(ctx.checkouts?.ok),
    checkoutsMd,
  });

  const reviewers = ctx.preset.reviewers;
  const reviewT0 = Date.now();
  const settledResults = await Promise.allSettled(
    reviewers.map((spec) =>
      Promise.resolve().then(async () => {
        ctx.logFn?.(`[review] ${spec.name} started`);
        const t0 = Date.now();
        try {
          const res = await queryFn(spec, prompt, { stage: "review", toolExecutor });
          const secs = elapsedSeconds(t0);
          if (res?.ok && typeof res.content === "string" && res.content.trim().length > 0) {
            ctx.logFn?.(`[review] ${spec.name} done in ${secs}s`);
          } else {
            ctx.logFn?.(
              `[review] ${spec.name} failed in ${secs}s: ${res?.error || "empty response"}`
            );
          }
          return res;
        } catch (err) {
          ctx.logFn?.(
            `[review] ${spec.name} failed in ${elapsedSeconds(t0)}s: ${
              err?.message ?? String(err)
            }`
          );
          throw err;
        }
      })
    )
  );
  const succeeded = [];
  const errors = [];
  for (let i = 0; i < reviewers.length; i += 1) {
    const settled = settledResults[i];
    if (settled.status === "rejected") {
      const errMsg = settled.reason?.message ?? String(settled.reason);
      errors.push(`${reviewers[i].name}: ${errMsg}`);
      continue;
    }
    const r = settled.value;
    const modelName = r?.model || reviewers[i].name;
    if (r?.ok && typeof r.content === "string" && r.content.trim().length > 0) {
      const cleaned = extractTrailingJson(r.content).markdown || r.content.trim();
      if (reviewers.length > 1) {
        const slug = slugifyModelName(modelName);
        writeFileSync(
          join(paths.repoDir, `${ctx.pr.number}-review-${slug}.md`),
          `${cleaned}\n`,
          "utf8"
        );
      }
      succeeded.push({ model: modelName, content: r.content });
    } else {
      errors.push(`${modelName}: ${r?.error || "empty response"}`);
    }
  }

  if (succeeded.length === 0) {
    ctx.logFn?.(`[review] failed in ${elapsedSeconds(reviewT0)}s: all reviewers failed`);
    throw new Error(`All reviewers failed: ${errors.join("; ")}`);
  }
  ctx.logFn?.(`[review] done in ${elapsedSeconds(reviewT0)}s`);

  let degraded = succeeded.length < reviewers.length;
  let reconcileFailure = "";
  let finalRaw = succeeded[0].content;

  if (succeeded.length >= 2) {
    let reconcileRes = null;
    ctx.logFn?.("[reconcile] started");
    const reconcileT0 = Date.now();
    try {
      reconcileRes = await queryFn(
        ctx.preset.synthesis,
        buildReconcilePrompt({ pr: ctx.pr, reviews: succeeded }),
        { stage: "reconcile" }
      );
    } catch (err) {
      reconcileFailure = `reconcile threw: ${err?.message ?? String(err)}`;
    }
    if (reconcileRes?.ok && reconcileRes.content.trim().length > 0) {
      ctx.logFn?.(`[reconcile] done in ${elapsedSeconds(reconcileT0)}s`);
      finalRaw = reconcileRes.content;
    } else {
      degraded = true;
      if (!reconcileFailure) {
        reconcileFailure = `reconcile failed: ${reconcileRes?.error || "empty response"}`;
      }
      ctx.logFn?.(
        `[reconcile] failed in ${elapsedSeconds(reconcileT0)}s: ${reconcileFailure}`
      );
      finalRaw = succeeded
        .map((s) => `## Review (${s.model})\n\n${extractTrailingJson(s.content).markdown}`)
        .join("\n\n---\n\n");
    }
  }

  const { markdown, data } = extractTrailingJson(finalRaw);
  let reviewBody = (markdown || finalRaw).trim();
  if (reviewers.length > 1 && degraded) {
    const details = [...errors, reconcileFailure].filter(Boolean).join("; ");
    const degradedBanner = `> **Note:** Degraded ensemble review (${succeeded.length}/${reviewers.length} reviewers succeeded${details ? `; ${details}` : ""}).`;
    reviewBody = `${degradedBanner}\n\n${reviewBody}`;
  }
  const bodyWithMarker = ensureReviewCompleteMarker(reviewBody, ctx.pr);
  writeFileSync(paths.reviewPath, bodyWithMarker, "utf8");

  return {
    filePath: paths.reviewPath,
    verdict: typeof data?.verdict === "string" ? data.verdict : "comment",
    criticalCount: Number(data?.criticalCount ?? 0),
    warningCount: Number(data?.warningCount ?? 0),
    suggestionCount: Number(data?.suggestionCount ?? 0),
    degraded,
  };
}

export async function runDeepReviewStage(ctx) {
  const t0 = Date.now();
  const paths = resolvePaths(ctx);
  if (!existsSync(paths.reviewPath)) {
    throw new Error(
      `Prerequisite missing: ${paths.reviewPath} does not exist. Run standard review first.`
    );
  }
  ctx.logFn?.("[deep-review] started");
  const queryFn = getQueryFn(ctx);
  const toolExecutor = buildStageToolExecutor(ctx, paths.repoDir);
  const checkoutsMd = ctx.checkouts?.checkDir
    ? readOptionalFile(join(ctx.checkouts.checkDir, "CHECKOUTS.md"))
    : "";

  const prompt = buildDeepReviewPrompt({
    pr: ctx.pr,
    summaryText: readOptionalFile(paths.summaryPath),
    reviewText: readOptionalFile(paths.reviewPath),
    linkedContextText: readOptionalFile(paths.linkedContextPath),
    profileText: readOptionalFile(paths.profilePath),
    filesText: readOptionalFile(join(paths.rawDir, "files.txt")),
    diffText: readOptionalFile(join(paths.rawDir, "diff.txt")),
    hasCheckoutTools: Boolean(ctx.checkouts?.ok),
    checkoutsMd,
  });

  const res = await queryFn(ctx.preset.deepReview, prompt, {
    stage: "deep-review",
    toolExecutor,
  });
  if (!res.ok) {
    throw new Error(`Deep-review stage failed (${res.model}): ${res.error}`);
  }

  writeFileSync(paths.deepReviewPath, `${res.content.trim()}\n`, "utf8");
  ctx.logFn?.(`[deep-review] done in ${elapsedSeconds(t0)}s`);
  return { filePath: paths.deepReviewPath };
}

export async function runImpactStage(ctx) {
  const t0 = Date.now();
  const paths = resolvePaths(ctx);
  if (!existsSync(paths.reviewPath)) {
    throw new Error(
      `Prerequisite missing: ${paths.reviewPath} does not exist. Run standard review first.`
    );
  }

  const filesText = readOptionalFile(join(paths.rawDir, "files.txt"));
  if (isDocsOnlyFileList(filesText)) {
    writeFileSync(
      paths.impactPath,
      `# System Impact Review: ${ctx.pr.owner}/${ctx.pr.repo}#${ctx.pr.number}\n\nSkipped Tier 1/2 impact checks: PR changes documentation files only.\n`,
      "utf8"
    );
    return { filePath: paths.impactPath, skippedDocsOnly: true };
  }

  ctx.logFn?.("[impact] started");
  const queryFn = getQueryFn(ctx);
  const toolExecutor = buildStageToolExecutor(ctx, paths.repoDir);
  const checkoutsMd = ctx.checkouts?.checkDir
    ? readOptionalFile(join(ctx.checkouts.checkDir, "CHECKOUTS.md"))
    : "";

  const prompt = buildImpactPrompt({
    pr: ctx.pr,
    summaryText: readOptionalFile(paths.summaryPath),
    reviewText: readOptionalFile(paths.reviewPath),
    linkedContextText: readOptionalFile(paths.linkedContextPath),
    profileText: readOptionalFile(paths.profilePath),
    filesText,
    diffText: readOptionalFile(join(paths.rawDir, "diff.txt")),
    hasCheckoutTools: Boolean(ctx.checkouts?.ok),
    checkoutsMd,
  });

  const res = await queryFn(ctx.preset.impact, prompt, {
    stage: "impact",
    toolExecutor,
  });
  if (!res.ok) {
    throw new Error(`Impact stage failed (${res.model}): ${res.error}`);
  }

  writeFileSync(paths.impactPath, `${res.content.trim()}\n`, "utf8");
  ctx.logFn?.(`[impact] done in ${elapsedSeconds(t0)}s`);
  return { filePath: paths.impactPath, skippedDocsOnly: false };
}

export async function runDraftStage(ctx) {
  const t0 = Date.now();
  const paths = resolvePaths(ctx);
  if (!existsSync(paths.reviewPath)) {
    throw new Error(
      `Prerequisite missing: ${paths.reviewPath} does not exist. Run standard review first.`
    );
  }
  ctx.logFn?.("[draft] started");
  const queryFn = getQueryFn(ctx);
  const commentBudget =
    ctx.flags?.budget ?? ctx.config?.commentBudget ?? DEFAULT_COMMENT_BUDGET;

  let voiceProfileText = ctx.voiceProfileText;
  if (voiceProfileText === undefined) {
    const vpPath = resolveVoiceProfilePath(paths.dataRoot);
    voiceProfileText = vpPath ? readOptionalFile(vpPath) : "";
  }

  const prompt = buildDraftPrompt({
    pr: ctx.pr,
    summaryText: readOptionalFile(paths.summaryPath),
    reviewText: readOptionalFile(paths.reviewPath),
    deepReviewText: readOptionalFile(paths.deepReviewPath),
    impactText: readOptionalFile(paths.impactPath),
    linkedContextText: readOptionalFile(paths.linkedContextPath),
    inlineCommentsText: readOptionalFile(join(paths.rawDir, "inline-comments.json")),
    diffText: readOptionalFile(join(paths.rawDir, "diff.txt")),
    commentBudget,
    voiceProfileText,
  });

  const res = await queryFn(ctx.preset.synthesis, prompt, { stage: "draft" });
  if (!res.ok) {
    throw new Error(`Draft stage failed (${res.model}): ${res.error}`);
  }

  const { markdown, data } = extractTrailingJson(res.content);
  const cleaned = markdown.trim();
  writeFileSync(paths.commentPath, cleaned ? `${cleaned}\n` : "", "utf8");

  const fallbackCounts = countDraftSections(cleaned);
  ctx.logFn?.(`[draft] done in ${elapsedSeconds(t0)}s`);
  return {
    filePath: paths.commentPath,
    inlineComments: Number(data?.inlineComments ?? fallbackCounts.inlineComments),
    generalComments: Number(data?.generalComments ?? fallbackCounts.generalComments),
  };
}

function renderFactCheckReport(pr, verifiedClaims, counts, applyNote) {
  const needHumanItems = verifiedClaims.filter(
    (c) => c.finalVerdict === "SPLIT" || c.finalVerdict === "UNVERIFIED"
  );

  const lines = [
    `# Fact-Check Report: ${pr.owner}/${pr.repo}#${pr.number}`,
    "",
    `- **Claims checked:** ${counts.claimsTotal}`,
    `- **Confirmed:** ${counts.confirmed}`,
    `- **Corrected:** ${counts.corrected}`,
    `- **Dropped:** ${counts.dropped}`,
    `- **Needs human decision:** ${counts.needHuman}`,
  ];
  if (applyNote) {
    lines.push(`- **Note:** ${applyNote}`);
  }

  lines.push("", "## Claim Verdicts", "");
  if (verifiedClaims.length === 0) {
    lines.push("No factual claims extracted.");
  } else {
    for (const c of verifiedClaims) {
      lines.push(
        `- **${c.id}** (${c.kind}, \`${c.finalVerdict}\`): "${c.quote}" — Pass 1: \`${c.pass1.verdict}\` (${c.pass1.evidence || "n/a"})${c.pass2 ? `; Pass 2: \`${c.pass2.verdict}\` (${c.pass2.evidence || "n/a"})` : ""}`
      );
    }
  }

  lines.push("", "## Needs a human decision", "");
  if (needHumanItems.length === 0) {
    lines.push("None.");
  } else {
    for (const c of needHumanItems) {
      lines.push(
        `- **${c.id}** (${c.comment} — \`${c.finalVerdict}\`): "${c.quote}"\n  - Pass 1 (\`${c.pass1.model}\`): \`${c.pass1.verdict}\` — ${c.pass1.evidence || "no evidence"}\n  - Pass 2${c.pass2 ? ` (\`${c.pass2.model}\`): \`${c.pass2.verdict}\` — ${c.pass2.evidence || "no evidence"}` : ": not run"}`
      );
    }
  }
  lines.push("");
  return lines.join("\n");
}

export async function runFactCheckStage(ctx) {
  const t0 = Date.now();
  const paths = resolvePaths(ctx);
  if (ctx.flags?.noFactCheck) {
    return {
      skipped: true,
      reason: "Disabled via --no-fact-check",
      claimsTotal: 0,
      confirmed: 0,
      corrected: 0,
      dropped: 0,
      needHuman: 0,
      reportPath: paths.factCheckPath,
    };
  }
  if (!ctx.checkouts?.ok) {
    return {
      skipped: true,
      reason: ctx.checkouts?.error
        ? `Pinned checkouts unavailable: ${ctx.checkouts.error}`
        : "Pinned checkouts unavailable",
      claimsTotal: 0,
      confirmed: 0,
      corrected: 0,
      dropped: 0,
      needHuman: 0,
      reportPath: paths.factCheckPath,
    };
  }
  if (!existsSync(paths.commentPath)) {
    throw new Error(
      `Prerequisite missing: ${paths.commentPath} does not exist. Run draft stage first.`
    );
  }

  copyFileSync(paths.commentPath, paths.commentPrecheckPath);
  const commentDraftText = readFileSync(paths.commentPath, "utf8");
  const queryFn = getQueryFn(ctx);
  ctx.logFn?.("[fact-check] started");

  const splitRes = await queryFn(
    ctx.preset.mechanical,
    buildSplitClaimsPrompt({ pr: ctx.pr, commentDraftText }),
    { stage: "split-claims" }
  );
  const splitPayload = splitRes.ok ? extractJsonPayload(splitRes.content) : null;
  const rawClaims = Array.isArray(splitPayload)
    ? splitPayload
    : Array.isArray(splitPayload?.claims)
      ? splitPayload.claims
      : [];

  ctx.logFn?.(`[fact-check] split ${rawClaims.length} claims`);

  if (!splitRes.ok || rawClaims.length === 0) {
    const counts = { claimsTotal: 0, confirmed: 0, corrected: 0, dropped: 0, needHuman: 0 };
    const finalCounts = countDraftSections(readOptionalFile(paths.commentPath));
    writeFileSync(
      paths.factCheckPath,
      renderFactCheckReport(
        ctx.pr,
        [],
        counts,
        !splitRes.ok ? `split-claims failed: ${splitRes.error}` : null
      ),
      "utf8"
    );
    return {
      skipped: false,
      ...counts,
      ...finalCounts,
      reportPath: paths.factCheckPath,
    };
  }

  const toolExecutor = buildStageToolExecutor(ctx, paths.repoDir);
  const checkoutsMd = ctx.checkouts?.checkDir
    ? readOptionalFile(join(ctx.checkouts.checkDir, "CHECKOUTS.md"))
    : "";
  const linkedContextText = readOptionalFile(paths.linkedContextPath);

  const pass1Items = await mapWithConcurrency(
    rawClaims,
    FACT_CHECK_CONCURRENCY,
    async (claim, idx) => {
      const normalized = {
        id: String(claim.id ?? `c0-${idx + 1}`),
        comment: String(claim.comment ?? ""),
        quote: String(claim.quote ?? ""),
        kind: String(claim.kind ?? "pr-code"),
      };
      const isCodeClaim = normalized.kind.endsWith("-code");
      const verifierSpec = isCodeClaim
        ? ctx.preset.verifyCode
        : ctx.preset.mechanical;

      ctx.logFn?.(
        `[fact-check] verifying claim ${idx + 1}/${rawClaims.length}...`
      );

      let res;
      try {
        res = await queryFn(
          verifierSpec,
          buildVerifyClaimPrompt({
            pr: ctx.pr,
            claim: normalized,
            commentDraftText,
            checkoutsMd,
            linkedContextText,
          }),
          { stage: "verify-claim", toolExecutor }
        );
      } catch (err) {
        res = { ok: false, error: err?.message ?? String(err) };
      }
      const parsed = res?.ok ? extractJsonPayload(res.content) : null;
      const verdict = String(parsed?.verdict ?? "").toUpperCase();
      if (!res?.ok || !VALID_CLAIM_VERDICTS.has(verdict)) {
        return {
          ...normalized,
          pass1: {
            verdict: "UNVERIFIED",
            evidence: res?.error || "Unparseable verification output",
            correction: "",
            model: verifierSpec.name,
          },
        };
      }
      return {
        ...normalized,
        pass1: {
          verdict,
          evidence: String(parsed?.evidence ?? ""),
          correction: String(parsed?.correction ?? ""),
          model: verifierSpec.name,
        },
      };
    }
  );

  const toCrossCheck = pass1Items.filter(
    (item) => item.pass1.verdict !== "CONFIRMED"
  );
  const pass2ById = new Map();

  await mapWithConcurrency(
    toCrossCheck,
    FACT_CHECK_CONCURRENCY,
    async (item) => {
      let res;
      try {
        res = await queryFn(
          ctx.preset.crossChecker,
          buildCrossCheckPrompt({
            pr: ctx.pr,
            claim: {
              id: item.id,
              comment: item.comment,
              quote: item.quote,
              kind: item.kind,
            },
            pass1Result: item.pass1,
            commentDraftText,
            checkoutsMd,
            linkedContextText,
          }),
          { stage: "cross-check", toolExecutor }
        );
      } catch (err) {
        res = { ok: false, error: err?.message ?? String(err) };
      }
      const parsed = res?.ok ? extractJsonPayload(res.content) : null;
      const verdict = String(parsed?.verdict ?? "").toUpperCase();
      pass2ById.set(item.id, {
        verdict: res?.ok && VALID_CLAIM_VERDICTS.has(verdict) ? verdict : "UNVERIFIED",
        evidence: String(parsed?.evidence ?? res?.error ?? ""),
        correction: String(parsed?.correction ?? ""),
        model: ctx.preset.crossChecker.name,
      });
    }
  );

  const verifiedClaims = pass1Items.map((item) => {
    if (item.pass1.verdict === "CONFIRMED") {
      return { ...item, pass2: null, finalVerdict: "CONFIRMED" };
    }
    const pass2 = pass2ById.get(item.id) ?? null;
    if (item.pass1.verdict === "UNVERIFIED") {
      return { ...item, pass2, finalVerdict: "UNVERIFIED" };
    }
    if (!pass2 || pass2.verdict === "UNVERIFIED") {
      return { ...item, pass2, finalVerdict: "UNVERIFIED" };
    }
    const finalVerdict =
      pass2.verdict === item.pass1.verdict ? item.pass1.verdict : "SPLIT";
    return {
      ...item,
      pass2,
      finalVerdict,
      correction: item.pass1.correction || pass2.correction || "",
      evidence: item.pass1.evidence || pass2.evidence || "",
    };
  });

  const confirmed = verifiedClaims.filter((c) => c.finalVerdict === "CONFIRMED").length;
  const needHuman = verifiedClaims.filter(
    (c) => c.finalVerdict === "SPLIT" || c.finalVerdict === "UNVERIFIED"
  ).length;
  const wrongOrImprecise = verifiedClaims.filter(
    (c) => c.finalVerdict === "WRONG" || c.finalVerdict === "IMPRECISE"
  ).length;
  const unsupported = verifiedClaims.filter(
    (c) => c.finalVerdict === "UNSUPPORTED"
  ).length;

  let corrected = 0;
  let dropped = 0;
  let applyNote = null;

  if (confirmed < verifiedClaims.length) {
    const applyRes = await queryFn(
      ctx.preset.synthesis,
      buildApplyFactsPrompt({ pr: ctx.pr, commentDraftText, verifiedClaims }),
      { stage: "apply-facts" }
    );
    const { markdown, data } = applyRes.ok
      ? extractTrailingJson(applyRes.content)
      : { markdown: "", data: null };

    if (applyRes.ok && markdown.trim().length > 0) {
      writeFileSync(paths.commentPath, `${markdown.trim()}\n`, "utf8");
      corrected = Number(data?.corrected ?? wrongOrImprecise);
      dropped = Number(data?.dropped ?? unsupported);
    } else {
      applyNote = `Preserved original draft because apply-facts ${!applyRes.ok ? `failed (${applyRes.error})` : "returned empty output"}.`;
    }
  }

  const counts = {
    claimsTotal: verifiedClaims.length,
    confirmed,
    corrected,
    dropped,
    needHuman,
  };
  const finalCounts = countDraftSections(readOptionalFile(paths.commentPath));
  writeFileSync(
    paths.factCheckPath,
    renderFactCheckReport(ctx.pr, verifiedClaims, counts, applyNote),
    "utf8"
  );

  ctx.logFn?.(`[fact-check] done in ${elapsedSeconds(t0)}s`);

  return {
    skipped: false,
    ...counts,
    ...finalCounts,
    reportPath: paths.factCheckPath,
  };
}

export async function runFullPipeline(ctx) {
  const paths = resolvePaths(ctx);
  mkdirSync(paths.repoDir, { recursive: true });
  const queryFn = getQueryFn(ctx);
  const workCtx = { ...ctx, dataRoot: paths.dataRoot, repoDir: paths.repoDir, rawDir: paths.rawDir };

  const hasPrepopulated =
    Boolean(ctx.checkouts) && existsSync(join(paths.rawDir, "diff.txt"));
  const shouldFetch =
    ctx.skipFetch === false || (ctx.skipFetch !== true && !hasPrepopulated);

  if (typeof ctx.fetchFn === "function") {
    await ctx.fetchFn(workCtx);
  } else if (shouldFetch) {
    workCtx.githubUser =
      workCtx.githubUser ?? (await ensureGithubUser(paths.dataRoot, ctx.execFn));
    await fetchPrArtifacts(ctx.pr, paths.rawDir, {
      execFn: ctx.execFn,
      deltaOnly:
        Boolean(ctx.flags?.delta) &&
        existsSync(join(paths.rawDir, "overview.txt")),
    });
    await buildLinkedContext(ctx.pr, paths.rawDir, paths.linkedContextPath, {
      execFn: ctx.execFn,
      summarizeFn: async (rawMd) => {
        const res = await queryFn(
          ctx.preset.mechanical,
          `Summarize the following linked issues/PRs/tickets concisely while preserving every requirement and access note:\n\n${rawMd}`,
          { stage: "linked-context-summary" }
        );
        return res.ok ? res.content : rawMd;
      },
    });
    workCtx.checkouts = await ensurePinnedCheckouts(ctx.pr, paths.repoDir, {
      execFn: ctx.execFn,
    });
  }

  const summary = await runSummaryStage(workCtx);
  const review = await runReviewStage(workCtx);
  const effectiveScope = applyScopeOverrides(summary.scope, ctx.flags);

  if (!effectiveScope.runDeepReview) {
    rmSync(paths.deepReviewPath, { force: true });
  }
  if (!effectiveScope.runImpact) {
    rmSync(paths.impactPath, { force: true });
  }

  const [deepReview, impact] = await Promise.all([
    effectiveScope.runDeepReview ? runDeepReviewStage(workCtx) : Promise.resolve(null),
    effectiveScope.runImpact ? runImpactStage(workCtx) : Promise.resolve(null),
  ]);

  const draft = await runDraftStage(workCtx);
  const factCheck = await runFactCheckStage(workCtx);
  if (typeof factCheck.inlineComments === "number") {
    draft.inlineComments = factCheck.inlineComments;
  }
  if (typeof factCheck.generalComments === "number") {
    draft.generalComments = factCheck.generalComments;
  }

  return {
    pr: ctx.pr,
    repoDir: paths.repoDir,
    rawDir: paths.rawDir,
    checkouts: workCtx.checkouts ?? null,
    summary,
    review,
    deepReview,
    impact,
    draft,
    factCheck,
  };
}

async function fetchRepoContextViaGh(repo, execFn = defaultExecFn) {
  const run = async (args) => {
    try {
      const res = await execFn("gh", args);
      return String(typeof res === "string" ? res : res?.stdout ?? "").trim();
    } catch {
      return "";
    }
  };
  const slug = `${repo.owner}/${repo.repo}`;
  const [repoMetadataText, readmeText, treeRaw] = await Promise.all([
    run(["api", `repos/${slug}`]),
    run(["api", `repos/${slug}/readme`, "-H", "Accept: application/vnd.github.raw+json"]),
    run(["api", `repos/${slug}/git/trees/HEAD?recursive=1`]),
  ]);

  let pathsList = [];
  if (treeRaw) {
    try {
      const parsed = JSON.parse(treeRaw);
      pathsList = Array.isArray(parsed?.tree)
        ? parsed.tree.filter((n) => n?.type === "blob").map((n) => String(n.path))
        : [];
    } catch {
      pathsList = [];
    }
  }

  const fetchFiles = async (matchedPaths) => {
    const snippets = await Promise.all(
      matchedPaths.map(async (p) => {
        const body = await run([
          "api",
          `repos/${slug}/contents/${p}`,
          "-H",
          "Accept: application/vnd.github.raw+json",
        ]);
        return body ? `#### ${p}\n${body.slice(0, 4000)}` : "";
      })
    );
    return snippets.filter(Boolean).join("\n\n");
  };

  const manifestRe = /^(?:package\.json|go\.mod|Cargo\.toml|pyproject\.toml|pom\.xml|Makefile)$/;
  const dockerfileRe = /(?:^|\/)Dockerfile[^/]*$/;
  const workflowRe = /^\.github\/workflows\/[^/]+\.ya?ml$/;

  const [manifestsText, dockerfilesText, workflowsText] = await Promise.all([
    fetchFiles(pathsList.filter((p) => manifestRe.test(p)).slice(0, 4)),
    fetchFiles(pathsList.filter((p) => dockerfileRe.test(p)).slice(0, 3)),
    fetchFiles(pathsList.filter((p) => workflowRe.test(p)).slice(0, 4)),
  ]);

  return {
    repoMetadataText,
    readmeText,
    manifestsText,
    dockerfilesText,
    workflowsText,
  };
}

export async function runLearnRepoStage(ctx) {
  const t0 = Date.now();
  const paths = resolvePaths(ctx);
  mkdirSync(paths.repoDir, { recursive: true });
  const repo = ctx.repo ?? { owner: ctx.pr.owner, repo: ctx.pr.repo };
  const mode = ctx.flags?.mode ?? ctx.mode ?? "keep";

  const hasExisting = existsSync(paths.profilePath);
  if (hasExisting && mode === "keep") {
    return { filePath: paths.profilePath, action: "kept" };
  }

  const existingProfileText = hasExisting ? readOptionalFile(paths.profilePath) : "";
  const repoContext =
    ctx.repoContext ?? (await fetchRepoContextViaGh(repo, ctx.execFn));
  const queryFn = getQueryFn(ctx);

  const prompt = buildLearnRepoPrompt({
    repo,
    ...repoContext,
    existingProfileText: mode === "merge" ? existingProfileText : "",
    mode,
  });

  const res = await queryFn(ctx.preset.synthesis, prompt, { stage: "learn-repo" });
  if (!res.ok) {
    throw new Error(`Learn-repo stage failed (${res.model}): ${res.error}`);
  }

  ctx.logFn?.(`[learn-repo] done in ${elapsedSeconds(t0)}s`);

  const content = `${res.content.trim()}\n`;

  if (hasExisting && mode === "merge") {
    const previewPath = join(paths.repoDir, "profile.merged.md");
    writeFileSync(previewPath, content, "utf8");
    return { filePath: previewPath, action: "merged-preview" };
  }

  writeFileSync(paths.profilePath, content, "utf8");
  return { filePath: paths.profilePath, action: "written" };
}
