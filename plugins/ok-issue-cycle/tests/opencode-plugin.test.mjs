import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import plugin, { loadSkills, parseSkillMarkdown } from "../index.js";

test("parseSkillMarkdown handles single-pass escapes, block scalars, continuations, BOM/CRLF, and plain markdown", () => {
  const escaped = parseSkillMarkdown(
    [
      "---",
      "name: ok-issue-cycle",
      'description: "Path \\\\n stays literal, quote \\"ok\\", tab \\t, newline \\n works"',
      "---",
      "",
      "# Body",
    ].join("\n")
  );
  assert.equal(escaped.frontmatter.name, "ok-issue-cycle");
  assert.equal(
    escaped.frontmatter.description,
    'Path \\n stays literal, quote "ok", tab \t, newline \n works'
  );
  assert.equal(escaped.content, "# Body");

  const folded = parseSkillMarkdown(
    "\uFEFF---\r\nname: 'ok-single''quote'\r\ndescription: >\r\n  First\r\n  second\r\nliteral: |\r\n  line 1\r\n  line 2\r\n---\r\nContent"
  );
  assert.equal(folded.frontmatter.name, "ok-single'quote");
  assert.equal(folded.frontmatter.description, "First second");
  assert.equal(folded.frontmatter.literal, "line 1\nline 2");
  assert.equal(folded.content, "Content");

  const continuation = parseSkillMarkdown(
    [
      "---",
      "# comment line",
      "name: ok-cont",
      "description: First part",
      "  second part",
      "allowed-tools:",
      "  - Read",
      "---",
      "Body text",
    ].join("\n")
  );
  assert.equal(continuation.frontmatter.name, "ok-cont");
  assert.equal(continuation.frontmatter.description, "First part second part");
  assert.equal(continuation.content, "Body text");

  const plain = parseSkillMarkdown("# No Frontmatter\nText");
  assert.deepEqual(plain.frontmatter, {});
  assert.equal(plain.content, "# No Frontmatter\nText");
});

test("loadSkills skips unreadable SKILL.md entries and plugin.setup handles malformed or throwing ctx", async () => {
  assert.equal(plugin.id, "ok-issue-cycle");
  assert.equal(typeof plugin.setup, "function");

  await assert.doesNotReject(() => plugin.setup());
  await assert.doesNotReject(() => plugin.setup(null));
  await assert.doesNotReject(() => plugin.setup({}));
  await assert.doesNotReject(() => plugin.setup({ skill: {} }));
  await assert.doesNotReject(() => plugin.setup({ skill: { transform: 42 } }));

  const tmpSkills = mkdtempSync(join(tmpdir(), "ok-issue-cycle-skills-"));
  const origError = console.error;
  const errors = [];
  console.error = (...args) => errors.push(args.join(" "));
  try {
    assert.deepEqual(loadSkills(join(tmpSkills, "missing-dir")), []);

    // Directory named SKILL.md triggers EISDIR on readFileSync
    mkdirSync(join(tmpSkills, "ok-broken", "SKILL.md"), { recursive: true });
    mkdirSync(join(tmpSkills, "ok-empty"), { recursive: true });
    mkdirSync(join(tmpSkills, "ok-valid"), { recursive: true });
    writeFileSync(
      join(tmpSkills, "ok-valid", "SKILL.md"),
      '---\nname: ok-valid\ndescription: "Valid skill"\n---\n# Valid\n'
    );

    const loaded = loadSkills(tmpSkills);
    assert.deepEqual(loaded.map((s) => s.id), ["ok-valid"]);
    assert.equal(loaded[0].name, "ok-valid");
    assert.equal(loaded[0].description, "Valid skill");
    assert.equal(loaded[0].content, "# Valid\n");
    assert.equal(errors.length, 1);
    assert.match(errors[0], /ok-broken/);

    await assert.doesNotReject(() =>
      plugin.setup({
        skill: {
          async transform() {
            throw new Error("transform failed");
          },
        },
      })
    );
  } finally {
    console.error = origError;
    rmSync(tmpSkills, { recursive: true, force: true });
  }
});
