import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const DEFAULT_EXEC_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_BUFFER = 32 * 1024 * 1024;
const MAX_RAW_LINKED_CONTEXT_CHARS = 24_000;

const GITHUB_SEGMENT_RE = /^[A-Za-z0-9_.-]+$/;

const NON_JIRA_PREFIXES = new Set([
  "UTF",
  "SHA",
  "MD5",
  "CVE",
  "CWE",
  "EPL",
  "GPL",
  "LGPL",
  "AGPL",
  "MPL",
  "HTTP",
  "HTTPS",
  "ISO",
  "RFC",
  "IEEE",
  "ANSI",
  "ASCII",
  "TLS",
  "SSL",
  "RSA",
  "AES",
  "ECDSA",
  "HMAC",
  "PKCS",
]);

function isValidRepoSegment(segment) {
  return (
    typeof segment === "string" &&
    segment.length > 0 &&
    segment !== "." &&
    segment !== ".." &&
    GITHUB_SEGMENT_RE.test(segment)
  );
}

function stripGitSuffix(repoName) {
  return repoName.endsWith(".git") ? repoName.slice(0, -4) : repoName;
}

function defaultResolveRepoSync() {
  try {
    const out = execFileSync(
      "gh",
      ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"],
      {
        encoding: "utf8",
        timeout: 15_000,
        stdio: ["ignore", "pipe", "pipe"],
      }
    ).trim();
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

export async function defaultExecFn(cmd, args, opts = {}) {
  const res = await execFileAsync(cmd, args, {
    cwd: opts.cwd,
    env: opts.env,
    timeout: opts.timeout ?? DEFAULT_EXEC_TIMEOUT_MS,
    maxBuffer: opts.maxBuffer ?? DEFAULT_MAX_BUFFER,
  });
  return {
    stdout: String(res.stdout ?? ""),
    stderr: String(res.stderr ?? ""),
  };
}

async function runExec(execFn, cmd, args, opts = {}) {
  const fn = typeof execFn === "function" ? execFn : defaultExecFn;
  const res = await fn(cmd, args, opts);
  if (typeof res === "string") {
    return { stdout: res, stderr: "" };
  }
  return {
    stdout: String(res?.stdout ?? ""),
    stderr: String(res?.stderr ?? ""),
  };
}

export function parseRepoRef(input) {
  if (typeof input !== "string" || input.trim().length === 0) {
    throw new Error("Invalid repository reference: expected <owner>/<repo> or GitHub repository URL");
  }
  const trimmed = input.trim();

  // SSH URL: git@github.com:owner/repo(.git)
  const sshMatch = trimmed.match(/^git@github\.com:([^/\s]+)\/([^/\s]+?)\/?$/i);
  if (sshMatch) {
    const owner = sshMatch[1];
    const repo = stripGitSuffix(sshMatch[2]);
    if (isValidRepoSegment(owner) && isValidRepoSegment(repo)) {
      return { owner, repo, canonical: `${owner}/${repo}` };
    }
  }

  // HTTPS/HTTP URL: https://github.com/owner/repo(.git)(/)
  if (/^https?:\/\//i.test(trimmed)) {
    let parsedUrl;
    try {
      parsedUrl = new URL(trimmed);
    } catch {
      throw new Error(`Invalid repository URL: "${trimmed}"`);
    }
    const host = parsedUrl.hostname.toLowerCase();
    if (host !== "github.com" && host !== "www.github.com") {
      throw new Error(`Unsupported repository host "${parsedUrl.hostname}" in "${trimmed}"`);
    }
    const parts = parsedUrl.pathname.split("/").filter(Boolean);
    if (parts.length !== 2) {
      throw new Error(`Expected GitHub repository URL https://github.com/<owner>/<repo>, got "${trimmed}"`);
    }
    const owner = parts[0];
    const repo = stripGitSuffix(parts[1]);
    if (!isValidRepoSegment(owner) || !isValidRepoSegment(repo)) {
      throw new Error(`Invalid owner or repository name in "${trimmed}"`);
    }
    return { owner, repo, canonical: `${owner}/${repo}` };
  }

  // Shorthand: owner/repo(.git)
  const parts = trimmed.replace(/\/+$/, "").split("/");
  if (parts.length === 2) {
    const owner = parts[0];
    const repo = stripGitSuffix(parts[1]);
    if (isValidRepoSegment(owner) && isValidRepoSegment(repo)) {
      return { owner, repo, canonical: `${owner}/${repo}` };
    }
  }

  throw new Error(
    `Invalid repository reference "${trimmed}". Expected "<owner>/<repo>" or "https://github.com/<owner>/<repo>".`
  );
}

export function parsePrRef(input, opts = {}) {
  if (typeof input !== "string" || input.trim().length === 0) {
    throw new Error(
      "Invalid pull request reference: expected https://github.com/<owner>/<repo>/pull/<N>, <owner>/<repo>#<N>, or #<N>"
    );
  }
  const trimmed = input.trim();

  // 1. Full GitHub PR URL
  if (/^https?:\/\//i.test(trimmed)) {
    let parsedUrl;
    try {
      parsedUrl = new URL(trimmed);
    } catch {
      throw new Error(`Invalid pull request URL: "${trimmed}"`);
    }
    const host = parsedUrl.hostname.toLowerCase();
    if (host !== "github.com" && host !== "www.github.com") {
      throw new Error(`Unsupported pull request host "${parsedUrl.hostname}" in "${trimmed}"`);
    }
    const parts = parsedUrl.pathname.split("/").filter(Boolean);
    if (parts.length < 4 || parts[2] !== "pull") {
      throw new Error(
        `Invalid GitHub pull request URL "${trimmed}". Expected https://github.com/<owner>/<repo>/pull/<N>.`
      );
    }
    const owner = parts[0];
    const repo = stripGitSuffix(parts[1]);
    if (!isValidRepoSegment(owner) || !isValidRepoSegment(repo) || !/^\d+$/.test(parts[3])) {
      throw new Error(`Invalid GitHub pull request URL "${trimmed}"`);
    }
    const number = Number.parseInt(parts[3], 10);
    if (!Number.isSafeInteger(number) || number < 1) {
      throw new Error(`Pull request number must be a positive integer in "${trimmed}"`);
    }
    return {
      owner,
      repo,
      number,
      canonical: `${owner}/${repo}#${number}`,
    };
  }

  // 2. Qualified shorthand: owner/repo#123
  const qualifiedMatch = trimmed.match(/^([^/\s#]+)\/([^/\s#]+)#(\d+)$/);
  if (qualifiedMatch) {
    const owner = qualifiedMatch[1];
    const repo = stripGitSuffix(qualifiedMatch[2]);
    const number = Number.parseInt(qualifiedMatch[3], 10);
    if (!isValidRepoSegment(owner) || !isValidRepoSegment(repo)) {
      throw new Error(`Invalid repository in pull request reference "${trimmed}"`);
    }
    if (!Number.isSafeInteger(number) || number < 1) {
      throw new Error(`Pull request number must be a positive integer in "${trimmed}"`);
    }
    return {
      owner,
      repo,
      number,
      canonical: `${owner}/${repo}#${number}`,
    };
  }

  // 3. Bare #123 or 123 (resolved via resolveRepoFn or gh repo view)
  const bareMatch = trimmed.match(/^#?(\d+)$/);
  if (bareMatch) {
    const number = Number.parseInt(bareMatch[1], 10);
    if (!Number.isSafeInteger(number) || number < 1) {
      throw new Error(`Pull request number must be a positive integer in "${trimmed}"`);
    }
    const resolveRepoFn =
      typeof opts?.resolveRepoFn === "function"
        ? opts.resolveRepoFn
        : defaultResolveRepoSync;
    const resolvedRepoRaw = resolveRepoFn();
    if (typeof resolvedRepoRaw !== "string" || resolvedRepoRaw.trim().length === 0) {
      throw new Error(
        `Cannot infer GitHub repository for "${trimmed}". Pass "<owner>/<repo>#${number}" or a full GitHub pull request URL.`
      );
    }
    const { owner, repo } = parseRepoRef(resolvedRepoRaw);
    return {
      owner,
      repo,
      number,
      canonical: `${owner}/${repo}#${number}`,
    };
  }

  throw new Error(
    `Invalid pull request reference "${trimmed}". Expected https://github.com/<owner>/<repo>/pull/<N>, <owner>/<repo>#<N>, or #<N>.`
  );
}

function makeRefKey(owner, repo, number) {
  return `${owner.toLowerCase()}/${repo.toLowerCase()}#${number}`;
}

function isSelfReference(owner, repo, number, selfPr) {
  if (!selfPr || typeof selfPr.owner !== "string" || typeof selfPr.repo !== "string") {
    return false;
  }
  return (
    owner.toLowerCase() === selfPr.owner.toLowerCase() &&
    repo.toLowerCase() === selfPr.repo.toLowerCase() &&
    number === Number(selfPr.number)
  );
}

export function extractLinkedRefs(texts, selfPr) {
  const githubIssues = [];
  const githubPrs = [];
  const jiraKeys = [];

  const seenPrKeys = new Set();
  const seenIssueKeys = new Set();
  const seenJiraKeys = new Set();

  const inputTexts = Array.isArray(texts)
    ? texts.filter((entry) => typeof entry === "string" && entry.length > 0)
    : [];

  // Pass 1: Extract explicit GitHub PR URLs first so shorthand duplicates of the same PR aren't also added as issues.
  const ghPrUrlRe =
    /https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)\b/gi;
  for (const text of inputTexts) {
    for (const match of text.matchAll(ghPrUrlRe)) {
      const owner = match[1];
      const repo = stripGitSuffix(match[2]);
      const number = Number.parseInt(match[3], 10);
      if (number < 1 || isSelfReference(owner, repo, number, selfPr)) {
        continue;
      }
      const key = makeRefKey(owner, repo, number);
      if (!seenPrKeys.has(key)) {
        seenPrKeys.add(key);
        githubPrs.push({ owner, repo, number });
      }
    }
  }

  // Pass 2: Extract GitHub issue URLs, qualified owner/repo#N refs, bare #N refs, and Jira keys in text order.
  const ghIssueUrlRe =
    /https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/issues\/(\d+)\b/gi;
  const qualifiedRefRe =
    /(?:^|[^A-Za-z0-9_./:-])([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)\b/g;
  const bareIssueRe = /(?:^|[\s([,:;])#(\d+)\b/g;
  const jiraKeyRe = /\b([A-Z][A-Z0-9]{1,15}-\d+)\b/g;

  const addIssue = (owner, repo, number) => {
    if (!owner || !repo || number < 1) {
      return;
    }
    if (isSelfReference(owner, repo, number, selfPr)) {
      return;
    }
    const key = makeRefKey(owner, repo, number);
    if (seenPrKeys.has(key) || seenIssueKeys.has(key)) {
      return;
    }
    seenIssueKeys.add(key);
    githubIssues.push({ owner, repo, number });
  };

  for (const text of inputTexts) {
    // Strip URLs before scanning bare/qualified #N so URL fragments like .../pull/99#42 do not false-match.
    for (const match of text.matchAll(ghIssueUrlRe)) {
      addIssue(match[1], stripGitSuffix(match[2]), Number.parseInt(match[3], 10));
    }

    const textWithoutUrls = text
      .replace(/\[[^\]]*\]\(\s*https?:\/\/[^)\s]+\s*\)/gi, " ")
      .replace(/https?:\/\/\S+/gi, " ");

    for (const match of textWithoutUrls.matchAll(bareIssueRe)) {
      if (selfPr?.owner && selfPr?.repo) {
        addIssue(selfPr.owner, selfPr.repo, Number.parseInt(match[1], 10));
      }
    }

    for (const match of textWithoutUrls.matchAll(qualifiedRefRe)) {
      addIssue(match[1], stripGitSuffix(match[2]), Number.parseInt(match[3], 10));
    }

    // Strip GitHub URLs and owner/repo#N refs before Jira scanning so ORG-1/REPO-2#99 isn't misread as Jira,
    // while preserving Jira browse URLs like https://issues.redhat.com/browse/CRW-11779.
    const textForJira = text
      .replace(/https?:\/\/(?:www\.)?github\.com\/\S+/gi, " ")
      .replace(/(?:^|[^A-Za-z0-9_./:-])[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+\b/g, " ");

    for (const match of textForJira.matchAll(jiraKeyRe)) {
      const candidate = match[1];
      const prefix = candidate.slice(0, candidate.indexOf("-"));
      if (NON_JIRA_PREFIXES.has(prefix)) {
        continue;
      }
      if (!seenJiraKeys.has(candidate)) {
        seenJiraKeys.add(candidate);
        jiraKeys.push(candidate);
      }
    }
  }

  return {
    githubIssues,
    githubPrs,
    jiraKeys,
  };
}

export async function ensureGithubUser(dataRoot, execFn) {
  if (typeof dataRoot !== "string" || dataRoot.trim().length === 0) {
    throw new Error("ensureGithubUser expects a non-empty dataRoot string");
  }
  const cachePath = join(dataRoot, ".github-user");
  if (existsSync(cachePath)) {
    try {
      const cached = readFileSync(cachePath, "utf8").trim();
      if (cached.length > 0) {
        return cached;
      }
    } catch {
      // Fall through to refresh via gh api.
    }
  }

  try {
    const { stdout } = await runExec(execFn, "gh", ["api", "user", "--jq", ".login"]);
    const login = stdout.trim();
    if (!login) {
      return null;
    }
    mkdirSync(dataRoot, { recursive: true });
    writeFileSync(cachePath, `${login}\n`, "utf8");
    return login;
  } catch {
    return null;
  }
}

export async function fetchPrArtifacts(pr, rawDir, opts = {}) {
  if (!pr || !pr.owner || !pr.repo || !pr.number) {
    throw new Error("fetchPrArtifacts expects a valid pr { owner, repo, number }");
  }
  if (typeof rawDir !== "string" || rawDir.trim().length === 0) {
    throw new Error("fetchPrArtifacts expects a non-empty rawDir path");
  }

  const scriptsDir =
    typeof opts?.scriptsDir === "string" && opts.scriptsDir.trim().length > 0
      ? opts.scriptsDir
      : fileURLToPath(new URL("../scripts", import.meta.url));
  const execFn = opts?.execFn;

  mkdirSync(rawDir, { recursive: true });

  const prDataArgs = [
    join(scriptsDir, "fetch-pr-data.sh"),
    pr.owner,
    pr.repo,
    String(pr.number),
    rawDir,
  ];
  if (opts?.deltaOnly) {
    prDataArgs.push("--delta-only");
  }

  await runExec(execFn, "bash", prDataArgs);
  await runExec(execFn, "bash", [
    join(scriptsDir, "fetch-summary-data.sh"),
    pr.owner,
    pr.repo,
    String(pr.number),
    rawDir,
  ]);

  let metadata = {};
  const metadataPath = join(rawDir, "metadata.json");
  if (existsSync(metadataPath)) {
    const rawMeta = readFileSync(metadataPath, "utf8");
    try {
      metadata = JSON.parse(rawMeta);
    } catch (err) {
      throw new Error(`Failed to parse metadata.json at ${metadataPath}: ${err.message}`);
    }
  }

  const filesPath = join(rawDir, "files.txt");
  const filesText = existsSync(filesPath) ? readFileSync(filesPath, "utf8") : "";

  const diffPath = join(rawDir, "diff.txt");
  const diffText = existsSync(diffPath) ? readFileSync(diffPath, "utf8") : "";

  return {
    rawDir,
    metadata,
    filesText,
    diffText,
  };
}

function collectTextsFromRawDir(rawDir) {
  const texts = [];
  const metadataPath = join(rawDir, "metadata.json");
  if (existsSync(metadataPath)) {
    try {
      const meta = JSON.parse(readFileSync(metadataPath, "utf8"));
      if (typeof meta?.title === "string") {
        texts.push(meta.title);
      }
      if (typeof meta?.body === "string") {
        texts.push(meta.body);
      }
    } catch {
      // Ignore malformed metadata.json and try fallback files.
    }
  } else {
    const overviewPath = join(rawDir, "overview.txt");
    if (existsSync(overviewPath)) {
      try {
        texts.push(readFileSync(overviewPath, "utf8"));
      } catch {
        // Ignore unreadable overview.txt.
      }
    }
  }

  const commitsPath = join(rawDir, "commits.json");
  if (existsSync(commitsPath)) {
    try {
      const commits = JSON.parse(readFileSync(commitsPath, "utf8"));
      if (Array.isArray(commits)) {
        for (const item of commits) {
          const primaryMsg =
            item?.body ?? item?.message ?? item?.commit?.message;
          if (typeof primaryMsg === "string" && primaryMsg.length > 0) {
            texts.push(primaryMsg);
          }
          if (
            typeof item?.message === "string" &&
            item.message.length > 0 &&
            item.message !== primaryMsg
          ) {
            texts.push(item.message);
          }
        }
      }
    } catch {
      // Ignore malformed commits.json.
    }
  }

  return texts;
}

function formatGithubItemMarkdown(kindLabel, ref, rawStdout) {
  const headerRef = `${ref.owner}/${ref.repo}#${ref.number}`;
  let data;
  try {
    data = JSON.parse(rawStdout);
  } catch {
    const plain = rawStdout.trim();
    return `### ${kindLabel} ${headerRef}\n\n${plain || "(empty response)"}`;
  }

  const title = typeof data?.title === "string" ? data.title.trim() : "";
  const state = typeof data?.state === "string" ? data.state.trim() : "UNKNOWN";
  const labels = Array.isArray(data?.labels)
    ? data.labels
        .map((l) => (typeof l === "string" ? l : l?.name))
        .filter(Boolean)
    : [];

  const lines = [
    `### ${kindLabel} ${headerRef}${title ? `: ${title}` : ""}`,
    `- **State:** ${state}`,
  ];
  if (labels.length > 0) {
    lines.push(`- **Labels:** ${labels.join(", ")}`);
  }
  if (typeof data?.body === "string" && data.body.trim().length > 0) {
    lines.push("", data.body.trim());
  }

  if (Array.isArray(data?.comments) && data.comments.length > 0) {
    const renderedComments = [];
    for (const c of data.comments.slice(0, 15)) {
      const author = c?.author?.login ?? c?.user?.login ?? "unknown";
      const body = typeof c?.body === "string" ? c.body.trim() : "";
      if (body) {
        renderedComments.push(`- **@${author}:** ${body}`);
      }
    }
    if (renderedComments.length > 0) {
      lines.push("", "**Comments:**", ...renderedComments);
    }
  }

  if (Array.isArray(data?.reviews) && data.reviews.length > 0) {
    const renderedReviews = [];
    for (const r of data.reviews.slice(0, 10)) {
      const author = r?.author?.login ?? r?.user?.login ?? "unknown";
      const rState = typeof r?.state === "string" ? r.state : "";
      const body = typeof r?.body === "string" ? r.body.trim() : "";
      if (body || rState) {
        renderedReviews.push(
          `- **@${author}** (${rState || "REVIEW"})${body ? `: ${body}` : ""}`
        );
      }
    }
    if (renderedReviews.length > 0) {
      lines.push("", "**Reviews:**", ...renderedReviews);
    }
  }

  return lines.join("\n");
}

const ADF_INLINE_CONTAINERS = new Set(["paragraph", "heading", "codeBlock"]);

function adfToPlainText(node) {
  if (!node) {
    return "";
  }
  if (typeof node === "string") {
    return node;
  }
  if (Array.isArray(node)) {
    return node
      .map(adfToPlainText)
      .filter((part) => part.length > 0)
      .join("\n");
  }
  if (typeof node === "object") {
    if (node.type === "hardBreak") {
      return "\n";
    }
    if (
      node.type === "inlineCard" ||
      node.type === "blockCard" ||
      node.type === "embedCard"
    ) {
      return typeof node.attrs?.url === "string" ? node.attrs.url : "";
    }
    if (node.type === "mention") {
      return typeof node.attrs?.text === "string" ? node.attrs.text : "";
    }
    if (node.type === "emoji") {
      return typeof node.attrs?.text === "string"
        ? node.attrs.text
        : typeof node.attrs?.shortName === "string"
          ? node.attrs.shortName
          : "";
    }
    if (typeof node.text === "string") {
      return node.text;
    }
    if (Array.isArray(node.content)) {
      if (ADF_INLINE_CONTAINERS.has(node.type)) {
        return node.content.map(adfToPlainText).join("");
      }
      return node.content
        .map(adfToPlainText)
        .filter((part) => part.length > 0)
        .join("\n");
    }
  }
  return "";
}

function formatJiraItemMarkdown(key, rawStdout) {
  let data;
  try {
    data = JSON.parse(rawStdout);
  } catch {
    const plain = rawStdout.trim();
    return `### Jira ${key}\n\n${plain || "(empty response)"}`;
  }

  const fields = data?.fields && typeof data.fields === "object" ? data.fields : data;
  const summary =
    typeof fields?.summary === "string" ? fields.summary.trim() : "";
  const status =
    typeof fields?.status === "string"
      ? fields.status
      : typeof fields?.status?.name === "string"
        ? fields.status.name
        : "";
  const issueType =
    typeof fields?.issuetype?.name === "string"
      ? fields.issuetype.name
      : typeof fields?.type === "string"
        ? fields.type
        : "";
  const description = adfToPlainText(fields?.description).trim();

  const lines = [`### Jira ${key}${summary ? `: ${summary}` : ""}`];
  if (status) {
    lines.push(`- **Status:** ${status}`);
  }
  if (issueType) {
    lines.push(`- **Type:** ${issueType}`);
  }
  if (description) {
    lines.push("", description);
  }
  return lines.join("\n");
}

export async function buildLinkedContext(pr, rawDir, outFile, opts = {}) {
  const execFn = opts?.execFn;
  const texts = collectTextsFromRawDir(rawDir);
  const refs = extractLinkedRefs(texts, pr);

  mkdirSync(dirname(outFile), { recursive: true });

  const totalRefs =
    refs.githubIssues.length + refs.githubPrs.length + refs.jiraKeys.length;
  if (totalRefs === 0) {
    const emptyDoc = `# Linked Context for ${pr.owner}/${pr.repo}#${pr.number}\n\nNo linked GitHub issues, pull requests, or Jira tickets referenced.\n`;
    writeFileSync(outFile, emptyDoc, "utf8");
    return { outFile, refs };
  }

  const sections = [`# Linked Context for ${pr.owner}/${pr.repo}#${pr.number}`];
  const accessNotes = [];

  for (const issue of refs.githubIssues) {
    const repoArg = `${issue.owner}/${issue.repo}`;
    try {
      const { stdout } = await runExec(execFn, "gh", [
        "issue",
        "view",
        String(issue.number),
        "--repo",
        repoArg,
        "--json",
        "title,body,state,labels,comments,url",
      ]);
      sections.push(formatGithubItemMarkdown("GitHub Issue", issue, stdout));
    } catch {
      try {
        const { stdout: prStdout } = await runExec(execFn, "gh", [
          "pr",
          "view",
          String(issue.number),
          "--repo",
          repoArg,
          "--json",
          "title,body,state,labels,comments,reviews,url",
        ]);
        sections.push(formatGithubItemMarkdown("GitHub PR", issue, prStdout));
      } catch {
        const note = `Could not open ${repoArg}#${issue.number} (GitHub CLI unavailable or access denied — do not assume this issue does not exist).`;
        accessNotes.push(note);
        sections.push(`### GitHub Issue ${repoArg}#${issue.number}\n\n${note}`);
      }
    }
  }

  for (const linkedPr of refs.githubPrs) {
    const repoArg = `${linkedPr.owner}/${linkedPr.repo}`;
    try {
      const { stdout } = await runExec(execFn, "gh", [
        "pr",
        "view",
        String(linkedPr.number),
        "--repo",
        repoArg,
        "--json",
        "title,body,state,labels,comments,reviews,url",
      ]);
      sections.push(formatGithubItemMarkdown("GitHub PR", linkedPr, stdout));
    } catch {
      const note = `Could not open ${repoArg}#${linkedPr.number} (GitHub CLI unavailable or access denied — do not assume this pull request does not exist).`;
      accessNotes.push(note);
      sections.push(`### GitHub PR ${repoArg}#${linkedPr.number}\n\n${note}`);
    }
  }

  for (const key of refs.jiraKeys) {
    try {
      const { stdout } = await runExec(execFn, "acli", [
        "jira",
        "workitem",
        "view",
        key,
        "--json",
      ]);
      sections.push(formatJiraItemMarkdown(key, stdout));
    } catch {
      const note = `Could not open ${key} (Jira CLI unavailable or access denied — do not assume this ticket does not exist).`;
      accessNotes.push(note);
      sections.push(`### Jira ${key}\n\n${note}`);
    }
  }

  let outputMarkdown = `${sections.join("\n\n")}\n`;

  if (
    outputMarkdown.length > MAX_RAW_LINKED_CONTEXT_CHARS &&
    typeof opts?.summarizeFn === "function"
  ) {
    try {
      const summarized = await opts.summarizeFn(outputMarkdown);
      if (typeof summarized === "string" && summarized.trim().length > 0) {
        let finalSummary = summarized.trim();
        for (const note of accessNotes) {
          if (!finalSummary.includes(note)) {
            finalSummary += `\n\n- ${note}`;
          }
        }
        outputMarkdown = `${finalSummary}\n`;
      }
    } catch {
      // Keep raw outputMarkdown on summarization failure rather than aborting pipeline.
    }
  }

  writeFileSync(outFile, outputMarkdown, "utf8");
  return { outFile, refs };
}

async function defaultResolveShas(pr, execFn) {
  const { stdout: pullStdout } = await runExec(execFn, "gh", [
    "api",
    `repos/${pr.owner}/${pr.repo}/pulls/${pr.number}`,
  ]);
  const pullJson = JSON.parse(pullStdout);
  const headSha = pullJson?.head?.sha;
  const baseSha = pullJson?.base?.sha;
  const baseRef = pullJson?.base?.ref ?? "main";

  let defaultBranch = pullJson?.base?.repo?.default_branch;
  if (!defaultBranch) {
    const { stdout: repoStdout } = await runExec(execFn, "gh", [
      "api",
      `repos/${pr.owner}/${pr.repo}`,
    ]);
    const repoJson = JSON.parse(repoStdout);
    defaultBranch = repoJson?.default_branch ?? "main";
  }

  const { stdout: mainStdout } = await runExec(execFn, "gh", [
    "api",
    `repos/${pr.owner}/${pr.repo}/commits/${encodeURIComponent(defaultBranch)}`,
  ]);
  let mainSha;
  try {
    const parsedMain = JSON.parse(mainStdout);
    mainSha = typeof parsedMain === "string" ? parsedMain : parsedMain?.sha;
  } catch {
    mainSha = mainStdout.trim();
  }

  return {
    headSha,
    baseSha,
    mainSha,
    baseRef,
    defaultBranch,
  };
}

function buildCheckoutsMarkdown({
  pr,
  roots,
  headSha,
  baseSha,
  mergeBaseSha,
  mainSha,
  baseRef,
  defaultBranch,
}) {
  return [
    `# Pinned Checkouts: ${pr.owner}/${pr.repo}#${pr.number}`,
    "",
    "| Root | Path | Commit SHA | Meaning |",
    "| --- | --- | --- | --- |",
    `| \`pr\` | \`${roots.pr}\` | \`${headSha}\` | PR #${pr.number} head commit |`,
    `| \`base\` | \`${roots.base}\` | \`${mergeBaseSha}\` | Merge-base of PR head and \`${baseRef}\` (\`${baseSha}\`) |`,
    `| \`main\` | \`${roots.main}\` | \`${mainSha}\` | Current default branch (\`${defaultBranch}\`) |`,
    "",
    "## Verification Rules",
    "",
    "1. A claim about this PR's new code is checked in `pr`.",
    "2. A claim about pre-existing code is checked in `base`, unless it names `main` explicitly.",
    "3. A claim about current `main` is checked in `main` only. If the PR base ref is not the default branch, `base` and `main` differ and that matters.",
    `4. Never read another copy of ${pr.owner}/${pr.repo} on this machine. A checkout outside this directory is not evidence.`,
    "5. A statement that cannot be checked here is `UNSUPPORTED`, not assumed.",
    "",
  ].join("\n");
}

export async function ensurePinnedCheckouts(pr, repoStorageDir, opts = {}) {
  const checkDir = join(repoStorageDir, `${pr.number}-check`);
  const cacheDir = join(repoStorageDir, "_git-cache");
  const execFn = opts?.execFn;
  const gitEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "never",
  };
  const runGit = (gitArgs) =>
    runExec(
      execFn,
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
        ...gitArgs,
      ],
      { env: gitEnv }
    );

  try {
    mkdirSync(repoStorageDir, { recursive: true });
    mkdirSync(checkDir, { recursive: true });

    const shaInfo =
      typeof opts?.resolveShasFn === "function"
        ? await opts.resolveShasFn()
        : await defaultResolveShas(pr, execFn);

    const headSha = String(shaInfo?.headSha ?? "").trim();
    const baseSha = String(shaInfo?.baseSha ?? "").trim();
    const mainSha = String(shaInfo?.mainSha ?? "").trim();
    const baseRef = String(shaInfo?.baseRef ?? "main").trim() || "main";
    const defaultBranch =
      String(shaInfo?.defaultBranch ?? "main").trim() || "main";

    if (!headSha || !baseSha || !mainSha) {
      throw new Error(
        `Missing required commit SHAs for ${pr.owner}/${pr.repo}#${pr.number}`
      );
    }

    const customRemote =
      typeof opts?.remoteUrl === "string" && opts.remoteUrl.trim().length > 0
        ? opts.remoteUrl.trim()
        : null;
    const httpsUrl = `https://github.com/${pr.owner}/${pr.repo}.git`;
    const sshUrl = `git@github.com:${pr.owner}/${pr.repo}.git`;

    let activeUrl = customRemote ?? httpsUrl;

    if (!existsSync(join(cacheDir, "HEAD"))) {
      rmSync(cacheDir, { recursive: true, force: true });
      try {
        await runGit([
          "clone",
          "--bare",
          "--filter=blob:none",
          "--quiet",
          activeUrl,
          cacheDir,
        ]);
      } catch (cloneErr) {
        if (customRemote) {
          throw cloneErr;
        }
        rmSync(cacheDir, { recursive: true, force: true });
        activeUrl = sshUrl;
        await runGit([
          "clone",
          "--bare",
          "--filter=blob:none",
          "--quiet",
          sshUrl,
          cacheDir,
        ]);
      }
    } else if (customRemote) {
      await runGit([
        "-C",
        cacheDir,
        "remote",
        "set-url",
        "origin",
        customRemote,
      ]);
    }

    const shasToFetch = [...new Set([headSha, baseSha, mainSha])];
    try {
      await runGit([
        "-C",
        cacheDir,
        "fetch",
        "--quiet",
        "origin",
        ...shasToFetch,
      ]);
    } catch (fetchErr) {
      if (customRemote || activeUrl === sshUrl) {
        throw fetchErr;
      }
      await runGit([
        "-C",
        cacheDir,
        "remote",
        "set-url",
        "origin",
        sshUrl,
      ]);
      await runGit([
        "-C",
        cacheDir,
        "fetch",
        "--quiet",
        "origin",
        ...shasToFetch,
      ]);
    }

    const { stdout: mergeBaseOut } = await runGit([
      "-C",
      cacheDir,
      "merge-base",
      headSha,
      baseSha,
    ]);
    const mergeBaseSha = mergeBaseOut.trim();
    if (!mergeBaseSha) {
      throw new Error(
        `Failed to compute merge-base(${headSha}, ${baseSha}) for ${pr.owner}/${pr.repo}#${pr.number}`
      );
    }

    const roots = {
      pr: join(checkDir, "pr"),
      base: join(checkDir, "base"),
      main: join(checkDir, "main"),
    };

    const worktreeTargets = [
      ["pr", roots.pr, headSha],
      ["base", roots.base, mergeBaseSha],
      ["main", roots.main, mainSha],
    ];

    for (const [, wtPath] of worktreeTargets) {
      try {
        await runGit([
          "-C",
          cacheDir,
          "worktree",
          "remove",
          "--force",
          wtPath,
        ]);
      } catch {
        // Ignore if worktree did not exist yet.
      }
      rmSync(wtPath, { recursive: true, force: true });
    }

    await runGit(["-C", cacheDir, "worktree", "prune"]);

    for (const [, wtPath, sha] of worktreeTargets) {
      await runGit([
        "-C",
        cacheDir,
        "worktree",
        "add",
        "--detach",
        "--quiet",
        wtPath,
        sha,
      ]);
    }

    const checkoutsMd = buildCheckoutsMarkdown({
      pr,
      roots,
      headSha,
      baseSha,
      mergeBaseSha,
      mainSha,
      baseRef,
      defaultBranch,
    });
    writeFileSync(join(checkDir, "CHECKOUTS.md"), checkoutsMd, "utf8");

    return {
      ok: true,
      checkDir,
      headSha,
      baseSha,
      mergeBaseSha,
      mainSha,
      baseRef,
      defaultBranch,
      roots,
    };
  } catch (err) {
    rmSync(join(checkDir, "CHECKOUTS.md"), { force: true });
    return {
      ok: false,
      checkDir,
      roots: {},
      error: err?.message ? String(err.message) : String(err),
    };
  }
}
