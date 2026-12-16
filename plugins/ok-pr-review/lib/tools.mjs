import { execFile } from "node:child_process";
import {
  lstatSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { dirname, isAbsolute, posix, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const DEFAULT_MAX_READ_LINES = 300;
const DEFAULT_MAX_BYTES = 32_768;
const DEFAULT_MAX_SEARCH_MATCHES = 100;
const DEFAULT_MAX_SEARCH_BYTES = 24_576;
const DEFAULT_MAX_LIST_ENTRIES = 200;
const MAX_WALKED_FILES = 10_000;
const MAX_SYMLINK_HOPS = 40;
const RG_TIMEOUT_MS = 15_000;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isWithinRoot(realRoot, candidatePath) {
  if (realRoot === sep) {
    return candidatePath.startsWith(sep);
  }
  return candidatePath === realRoot || candidatePath.startsWith(realRoot + sep);
}

export function buildToolDefinitions(rootNames = []) {
  if (!Array.isArray(rootNames)) {
    throw new Error("buildToolDefinitions expects an array of root names");
  }
  const enumValues = rootNames.map((name) => String(name));

  const rootSchema = () => ({
    type: "string",
    enum: [...enumValues],
    description: "Mounted read-only root name.",
  });

  return [
    {
      name: "read_file",
      description:
        "Read numbered text lines from a file inside a mounted read-only root.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          root: rootSchema(),
          path: {
            type: "string",
            description: "Relative path to the file inside root.",
          },
          startLine: {
            type: "integer",
            description: "Optional 1-based start line number (inclusive).",
          },
          endLine: {
            type: "integer",
            description: "Optional 1-based end line number (inclusive).",
          },
        },
        required: ["root", "path"],
      },
    },
    {
      name: "search_code",
      description:
        "Search file contents inside a mounted read-only root and return path:line:content matches.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          root: rootSchema(),
          pattern: {
            type: "string",
            description:
              "Regular expression pattern (or literal text when literal=true) to search for.",
          },
          pathGlob: {
            type: "string",
            description:
              'Optional file glob filter such as "*.ts" or "src/**/*.ts".',
          },
          literal: {
            type: "boolean",
            description:
              "When true, treat pattern as an exact literal substring rather than a regular expression.",
          },
        },
        required: ["root", "pattern"],
      },
    },
    {
      name: "list_files",
      description:
        "List sorted relative file paths inside a mounted read-only root (excluding .git).",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          root: rootSchema(),
          directory: {
            type: "string",
            description:
              "Optional relative subdirectory inside root to list from.",
          },
          glob: {
            type: "string",
            description: 'Optional file glob filter such as "*.ts".',
          },
        },
        required: ["root"],
      },
    },
  ];
}

