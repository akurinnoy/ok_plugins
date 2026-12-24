// Cross-plugin parity tests.
//
// The three ok-* plugins are deliberately self-contained (marketplace installs
// a single plugin directory; no shared runtime lib), which means their shared
// code is COPIED, not imported. These tests pin the copies against each other:
// every function listed in PARITY_GROUPS must stay byte-identical across the
// listed plugins (modulo the per-plugin tokens normalized below), and every
// model spec that appears in more than one MODEL_CATALOG must be identical.
//
// When a parity check fails, you either:
//   1. Sync the change across all plugins in the group (the normal case), or
//   2. Record an INTENTIONAL_DIVERGENCE entry below with the reason.
//
// Known deliberate divergences (recorded, not drift):
//   - `parseJsonBody` in ok-council predates the tool-loop rework: council's
//     client never parses tool_use blocks, so it keeps the simple text
//     extraction. Only the functions identical today are pinned.
//   - `buildRequest` (ok-council) vs `buildProtocolRequest` (pr-review,
//     issue-cycle): council's client predates the tool-loop rework; only the
//     functions that are identical today are pinned.
//   - ok-council's MODEL_CATALOG intentionally lacks models its presets do
//     not use; only models present in BOTH catalogs are compared.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { BUILTIN_PRESETS as COUNCIL_PRESETS } from "../plugins/ok-council/lib/config.mjs";
import { MODEL_CATALOG as PR_REVIEW_CATALOG } from "../plugins/ok-pr-review/lib/config.mjs";
import { MODEL_CATALOG as ISSUE_CYCLE_CATALOG } from "../plugins/ok-issue-cycle/lib/config.mjs";
import { MODEL_CATALOG as PRERELEASE_CATALOG } from "../plugins/ok-prerelease-verification/lib/config.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function councilModelCatalog() {
  const map = {};
  for (const preset of Object.values(COUNCIL_PRESETS)) {
    for (const model of preset.models) {
      map[model.name] = model;
    }
  }
  return map;
}

function readLibFile(plugin, file) {
  return readFileSync(join(REPO_ROOT, "plugins", plugin, "lib", file), "utf8");
}

function extractFunction(source, name) {
  const lines = source.split("\n");
  const decl = new RegExp(`^(?:export )?(?:async )?function ${name}\\(`);
  const start = lines.findIndex((line) => decl.test(line));
  assert.notEqual(start, -1, `function ${name} not found`);
  let end = -1;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i] === "}") {
      end = i;
      break;
    }
  }
  assert.notEqual(end, -1, `closing brace of ${name} not found`);
  return lines.slice(start, end + 1).join("\n");
}

const PER_PLUGIN_TOKENS = {
  "ok-council": ["OK_COUNCIL_HOME", "ok-council"],
  "ok-pr-review": ["OK_PR_REVIEW_HOME", "ok-pr-review"],
  "ok-issue-cycle": ["OK_ISSUE_CYCLE_HOME", "ok-issue-cycle"],
  "ok-prerelease-verification": [
    "OK_PRERELEASE_VERIFICATION_HOME",
    "ok-prerelease-verification",
  ],
};

function normalizePerPlugin(text, plugin) {
  const [envName, dirName] = PER_PLUGIN_TOKENS[plugin];
  return text
    .replaceAll(envName, "OK_PLUGIN_HOME")
    .replaceAll(dirName, ".ok-plugin");
}

