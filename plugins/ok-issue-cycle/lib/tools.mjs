import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { relative, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";

const MAX_READ_CHARS = 200_000;
const MAX_SEARCH_RESULTS = 50;
const MAX_LIST_ENTRIES = 1000;
const MAX_SEARCH_SCAN_LINE_CHARS = 1_000_000;
const MAX_SEARCH_LINE_CHARS = 500;
const CHUNK_BYTES = 64 * 1024;
const SKIPPED_DIRS = new Set([".git", "node_modules"]);
const ESCAPE_MESSAGE = "Path escapes repo root";

const TOOL_DEFINITIONS = [
  {
    name: "read_file",
    description:
      "Read a text file from the repository. Lines are prefixed with their 1-based line number. Output is capped at 200000 characters; use startLine/endLine to read further.",
    input_schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        path: {
          type: "string",
          description: "Path of the file, relative to the repository root.",
        },
        startLine: {
          type: "integer",
          description: "Optional 1-based first line to return (inclusive).",
        },
        endLine: {
          type: "integer",
          description: "Optional 1-based last line to return (inclusive).",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "search_code",
    description:
      "Search repository files for a literal substring (case-sensitive). Returns up to 50 path:line:content matches. Binary files, .git and node_modules are skipped; the result says so when the scan was incomplete.",
    input_schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        pattern: {
          type: "string",
          description: "Literal text to search for.",
        },
        directory: {
          type: "string",
          description:
            "Optional subdirectory, relative to the repository root, to restrict the search to.",
        },
      },
      required: ["pattern"],
    },
  },
  {
    name: "list_files",
    description:
      "Recursively list files in the repository as sorted relative paths (up to 1000 entries; .git and node_modules are skipped).",
    input_schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        directory: {
          type: "string",
          description:
            "Optional subdirectory, relative to the repository root, to list. Defaults to the root.",
        },
      },
    },
  },
];