function resolveJailedPath(realRoot, relPath, rootFilter = null) {
  if (typeof relPath !== "string" || relPath.includes("\0")) {
    return { ok: false, error: "ERROR: invalid path" };
  }
  if (isAbsolute(relPath)) {
    return { ok: false, error: "ERROR: path escapes root" };
  }

  const lexicalCand = resolve(realRoot, relPath);
  if (!isWithinRoot(realRoot, lexicalCand)) {
    return { ok: false, error: "ERROR: path escapes root" };
  }

  const queue = relPath
    .split("/")
    .filter((seg) => seg.length > 0 && seg !== ".");
  let currReal = realRoot;
  let exists = true;
  let symlinkHops = 0;

  while (queue.length > 0) {
    const seg = queue.shift();
    if (!seg || seg === ".") {
      continue;
    }

    if (seg === ".git") {
      return { ok: false, error: "ERROR: access to .git is denied" };
    }

    if (seg === "..") {
      const parent = dirname(currReal);
      if (!isWithinRoot(realRoot, parent)) {
        return { ok: false, error: "ERROR: path escapes root" };
      }
      currReal = parent;
      continue;
    }

    const nextPath = resolve(currReal, seg);
    if (!isWithinRoot(realRoot, nextPath)) {
      return { ok: false, error: "ERROR: path escapes root" };
    }

    if (!exists) {
      currReal = nextPath;
      continue;
    }

    let lst;
    try {
      lst = lstatSync(nextPath);
    } catch (err) {
      if (err?.code === "ENOENT") {
        exists = false;
        currReal = nextPath;
        continue;
      }
      if (err?.code === "ENOTDIR") {
        return { ok: false, error: `ERROR: path is not a directory: ${relPath}` };
      }
      return { ok: false, error: `ERROR: cannot access path: ${relPath}` };
    }

    if (lst.isSymbolicLink()) {
      symlinkHops += 1;
      if (symlinkHops > MAX_SYMLINK_HOPS) {
        return {
          ok: false,
          error: `ERROR: too many symbolic link levels: ${relPath}`,
        };
      }

      let rawTarget;
      try {
        rawTarget = readlinkSync(nextPath);
      } catch {
        return { ok: false, error: `ERROR: cannot read symlink: ${relPath}` };
      }

      if (isAbsolute(rawTarget)) {
        const resolvedAbs = resolve(rawTarget);
        if (!isWithinRoot(realRoot, resolvedAbs)) {
          return { ok: false, error: "ERROR: path escapes root" };
        }
        const relFromRoot = relative(realRoot, resolvedAbs);
        currReal = realRoot;
        const targetSegs = relFromRoot
          .split(sep)
          .filter((part) => part.length > 0 && part !== ".");
        queue.unshift(...targetSegs);
      } else {
        const targetSegs = rawTarget
          .split("/")
          .filter((part) => part.length > 0 && part !== ".");
        queue.unshift(...targetSegs);
      }
      continue;
    }

    if (queue.length > 0 && !lst.isDirectory()) {
      return { ok: false, error: `ERROR: path is not a directory: ${relPath}` };
    }

    currReal = nextPath;
  }

  if (!isWithinRoot(realRoot, currReal)) {
    return { ok: false, error: "ERROR: path escapes root" };
  }

  if (exists) {
    try {
      const canonical = realpathSync(currReal);
      if (!isWithinRoot(realRoot, canonical)) {
        return { ok: false, error: "ERROR: path escapes root" };
      }
      currReal = canonical;
    } catch {
      return { ok: false, error: `ERROR: cannot resolve path: ${relPath}` };
    }
  }

  const canonicalSegs = relative(realRoot, currReal)
    .split(sep)
    .filter((part) => part.length > 0);
  if (canonicalSegs.includes(".git")) {
    return { ok: false, error: "ERROR: access to .git is denied" };
  }

  if (typeof rootFilter === "function") {
    const lexicalRel = relative(realRoot, lexicalCand).split(sep).join("/");
    const canonicalRel = canonicalSegs.join("/");
    if (exists) {
      let isDir = false;
      try {
        isDir = statSync(currReal).isDirectory();
      } catch {
        return { ok: false, error: `ERROR: cannot access path: ${relPath}` };
      }
      if (canonicalRel !== "" && !rootFilter(canonicalRel, isDir)) {
        return { ok: false, error: `ERROR: access denied: ${relPath}` };
      }
      if (
        lexicalRel !== "" &&
        lexicalRel !== canonicalRel &&
        !rootFilter(lexicalRel, isDir) &&
        !rootFilter(lexicalRel, false) &&
        !rootFilter(lexicalRel, true)
      ) {
        return { ok: false, error: `ERROR: access denied: ${relPath}` };
      }
    } else {
      if (
        canonicalRel !== "" &&
        !rootFilter(canonicalRel, false) &&
        !rootFilter(canonicalRel, true)
      ) {
        return { ok: false, error: `ERROR: access denied: ${relPath}` };
      }
      if (
        lexicalRel !== "" &&
        lexicalRel !== canonicalRel &&
        !rootFilter(lexicalRel, false) &&
        !rootFilter(lexicalRel, true)
      ) {
        return { ok: false, error: `ERROR: access denied: ${relPath}` };
      }
    }
  }

  return { ok: true, exists, realPath: currReal };
}

function validateAndCompileGlob(rawGlob) {
  if (rawGlob.includes("\0")) {
    return { ok: false, error: "ERROR: invalid glob pattern" };
  }
  const normalized = rawGlob
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "");
  if (normalized.length === 0) {
    return { ok: true, empty: true };
  }
  if (
    normalized.startsWith("/") ||
    normalized.split("/").some((segment) => segment === "..")
  ) {
    return { ok: false, error: "ERROR: path escapes root" };
  }

  const hasSlash = normalized.includes("/");
  const regexSource = globToRegexSource(normalized);
  const regex = new RegExp(`^${regexSource}$`);

  return {
    ok: true,
    empty: false,
    normalized,
    match(relPath, relToDir) {
      if (!hasSlash) {
        return regex.test(posix.basename(relPath));
      }
      if (regex.test(relPath)) {
        return true;
      }
      if (relToDir && relToDir !== relPath && regex.test(relToDir)) {
        return true;
      }
      return false;
    },
  };
}

