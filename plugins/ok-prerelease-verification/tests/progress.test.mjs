import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createProgressLogger } from "../lib/progress.mjs";

function sink() {
  const chunks = [];
  return {
    write: (chunk) => chunks.push(String(chunk)),
    text: () => chunks.join(""),
  };
}

function withDir(fn) {
  return () => {
    const dir = mkdtempSync(join(tmpdir(), "ok-progress-"));
    try {
      return fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test("createProgressLogger without a file writes every message to the stream", withDir(() => {
  const s = sink();
  const log = createProgressLogger(s, undefined, "ok-test");
  log("first");
  log("second");
  assert.equal(s.text(), "first\nsecond\n");
}));

test("createProgressLogger truncates the file at construction and appends ISO-timestamped lines", withDir((dir) => {
  const file = join(dir, "nested", "progress.log");
  const s = sink();
  const log = createProgressLogger(s, file, "ok-test");
  log("alpha");
  log("beta");
  const lines = readFileSync(file, "utf8").trimEnd().split("\n");
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z alpha$/);
  assert.match(lines[1], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z beta$/);
  assert.equal(s.text(), "alpha\nbeta\n");
}));

test("createProgressLogger truncates a pre-existing progress file", withDir((dir) => {
  const file = join(dir, "progress.log");
  writeFileSync(file, "old content that must vanish\n");
  const log = createProgressLogger(sink(), file, "ok-test");
  log("fresh");
  const lines = readFileSync(file, "utf8").trimEnd().split("\n");
  assert.equal(lines.length, 1);
  assert.match(lines[0], / fresh$/);
}));

test("createProgressLogger degrades with exactly one WARN when the path is unwritable", withDir((dir) => {
  const blocker = join(dir, "blocker");
  writeFileSync(blocker, "");
  const s = sink();
  const log = createProgressLogger(s, join(blocker, "progress.log"), "ok-test");
  assert.doesNotThrow(() => log("one"));
  log("two");
  assert.equal((s.text().match(/WARN: progress file disabled/g) ?? []).length, 1);
  assert.match(s.text(), /\[ok-test\] WARN: progress file disabled/);
  assert.match(s.text(), /one\n/);
  assert.match(s.text(), /two\n/);
}));

test("createProgressLogger ignores an empty or whitespace filePath", withDir(() => {
  const s = sink();
  const log = createProgressLogger(s, "   ", "ok-test");
  log("msg");
  assert.equal(s.text(), "msg\n");
}));

test("createProgressLogger collapses multi-line messages into one line per event", withDir((dir) => {
  const file = join(dir, "progress.log");
  const s = sink();
  const log = createProgressLogger(s, file, "ok-test");
  log("first line\nsecond line\n  third line  ");
  const lines = readFileSync(file, "utf8").trimEnd().split("\n");
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z first line second line third line$/);
  assert.equal(s.text(), "first line second line third line\n");
}));

test("createProgressLogger creates the progress file with owner-only permissions", withDir((dir) => {
  const file = join(dir, "progress.log");
  writeFileSync(file, "old\n", { mode: 0o644 });
  chmodSync(file, 0o644);
  assert.equal(statSync(file).mode & 0o777, 0o644);
  createProgressLogger(sink(), file, "ok-test");
  assert.equal(statSync(file).mode & 0o777, 0o600);
}));