class BinaryFileError extends Error {
  constructor(label) {
    super(`Binary file cannot be read as text: ${label}`);
    this.name = "BinaryFileError";
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isInside(root, candidate) {
  return candidate === root || candidate.startsWith(root.endsWith(sep) ? root : root + sep);
}

function positiveInteger(value, name) {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Invalid ${name}: expected a positive integer`);
  }
  return value;
}

// Streams an open file as lines with bounded memory: at most CHUNK_BYTES of raw
// data plus maxLineChars of the current line are held at any time. A line longer
// than maxLineChars is emitted once as a clipped prefix (clipped: true) and its
// remainder is discarded. Any NUL byte in the bytes read rejects the file as binary.
function* readLines(fd, maxLineChars, label, onChunk) {
  const buf = Buffer.allocUnsafe(CHUNK_BYTES);
  const decoder = new StringDecoder("utf8");
  let cur = "";
  let clipped = false;
  let partialSeen = false;
  let pending = [];

  const append = (text) => {
    if (clipped || text.length === 0) {
      return;
    }
    const room = maxLineChars - cur.length;
    if (text.length > room) {
      cur += text.slice(0, room);
      clipped = true;
      pending.push({ text: cur, clipped: true });
    } else {
      cur += text;
    }
  };

  const consume = (text) => {
    let pos = 0;
    for (;;) {
      const nl = text.indexOf("\n", pos);
      if (nl === -1) {
        if (pos < text.length) {
          partialSeen = true;
          append(text.slice(pos));
        }
        return;
      }
      append(text.slice(pos, nl));
      if (!clipped) {
        pending.push({
          text: cur.endsWith("\r") ? cur.slice(0, -1) : cur,
          clipped: false,
        });
      }
      cur = "";
      clipped = false;
      partialSeen = false;
      pos = nl + 1;
    }
  };

  for (;;) {
    const n = readSync(fd, buf, 0, CHUNK_BYTES, null);
    if (n === 0) {
      break;
    }
    onChunk?.(n);
    const chunk = buf.subarray(0, n);
    if (chunk.includes(0)) {
      throw new BinaryFileError(label);
    }
    consume(decoder.write(chunk));
    yield* pending;
    pending = [];
  }
  consume(decoder.end());
  if (partialSeen && !clipped) {
    pending.push({ text: cur, clipped: false });
  }
  yield* pending;
}

// `opts.hooks` is a test seam: afterOpen(fullPath) runs between opening a file and
// verifying it; onChunk(bytes) runs for every chunk read.
export function createRepoJail(repoPath, opts = {}) {
  if (typeof repoPath !== "string" || repoPath.trim().length === 0) {
    throw new Error("createRepoJail expects a non-empty repo path");
  }
  const hooks = opts?.hooks ?? {};
  const lexicalRoot = resolve(repoPath);
  const realRoot = realpathSync(lexicalRoot);
  if (!statSync(realRoot).isDirectory()) {
    throw new Error(`Repo path is not a directory: ${repoPath}`);
  }

  function assertNotGit(real) {
    if (relative(realRoot, real).split(sep).includes(".git")) {
      throw new Error("Access to .git is denied");
    }
  }

  function resolveDirectory(rawDirectory) {
    if (rawDirectory === undefined || rawDirectory === null || rawDirectory === "") {
      return realRoot;
    }
    if (typeof rawDirectory !== "string" || rawDirectory.includes("\0")) {
      throw new Error("Invalid directory: expected a string");
    }
    const lexical = resolve(lexicalRoot, rawDirectory);
    if (!isInside(lexicalRoot, lexical)) {
      throw new Error(ESCAPE_MESSAGE);
    }
    let real;
    try {
      real = realpathSync(lexical);
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
        throw new Error(`Not found: ${rawDirectory}`);
      }
      throw err;
    }
    if (!isInside(realRoot, real)) {
      throw new Error(ESCAPE_MESSAGE);
    }
    assertNotGit(real);
    if (!statSync(real).isDirectory()) {
      throw new Error(`Not a directory: ${rawDirectory}`);
    }
    return real;
  }

  // Opens first, then proves the descriptor is the object currently reachable at
  // a canonical path inside the root (same dev/ino, realpath inside root). Every
  // later read uses the descriptor, so a swap after the check cannot redirect it,
  // and a swap before it (file or any ancestor) fails closed.
  function openVerified(lexical, label) {
    let fd;
    try {
      fd = openSync(lexical, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
        throw new Error(`Not found: ${label}`);
      }
      throw err;
    }
    try {
      const opened = fstatSync(fd);
      hooks.afterOpen?.(lexical);
      let real;
      try {
        real = realpathSync(lexical);
      } catch {
        throw new Error(`Path changed during access: ${label}`);
      }
      if (!isInside(realRoot, real)) {
        throw new Error(ESCAPE_MESSAGE);
      }
      assertNotGit(real);
      let current;
      try {
        current = statSync(real);
      } catch {
        throw new Error(`Path changed during access: ${label}`);
      }
      if (current.dev !== opened.dev || current.ino !== opened.ino) {
        throw new Error(`Path changed during access: ${label}`);
      }
      if (!opened.isFile()) {
        throw new Error(`Not a regular file: ${label}`);
      }
      return fd;
    } catch (err) {
      closeSync(fd);
      throw err;
    }
  }

  function openJailed(rawPath) {
    if (typeof rawPath !== "string" || rawPath.trim().length === 0 || rawPath.includes("\0")) {
      throw new Error("Invalid path: expected a non-empty string");
    }
    const lexical = resolve(lexicalRoot, rawPath);
    if (!isInside(lexicalRoot, lexical)) {
      throw new Error(ESCAPE_MESSAGE);
    }
    return openVerified(lexical, rawPath);
  }

  // Lazy depth-first walk that never follows symlinks. Each directory listing is
  // re-checked against its canonical path after it is read, so a directory swapped
  // for a symlink mid-walk is dropped (counted in stats.skipped) rather than trusted.
  function* iterFiles(dir, stats) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
      if (realpathSync(dir) !== dir) {
        throw new Error("directory changed during walk");
      }
    } catch {
      stats.skipped += 1;
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (SKIPPED_DIRS.has(entry.name)) {
        continue;
      }
      const full = resolve(dir, entry.name);
      if (entry.isDirectory()) {
        yield* iterFiles(full, stats);
      } else if (entry.isFile()) {
        yield { full, rel: relative(realRoot, full).split(sep).join("/") };
      }
    }
  }

  function readFileTool(args) {
    const startLine = positiveInteger(args.startLine, "startLine") ?? 1;
    const endLine = positiveInteger(args.endLine, "endLine");
    if (endLine !== undefined && endLine < startLine) {
      throw new Error("endLine must be greater than or equal to startLine");
    }

    const fd = openJailed(args.path);
    const out = [];
    let used = 0;
    let shown = startLine - 1;
    let truncated = false;
    let lineNo = 0;
    try {
      for (const line of readLines(fd, MAX_READ_CHARS, args.path, hooks.onChunk)) {
        lineNo += 1;
        if (lineNo < startLine) {
          continue;
        }
        const formatted = `L${lineNo}: ${line.text}`;
        const cost = formatted.length + (out.length > 0 ? 1 : 0);
        if (line.clipped || used + cost > MAX_READ_CHARS) {
          truncated = true;
          if (out.length === 0) {
            out.push(formatted.slice(0, MAX_READ_CHARS));
            used = out[0].length;
            shown = lineNo;
          }
          break;
        }
        out.push(formatted);
        used += cost;
        shown = lineNo;
        if (endLine !== undefined && lineNo >= endLine) {
          break;
        }
      }
    } finally {
      closeSync(fd);
    }

    if (lineNo === 0) {
      return "(empty file)";
    }
    if (out.length === 0) {
      return `(startLine ${startLine} exceeds file length of ${lineNo} lines)`;
    }
    if (!truncated) {
      return out.join("\n");
    }

    const notice = (last) =>
      `\n... [truncated at ${MAX_READ_CHARS} chars: showing lines ${startLine}-${last}]`;
    while (out.length > 1 && used + notice(shown).length > MAX_READ_CHARS) {
      used -= out.pop().length + 1;
      shown -= 1;
    }
    let body = out.join("\n");
    const tail = notice(shown);
    if (body.length + tail.length > MAX_READ_CHARS) {
      body = body.slice(0, MAX_READ_CHARS - tail.length);
    }
    return `${body}${tail}`;
  }

  function searchCodeTool(args) {
    if (typeof args.pattern !== "string" || args.pattern.length === 0) {
      throw new Error("Invalid pattern: expected a non-empty string");
    }
    const start = resolveDirectory(args.directory);
    const stats = { skipped: 0 };
    const matches = [];
    let capped = false;

    for (const file of iterFiles(start, stats)) {
      let fd;
      try {
        fd = openVerified(file.full, file.rel);
      } catch {
        stats.skipped += 1;
        continue;
      }

      const fileMatches = [];
      let clippedLine = false;
      let lineNo = 0;
      try {
        for (const line of readLines(fd, MAX_SEARCH_SCAN_LINE_CHARS, file.rel, hooks.onChunk)) {
          lineNo += 1;
          if (line.text.includes(args.pattern)) {
            fileMatches.push(
              `${file.rel}:${lineNo}:${line.text.slice(0, MAX_SEARCH_LINE_CHARS)}`
            );
            if (matches.length + fileMatches.length > MAX_SEARCH_RESULTS) {
              capped = true;
              break;
            }
          } else if (line.clipped) {
            clippedLine = true;
          }
        }
      } catch (err) {
        if (err instanceof BinaryFileError) {
          continue;
        }
        stats.skipped += 1;
        continue;
      } finally {
        closeSync(fd);
      }

      if (clippedLine) {
        stats.skipped += 1;
      }
      matches.push(...fileMatches.slice(0, MAX_SEARCH_RESULTS - matches.length));
      if (capped) {
        break;
      }
    }

    let body = matches.length === 0 ? "No matches found." : matches.join("\n");
    if (capped) {
      body += `\n... [truncated: showing first ${MAX_SEARCH_RESULTS} matches]`;
    }
    if (stats.skipped > 0) {
      body += `\n[search incomplete: ${stats.skipped} file(s) or directories could not be fully scanned (unreadable, changed during the scan, or containing lines over ${MAX_SEARCH_SCAN_LINE_CHARS} chars)]`;
    }
    return body;
  }

  function listFilesTool(args) {
    const start = resolveDirectory(args.directory);
    const collected = [];
    for (const file of iterFiles(start, { skipped: 0 })) {
      collected.push(file.rel);
      if (collected.length > MAX_LIST_ENTRIES) {
        break;
      }
    }
    if (collected.length === 0) {
      return "(no files found)";
    }
    const capped = collected.length > MAX_LIST_ENTRIES;
    const body = collected.slice(0, MAX_LIST_ENTRIES).sort().join("\n");
    return capped
      ? `${body}\n... [truncated: showing first ${MAX_LIST_ENTRIES} files]`
      : body;
  }

  const handlers = {
    read_file: readFileTool,
    search_code: searchCodeTool,
    list_files: listFilesTool,
  };

  function execute(name, args) {
    if (typeof name !== "string" || !Object.hasOwn(handlers, name)) {
      throw new Error(`Unknown tool: ${String(name)}`);
    }
    const toolArgs = args ?? {};
    if (!isPlainObject(toolArgs)) {
      throw new Error("Invalid arguments: expected an object");
    }
    return handlers[name](toolArgs);
  }

  return { tools: TOOL_DEFINITIONS.map((t) => ({ ...t })), execute };
}