function globToRegexSource(pattern) {
  let out = "";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 3;
          continue;
        }
        out += ".*";
        i += 2;
        continue;
      }
      out += "[^/]*";
      i += 1;
      continue;
    }
    if (ch === "?") {
      out += "[^/]";
      i += 1;
      continue;
    }
    if (ch === "[") {
      const close = pattern.indexOf("]", i + 1);
      if (close !== -1) {
        let cls = pattern.slice(i + 1, close);
        if (cls.startsWith("!")) {
          cls = `^${cls.slice(1)}`;
        }
        out += `[${cls}]`;
        i = close + 1;
        continue;
      }
    }
    if (ch === "{") {
      const close = pattern.indexOf("}", i + 1);
      if (close !== -1) {
        const choices = pattern
          .slice(i + 1, close)
          .split(",")
          .map((part) => globToRegexSource(part));
        out += `(?:${choices.join("|")})`;
        i = close + 1;
        continue;
      }
    }
    if ("\\.^$+()|{}[]".includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
    i += 1;
  }
  return out;
}

function walkJailedFiles(
  realRoot,
  startRealDir,
  { followSymlinks = false, rootFilter = null } = {}
) {
  const results = [];
  const activeDirs = new Set([realRoot]);
  let anc = startRealDir;
  while (isWithinRoot(realRoot, anc)) {
    activeDirs.add(anc);
    if (anc === realRoot) {
      break;
    }
    const parent = dirname(anc);
    if (parent === anc) {
      break;
    }
    anc = parent;
  }

  function walk(currDir) {
    if (results.length >= MAX_WALKED_FILES) {
      return;
    }
    let entries;
    try {
      entries = readdirSync(currDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      if (results.length >= MAX_WALKED_FILES) {
        return;
      }
      if (entry.name === ".git") {
        continue;
      }
      if (!followSymlinks && entry.isSymbolicLink()) {
        continue;
      }
      const lexicalPath = resolve(currDir, entry.name);
      if (!isWithinRoot(realRoot, lexicalPath)) {
        continue;
      }
      let realEntry;
      try {
        realEntry = realpathSync(lexicalPath);
      } catch {
        continue;
      }
      if (!isWithinRoot(realRoot, realEntry)) {
        continue;
      }
      const canonicalSegs = relative(realRoot, realEntry)
        .split(sep)
        .filter((part) => part.length > 0);
      if (canonicalSegs.includes(".git")) {
        continue;
      }

      let st;
      try {
        st = statSync(realEntry);
      } catch {
        continue;
      }

      const isDir = st.isDirectory();
      const relPath = relative(realRoot, lexicalPath).split(sep).join("/");
      if (typeof rootFilter === "function") {
        const canonicalRel = canonicalSegs.join("/");
        if (
          !rootFilter(relPath, isDir) ||
          (canonicalRel !== relPath && !rootFilter(canonicalRel, isDir))
        ) {
          continue;
        }
      }

      if (isDir) {
        if (!activeDirs.has(realEntry)) {
          activeDirs.add(realEntry);
          try {
            walk(lexicalPath);
          } finally {
            activeDirs.delete(realEntry);
          }
        }
      } else if (st.isFile()) {
        results.push({ relPath, realPath: realEntry });
      }
    }
  }

  walk(startRealDir);
  results.sort((a, b) =>
    a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0
  );
  return results;
}

function sliceUtf8ByBytes(text, maxBytes) {
  if (maxBytes <= 0) {
    return "";
  }
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) {
    return text;
  }
  // Avoid splitting a multi-byte UTF-8 sequence at the boundary.
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0b1100_0000) === 0b1000_0000) {
    end -= 1;
  }
  return buf.subarray(0, end).toString("utf8");
}

