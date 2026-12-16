import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { relative, resolve, sep } from "node:path";

const MAX_READ_CHARS = 200_000;
const MAX_SEARCH_RESULTS = 50;
const MAX_LIST_ENTRIES = 1000;
const MAX_SEARCH_FILE_BYTES = 1_000_000;
const MAX_SEARCH_LINE_CHARS = 500;
const MAX_WALKED_FILES = 20_000;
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
      "Search repository files for a literal substring (case-sensitive). Returns up to 50 path:line:content matches.",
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

function isBinary(buf) {
  return buf.includes(0);
}

function splitLines(text) {
  return text.replace(/\r?\n$/, "").split(/\r?\n/);
}

export function createRepoJail(repoPath) {
  if (typeof repoPath !== "string" || repoPath.trim().length === 0) {
    throw new Error("createRepoJail expects a non-empty repo path");
  }
  const lexicalRoot = resolve(repoPath);
  const realRoot = realpathSync(lexicalRoot);
  if (!statSync(realRoot).isDirectory()) {
    throw new Error(`Repo path is not a directory: ${repoPath}`);
  }

  function resolveInside(rawPath) {
    if (typeof rawPath !== "string" || rawPath.includes("\0")) {
      throw new Error("Invalid path: expected a string");
    }
    const lexical = resolve(lexicalRoot, rawPath);
    if (!isInside(lexicalRoot, lexical)) {
      throw new Error(ESCAPE_MESSAGE);
    }
    let real;
    try {
      real = realpathSync(lexical);
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
        throw new Error(`Not found: ${rawPath}`);
      }
      throw err;
    }
    if (!isInside(realRoot, real)) {
      throw new Error(ESCAPE_MESSAGE);
    }
    const rel = relative(realRoot, real);
    if (rel.split(sep).includes(".git")) {
      throw new Error("Access to .git is denied");
    }
    return real;
  }

  function resolveDirectory(rawDirectory) {
    if (rawDirectory === undefined || rawDirectory === null || rawDirectory === "") {
      return realRoot;
    }
    const real = resolveInside(rawDirectory);
    if (!statSync(real).isDirectory()) {
      throw new Error(`Not a directory: ${rawDirectory}`);
    }
    return real;
  }

  // Symlinks are never followed during walks, so nothing can leave the root.
  function walkFiles(startDir, limit) {
    const files = [];
    const walk = (dir) => {
      if (files.length >= limit) {
        return;
      }
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const entry of entries) {
        if (files.length >= limit) {
          return;
        }
        const full = resolve(dir, entry.name);
        if (entry.isDirectory()) {
          if (!SKIPPED_DIRS.has(entry.name)) {
            walk(full);
          }
        } else if (entry.isFile()) {
          files.push({
            full,
            rel: relative(realRoot, full).split(sep).join("/"),
          });
        }
      }
    };
    walk(startDir);
    return files;
  }

  function readFileTool(args) {
    const startLine = positiveInteger(args.startLine, "startLine") ?? 1;
    const endLine = positiveInteger(args.endLine, "endLine");
    if (endLine !== undefined && endLine < startLine) {
      throw new Error("endLine must be greater than or equal to startLine");
    }
    const real = resolveInside(args.path);
    if (!statSync(real).isFile()) {
      throw new Error(`Not a regular file: ${args.path}`);
    }
    const buf = readFileSync(real);
    if (isBinary(buf)) {
      throw new Error(`Binary file cannot be read as text: ${args.path}`);
    }
    const text = buf.toString("utf8");
    if (text.length === 0) {
      return "(empty file)";
    }
    const lines = splitLines(text);
    if (startLine > lines.length) {
      return `(startLine ${startLine} exceeds file length of ${lines.length} lines)`;
    }
    const last = Math.min(endLine ?? lines.length, lines.length);

    const out = [];
    let used = 0;
    let shown = startLine - 1;
    let truncated = false;
    for (let n = startLine; n <= last; n += 1) {
      const formatted = `L${n}: ${lines[n - 1]}`;
      const cost = formatted.length + (out.length > 0 ? 1 : 0);
      if (used + cost > MAX_READ_CHARS) {
        truncated = true;
        if (out.length === 0) {
          out.push(formatted.slice(0, MAX_READ_CHARS));
          shown = n;
        }
        break;
      }
      out.push(formatted);
      used += cost;
      shown = n;
    }
    const body = out.join("\n");
    if (!truncated) {
      return body;
    }
    return `${body}\n... [truncated: showing lines ${startLine}-${shown} of ${lines.length}]`;
  }

  function searchCodeTool(args) {
    if (typeof args.pattern !== "string" || args.pattern.length === 0) {
      throw new Error("Invalid pattern: expected a non-empty string");
    }
    const start = resolveDirectory(args.directory);
    const matches = [];
    let capped = false;

    for (const file of walkFiles(start, MAX_WALKED_FILES)) {
      let buf;
      try {
        if (statSync(file.full).size > MAX_SEARCH_FILE_BYTES) {
          continue;
        }
        buf = readFileSync(file.full);
      } catch {
        continue;
      }
      if (isBinary(buf)) {
        continue;
      }
      const lines = splitLines(buf.toString("utf8"));
      for (let idx = 0; idx < lines.length; idx += 1) {
        if (!lines[idx].includes(args.pattern)) {
          continue;
        }
        if (matches.length >= MAX_SEARCH_RESULTS) {
          capped = true;
          break;
        }
        matches.push(`${file.rel}:${idx + 1}:${lines[idx].slice(0, MAX_SEARCH_LINE_CHARS)}`);
      }
      if (capped) {
        break;
      }
    }

    if (matches.length === 0) {
      return "No matches found.";
    }
    const body = matches.join("\n");
    return capped
      ? `${body}\n... [truncated: showing first ${MAX_SEARCH_RESULTS} matches]`
      : body;
  }

  function listFilesTool(args) {
    const start = resolveDirectory(args.directory);
    const walked = walkFiles(start, MAX_LIST_ENTRIES + 1);
    if (walked.length === 0) {
      return "(no files found)";
    }
    const capped = walked.length > MAX_LIST_ENTRIES;
    const rels = walked
      .slice(0, MAX_LIST_ENTRIES)
      .map((f) => f.rel)
      .sort();
    const body = rels.join("\n");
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
