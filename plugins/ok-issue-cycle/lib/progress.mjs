import { appendFileSync, chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

// Progress logger shared by all ok-* plugins (byte-identical copies, pinned
// by tests/parity.test.mjs). Callers pre-format messages; this module fans
// them out to the stream and, when a path is set, to a timestamped progress
// file. A file problem degrades to one WARN and never breaks the run.
export function createProgressLogger(stream, filePath, prefix) {
  const tag = typeof prefix === "string" && prefix.trim().length > 0 ? prefix.trim() : "ok-plugin";

  const writeLine = (text) => {
    try {
      stream.write(text);
    } catch {
      // Diagnostics must never break the run.
    }
  };

  let target = null;
  if (typeof filePath === "string" && filePath.trim().length > 0) {
    try {
      const absPath = resolve(filePath.trim());
      mkdirSync(dirname(absPath), { recursive: true });
      writeFileSync(absPath, "", { encoding: "utf8", mode: 0o600 });
      chmodSync(absPath, 0o600);
      target = absPath;
    } catch (err) {
      target = null;
      writeLine(`[${tag}] WARN: progress file disabled (${err?.message ?? err})\n`);
    }
  }

  return (msg) => {
    const text = String(msg).replace(/\s+/g, " ").trim();
    writeLine(`${text}\n`);
    if (target === null) {
      return;
    }
    try {
      appendFileSync(target, `${new Date().toISOString()} ${text}\n`, "utf8");
    } catch (err) {
      target = null;
      writeLine(`[${tag}] WARN: progress file disabled (${err?.message ?? err})\n`);
    }
  };
}