function formatBoundedMatches(matches, truncatedByCount, maxBytes) {
  if (matches.length === 0) {
    return "No matches found.";
  }

  const kept = [];
  let usedBytes = 0;
  let truncatedByBytes = false;

  for (const line of matches) {
    const addBytes =
      (kept.length > 0 ? 1 : 0) + Buffer.byteLength(line, "utf8");
    if (usedBytes + addBytes > maxBytes) {
      truncatedByBytes = true;
      if (kept.length === 0) {
        kept.push(sliceUtf8ByBytes(line, Math.max(1, maxBytes - 64)));
      }
      break;
    }
    kept.push(line);
    usedBytes += addBytes;
  }

  let body = kept.join("\n");
  if (truncatedByCount || truncatedByBytes) {
    let notice = `\n... [truncated: showing ${kept.length} matches]`;
    if (truncatedByBytes) {
      while (
        kept.length > 1 &&
        Buffer.byteLength(body, "utf8") + Buffer.byteLength(notice, "utf8") >
          maxBytes
      ) {
        kept.pop();
        body = kept.join("\n");
        notice = `\n... [truncated: showing ${kept.length} matches]`;
      }
      const noticeBytes = Buffer.byteLength(notice, "utf8");
      if (
        maxBytes > noticeBytes &&
        Buffer.byteLength(body, "utf8") + noticeBytes > maxBytes
      ) {
        body = sliceUtf8ByBytes(body, maxBytes - noticeBytes);
      }
    }
    return `${body}${notice}`;
  }
  return body;
}

function executeReadFile(realRoot, args, maxReadLines, maxBytes, rootFilter = null) {
  if (typeof args.path !== "string" || args.path.trim().length === 0) {
    return "ERROR: invalid path: expected a non-empty string";
  }

  let startLine = 1;
  if (args.startLine !== undefined && args.startLine !== null) {
    if (
      typeof args.startLine !== "number" ||
      !Number.isInteger(args.startLine) ||
      args.startLine < 1
    ) {
      return "ERROR: invalid startLine: expected a positive integer";
    }
    startLine = args.startLine;
  }

  let endLine;
  if (args.endLine !== undefined && args.endLine !== null) {
    if (
      typeof args.endLine !== "number" ||
      !Number.isInteger(args.endLine) ||
      args.endLine < 1
    ) {
      return "ERROR: invalid endLine: expected a positive integer";
    }
    endLine = args.endLine;
  }

  if (endLine !== undefined && endLine < startLine) {
    return "ERROR: endLine must be greater than or equal to startLine";
  }

  const resolved = resolveJailedPath(realRoot, args.path, rootFilter);
  if (!resolved.ok) {
    return resolved.error;
  }
  if (!resolved.exists) {
    return `ERROR: file not found: ${args.path}`;
  }

  let st;
  try {
    st = statSync(resolved.realPath);
  } catch (err) {
    return `ERROR: ${err.message}`;
  }
  if (!st.isFile()) {
    return `ERROR: path is not a regular file: ${args.path}`;
  }

  let buf;
  try {
    buf = readFileSync(resolved.realPath);
  } catch (err) {
    return `ERROR: failed to read file: ${err.message}`;
  }
  if (buf.includes(0)) {
    return `ERROR: binary file cannot be read as text: ${args.path}`;
  }

  const rawText = buf.toString("utf8");
  if (rawText.length === 0) {
    return "(empty file)";
  }

  const lines = rawText.replace(/\r?\n$/, "").split(/\r?\n/);
  const totalLines = lines.length;
  if (startLine > totalLines) {
    return `(startLine ${startLine} exceeds file length of ${totalLines} lines)`;
  }

  const requestedEnd =
    endLine !== undefined ? Math.min(endLine, totalLines) : totalLines;
  const maxEndByLines = startLine + maxReadLines - 1;
  const truncatedByLines = requestedEnd > maxEndByLines;
  const effectiveEnd = Math.min(requestedEnd, maxEndByLines);

  const outputLines = [];
  let usedBytes = 0;
  let truncatedByBytes = false;
  let lastLineShown = startLine - 1;

  for (let lineNo = startLine; lineNo <= effectiveEnd; lineNo += 1) {
    const formatted = `L${lineNo}: ${lines[lineNo - 1]}`;
    const lineBytes =
      (outputLines.length > 0 ? 1 : 0) + Buffer.byteLength(formatted, "utf8");
    if (usedBytes + lineBytes > maxBytes) {
      truncatedByBytes = true;
      if (outputLines.length === 0) {
        outputLines.push(sliceUtf8ByBytes(formatted, maxBytes));
        lastLineShown = lineNo;
      }
      break;
    }
    outputLines.push(formatted);
    usedBytes += lineBytes;
    lastLineShown = lineNo;
  }

  let body = outputLines.join("\n");
  if (truncatedByLines || truncatedByBytes) {
    const reason = truncatedByBytes
      ? `maxBytes=${maxBytes}`
      : `maxReadLines=${maxReadLines}`;
    let notice = `\n... [truncated: showing lines ${startLine}-${lastLineShown} of ${totalLines} (${reason})]`;
    if (truncatedByBytes) {
      while (
        outputLines.length > 1 &&
        Buffer.byteLength(body, "utf8") + Buffer.byteLength(notice, "utf8") >
          maxBytes
      ) {
        outputLines.pop();
        lastLineShown -= 1;
        body = outputLines.join("\n");
        notice = `\n... [truncated: showing lines ${startLine}-${lastLineShown} of ${totalLines} (${reason})]`;
      }
      const noticeBytes = Buffer.byteLength(notice, "utf8");
      if (
        maxBytes > noticeBytes &&
        Buffer.byteLength(body, "utf8") + noticeBytes > maxBytes
      ) {
        body = sliceUtf8ByBytes(body, maxBytes - noticeBytes);
      }
    }
    return `${body}${notice}`;
  }

  return body;
}

