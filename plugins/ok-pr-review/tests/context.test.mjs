import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parsePrRef,
  parseRepoRef,
  extractLinkedRefs,
  ensureGithubUser,
  fetchPrArtifacts,
  buildLinkedContext,
  ensurePinnedCheckouts,
} from "../lib/context.mjs";

function makeTempDir(t, prefix = "ok-pr-review-context-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function gitSync(cwd, args) {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

test("parsePrRef parses GitHub PR URLs, owner/repo#N, and #N / N via resolveRepoFn", () => {
  assert.deepEqual(
    parsePrRef("https://github.com/eclipse-che/che-dashboard/pull/123"),
    {
      owner: "eclipse-che",
      repo: "che-dashboard",
      number: 123,
      canonical: "eclipse-che/che-dashboard#123",
    }
  );

  assert.deepEqual(
    parsePrRef("https://github.com/eclipse-che/che-dashboard/pull/123/files?w=1#diff-abc"),
    {
      owner: "eclipse-che",
      repo: "che-dashboard",
      number: 123,
      canonical: "eclipse-che/che-dashboard#123",
    }
  );

  assert.deepEqual(
    parsePrRef("https://github.com/Owner.Name/repo_name/pull/42/"),
    {
      owner: "Owner.Name",
      repo: "repo_name",
      number: 42,
      canonical: "Owner.Name/repo_name#42",
    }
  );

  assert.deepEqual(parsePrRef("owner/repo#987"), {
    owner: "owner",
    repo: "repo",
    number: 987,
    canonical: "owner/repo#987",
  });

  assert.deepEqual(
    parsePrRef("#55", { resolveRepoFn: () => "org/project" }),
    {
      owner: "org",
      repo: "project",
      number: 55,
      canonical: "org/project#55",
    }
  );

  assert.deepEqual(
    parsePrRef("77", { resolveRepoFn: () => "org/project" }),
    {
      owner: "org",
      repo: "project",
      number: 77,
      canonical: "org/project#77",
    }
  );

  assert.throws(
    () => parsePrRef("#123", { resolveRepoFn: () => null }),
    /owner.*repo.*123|<owner>\/<repo>#/i
  );

  assert.throws(
    () => parsePrRef("https://github.com/owner/repo/issues/123"),
    /pull request|PR/i
  );

  assert.throws(() => parsePrRef(""), /PR|pull request/i);
  assert.throws(() => parsePrRef("owner/repo#0"), /PR|pull request|positive/i);
});

test("parseRepoRef parses GitHub repo URLs and owner/repo shorthand", () => {
  assert.deepEqual(parseRepoRef("https://github.com/eclipse-che/che-operator"), {
    owner: "eclipse-che",
    repo: "che-operator",
    canonical: "eclipse-che/che-operator",
  });

  assert.deepEqual(parseRepoRef("https://github.com/eclipse-che/che-operator.git"), {
    owner: "eclipse-che",
    repo: "che-operator",
    canonical: "eclipse-che/che-operator",
  });

  assert.deepEqual(parseRepoRef("https://github.com/eclipse-che/che-operator/"), {
    owner: "eclipse-che",
    repo: "che-operator",
    canonical: "eclipse-che/che-operator",
  });

  assert.deepEqual(parseRepoRef("git@github.com:eclipse-che/che-operator.git"), {
    owner: "eclipse-che",
    repo: "che-operator",
    canonical: "eclipse-che/che-operator",
  });

  assert.deepEqual(parseRepoRef("eclipse-che/che-operator"), {
    owner: "eclipse-che",
    repo: "che-operator",
    canonical: "eclipse-che/che-operator",
  });

  assert.throws(() => parseRepoRef(""), /repo/i);
  assert.throws(() => parseRepoRef("only-owner"), /repo/i);
  assert.throws(() => parseRepoRef("a/b/c"), /repo/i);
});

test("extractLinkedRefs deduplicates refs, excludes self-PR references, and skips non-Jira tokens", () => {
  const selfPr = { owner: "Owner", repo: "Repo", number: 42 };
  const texts = [
    "feat: support CRW-11779 and Fixes #10",
    [
      "Closes #10 and relates to https://github.com/owner/repo/issues/10.",
      "Also coordinates with other/repo#22 and OTHER/REPO#22.",
      "Depends on https://github.com/a/b/pull/99/files and a/b#99.",
      "Self references that MUST be ignored: #42, owner/repo#42, OWNER/REPO#42,",
      "https://github.com/Owner/Repo/pull/42, https://github.com/owner/repo/issues/42.",
      "Jira key repeated: CRW-11779, https://issues.redhat.com/browse/OCPBUGS-321.",
      "GitHub uppercase repo not Jira: https://github.com/ORG-1/REPO-2/pull/99.",
      "Technical tokens to ignore: UTF-8, SHA-256, CVE-2026-1234, CVE-2026, EPL-2, HTTP-400, ISO-8601.",
    ].join("\n"),
  ];

  const refs = extractLinkedRefs(texts, selfPr);

  assert.deepEqual(refs.githubIssues, [
    { owner: "Owner", repo: "Repo", number: 10 },
    { owner: "other", repo: "repo", number: 22 },
  ]);
  assert.deepEqual(refs.githubPrs, [
    { owner: "a", repo: "b", number: 99 },
    { owner: "ORG-1", repo: "REPO-2", number: 99 },
  ]);
  assert.deepEqual(refs.jiraKeys, ["CRW-11779", "OCPBUGS-321"]);
});

test("ensureGithubUser caches login in .github-user and degrades to null on error", async (t) => {
  const dataRoot = makeTempDir(t, "gh-user-");
  let ghCalls = 0;

  const login1 = await ensureGithubUser(dataRoot, async (cmd, args) => {
    ghCalls += 1;
    assert.equal(cmd, "gh");
    assert.deepEqual(args.slice(0, 2), ["api", "user"]);
    return { stdout: "octocat\n", stderr: "" };
  });
  assert.equal(login1, "octocat");
  assert.equal(ghCalls, 1);
  assert.equal(readFileSync(join(dataRoot, ".github-user"), "utf8").trim(), "octocat");

  // Second call reads cache without invoking gh again
  const login2 = await ensureGithubUser(dataRoot, async () => {
    ghCalls += 1;
    throw new Error("should not call gh when cached");
  });
  assert.equal(login2, "octocat");
  assert.equal(ghCalls, 1);

  // Missing/unauthenticated gh returns null without throwing
  const emptyRoot = makeTempDir(t, "gh-user-fail-");
  const failedLogin = await ensureGithubUser(emptyRoot, async () => {
    const err = new Error("gh not authenticated");
    err.code = 1;
    throw err;
  });
  assert.equal(failedLogin, null);
});

test("fetchPrArtifacts invokes fetch scripts with explicit rawDir and reads artifacts", async (t) => {
  const root = makeTempDir(t, "fetch-artifacts-");
  const rawDir = join(root, "42-raw");
  const calls = [];

  const mockMetadata = {
    title: "Add widget",
    body: "Fixes #10",
    author: { login: "alice" },
    headRefName: "feat/widget",
    headRefOid: "1111111111111111111111111111111111111111",
    baseRefName: "main",
    baseRefOid: "2222222222222222222222222222222222222222",
    changedFiles: 1,
    additions: 5,
    deletions: 1,
  };

  const result = await fetchPrArtifacts(
    { owner: "owner", repo: "repo", number: 42 },
    rawDir,
    {
      deltaOnly: true,
      execFn: async (cmd, args) => {
        calls.push({ cmd, args });
        const scriptPath = args[0];
        const passedDir = args[4];
        assert.equal(passedDir, rawDir);
        assert.equal(passedDir.includes("/tmp/pr-"), false);
        mkdirSync(passedDir, { recursive: true });
        if (scriptPath.endsWith("fetch-summary-data.sh")) {
          writeFileSync(join(passedDir, "metadata.json"), JSON.stringify(mockMetadata));
          writeFileSync(join(passedDir, "files.txt"), "src/widget.js (modified, +5 -1)\n");
          writeFileSync(join(passedDir, "diff.txt"), "diff --git a/src/widget.js b/src/widget.js\n");
        }
        return { stdout: `${passedDir}\n`, stderr: "" };
      },
    }
  );

  assert.equal(result.rawDir, rawDir);
  assert.deepEqual(result.metadata, mockMetadata);
  assert.match(result.filesText, /src\/widget\.js/);
  assert.match(result.diffText, /diff --git/);
  assert.equal(
    calls.some((c) => c.args[0].endsWith("fetch-pr-data.sh") && c.args.includes("--delta-only")),
    true
  );
  assert.equal(
    calls.some((c) => c.args[0].endsWith("fetch-summary-data.sh")),
    true
  );
});

test("buildLinkedContext handles missing/failing acli gracefully without claiming ticket non-existence", async (t) => {
  const root = makeTempDir(t, "linked-ctx-");
  const rawDir = join(root, "42-raw");
  const outFile = join(root, "42-linked-context.md");
  mkdirSync(rawDir, { recursive: true });

  writeFileSync(
    join(rawDir, "metadata.json"),
    JSON.stringify({
      title: "CRW-11779: Fix workspace startup (#42)",
      body: [
        "Fixes #10",
        "Related to other/repo#22 and https://github.com/a/b/pull/99",
        "Self link https://github.com/owner/repo/pull/42",
        "Also tracks Jira CRW-9999.",
      ].join("\n"),
    })
  );
  writeFileSync(
    join(rawDir, "commits.json"),
    JSON.stringify([
      { sha: "abc12345", message: "chore: address CRW-11779 review (#42)" },
    ])
  );

  const execCalls = [];
  let summarizeCalled = false;

  const { refs } = await buildLinkedContext(
    { owner: "owner", repo: "repo", number: 42 },
    rawDir,
    outFile,
    {
      summarizeFn: async (text) => {
        summarizeCalled = true;
        return text;
      },
      execFn: async (cmd, args) => {
        execCalls.push({ cmd, args });
        if (cmd === "gh" && args[0] === "issue" && args[2] === "10") {
          return {
            stdout: JSON.stringify({
              title: "Startup race condition",
              state: "OPEN",
              body: "Workspace pod fails when configmap mounts late.",
              labels: [{ name: "kind/bug" }],
              comments: [{ author: { login: "bob" }, body: "Reproduced on CRC." }],
            }),
            stderr: "",
          };
        }
        if (cmd === "gh" && args[0] === "issue" && args[2] === "22") {
          return {
            stdout: JSON.stringify({
              title: "Upstream operator change",
              state: "CLOSED",
              body: "Merged config schema.",
              labels: [],
              comments: [],
            }),
            stderr: "",
          };
        }
        if (cmd === "gh" && args[0] === "pr" && args[2] === "99") {
          return {
            stdout: JSON.stringify({
              title: "Companion API PR",
              state: "MERGED",
              body: "Adds readiness endpoint.",
              labels: [],
              comments: [],
              reviews: [],
            }),
            stderr: "",
          };
        }
        if (cmd === "acli" && args.includes("CRW-11779")) {
          const err = new Error("spawn acli ENOENT");
          err.code = "ENOENT";
          throw err;
        }
        if (cmd === "acli" && args.includes("CRW-9999")) {
          const err = new Error("Command failed: acli jira workitem view CRW-9999 --json");
          err.code = 1;
          err.stderr = "403 Forbidden";
          throw err;
        }
        throw new Error(`Unexpected command: ${cmd} ${args.join(" ")}`);
      },
    }
  );

  assert.equal(summarizeCalled, false);
  assert.deepEqual(refs.jiraKeys, ["CRW-11779", "CRW-9999"]);
  // Verify self PR #42 was never queried
  assert.equal(
    execCalls.some((c) => c.cmd === "gh" && c.args[2] === "42"),
    false
  );

  const content = readFileSync(outFile, "utf8");
  assert.match(content, /Startup race condition/);
  assert.match(content, /Upstream operator change/);
  assert.match(content, /Companion API PR/);
  assert.match(
    content,
    /Could not open CRW-11779 \(Jira CLI unavailable or access denied — do not assume this ticket does not exist\)\./
  );
  assert.match(
    content,
    /Could not open CRW-9999 \(Jira CLI unavailable or access denied — do not assume this ticket does not exist\)\./
  );
});

test("buildLinkedContext invokes summarizeFn only when raw linked context exceeds 24,000 chars", async (t) => {
  const root = makeTempDir(t, "linked-ctx-large-");
  const rawDir = join(root, "7-raw");
  const outFile = join(root, "7-linked-context.md");
  mkdirSync(rawDir, { recursive: true });

  writeFileSync(
    join(rawDir, "metadata.json"),
    JSON.stringify({
      title: "Fix #10",
      body: "Addresses #10",
    })
  );

  let receivedRawLength = 0;
  await buildLinkedContext(
    { owner: "owner", repo: "repo", number: 7 },
    rawDir,
    outFile,
    {
      execFn: async () => ({
        stdout: JSON.stringify({
          title: "Huge issue",
          state: "OPEN",
          body: "X".repeat(26_000),
          labels: [],
          comments: [],
        }),
        stderr: "",
      }),
      summarizeFn: async (rawText) => {
        receivedRawLength = rawText.length;
        return "# Summarized Linked Context\n\nCondensed issue #10 summary.\n";
      },
    }
  );

  assert.equal(receivedRawLength > 24_000, true);
  assert.match(readFileSync(outFile, "utf8"), /Condensed issue #10 summary/);
});

test("ensurePinnedCheckouts creates 3-way worktrees (pr, base at merge-base, main), writes CHECKOUTS.md, refreshes on new SHA, and degrades gracefully on fetch failure", async (t) => {
  const root = makeTempDir(t, "checkouts-");
  const originDir = join(root, "origin-repo");
  const repoStorageDir = join(root, "storage", "repos", "acme", "rocket");
  mkdirSync(originDir, { recursive: true });

  // Build real local git repo with divergent main, release-1.0 (base), and pr-branch (head)
  gitSync(originDir, ["init", "-q", "-b", "main"]);
  gitSync(originDir, ["config", "user.email", "dev@acme.test"]);
  gitSync(originDir, ["config", "user.name", "Dev"]);

  writeFileSync(join(originDir, "common.txt"), "initial\n");
  gitSync(originDir, ["add", "."]);
  gitSync(originDir, ["commit", "--no-verify", "-q", "-m", "initial commit"]);

  // Create base branch (release-1.0) with commit B1 (this will be the merge-base)
  gitSync(originDir, ["checkout", "-q", "-b", "release-1.0"]);
  writeFileSync(join(originDir, "service.js"), "export const version = '1.0.0';\n");
  gitSync(originDir, ["add", "."]);
  gitSync(originDir, ["commit", "--no-verify", "-q", "-m", "release 1.0 base"]);
  const mergeBaseExpected = gitSync(originDir, ["rev-parse", "HEAD"]);

  // Branch PR off B1
  gitSync(originDir, ["checkout", "-q", "-b", "pr-42"]);
  writeFileSync(join(originDir, "service.js"), "export const version = '1.0.1-fix';\n");
  writeFileSync(join(originDir, "pr-only.txt"), "added in PR v1\n");
  gitSync(originDir, ["add", "."]);
  gitSync(originDir, ["commit", "--no-verify", "-q", "-m", "pr commit v1"]);
  const headShaV1 = gitSync(originDir, ["rev-parse", "HEAD"]);

  // Advance release-1.0 past merge-base so baseSha !== mergeBaseSha!
  gitSync(originDir, ["checkout", "-q", "release-1.0"]);
  writeFileSync(join(originDir, "base-later.txt"), "landed on release-1.0 after PR branched\n");
  gitSync(originDir, ["add", "."]);
  gitSync(originDir, ["commit", "--no-verify", "-q", "-m", "release 1.0 post-branch commit"]);
  const baseSha = gitSync(originDir, ["rev-parse", "HEAD"]);

  // Advance main independently so mainSha !== baseSha and mainSha !== headSha
  gitSync(originDir, ["checkout", "-q", "main"]);
  writeFileSync(join(originDir, "main-only.txt"), "current main feature\n");
  gitSync(originDir, ["add", "."]);
  gitSync(originDir, ["commit", "--no-verify", "-q", "-m", "main divergent commit"]);
  const mainSha = gitSync(originDir, ["rev-parse", "HEAD"]);

  const pr = { owner: "acme", repo: "rocket", number: 42 };

  // Run 1: initial clone + 3-way checkout
  const res1 = await ensurePinnedCheckouts(pr, repoStorageDir, {
    remoteUrl: originDir,
    resolveShasFn: async () => ({
      headSha: headShaV1,
      baseSha,
      mainSha,
      baseRef: "release-1.0",
      defaultBranch: "main",
    }),
  });

  assert.equal(res1.ok, true);
  assert.equal(res1.checkDir, join(repoStorageDir, "42-check"));
  assert.equal(res1.headSha, headShaV1);
  assert.equal(res1.baseSha, baseSha);
  assert.equal(res1.mergeBaseSha, mergeBaseExpected);
  assert.notEqual(res1.mergeBaseSha, baseSha);
  assert.equal(res1.mainSha, mainSha);
  assert.equal(existsSync(join(repoStorageDir, "_git-cache", "HEAD")), true);

  // Verify pr worktree is at headShaV1
  assert.equal(gitSync(res1.roots.pr, ["rev-parse", "HEAD"]), headShaV1);
  assert.equal(readFileSync(join(res1.roots.pr, "pr-only.txt"), "utf8"), "added in PR v1\n");
  assert.equal(existsSync(join(res1.roots.pr, "base-later.txt")), false);
  assert.equal(existsSync(join(res1.roots.pr, "main-only.txt")), false);

  // Verify base worktree is at merge-base(head, base), NOT tip of baseSha
  assert.equal(gitSync(res1.roots.base, ["rev-parse", "HEAD"]), mergeBaseExpected);
  assert.equal(
    readFileSync(join(res1.roots.base, "service.js"), "utf8"),
    "export const version = '1.0.0';\n"
  );
  assert.equal(existsSync(join(res1.roots.base, "pr-only.txt")), false);
  assert.equal(existsSync(join(res1.roots.base, "base-later.txt")), false);

  // Verify main worktree is at mainSha
  assert.equal(gitSync(res1.roots.main, ["rev-parse", "HEAD"]), mainSha);
  assert.equal(readFileSync(join(res1.roots.main, "main-only.txt"), "utf8"), "current main feature\n");
  assert.equal(existsSync(join(res1.roots.main, "pr-only.txt")), false);

  // Verify CHECKOUTS.md contains table and all 5 verification rules
  const checkoutsMd = readFileSync(join(res1.checkDir, "CHECKOUTS.md"), "utf8");
  assert.match(checkoutsMd, new RegExp(headShaV1));
  assert.match(checkoutsMd, new RegExp(mergeBaseExpected));
  assert.match(checkoutsMd, new RegExp(mainSha));
  assert.match(checkoutsMd, /1\. A claim about this PR's new code is checked in `pr`\./);
  assert.match(
    checkoutsMd,
    /2\. A claim about pre-existing code is checked in `base`, unless it names `main` explicitly\./
  );
  assert.match(
    checkoutsMd,
    /3\. A claim about current `main` is checked in `main` only\. If the PR base ref is not the default branch, `base` and `main` differ and that matters\./
  );
  assert.match(
    checkoutsMd,
    /4\. Never read another copy of acme\/rocket on this machine\. A checkout outside this directory is not evidence\./
  );
  assert.match(
    checkoutsMd,
    /5\. A statement that cannot be checked here is `UNSUPPORTED`, not assumed\./
  );

  // Run 2: advance PR branch to a new SHA and verify clean refresh
  gitSync(originDir, ["checkout", "-q", "pr-42"]);
  writeFileSync(join(originDir, "pr-only.txt"), "updated in PR v2\n");
  gitSync(originDir, ["add", "."]);
  gitSync(originDir, ["commit", "--no-verify", "-q", "-m", "pr commit v2"]);
  const headShaV2 = gitSync(originDir, ["rev-parse", "HEAD"]);

  const res2 = await ensurePinnedCheckouts(pr, repoStorageDir, {
    remoteUrl: originDir,
    resolveShasFn: async () => ({
      headSha: headShaV2,
      baseSha,
      mainSha,
      baseRef: "release-1.0",
      defaultBranch: "main",
    }),
  });

  assert.equal(res2.ok, true);
  assert.equal(res2.headSha, headShaV2);
  assert.equal(gitSync(res2.roots.pr, ["rev-parse", "HEAD"]), headShaV2);
  assert.equal(readFileSync(join(res2.roots.pr, "pr-only.txt"), "utf8"), "updated in PR v2\n");
  assert.match(readFileSync(join(res2.checkDir, "CHECKOUTS.md"), "utf8"), new RegExp(headShaV2));

  // Run 3: git fetch fails -> degrades gracefully with { ok: false, roots: {} } without throwing
  const resFail = await ensurePinnedCheckouts(pr, repoStorageDir, {
    remoteUrl: join(root, "does-not-exist-repo"),
    resolveShasFn: async () => ({
      headSha: headShaV2,
      baseSha,
      mainSha,
      baseRef: "release-1.0",
      defaultBranch: "main",
    }),
  });

  assert.equal(resFail.ok, false);
  assert.equal(resFail.checkDir, join(repoStorageDir, "42-check"));
  assert.deepEqual(resFail.roots, {});
  assert.equal(typeof resFail.error, "string");
  assert.equal(resFail.error.length > 0, true);
  assert.equal(
    existsSync(join(resFail.checkDir, "CHECKOUTS.md")),
    false,
    "Failed ensurePinnedCheckouts must remove stale CHECKOUTS.md"
  );
});

test("ensurePinnedCheckouts resolves SHAs via gh api and falls back from HTTPS to SSH clone", async (t) => {
  const root = makeTempDir(t, "checkouts-ssh-");
  const repoStorageDir = join(root, "repos", "org", "svc");
  const seenCommands = [];

  const res = await ensurePinnedCheckouts(
    { owner: "org", repo: "svc", number: 9 },
    repoStorageDir,
    {
      execFn: async (cmd, args) => {
        seenCommands.push({ cmd, args });
        if (cmd === "gh" && args[0] === "api" && args[1] === "repos/org/svc/pulls/9") {
          return {
            stdout: JSON.stringify({
              head: { sha: "aaaa1111" },
              base: {
                sha: "bbbb2222",
                ref: "main",
                repo: { default_branch: "main" },
              },
            }),
            stderr: "",
          };
        }
        if (cmd === "gh" && args[0] === "api" && args[1] === "repos/org/svc/commits/main") {
          return {
            stdout: JSON.stringify({ sha: "cccc3333" }),
            stderr: "",
          };
        }
        if (cmd === "git" && args.includes("clone")) {
          if (args.includes("https://github.com/org/svc.git")) {
            throw new Error("HTTPS clone failed: 403");
          }
          if (args.includes("git@github.com:org/svc.git")) {
            const targetCache = args[args.length - 1];
            mkdirSync(targetCache, { recursive: true });
            writeFileSync(join(targetCache, "HEAD"), "ref: refs/heads/main\n");
            return { stdout: "", stderr: "" };
          }
        }
        if (cmd === "git" && args.includes("merge-base")) {
          return { stdout: "bbbb0000\n", stderr: "" };
        }
        if (cmd === "git") {
          return { stdout: "", stderr: "" };
        }
        throw new Error(`Unexpected: ${cmd} ${args.join(" ")}`);
      },
    }
  );

  assert.equal(res.ok, true);
  assert.equal(res.headSha, "aaaa1111");
  assert.equal(res.baseSha, "bbbb2222");
  assert.equal(res.mergeBaseSha, "bbbb0000");
  assert.equal(res.mainSha, "cccc3333");
  assert.equal(
    seenCommands.some(
      (c) => c.cmd === "git" && c.args.includes("https://github.com/org/svc.git")
    ),
    true
  );
  assert.equal(
    seenCommands.some(
      (c) => c.cmd === "git" && c.args.includes("git@github.com:org/svc.git")
    ),
    true
  );
});

test("fetch-pr-data.sh and fetch-summary-data.sh avoid /tmp defaults and include SHA OIDs in metadata", () => {
  const scriptsDir = new URL("../scripts/", import.meta.url);
  const fetchPrSh = readFileSync(new URL("fetch-pr-data.sh", scriptsDir), "utf8");
  const fetchSummarySh = readFileSync(new URL("fetch-summary-data.sh", scriptsDir), "utf8");

  assert.equal(fetchPrSh.includes("/tmp/"), false);
  assert.equal(fetchSummarySh.includes("/tmp/"), false);

  const sharedRootDefault =
    "${OK_PR_REVIEW_HOME:-${OK_PLUGINS_HOME:-$HOME/.ok-plugins}/ok-pr-review}";
  assert.ok(
    fetchPrSh.includes(sharedRootDefault),
    "fetch-pr-data.sh must default raw output under the shared ok-plugins root"
  );
  assert.ok(
    fetchSummarySh.includes(sharedRootDefault),
    "fetch-summary-data.sh must default raw output under the shared ok-plugins root"
  );
  assert.equal(fetchPrSh.includes("$HOME/.ok-pr-review"), false);
  assert.equal(fetchSummarySh.includes("$HOME/.ok-pr-review"), false);

  for (const field of [
    "title",
    "body",
    "author",
    "headRefName",
    "headRefOid",
    "baseRefName",
    "baseRefOid",
    "changedFiles",
    "additions",
    "deletions",
  ]) {
    assert.match(fetchSummarySh, new RegExp(`\\b${field}\\b`));
  }
});

test("fetchPrArtifacts executes real fetch-*.sh scripts end-to-end with stubbed offline gh binary (stderr warnings + multi-line commit bodies)", async (t) => {
  const root = makeTempDir(t, "real-scripts-");
  const binDir = join(root, "bin");
  const rawDir = join(root, "repos", "owner", "repo", "15-raw");
  const linkedOut = join(root, "repos", "owner", "repo", "15-linked-context.md");
  mkdirSync(binDir, { recursive: true });

  const ghStubPath = join(binDir, "gh");
  writeFileSync(
    ghStubPath,
    [
      "#!/bin/bash",
      "set -euo pipefail",
      'echo "gh notice: A new release of gh is available: 2.90.0 -> 2.91.0" >&2',
      'if [[ "$1" == "pr" && "$2" == "view" ]]; then',
      '  if [[ "$*" == *"--json title,body,author,headRefName,headRefOid,baseRefName,baseRefOid,changedFiles,additions,deletions"* ]]; then',
      '    echo \'{"title":"Stub PR","body":"No refs in PR body","author":{"login":"dev"},"headRefName":"feat","headRefOid":"1111","baseRefName":"main","baseRefOid":"2222","changedFiles":1,"additions":3,"deletions":1}\'',
      '  elif [[ "$*" == *"--json files"* ]]; then',
      '    echo "src/index.mjs (modified, +3 -1)"',
      '  elif [[ "$*" == *"--comments"* ]]; then',
      '    echo "Top-level discussion"',
      "  else",
      '    echo "Overview text"',
      "  fi",
      'elif [[ "$1" == "pr" && "$2" == "diff" ]]; then',
      '  if [[ "$*" == *"--name-only"* ]]; then',
      '    echo "src/index.mjs"',
      "  else",
      '    echo "diff --git a/src/index.mjs b/src/index.mjs"',
      "  fi",
      'elif [[ "$1" == "api" && "$2" == *"/commits" ]]; then',
      '  jq_expr=""',
      '  shift 2',
      '  while [[ $# -gt 0 ]]; do',
      '    if [[ "$1" == "--jq" ]]; then jq_expr="$2"; shift 2; else shift; fi',
      '  done',
      '  raw_commits=\'[{"sha":"abcdef1234567890","commit":{"message":"feat: update controller\\n\\nFixes #10\\nCloses other/repo#22\\nResolves: CRW-11779","committer":{"date":"2026-12-15T10:00:00Z"},"author":{"name":"Dev"}}}]\'',
      '  if [[ -n "$jq_expr" ]]; then',
      '    printf "%s" "$raw_commits" | jq "$jq_expr"',
      "  else",
      '    printf "%s\\n" "$raw_commits"',
      "  fi",
      'elif [[ "$1" == "api" ]]; then',
      '  echo "[]"',
      "fi",
      "",
    ].join("\n")
  );
  chmodSync(ghStubPath, 0o755);

  const envWithStub = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH ?? ""}`,
  };

  const res = await fetchPrArtifacts(
    { owner: "owner", repo: "repo", number: 15 },
    rawDir,
    {
      execFn: (cmd, args, opts) =>
        import("../lib/context.mjs").then((m) =>
          m.defaultExecFn(cmd, args, { ...opts, env: envWithStub })
        ),
    }
  );

  assert.equal(res.rawDir, rawDir);
  assert.equal(res.metadata.title, "Stub PR");
  assert.equal(res.metadata.headRefOid, "1111");
  assert.equal(res.metadata.baseRefOid, "2222");
  assert.match(res.filesText, /src\/index\.mjs/);
  assert.match(res.diffText, /diff --git/);
  assert.equal(existsSync(join(rawDir, "overview.txt")), true);
  assert.equal(existsSync(join(rawDir, "comments.txt")), true);
  assert.equal(existsSync(join(rawDir, "inline-comments.json")), true);
  assert.equal(existsSync(join(rawDir, "commits.json")), true);
  assert.equal(existsSync(join(rawDir, "metadata.json.err")), false);
  assert.equal(existsSync(join(rawDir, "commits.json.err")), false);

  // Verify inline-comments.json and commits.json are clean valid JSON (not polluted by stderr)
  assert.deepEqual(JSON.parse(readFileSync(join(rawDir, "inline-comments.json"), "utf8")), []);
  const parsedCommits = JSON.parse(readFileSync(join(rawDir, "commits.json"), "utf8"));
  assert.equal(Array.isArray(parsedCommits), true);

  // Verify multi-line commit body trailers (Fixes #10, other/repo#22, CRW-11779) are picked up by buildLinkedContext
  const { refs } = await buildLinkedContext(
    { owner: "owner", repo: "repo", number: 15 },
    rawDir,
    linkedOut,
    {
      execFn: async () => ({
        stdout: JSON.stringify({ title: "Stub item", state: "OPEN", body: "ok" }),
        stderr: "",
      }),
    }
  );
  assert.deepEqual(refs.githubIssues, [
    { owner: "owner", repo: "repo", number: 10 },
    { owner: "other", repo: "repo", number: 22 },
  ]);
  assert.deepEqual(refs.jiraKeys, ["CRW-11779"]);
});

test("buildLinkedContext formats Jira ADF descriptions cleanly without splitting inline nodes or mashing list items", async (t) => {
  const root = makeTempDir(t, "jira-adf-");
  const rawDir = join(root, "12-raw");
  const outFile = join(root, "12-linked-context.md");
  mkdirSync(rawDir, { recursive: true });

  writeFileSync(
    join(rawDir, "metadata.json"),
    JSON.stringify({
      title: "CRW-11779: Handle workspace startup",
      body: "Implements CRW-11779.",
    })
  );

  const adfDoc = {
    type: "doc",
    version: 1,
    content: [
      {
        type: "heading",
        attrs: { level: 2 },
        content: [
          { type: "text", text: "Acceptance " },
          { type: "text", text: "Criteria", marks: [{ type: "strong" }] },
        ],
      },
      {
        type: "paragraph",
        content: [
          { type: "text", text: "Fix " },
          { type: "text", text: "workspace", marks: [{ type: "code" }] },
          { type: "text", text: " startup (" },
          { type: "inlineCard", attrs: { url: "https://docs.example.com/spec" } },
          { type: "text", text: ")." },
          { type: "hardBreak" },
          { type: "text", text: "Second line after break." },
        ],
      },
      {
        type: "bulletList",
        content: [
          {
            type: "listItem",
            content: [
              {
                type: "paragraph",
                content: [{ type: "text", text: "First item" }],
              },
            ],
          },
          {
            type: "listItem",
            content: [
              {
                type: "paragraph",
                content: [{ type: "text", text: "Second item" }],
              },
            ],
          },
        ],
      },
    ],
  };

  await buildLinkedContext(
    { owner: "owner", repo: "repo", number: 12 },
    rawDir,
    outFile,
    {
      execFn: async (cmd, args) => {
        assert.equal(cmd, "acli");
        assert.deepEqual(args, ["jira", "workitem", "view", "CRW-11779", "--json"]);
        return {
          stdout: JSON.stringify({
            key: "CRW-11779",
            fields: {
              summary: "Workspace startup improvements",
              status: { name: "In Progress" },
              issuetype: { name: "Bug" },
              description: adfDoc,
            },
          }),
          stderr: "",
        };
      },
    }
  );

  const content = readFileSync(outFile, "utf8");
  assert.match(content, /### Jira CRW-11779: Workspace startup improvements/);
  assert.match(content, /- \*\*Status:\*\* In Progress/);
  assert.match(content, /- \*\*Type:\*\* Bug/);
  assert.match(content, /Acceptance Criteria/);
  assert.match(
    content,
    /Fix workspace startup \(https:\/\/docs\.example\.com\/spec\)\.\nSecond line after break\./
  );
  assert.match(content, /First item\nSecond item/);
  assert.equal(content.includes("First itemSecond item"), false);
});

test("buildLinkedContext falls back from gh issue view to gh pr view when shorthand #N or owner/repo#N is a PR", async (t) => {
  const root = makeTempDir(t, "pr-fallback-");
  const rawDir = join(root, "50-raw");
  const outFile = join(root, "50-linked-context.md");
  mkdirSync(rawDir, { recursive: true });

  writeFileSync(
    join(rawDir, "metadata.json"),
    JSON.stringify({
      title: "Follow-up cleanup",
      body: "Depends on #40 and backports other/repo#105. Missing ref #999.",
    })
  );

  await buildLinkedContext(
    { owner: "owner", repo: "repo", number: 50 },
    rawDir,
    outFile,
    {
      execFn: async (cmd, args) => {
        if (cmd === "gh" && args[0] === "issue" && args[1] === "view") {
          const err = new Error("GraphQL: Could not resolve to an Issue");
          err.code = 1;
          throw err;
        }
        if (cmd === "gh" && args[0] === "pr" && args[1] === "view" && args[2] === "40") {
          return {
            stdout: JSON.stringify({
              title: "Prerequisite refactor",
              state: "MERGED",
              body: "Refactored base controller.",
              labels: [{ name: "area/controller" }],
              comments: [],
              reviews: [{ author: { login: "reviewer1" }, state: "APPROVED", body: "LGTM" }],
            }),
            stderr: "",
          };
        }
        if (cmd === "gh" && args[0] === "pr" && args[1] === "view" && args[2] === "105") {
          return {
            stdout: JSON.stringify({
              title: "Upstream feature PR",
              state: "MERGED",
              body: "Original implementation.",
              labels: [],
              comments: [],
              reviews: [],
            }),
            stderr: "",
          };
        }
        const err = new Error("Not found");
        err.code = 1;
        throw err;
      },
    }
  );

  const content = readFileSync(outFile, "utf8");
  assert.match(content, /### GitHub PR owner\/repo#40: Prerequisite refactor/);
  assert.match(content, /Refactored base controller\./);
  assert.match(content, /### GitHub PR other\/repo#105: Upstream feature PR/);
  assert.match(
    content,
    /Could not open owner\/repo#999 \(GitHub CLI unavailable or access denied — do not assume this issue does not exist\)\./
  );
});

test("extractLinkedRefs strips Markdown links before bareIssueRe so cross-repo [#10](url) does not also match selfPr#10", () => {
  const selfPr = { owner: "self-org", repo: "self-repo", number: 42 };
  const refs = extractLinkedRefs(
    [
      "See [#10](https://github.com/other/repo/issues/10) and [#77](https://github.com/other/repo/pull/77) plus local #15.",
    ],
    selfPr
  );

  assert.deepEqual(refs.githubIssues, [
    { owner: "other", repo: "repo", number: 10 },
    { owner: "self-org", repo: "self-repo", number: 15 },
  ]);
  assert.deepEqual(refs.githubPrs, [
    { owner: "other", repo: "repo", number: 77 },
  ]);
});

test("ensurePinnedCheckouts hardens git invocations with non-interactive env and core.hooksPath=/dev/null + core.fsmonitor=false", async (t) => {
  const root = makeTempDir(t, "checkouts-git-hardening-");
  const repoStorageDir = join(root, "repos", "org", "svc");
  const gitInvocations = [];

  const res = await ensurePinnedCheckouts(
    { owner: "org", repo: "svc", number: 11 },
    repoStorageDir,
    {
      resolveShasFn: async () => ({
        headSha: "1111aaaa",
        baseSha: "2222bbbb",
        mainSha: "3333cccc",
        baseRef: "main",
        defaultBranch: "main",
      }),
      execFn: async (cmd, args, opts) => {
        if (cmd === "git") {
          gitInvocations.push({ args, env: opts?.env });
          if (args.includes("clone")) {
            const targetCache = args[args.length - 1];
            mkdirSync(targetCache, { recursive: true });
            writeFileSync(join(targetCache, "HEAD"), "ref: refs/heads/main\n");
            return { stdout: "", stderr: "" };
          }
          if (args.includes("merge-base")) {
            return { stdout: "22220000\n", stderr: "" };
          }
          return { stdout: "", stderr: "" };
        }
        throw new Error(`Unexpected command: ${cmd}`);
      },
    }
  );

  assert.equal(res.ok, true);
  assert.ok(gitInvocations.length >= 4);

  for (const inv of gitInvocations) {
    assert.equal(inv.env?.GIT_TERMINAL_PROMPT, "0");
    assert.equal(inv.env?.GCM_INTERACTIVE, "never");
    const isCloneFetchOrWorktree =
      inv.args.includes("clone") ||
      inv.args.includes("fetch") ||
      inv.args.includes("worktree");
    if (isCloneFetchOrWorktree) {
      assert.ok(
        inv.args.includes("core.hooksPath=/dev/null"),
        `Expected core.hooksPath=/dev/null in git args: ${inv.args.join(" ")}`
      );
      assert.ok(
        inv.args.includes("core.fsmonitor=false"),
        `Expected core.fsmonitor=false in git args: ${inv.args.join(" ")}`
      );
    }
  }
});