const PARITY_GROUPS = [
  {
    name: "config.mjs core (council, pr-review, issue-cycle, prerelease-verification)",
    file: "config.mjs",
    plugins: ["ok-council", "ok-pr-review", "ok-issue-cycle", "ok-prerelease-verification"],
    functions: [
      "deepFreeze",
      "cloneModelSpec",
      "stripJsoncComments",
      "ensureConfigFile",
      "resetConfigFile",
    ],
  },
  {
    name: "config.mjs data root (council, pr-review, issue-cycle, prerelease-verification)",
    file: "config.mjs",
    plugins: ["ok-council", "ok-pr-review", "ok-issue-cycle", "ok-prerelease-verification"],
    functions: ["resolveDataRoot", "resolveHomeDir", "expandHome"],
    normalize: normalizePerPlugin,
  },
  {
    name: "enmaas.mjs shared core (pr-review, issue-cycle, prerelease-verification)",
    file: "enmaas.mjs",
    plugins: ["ok-pr-review", "ok-issue-cycle", "ok-prerelease-verification"],
    functions: [
      "normalizeBaseUrl",
      "stripLeadingSpace",
      "extractErrorMessage",
      "formatHttpError",
      "formatCaughtError",
      "isToolsRejection400",
      "isUnknownParamText",
      "computeChat400Retry",
      "formatAnthropicTools",
      "formatResponsesTools",
      "formatChatTools",
      "buildTextToolInstructions",
      "parseTextToolCalls",
      "parseToolArguments",
      "finalizeAnthropicToolUse",
      "extractResponsesOutputText",
      "extractResponsesCalls",
      "parseJsonBody",
      "createSseAccumulator",
      "consumeResponse",
      "buildProtocolRequest",
    ],
  },
  {
    name: "enmaas.mjs shared basics (council, pr-review, issue-cycle)",
    file: "enmaas.mjs",
    plugins: ["ok-council", "ok-pr-review", "ok-issue-cycle"],
    functions: [
      "normalizeBaseUrl",
      "stripLeadingSpace",
      "extractErrorMessage",
      "formatHttpError",
      "formatCaughtError",
      "isUnknownParamText",
      "computeChat400Retry",
      "extractResponsesOutputText",
    ],
  },
  {
    name: "progress.mjs shared logger (council, pr-review, issue-cycle, prerelease-verification)",
    file: "progress.mjs",
    plugins: ["ok-council", "ok-pr-review", "ok-issue-cycle", "ok-prerelease-verification"],
    functions: ["createProgressLogger"],
    wholeFile: true,
  },
  {
    name: "tools.mjs jail (issue-cycle, prerelease-verification)",
    file: "tools.mjs",
    plugins: ["ok-issue-cycle", "ok-prerelease-verification"],
    wholeFile: true,
  },
  {
    name: "stages.mjs shared helpers (issue-cycle, prerelease-verification)",
    file: "stages.mjs",
    plugins: ["ok-issue-cycle", "ok-prerelease-verification"],
    functions: [
      "defaultExecFn",
      "errorMessage",
      "elapsedSeconds",
      "resolveStreams",
      "fail",
      "openJail",
      "resolveQueryFn",
      "stripOuterFence",
      "textOf",
      "queryValidated",
      "assertOutDirExists",
      "writeOutFile",
    ],
  },
];

for (const group of PARITY_GROUPS) {
  test(`parity: ${group.name}`, () => {
    const sources = new Map(
      group.plugins.map((plugin) => [plugin, readLibFile(plugin, group.file)])
    );
    const norm = (text, owner) =>
      group.normalize ? group.normalize(text, owner) : text;
    const reference = group.plugins[0];
    const mismatches = [];
    if (group.wholeFile) {
      // Whole-file pin: every byte of the module (imports, header comments,
      // helpers) must match, not just the extracted function bodies.
      const expected = norm(sources.get(reference), reference);
      for (const plugin of group.plugins.slice(1)) {
        if (norm(sources.get(plugin), plugin) !== expected) {
          mismatches.push(
            `${plugin}/lib/${group.file} diverged from ${reference}/lib/${group.file}`
          );
        }
      }
    } else {
      for (const fnName of group.functions) {
        const expected = extractFunction(sources.get(reference), fnName);
        for (const plugin of group.plugins.slice(1)) {
          const actual = extractFunction(sources.get(plugin), fnName);
          if (norm(actual, plugin) !== norm(expected, reference)) {
            mismatches.push(
              `${fnName} in ${plugin}/lib/${group.file} diverged from ${reference}/lib/${group.file}`
            );
          }
        }
      }
    }
    assert.deepEqual(
      mismatches,
      [],
      "Shared-code drift detected. Sync each function across the group, or record an INTENTIONAL_DIVERGENCE in tests/parity.test.mjs:\n" +
        mismatches.join("\n")
    );
  });
}

const CATALOGS = {
  "ok-council": councilModelCatalog(),
  "ok-pr-review": PR_REVIEW_CATALOG,
  "ok-issue-cycle": ISSUE_CYCLE_CATALOG,
  "ok-prerelease-verification": PRERELEASE_CATALOG,
};

test("parity: shared MODEL_CATALOG entries are identical across plugins", () => {
  const names = Object.keys(CATALOGS);
  const shared = new Set();
  for (let i = 0; i < names.length; i += 1) {
    for (let j = i + 1; j < names.length; j += 1) {
      for (const model of Object.keys(CATALOGS[names[i]])) {
        if (model in CATALOGS[names[j]]) {
          shared.add(model);
        }
      }
    }
  }
  assert.ok(shared.size > 0, "expected at least one shared model across catalogs");
  const mismatches = [];
  for (const model of shared) {
    const [reference, ...others] = names.filter((n) => model in CATALOGS[n]);
    for (const plugin of others) {
      const expected = CATALOGS[reference][model];
      const actual = CATALOGS[plugin][model];
      const keys = new Set([...Object.keys(expected), ...Object.keys(actual)]);
      for (const key of keys) {
        if (actual[key] !== expected[key]) {
          mismatches.push(
            `MODEL_CATALOG["${model}"].${key}: ${plugin}=${JSON.stringify(actual[key])} vs ${reference}=${JSON.stringify(expected[key])}`
          );
        }
      }
    }
  }
  assert.deepEqual(
    mismatches,
    [],
    "Shared model specs drifted. Align the spec (name, modelId, provider, protocol, effort) or record an INTENTIONAL_DIVERGENCE:\n" +
      mismatches.join("\n")
  );
});
