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
import { normalizeBaseUrl, queryModel } from "../lib/enmaas.mjs";
import { createRepoJail } from "../lib/tools.mjs";

function makeRepo() {
  const root = mkdtempSync(join(tmpdir(), "ok-issue-cycle-jail-"));
  mkdirSync(join(root, "src", "nested"), { recursive: true });
  writeFileSync(join(root, "README.md"), "# Title\nhello needle world\n");
  writeFileSync(join(root, "src", "nested", "deep.js"), "export const x = 1;\n");
  return root;
}

function withRepo(fn) {
  return async () => {
    const root = makeRepo();
    const outside = mkdtempSync(join(tmpdir(), "ok-issue-cycle-outside-"));
    try {
      await fn(root, outside);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  };
}

test(
  "read_file returns file contents, including nested files",
  withRepo(async (root) => {
    const jail = createRepoJail(root);
    assert.match(await jail.execute("read_file", { path: "README.md" }), /hello needle world/);
    assert.match(
      await jail.execute("read_file", { path: "src/nested/deep.js" }),
      /export const x = 1;/
    );
  })
);

test(
  "tool definitions expose exactly three read-only tools with input_schema",
  withRepo((root) => {
    const jail = createRepoJail(root);
    assert.deepEqual(
      jail.tools.map((t) => t.name),
      ["read_file", "search_code", "list_files"]
    );
    for (const tool of jail.tools) {
      assert.equal(typeof tool.description, "string");
      assert.equal(tool.input_schema.type, "object");
    }
  })
);

test(
  "read_file rejects ../, absolute paths and symlinks escaping the root",
  withRepo(async (root, outside) => {
    writeFileSync(join(outside, "secret.txt"), "top secret");
    symlinkSync(join(outside, "secret.txt"), join(root, "link.txt"));
    symlinkSync(outside, join(root, "linkdir"));
    const jail = createRepoJail(root);

    for (const path of [
      "../secret.txt",
      "src/../../secret.txt",
      join(outside, "secret.txt"),
      "link.txt",
      "linkdir/secret.txt",
    ]) {
      await assert.rejects(
        async () => jail.execute("read_file", { path }),
        /Path escapes repo root/,
        path
      );
    }
  })
);

test(
  "list_files and search_code reject escaping directories",
  withRepo(async (root, outside) => {
    symlinkSync(outside, join(root, "linkdir"));
    const jail = createRepoJail(root);
    await assert.rejects(async () => jail.execute("list_files", { directory: ".." }), /Path escapes repo root/);
    await assert.rejects(async () => jail.execute("list_files", { directory: "linkdir" }), /Path escapes repo root/);
    await assert.rejects(async () => jail.execute("search_code", { pattern: "x", directory: ".." }), /Path escapes repo root/);
  })
);

test(
  "read_file rejects binary files and caps output at 200_000 chars",
  withRepo(async (root) => {
    writeFileSync(join(root, "bin.dat"), Buffer.from([1, 2, 0, 3]));
    writeFileSync(join(root, "big.txt"), "a".repeat(300_000));
    const jail = createRepoJail(root);
    await assert.rejects(async () => jail.execute("read_file", { path: "bin.dat" }), /binary/i);
    const out = await jail.execute("read_file", { path: "big.txt" });
    assert.ok(out.length < 200_500, `length ${out.length}`);
    assert.match(out, /truncated/i);
    await assert.rejects(async () => jail.execute("read_file", { path: "missing.txt" }), /not found|ENOENT/i);
  })
);

test(
  "search_code finds literal matches and reports zero hits",
  withRepo(async (root) => {
    const jail = createRepoJail(root);
    const hit = await jail.execute("search_code", { pattern: "needle" });
    assert.match(hit, /README\.md:2:/);
    assert.match(hit, /hello needle world/);

    const literal = await jail.execute("search_code", { pattern: "(.*" });
    assert.match(literal, /No matches/);

    const miss = await jail.execute("search_code", { pattern: "zzz-not-there" });
    assert.match(miss, /No matches/);
  })
);

test(
  "search_code caps results at 50 and skips binary files and .git",
  withRepo(async (root) => {
    writeFileSync(join(root, "many.txt"), "needle\n".repeat(120));
    writeFileSync(join(root, "bin.dat"), Buffer.from("needle\0needle"));
    mkdirSync(join(root, ".git"));
    writeFileSync(join(root, ".git", "config"), "needle\n");
    const jail = createRepoJail(root);
    const out = await jail.execute("search_code", { pattern: "needle" });
    const lines = out.split("\n").filter((l) => /^[^\s.].*:\d+:/.test(l));
    assert.equal(lines.length, 50);
    assert.match(out, /truncated/i);
    assert.doesNotMatch(out, /bin\.dat/);
    assert.doesNotMatch(out, /\.git\//);
  })
);

test(
  "list_files returns sorted relative paths and caps at 1000 entries",
  withRepo(async (root) => {
    const jail = createRepoJail(root);
    const out = await jail.execute("list_files", {});
    assert.deepEqual(out.split("\n"), ["README.md", "src/nested/deep.js"]);
    assert.equal(await jail.execute("list_files", { directory: "src" }), "src/nested/deep.js");

    mkdirSync(join(root, "bulk"));
    for (let i = 0; i < 1100; i += 1) {
      writeFileSync(join(root, "bulk", `f${String(i).padStart(4, "0")}.txt`), "x");
    }
    const capped = await jail.execute("list_files", { directory: "bulk" });
    const entries = capped.split("\n").filter((l) => l.startsWith("bulk/"));
    assert.equal(entries.length, 1000);
    assert.match(capped, /truncated/i);
  })
);

test(
  "executing an unknown tool throws",
  withRepo(async (root) => {
    const jail = createRepoJail(root);
    await assert.rejects(async () => jail.execute("write_file", { path: "x", content: "y" }), /Unknown tool/);
  })
);

test("normalizeBaseUrl strips trailing slashes and /v1", () => {
  assert.equal(normalizeBaseUrl("https://x.example/v1/"), "https://x.example");
  assert.equal(normalizeBaseUrl("https://x.example///"), "https://x.example");
  assert.match(normalizeBaseUrl(undefined), /^https:\/\//);
});

const CHAT_SPEC = { name: "Chat", modelId: "model-chat-1", provider: "x", protocol: "openai-chat" };

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function withFetch(stub, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = stub;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

test("queryModel runs the tool loop over openai-chat via injected executeTool", async () => {
  const requests = [];
  const stub = async (url, init) => {
    requests.push({ url, body: JSON.parse(init.body) });
    if (requests.length === 1) {
      return jsonResponse({
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  id: "call_1",
                  type: "function",
                  function: { name: "read_file", arguments: '{"path":"README.md"}' },
                },
              ],
            },
          },
        ],
      });
    }
    return jsonResponse({ choices: [{ message: { content: "final answer" } }] });
  };

  const executed = [];
  const result = await withFetch(stub, () =>
    queryModel(CHAT_SPEC, "review this", {
      apiKey: "k",
      baseUrl: "https://gw.example/v1",
      tools: [
        {
          name: "read_file",
          description: "read",
          input_schema: { type: "object", properties: { path: { type: "string" } } },
        },
      ],
      executeTool: async (name, args) => {
        executed.push([name, args]);
        return "file body";
      },
    })
  );

  assert.deepEqual(result, { text: "final answer" });
  assert.equal(requests.length, 2);
  assert.equal(requests[0].url, "https://gw.example/v1/chat/completions");
  assert.equal(requests[0].body.tools[0].function.name, "read_file");
  assert.deepEqual(requests[0].body.tools[0].function.parameters.properties.path, { type: "string" });
  assert.deepEqual(executed, [["read_file", { path: "README.md" }]]);
  const toolMsg = requests[1].body.messages.find((m) => m.role === "tool");
  assert.equal(toolMsg.content, "file body");
});

