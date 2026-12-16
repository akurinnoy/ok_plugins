import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildToolDefinitions, createToolExecutor } from "../lib/tools.mjs";

function createTestWorkspace() {
  const root = mkdtempSync(join(tmpdir(), "ok-pr-review-tools-"));
  const prDir = join(root, "pr");
  const prEvilDir = join(root, "pr-evil");
  const baseDir = join(root, "base");

  mkdirSync(join(prDir, "src", "nested"), { recursive: true });
  mkdirSync(join(prDir, ".git", "objects"), { recursive: true });
  mkdirSync(prEvilDir, { recursive: true });
  mkdirSync(join(baseDir, "src"), { recursive: true });

  const outsideFile = join(root, "outside.txt");
  writeFileSync(outsideFile, "OUTSIDE_SECRET_TOKEN=forbidden\n");
  writeFileSync(join(prEvilDir, "secret.txt"), "EVIL_PREFIX_SECRET=forbidden\n");

  writeFileSync(
    join(prDir, "src", "alpha.ts"),
    [
      "export function greet(name: string): string {",
      "  const formatted = fn(a + b) [0];",
      "  return `hello ${name}`;",
      "}",
      "// MARKER_REGEX_123",
    ].join("\n") + "\n"
  );

  writeFileSync(
    join(prDir, "src", "nested", "beta.ts"),
    "export const BETA_VALUE = 42;\n// MARKER_REGEX_456\n"
  );

  writeFileSync(
    join(prDir, "README.md"),
    "# Sample Repo\nMARKER_REGEX_999 in markdown\nfn(a + b) [0]\n"
  );

  writeFileSync(
    join(prDir, ".git", "config"),
    "[core]\nrepositoryformatversion = 0\nMARKER_REGEX_GIT_INTERNAL\n"
  );
  writeFileSync(
    join(prDir, ".git", "leaked.ts"),
    "export const GIT_HIDDEN = 'MARKER_REGEX_GIT_TS';\n"
  );

  writeFileSync(
    join(baseDir, "src", "alpha.ts"),
    "export function greet(): string {\n  return 'old base';\n}\n"
  );

  // Symlink escaping root -> ../outside.txt
  symlinkSync("../outside.txt", join(prDir, "escape-link.txt"));
  // Directory symlink escaping root -> ../pr-evil
  symlinkSync("../pr-evil", join(prDir, "evil-dir-link"));
  // Dangling symlink escaping root -> ../nonexistent-outside.txt
  symlinkSync("../nonexistent-outside.txt", join(prDir, "dangling-escape.txt"));
  // Chained dangling symlink -> dangling-escape.txt -> ../nonexistent-outside.txt
  symlinkSync("dangling-escape.txt", join(prDir, "chained-dangling-escape.txt"));
  // Symlink inside root targeting an escaping directory symlink + missing leaf
  symlinkSync("evil-dir-link/missing.txt", join(prDir, "probe-evil-missing.txt"));
  // Escaping parent symlink + symlink targeting sub-escape/missing-outside.txt
  symlinkSync("..", join(prDir, "sub-escape"));
  symlinkSync("sub-escape/missing-outside.txt", join(prDir, "probe-parent-missing.txt"));
  // Self-referential directory symlink inside root -> .
  symlinkSync(".", join(prDir, "loop-dir"));
  // Safe internal symlink -> src/alpha.ts
  symlinkSync("src/alpha.ts", join(prDir, "safe-link.ts"));

  return {
    root,
    prDir,
    prEvilDir,
    baseDir,
    outsideFile,
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("buildToolDefinitions produces clean JSON Schemas with additionalProperties: false and restricted root enum", () => {
  const rootNames = ["pr", "base", "main", "artifacts"];
  const defs = buildToolDefinitions(rootNames);

  assert.equal(defs.length, 3);
  assert.deepEqual(
    defs.map((d) => d.name),
    ["read_file", "search_code", "list_files"]
  );

  for (const def of defs) {
    assert.equal(typeof def.description, "string");
    assert.ok(def.description.length > 10);
    assert.equal(def.parameters.type, "object");
    assert.equal(def.parameters.additionalProperties, false);
    assert.deepEqual(def.parameters.properties.root.enum, rootNames);
  }

  const [readDef, searchDef, listDef] = defs;
  assert.deepEqual(Object.keys(readDef.parameters.properties), [
    "root",
    "path",
    "startLine",
    "endLine",
  ]);
  assert.deepEqual(readDef.parameters.required, ["root", "path"]);

  assert.deepEqual(Object.keys(searchDef.parameters.properties), [
    "root",
    "pattern",
    "pathGlob",
    "literal",
  ]);
  assert.deepEqual(searchDef.parameters.required, ["root", "pattern"]);

  assert.deepEqual(Object.keys(listDef.parameters.properties), [
    "root",
    "directory",
    "glob",
  ]);
  assert.deepEqual(listDef.parameters.required, ["root"]);

  // Mutating input array does not mutate schema enum
  rootNames.push("mutated");
  assert.equal(readDef.parameters.properties.root.enum.length, 4);
});

test("read_file returns numbered lines, honors startLine/endLine, and truncates maxReadLines (300) and maxBytes (32768)", async () => {
  const ws = createTestWorkspace();
  try {
    const manyLines = Array.from(
      { length: 350 },
      (_, idx) => `line-content-${idx + 1}`
    ).join("\n");
    writeFileSync(join(ws.prDir, "many-lines.txt"), `${manyLines}\n`);

    const hugeFile = Array.from(
      { length: 200 },
      (_, idx) => `row-${idx + 1}-${"X".repeat(250)}`
    ).join("\n");
    writeFileSync(join(ws.prDir, "huge-bytes.txt"), `${hugeFile}\n`);

    const executor = createToolExecutor({ pr: ws.prDir, base: ws.baseDir });
    assert.deepEqual(
      executor.definitions.map((d) => d.name),
      ["read_file", "search_code", "list_files"]
    );

    // Full small file with L<n>: numbering
    const fullOut = await executor.execute("read_file", {
      root: "pr",
      path: "src/alpha.ts",
    });
    assert.equal(
      fullOut,
      [
        "L1: export function greet(name: string): string {",
        "L2:   const formatted = fn(a + b) [0];",
        "L3:   return `hello ${name}`;",
        "L4: }",
        "L5: // MARKER_REGEX_123",
      ].join("\n")
    );

    // Sub-range with startLine / endLine
    const rangedOut = await executor.execute("read_file", {
      root: "pr",
      path: "src/alpha.ts",
      startLine: 2,
      endLine: 4,
    });
    assert.equal(
      rangedOut,
      [
        "L2:   const formatted = fn(a + b) [0];",
        "L3:   return `hello ${name}`;",
        "L4: }",
      ].join("\n")
    );

    // Safe symlink inside root is allowed
    const safeLinkOut = await executor.execute("read_file", {
      root: "pr",
      path: "safe-link.ts",
      startLine: 1,
      endLine: 1,
    });
    assert.equal(safeLinkOut, "L1: export function greet(name: string): string {");

    // Default maxReadLines (300) truncation
    const truncatedLinesOut = await executor.execute("read_file", {
      root: "pr",
      path: "many-lines.txt",
    });
    assert.match(truncatedLinesOut, /^L1: line-content-1\n/);
    assert.match(truncatedLinesOut, /\nL300: line-content-300\n/);
    assert.doesNotMatch(truncatedLinesOut, /L301: line-content-301/);
    assert.match(truncatedLinesOut, /truncat/i);

    // Default maxBytes (32768) truncation
    const truncatedBytesOut = await executor.execute("read_file", {
      root: "pr",
      path: "huge-bytes.txt",
    });
    assert.match(truncatedBytesOut, /^L1: row-1-/);
    assert.match(truncatedBytesOut, /truncat/i);
    assert.ok(Buffer.byteLength(truncatedBytesOut, "utf8") <= 32_768);

    // Custom maxReadLines & maxBytes options
    const customLinesExec = createToolExecutor(
      { pr: ws.prDir },
      { maxReadLines: 3 }
    );
    const customLines = await customLinesExec.execute("read_file", {
      root: "pr",
      path: "src/alpha.ts",
    });
    assert.match(customLines, /L3:/);
    assert.doesNotMatch(customLines, /L4:/);
    assert.match(customLines, /truncat/i);

    const customBytesExec = createToolExecutor(
      { pr: ws.prDir },
      { maxBytes: 120 }
    );
    const customBytes = await customBytesExec.execute("read_file", {
      root: "pr",
      path: "src/alpha.ts",
    });
    assert.match(customBytes, /^L1:/);
    assert.match(customBytes, /truncat/i);
    assert.ok(Buffer.byteLength(customBytes, "utf8") <= 120);
  } finally {
    ws.cleanup();
  }
});

test("jail enforcement rejects unknown roots, ../ traversal, prefix-collision roots, and escaping symlinks", async () => {
  const ws = createTestWorkspace();
  try {
    const executor = createToolExecutor({ pr: ws.prDir, base: ws.baseDir });

    // 1. Unknown root
    const unknownRoot = await executor.execute("read_file", {
      root: "etc",
      path: "hosts",
    });
    assert.match(unknownRoot, /^ERROR:.*unknown root: etc/);

    // 2. Parent traversal ../outside.txt
    const parentEscape = await executor.execute("read_file", {
      root: "pr",
      path: "../outside.txt",
    });
    assert.match(parentEscape, /^ERROR:.*path escapes root/);

    // 3. Sibling directory prefix collision ../pr-evil/secret.txt vs pr
    const prefixCollision = await executor.execute("read_file", {
      root: "pr",
      path: "../pr-evil/secret.txt",
    });
    assert.match(prefixCollision, /^ERROR:.*path escapes root/);

    const listPrefixCollision = await executor.execute("list_files", {
      root: "pr",
      directory: "../pr-evil",
    });
    assert.match(listPrefixCollision, /^ERROR:.*path escapes root/);

    // 4. Absolute path outside root
    const absEscape = await executor.execute("read_file", {
      root: "pr",
      path: ws.outsideFile,
    });
    assert.match(absEscape, /^ERROR:.*path escapes root/);

    // 5. Symlink pointing outside realpathSync(pr)
    const symlinkEscape = await executor.execute("read_file", {
      root: "pr",
      path: "escape-link.txt",
    });
    assert.match(symlinkEscape, /^ERROR:.*path escapes root/);

    // 6. Directory symlink pointing to ../pr-evil (existing and non-existing child)
    const dirSymlinkExisting = await executor.execute("read_file", {
      root: "pr",
      path: "evil-dir-link/secret.txt",
    });
    assert.match(dirSymlinkExisting, /^ERROR:.*path escapes root/);

    const dirSymlinkMissingChild = await executor.execute("read_file", {
      root: "pr",
      path: "evil-dir-link/does-not-exist.txt",
    });
    assert.match(dirSymlinkMissingChild, /^ERROR:.*path escapes root/);

    // 7. Dangling symlink (direct and chained) pointing outside root
    const danglingEscape = await executor.execute("read_file", {
      root: "pr",
      path: "dangling-escape.txt",
    });
    assert.match(danglingEscape, /^ERROR:.*path escapes root/);

    const chainedDanglingEscape = await executor.execute("read_file", {
      root: "pr",
      path: "chained-dangling-escape.txt",
    });
    assert.match(chainedDanglingEscape, /^ERROR:.*path escapes root/);

    // 8. Child segment appended to an escaping file symlink (must not leak ENOTDIR or host path)
    const fileSymlinkChild = await executor.execute("read_file", {
      root: "pr",
      path: "escape-link.txt/foo",
    });
    assert.match(fileSymlinkChild, /^ERROR:.*path escapes root/);
    assert.doesNotMatch(fileSymlinkChild, /ENOTDIR/);

    // 9. Symlink inside root targeting escaping dir symlink + missing leaf (no existence oracle)
    const probeEvilMissing = await executor.execute("read_file", {
      root: "pr",
      path: "probe-evil-missing.txt",
    });
    assert.match(probeEvilMissing, /^ERROR:.*path escapes root/);

    const probeParentMissing = await executor.execute("read_file", {
      root: "pr",
      path: "probe-parent-missing.txt",
    });
    assert.match(probeParentMissing, /^ERROR:.*path escapes root/);
  } finally {
    ws.cleanup();
  }
});

test("search_code finds regex and literal matches via rg and forceNodeSearch fallback, skips .git/, and honors pathGlob", async () => {
  const ws = createTestWorkspace();
  try {
    const rgExec = createToolExecutor({ pr: ws.prDir });
    const nodeExec = createToolExecutor(
      { pr: ws.prDir },
      { forceNodeSearch: true }
    );
    const enoentFallbackExec = createToolExecutor(
      { pr: ws.prDir },
      { rgBin: "nonexistent-rg-binary-ok-pr-review" }
    );

    for (const [label, exec] of [
      ["rg", rgExec],
      ["node", nodeExec],
      ["enoent-fallback", enoentFallbackExec],
    ]) {
      // Regex search across repo, skipping .git/
      const regexOut = await exec.execute("search_code", {
        root: "pr",
        pattern: "MARKER_REGEX_[0-9]+",
      });
      const regexLines = regexOut.split("\n").sort();
      assert.deepEqual(
        regexLines,
        [
          "README.md:2:MARKER_REGEX_999 in markdown",
          "src/alpha.ts:5:// MARKER_REGEX_123",
          "src/nested/beta.ts:2:// MARKER_REGEX_456",
        ],
        `regex search mismatch in mode=${label}`
      );
      assert.doesNotMatch(regexOut, / \.git|MARKER_REGEX_GIT/);

      // pathGlob filter (*.ts) still excludes .git/leaked.ts
      const globOut = await exec.execute("search_code", {
        root: "pr",
        pattern: "MARKER_REGEX_",
        pathGlob: "*.ts",
      });
      assert.deepEqual(globOut.split("\n").sort(), [
        "src/alpha.ts:5:// MARKER_REGEX_123",
        "src/nested/beta.ts:2:// MARKER_REGEX_456",
      ]);

      // literal: true treats regex metacharacters literally
      const literalOut = await exec.execute("search_code", {
        root: "pr",
        pattern: "fn(a + b) [0]",
        literal: true,
      });
      assert.deepEqual(literalOut.split("\n").sort(), [
        "README.md:3:fn(a + b) [0]",
        "src/alpha.ts:2:  const formatted = fn(a + b) [0];",
      ]);

      // Never leaks outside content via symlinks
      const secretOut = await exec.execute("search_code", {
        root: "pr",
        pattern: "FORBIDDEN|SECRET",
      });
      assert.doesNotMatch(secretOut, /forbidden/);
    }

    // Truncation caps: >100 matches in a SINGLE file and >24 KB byte cap (both rg and node modes)
    const capDir = join(ws.root, "search-caps");
    mkdirSync(capDir, { recursive: true });
    const manyMatchLines = Array.from(
      { length: 120 },
      (_, idx) => `SINGLE_FILE_MATCH_${idx + 1}`
    ).join("\n");
    writeFileSync(join(capDir, "many.txt"), `${manyMatchLines}\n`);

    const wideMatchLines = Array.from(
      { length: 60 },
      (_, idx) => `WIDE_BYTE_MATCH_${idx + 1}_${"W".repeat(500)}`
    ).join("\n");
    writeFileSync(join(capDir, "wide.txt"), `${wideMatchLines}\n`);

    for (const [capLabel, capExec] of [
      ["rg", createToolExecutor({ cap: capDir })],
      ["node", createToolExecutor({ cap: capDir }, { forceNodeSearch: true })],
    ]) {
      const countCapOut = await capExec.execute("search_code", {
        root: "cap",
        pattern: "SINGLE_FILE_MATCH_",
      });
      const countCapLines = countCapOut.split("\n");
      const matchEntries = countCapLines.filter(
        (line) => !line.startsWith("...")
      );
      assert.equal(
        matchEntries.length,
        100,
        `Expected 100 matches in mode=${capLabel}`
      );
      assert.match(
        countCapOut,
        /\.\.\. \[truncated: showing 100 matches\]/,
        `Expected 100-match truncation notice in mode=${capLabel}`
      );

      const byteCapOut = await capExec.execute("search_code", {
        root: "cap",
        pattern: "WIDE_BYTE_MATCH_",
      });
      assert.match(
        byteCapOut,
        /\.\.\. \[truncated:/,
        `Expected 24KB truncation notice in mode=${capLabel}`
      );
      assert.ok(
        Buffer.byteLength(byteCapOut, "utf8") <= 24_576,
        `Expected <= 24576 bytes in mode=${capLabel}, got ${Buffer.byteLength(byteCapOut, "utf8")}`
      );
    }
  } finally {
    ws.cleanup();
  }
});

test("list_files returns sorted relative paths excluding .git/ and escaping symlinks, honors directory/glob, and caps at 200 entries", async () => {
  const ws = createTestWorkspace();
  try {
    const executor = createToolExecutor({ pr: ws.prDir });

    const allFiles = await executor.execute("list_files", { root: "pr" });
    assert.deepEqual(allFiles.split("\n"), [
      "README.md",
      "safe-link.ts",
      "src/alpha.ts",
      "src/nested/beta.ts",
    ]);

    const subDirFiles = await executor.execute("list_files", {
      root: "pr",
      directory: "src",
    });
    assert.deepEqual(subDirFiles.split("\n"), [
      "src/alpha.ts",
      "src/nested/beta.ts",
    ]);

    const globFiles = await executor.execute("list_files", {
      root: "pr",
      glob: "*.md",
    });
    assert.equal(globFiles, "README.md");

    // Internal directory symlink sorting alphabetically before real target ("alias" -> "src")
    // must NOT hide canonical files under "src/"
    symlinkSync("src", join(ws.prDir, "alias"));
    const withAliasAll = await executor.execute("list_files", { root: "pr" });
    assert.ok(
      withAliasAll.split("\n").includes("src/alpha.ts"),
      `Expected src/alpha.ts in list_files output, got:\n${withAliasAll}`
    );
    const withAliasSrcGlob = await executor.execute("list_files", {
      root: "pr",
      glob: "src/**",
    });
    assert.deepEqual(withAliasSrcGlob.split("\n"), [
      "src/alpha.ts",
      "src/nested/beta.ts",
    ]);

    // 250 files -> capped at 200 entries
    const bulkDir = join(ws.root, "bulk");
    mkdirSync(join(bulkDir, ".git"), { recursive: true });
    writeFileSync(join(bulkDir, ".git", "HEAD"), "ref: refs/heads/main\n");
    for (let i = 1; i <= 250; i += 1) {
      const name = `file-${String(i).padStart(3, "0")}.txt`;
      writeFileSync(join(bulkDir, name), `${i}\n`);
    }

    const bulkExec = createToolExecutor({ bulk: bulkDir });
    const bulkOut = await bulkExec.execute("list_files", { root: "bulk" });
    const bulkLines = bulkOut.split("\n");
    const entryLines = bulkLines.filter((line) => !line.startsWith("..."));
    assert.equal(entryLines.length, 200);
    assert.equal(entryLines[0], "file-001.txt");
    assert.equal(entryLines[199], "file-200.txt");
    assert.doesNotMatch(bulkOut, /file-201\.txt/);
    assert.match(bulkOut, /200/);
  } finally {
    ws.cleanup();
  }
});

test("unknown tool names and invalid argument types return ERROR strings without throwing", async () => {
  const ws = createTestWorkspace();
  try {
    const executor = createToolExecutor({ pr: ws.prDir });

    const cases = [
      ["write_file", { root: "pr", path: "README.md" }],
      ["read_file", null],
      ["read_file", "not-an-object"],
      ["read_file", ["array"]],
      ["read_file", { root: 123, path: "README.md" }],
      ["read_file", { root: "pr" }],
      ["read_file", { root: "pr", path: "" }],
      ["read_file", { root: "pr", path: "README.md", startLine: "1" }],
      ["read_file", { root: "pr", path: "README.md", startLine: 0 }],
      ["read_file", { root: "pr", path: "README.md", startLine: 5, endLine: 2 }],
      ["read_file", { root: "pr", path: "src" }],
      ["read_file", { root: "pr", path: "does-not-exist.txt" }],
      ["search_code", { root: "pr", pattern: "" }],
      ["search_code", { root: "pr", pattern: 42 }],
      ["search_code", { root: "pr", pattern: "abc", literal: "true" }],
      ["search_code", { root: "pr", pattern: "abc", pathGlob: 99 }],
      ["search_code", { root: "pr", pattern: "abc", pathGlob: "../*.txt" }],
      ["search_code", { root: "pr", pattern: "[unclosed-regex" }],
      ["list_files", { root: "pr", directory: 123 }],
      ["list_files", { root: "pr", glob: false }],
      ["list_files", { root: "pr", glob: "../*.ts" }],
      ["list_files", { root: "pr", directory: "README.md" }],
      ["list_files", { root: "pr", directory: "missing-dir" }],
    ];

    for (const [toolName, args] of cases) {
      const result = await executor.execute(toolName, args);
      assert.equal(typeof result, "string");
      assert.match(
        result,
        /^ERROR:/,
        `Expected ERROR string for ${toolName}(${JSON.stringify(args)}), got: ${result}`
      );
    }
  } finally {
    ws.cleanup();
  }
});

test("read_file blocks .git paths/symlinks, and rootFilters + rootExcludeGlobs scope roots across all 3 tools", async () => {
  const ws = createTestWorkspace();
  try {
    symlinkSync(".git/config", join(ws.prDir, "git-config-link"));
    const baseExec = createToolExecutor({ pr: ws.prDir });

    for (const gitPath of [".git/config", ".git/leaked.ts", "git-config-link"]) {
      const res = await baseExec.execute("read_file", {
        root: "pr",
        path: gitPath,
      });
      assert.match(
        res,
        /^ERROR:.*(?:\.git|escapes root)/i,
        `Expected .git access denial for ${gitPath}, got: ${res}`
      );
    }

    // Create simulated repoDir with PR 42 artifacts + noisy _git-cache, 42-check, and other PR 99
    const repoDir = join(ws.root, "repo-artifacts");
    mkdirSync(join(repoDir, "42-raw", "sub"), { recursive: true });
    mkdirSync(join(repoDir, "42-check", "pr"), { recursive: true });
    mkdirSync(join(repoDir, "_git-cache", "objects"), { recursive: true });
    mkdirSync(join(repoDir, "99-raw"), { recursive: true });

    writeFileSync(join(repoDir, "profile.md"), "# Profile\nNEEDLE_TOKEN in profile\n");
    writeFileSync(join(repoDir, "42-summary.md"), "# Summary\nNEEDLE_TOKEN in 42 summary\n");
    writeFileSync(join(repoDir, "42-raw", "metadata.json"), '{"title":"NEEDLE_TOKEN in 42 raw"}\n');
    writeFileSync(join(repoDir, "42-raw", "sub", "notes.txt"), "NEEDLE_TOKEN in 42 raw sub\n");
    writeFileSync(join(repoDir, "99-summary.md"), "# Other PR\nNEEDLE_TOKEN in 99 summary\n");
    writeFileSync(join(repoDir, "99-raw", "metadata.json"), '{"title":"NEEDLE_TOKEN in 99 raw"}\n');
    writeFileSync(join(repoDir, "420-summary.md"), "# Prefix collision PR\nNEEDLE_TOKEN in 420\n");

    // Populate >150 noisy matches inside 42-check and _git-cache so un-excluded rg would hit max-count or drown results
    const noisyContent = Array.from({ length: 150 }, (_, i) => `NEEDLE_TOKEN_NOISE_${i}`).join("\n") + "\n";
    writeFileSync(join(repoDir, "42-check", "pr", "big.js"), noisyContent);
    writeFileSync(join(repoDir, "_git-cache", "packed-refs"), noisyContent);

    // Symlink inside allowed 42-raw pointing to disallowed 99-summary.md
    symlinkSync("../99-summary.md", join(repoDir, "42-raw", "sneaky-99.md"));

    const artifactsFilter = (relPosixPath, isDir) => {
      if (relPosixPath === "profile.md") return !isDir;
      if (relPosixPath === "42-raw") return isDir;
      if (relPosixPath.startsWith("42-raw/")) return true;
      if (!isDir && !relPosixPath.includes("/") && /^42-.*\.md$/.test(relPosixPath)) {
        return true;
      }
      return false;
    };

    for (const [modeLabel, forceNodeSearch] of [
      ["rg", false],
      ["node", true],
    ]) {
      const scopedExec = createToolExecutor(
        { artifacts: repoDir },
        {
          forceNodeSearch,
          rootFilters: { artifacts: artifactsFilter },
          rootExcludeGlobs: { artifacts: ["_git-cache/**", "*-check/**"] },
        }
      );

      // Allowed reads
      assert.match(
        await scopedExec.execute("read_file", { root: "artifacts", path: "profile.md" }),
        /L2: NEEDLE_TOKEN in profile/
      );
      assert.match(
        await scopedExec.execute("read_file", { root: "artifacts", path: "42-summary.md" }),
        /L2: NEEDLE_TOKEN in 42 summary/
      );
      assert.match(
        await scopedExec.execute("read_file", { root: "artifacts", path: "42-raw/metadata.json" }),
        /NEEDLE_TOKEN in 42 raw/
      );

      // Disallowed reads (other PRs, checkouts, git-cache, prefix-collision 420, sneaky internal symlink)
      for (const blockedPath of [
        "99-summary.md",
        "99-raw/metadata.json",
        "420-summary.md",
        "42-check/pr/big.js",
        "_git-cache/packed-refs",
        "42-raw/sneaky-99.md",
      ]) {
        const denied = await scopedExec.execute("read_file", {
          root: "artifacts",
          path: blockedPath,
        });
        assert.match(
          denied,
          /^ERROR:/,
          `Expected ERROR in mode=${modeLabel} for blocked path ${blockedPath}, got: ${denied}`
        );
      }

      // list_files on artifacts root lists ONLY allowed files
      const listed = await scopedExec.execute("list_files", { root: "artifacts" });
      assert.deepEqual(
        listed.split("\n"),
        [
          "42-raw/metadata.json",
          "42-raw/sub/notes.txt",
          "42-summary.md",
          "profile.md",
        ],
        `Unexpected list_files output in mode=${modeLabel}`
      );

      // list_files targeting disallowed directory returns ERROR
      for (const blockedDir of ["42-check", "_git-cache", "99-raw"]) {
        const dirRes = await scopedExec.execute("list_files", {
          root: "artifacts",
          directory: blockedDir,
        });
        assert.match(dirRes, /^ERROR:/);
      }

      // search_code finds ONLY allowed files without drowning in 42-check or _git-cache
      const searchOut = await scopedExec.execute("search_code", {
        root: "artifacts",
        pattern: "NEEDLE_TOKEN",
      });
      const searchLines = searchOut.split("\n").sort();
      assert.deepEqual(
        searchLines,
        [
          '42-raw/metadata.json:1:{"title":"NEEDLE_TOKEN in 42 raw"}',
          "42-raw/sub/notes.txt:1:NEEDLE_TOKEN in 42 raw sub",
          "42-summary.md:2:NEEDLE_TOKEN in 42 summary",
          "profile.md:2:NEEDLE_TOKEN in profile",
        ],
        `Unexpected search_code output in mode=${modeLabel}`
      );
    }
  } finally {
    ws.cleanup();
  }
});