function runNodeSearch(realRoot, pattern, literal, compiledGlob, rootFilter = null) {
  let matcher;
  if (literal) {
    matcher = (line) => line.includes(pattern);
  } else {
    let regex;
    try {
      regex = new RegExp(pattern);
    } catch (err) {
      return `ERROR: invalid search pattern: ${err.message}`;
    }
    matcher = (line) => regex.test(line);
  }

  const files = walkJailedFiles(realRoot, realRoot, { rootFilter });
  const matches = [];
  let hitMaxCount = false;

  for (const file of files) {
    if (compiledGlob && !compiledGlob.empty && !compiledGlob.match(file.relPath)) {
      continue;
    }

    let buf;
    try {
      buf = readFileSync(file.realPath);
    } catch {
      continue;
    }
    if (buf.includes(0)) {
      continue;
    }

    const rawText = buf.toString("utf8");
    if (rawText.length === 0) {
      continue;
    }
    const lines = rawText.replace(/\r?\n$/, "").split(/\r?\n/);

    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx];
      if (matcher(line)) {
        if (matches.length >= DEFAULT_MAX_SEARCH_MATCHES) {
          hitMaxCount = true;
          break;
        }
        matches.push(`${file.relPath}:${idx + 1}:${line}`);
      }
    }

    if (hitMaxCount) {
      break;
    }
  }

  return formatBoundedMatches(matches, hitMaxCount, DEFAULT_MAX_SEARCH_BYTES);
}