test("queryModel feeds tool errors back to the model instead of throwing", async () => {
  let n = 0;
  const bodies = [];
  const stub = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    n += 1;
    if (n === 1) {
      return jsonResponse({
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                { id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"../x"}' } },
              ],
            },
          },
        ],
      });
    }
    return jsonResponse({ choices: [{ message: { content: "done" } }] });
  };
  const result = await withFetch(stub, () =>
    queryModel(CHAT_SPEC, "p", {
      apiKey: "k",
      tools: [{ name: "read_file", description: "d", input_schema: { type: "object" } }],
      executeTool: () => {
        throw new Error("Path escapes repo root");
      },
    })
  );
  assert.equal(result.text, "done");
  const toolMsg = bodies[1].messages.find((m) => m.role === "tool");
  assert.match(toolMsg.content, /Path escapes repo root/);
});

test("queryModel stops after maxToolTurns and asks for a final answer without tools", async () => {
  const bodies = [];
  const stub = async (_url, init) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    if (body.tools) {
      return jsonResponse({
        choices: [
          {
            message: {
              content: null,
              tool_calls: [{ id: `c${bodies.length}`, type: "function", function: { name: "t", arguments: "{}" } }],
            },
          },
        ],
      });
    }
    return jsonResponse({ choices: [{ message: { content: "wrapped up" } }] });
  };
  const result = await withFetch(stub, () =>
    queryModel(CHAT_SPEC, "p", {
      apiKey: "k",
      maxToolTurns: 2,
      tools: [{ name: "t", description: "d", input_schema: { type: "object" } }],
      executeTool: () => "ok",
    })
  );
  assert.equal(result.text, "wrapped up");
  assert.equal(bodies.length, 3);
  assert.equal(bodies[2].tools, undefined);
});

