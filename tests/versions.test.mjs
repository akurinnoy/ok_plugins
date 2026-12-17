import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MANIFESTS = [
  "package.json",
  ".claude-plugin/plugin.json",
  ".codex-plugin/plugin.json",
];

test("every plugin manifest declares the same version", () => {
  const pluginsDir = join(REPO_ROOT, "plugins");
  const plugins = readdirSync(pluginsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => existsSync(join(pluginsDir, name, "package.json")));
  assert.ok(plugins.length >= 3, `expected at least 3 plugins, found: ${plugins.join(", ")}`);

  for (const plugin of plugins) {
    const versions = MANIFESTS.map((rel) => {
      const file = join(pluginsDir, plugin, rel);
      assert.ok(existsSync(file), `${plugin}: missing ${rel}`);
      const version = JSON.parse(readFileSync(file, "utf8")).version;
      assert.match(String(version), /^\d+\.\d+\.\d+$/, `${plugin}/${rel}: invalid version ${version}`);
      return [rel, version];
    });
    const unique = new Set(versions.map(([, version]) => version));
    assert.equal(
      unique.size,
      1,
      `${plugin}: version mismatch (${versions.map(([rel, v]) => `${rel}=${v}`).join(", ")})`
    );
  }
});