async function executeSearchCode(realRoot, args, opts) {
  if (typeof args.pattern !== "string" || args.pattern.length === 0) {
    return "ERROR: invalid pattern: expected a non-empty string";
  }

  let literal = false;
  if (args.literal !== undefined && args.literal !== null) {
    if (typeof args.literal !== "boolean") {
      return "ERROR: invalid literal: expected a boolean";
    }
    literal = args.literal;
  }

  let compiledGlob = null;
  if (args.pathGlob !== undefined && args.pathGlob !== null) {
    if (typeof args.pathGlob !== "string") {
      return "ERROR: invalid pathGlob: expected a string";
    }
    compiledGlob = validateAndCompileGlob(args.pathGlob);
    if (!compiledGlob.ok) {
      return compiledGlob.error;
    }
  }

  if (opts.forceNodeSearch) {
    return runNodeSearch(
      realRoot,
      args.pattern,
      literal,
      compiledGlob,
      opts.rootFilter
    );
  }

  const rgArgs = [
    "--line-number",
    "--no-heading",
    "--color",
    "never",
    "--max-count",
    String(DEFAULT_MAX_SEARCH_MATCHES + 1),
    "--with-filename",
    "--hidden",
    "--no-ignore-parent",
    "--no-ignore-global",
  ];
  if (literal) {
    rgArgs.push("--fixed-strings");
  }
  if (compiledGlob && !compiledGlob.empty) {
    rgArgs.push("--glob", compiledGlob.normalized);
  }
  rgArgs.push("--glob", "!.git", "--glob", "!.git/**");
  if (Array.isArray(opts.rootExcludeGlobs)) {
    for (const rawGlob of opts.rootExcludeGlobs) {
      const cleanGlob = String(rawGlob ?? "").trim().replace(/^!+/, "");
      if (!cleanGlob) {
        continue;
      }
      if (cleanGlob.endsWith("/**")) {
        const dirGlob = cleanGlob.slice(0, -3);
        if (dirGlob) {
          rgArgs.push("--glob", `!${dirGlob}`);
        }
      }
      rgArgs.push("--glob", `!${cleanGlob}`);
    }
  }
  rgArgs.push("--", args.pattern, ".");

  let stdout;
  try {
    const res = await execFileAsync(opts.rgBin, rgArgs, {
      cwd: realRoot,
      timeout: RG_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
    });
    stdout = res.stdout;
  } catch (err) {
    if (err?.code === "ENOENT") {
      return runNodeSearch(
        realRoot,
        args.pattern,
        literal,
        compiledGlob,
        opts.rootFilter
      );
    }
    if (err?.code === 1 && !err?.killed) {
      return "No matches found.";
    }
    if (err?.killed || err?.code === "ETIMEDOUT") {
      return "ERROR: search timed out";
    }
    const detail = String(err?.stderr || err?.message || "rg failed").trim();
    return `ERROR: invalid search pattern: ${detail}`;
  }

  const rawLines = stdout.replace(/\r?\n$/, "").split(/\r?\n/);
  const matches = [];
  let hitMaxCount = false;

  for (const rawLine of rawLines) {
    if (rawLine.length === 0) {
      continue;
    }
    const normalized = rawLine.startsWith("./") ? rawLine.slice(2) : rawLine;
    const colonIdx = normalized.indexOf(":");
    if (colonIdx <= 0) {
      continue;
    }
    const relPath = normalized.slice(0, colonIdx);
    if (relPath === ".git" || relPath.startsWith(".git/")) {
      continue;
    }
    const checked = resolveJailedPath(realRoot, relPath, opts.rootFilter);
    if (!checked.ok || !checked.exists) {
      continue;
    }
    if (matches.length >= DEFAULT_MAX_SEARCH_MATCHES) {
      hitMaxCount = true;
      break;
    }
    matches.push(normalized);
  }

  return formatBoundedMatches(matches, hitMaxCount, DEFAULT_MAX_SEARCH_BYTES);
}

function executeListFiles(realRoot, args, rootFilter = null) {
  let relDir = ".";
  if (args.directory !== undefined && args.directory !== null) {
    if (typeof args.directory !== "string") {
      return "ERROR: invalid directory: expected a string";
    }
    if (args.directory.trim().length > 0) {
      relDir = args.directory.trim();
    }
  }

  let compiledGlob = null;
  if (args.glob !== undefined && args.glob !== null) {
    if (typeof args.glob !== "string") {
      return "ERROR: invalid glob: expected a string";
    }
    compiledGlob = validateAndCompileGlob(args.glob);
    if (!compiledGlob.ok) {
      return compiledGlob.error;
    }
  }

  const resolvedDir = resolveJailedPath(realRoot, relDir, rootFilter);
  if (!resolvedDir.ok) {
    return resolvedDir.error;
  }
  if (!resolvedDir.exists) {
    return `ERROR: directory not found: ${relDir}`;
  }

  let st;
  try {
    st = statSync(resolvedDir.realPath);
  } catch (err) {
    return `ERROR: ${err.message}`;
  }
  if (!st.isDirectory()) {
    return `ERROR: path is not a directory: ${relDir}`;
  }

  const walked = walkJailedFiles(realRoot, resolvedDir.realPath, {
    followSymlinks: true,
    rootFilter,
  });
  const filtered = [];
  for (const entry of walked) {
    if (compiledGlob && !compiledGlob.empty) {
      const relToSub = relative(
        resolvedDir.realPath,
        resolve(realRoot, entry.relPath)
      )
        .split(sep)
        .join("/");
      if (!compiledGlob.match(entry.relPath, relToSub)) {
        continue;
      }
    }
    filtered.push(entry.relPath);
  }

  if (filtered.length === 0) {
    return "(no files found)";
  }

  if (filtered.length > DEFAULT_MAX_LIST_ENTRIES) {
    const shown = filtered.slice(0, DEFAULT_MAX_LIST_ENTRIES).join("\n");
    return `${shown}\n... [truncated: showing ${DEFAULT_MAX_LIST_ENTRIES} of ${filtered.length} files]`;
  }

  return filtered.join("\n");
}