test("queryModel without tools makes a single anthropic-messages call", async () => {
  const requests = [];
  const stub = async (url, init) => {
    requests.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return jsonResponse({ content: [{ type: "text", text: "hi there" }] });
  };
  const spec = { name: "A", modelId: "claude-x", provider: "anthropic", protocol: "anthropic-messages" };
  const result = await withFetch(stub, () => queryModel(spec, "hello", { apiKey: "secret" }));
  assert.equal(result.text, "hi there");
  assert.equal(requests.length, 1);
  assert.match(requests[0].url, /\/v1\/messages$/);
  assert.equal(requests[0].headers["x-api-key"], "secret");
});

test("queryModel sends reasoning effort on openai-responses", async () => {
  const requests = [];
  const stub = async (url, init) => {
    requests.push({ url, body: JSON.parse(init.body) });
    return jsonResponse({
      output: [{ type: "message", content: [{ type: "output_text", text: "resp ok" }] }],
    });
  };
  const spec = { name: "R", modelId: "gpt-x", provider: "openai", protocol: "openai-responses", effort: "high" };
  const result = await withFetch(stub, () => queryModel(spec, "hello", { apiKey: "k" }));
  assert.equal(result.text, "resp ok");
  assert.match(requests[0].url, /\/v1\/responses$/);
  assert.deepEqual(requests[0].body.reasoning, { effort: "high" });
});

test("queryModel rejects with the modelId when fetch fails", async () => {
  const stub = async () => {
    throw new TypeError("fetch failed");
  };
  await withFetch(stub, async () => {
    await assert.rejects(
      () => queryModel(CHAT_SPEC, "p", { apiKey: "k" }),
      (err) => {
        assert.match(err.message, /model-chat-1/);
        assert.match(err.message, /fetch failed/);
        return true;
      }
    );
  });
});

test("queryModel rejects on non-2xx responses with status and gateway message", async () => {
  const stub = async () => jsonResponse({ error: { message: "bad key" } }, 401);
  await withFetch(stub, async () => {
    await assert.rejects(
      () => queryModel(CHAT_SPEC, "p", { apiKey: "k" }),
      /model-chat-1.*HTTP 401: bad key/
    );
  });
});

test("queryModel rejects with a timeout message when the request exceeds timeoutMs", async () => {
  const stub = (_url, init) =>
    new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason));
    });
  await withFetch(stub, async () => {
    await assert.rejects(
      () => queryModel(CHAT_SPEC, "p", { apiKey: "k", timeoutMs: 30 }),
      /model-chat-1.*timed out after 30ms/
    );
  });
});

test("queryModel rejects when ENMAAS_API_KEY is missing", async () => {
  await assert.rejects(() => queryModel(CHAT_SPEC, "p", {}), /ENMAAS_API_KEY/);
});