export function createToolExecutor(rootsMap, opts = {}) {
  if (!isPlainObject(rootsMap)) {
    throw new Error("createToolExecutor expects a rootsMap object");
  }

  const realRoots = Object.create(null);
  const rootNames = [];
  for (const [name, rawRootPath] of Object.entries(rootsMap)) {
    if (typeof rawRootPath !== "string" || rawRootPath.trim().length === 0) {
      throw new Error(`Root "${name}" must have a non-empty path string`);
    }
    const canonical = realpathSync(rawRootPath);
    const st = statSync(canonical);
    if (!st.isDirectory()) {
      throw new Error(`Root "${name}" is not a directory: ${rawRootPath}`);
    }
    realRoots[name] = canonical;
    rootNames.push(name);
  }

  const maxReadLines =
    opts?.maxReadLines !== undefined ? opts.maxReadLines : DEFAULT_MAX_READ_LINES;
  if (
    typeof maxReadLines !== "number" ||
    !Number.isInteger(maxReadLines) ||
    maxReadLines < 1
  ) {
    throw new Error("maxReadLines must be a positive integer");
  }
  const maxBytes =
    opts?.maxBytes !== undefined ? opts.maxBytes : DEFAULT_MAX_BYTES;
  if (typeof maxBytes !== "number" || !Number.isFinite(maxBytes) || maxBytes < 1) {
    throw new Error("maxBytes must be a positive number");
  }
  const forceNodeSearch = Boolean(opts?.forceNodeSearch);
  const rgBin =
    typeof opts?.rgBin === "string" && opts.rgBin.length > 0 ? opts.rgBin : "rg";

  const rootFilters = Object.create(null);
  if (opts?.rootFilters !== undefined) {
    if (!isPlainObject(opts.rootFilters)) {
      throw new Error("rootFilters must be an object mapping root names to functions");
    }
    for (const [name, fn] of Object.entries(opts.rootFilters)) {
      if (typeof fn !== "function") {
        throw new Error(`rootFilters["${name}"] must be a function`);
      }
      rootFilters[name] = fn;
    }
  }

  const rootExcludeGlobs = Object.create(null);
  if (opts?.rootExcludeGlobs !== undefined) {
    if (!isPlainObject(opts.rootExcludeGlobs)) {
      throw new Error("rootExcludeGlobs must be an object mapping root names to glob arrays");
    }
    for (const [name, globs] of Object.entries(opts.rootExcludeGlobs)) {
      if (!Array.isArray(globs)) {
        throw new Error(`rootExcludeGlobs["${name}"] must be an array of glob strings`);
      }
      rootExcludeGlobs[name] = globs.map((g) => String(g));
    }
  }

  const definitions = buildToolDefinitions(rootNames);

  async function execute(name, rawArgs) {
    try {
      if (typeof name !== "string") {
        return `ERROR: unknown tool: ${String(name)}`;
      }
      if (
        name !== "read_file" &&
        name !== "search_code" &&
        name !== "list_files"
      ) {
        return `ERROR: unknown tool: ${name}`;
      }
      if (!isPlainObject(rawArgs)) {
        return "ERROR: invalid arguments: expected an object";
      }
      if (typeof rawArgs.root !== "string" || rawArgs.root.length === 0) {
        return "ERROR: invalid root: expected a non-empty string";
      }
      if (!Object.hasOwn(realRoots, rawArgs.root)) {
        return `ERROR: unknown root: ${rawArgs.root}`;
      }

      const realRoot = realRoots[rawArgs.root];
      const rootFilter = Object.hasOwn(rootFilters, rawArgs.root)
        ? rootFilters[rawArgs.root]
        : null;
      const excludeGlobs = Object.hasOwn(rootExcludeGlobs, rawArgs.root)
        ? rootExcludeGlobs[rawArgs.root]
        : [];

      if (name === "read_file") {
        return executeReadFile(
          realRoot,
          rawArgs,
          maxReadLines,
          maxBytes,
          rootFilter
        );
      }
      if (name === "search_code") {
        return await executeSearchCode(realRoot, rawArgs, {
          forceNodeSearch,
          rgBin,
          rootFilter,
          rootExcludeGlobs: excludeGlobs,
        });
      }
      return executeListFiles(realRoot, rawArgs, rootFilter);
    } catch (err) {
      return `ERROR: ${err?.message ?? String(err)}`;
    }
  }

  return {
    definitions,
    execute,
  };
}
