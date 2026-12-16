import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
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
    assert.ok(out.length <= 200_000, `length ${out.length}`);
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

test(
  "a .git regular file (linked worktree) is skipped: no search incompleteness and not listed",
  withRepo(async (root) => {
    writeFileSync(join(root, ".git"), "gitdir: /elsewhere/.git/worktrees/x\n");
    const jail = createRepoJail(root);
    const found = await jail.execute("search_code", { pattern: "needle" });
    assert.match(found, /README\.md:2:/);
    assert.doesNotMatch(found, /search incomplete/);
    const none = await jail.execute("search_code", { pattern: "gitdir" });
    assert.equal(none, "No matches found.");
    const listed = await jail.execute("list_files", {});
    assert.doesNotMatch(listed, /(^|\n)\.git(\n|$)/);
    assert.match(listed, /README\.md/);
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

function sseResponse(events) {
  const body = events
    .map(({ event, data }) => `${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`)
    .join("");
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

const READ_FILE_TOOL = {
  name: "read_file",
  description: "read",
  input_schema: { type: "object", properties: { path: { type: "string" } } },
};

test("queryModel runs the tool loop over anthropic-messages (streamed tool_use)", async () => {
  const requests = [];
  const stub = async (url, init) => {
    const body = JSON.parse(init.body);
    requests.push({ url, body });
    if (requests.length === 1) {
      return sseResponse([
        { event: "message_start", data: { type: "message_start", message: { id: "m1" } } },
        { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
        { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Looking." } } },
        { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
        { event: "content_block_start", data: { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "read_file", input: {} } } },
        { event: "content_block_delta", data: { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"path":' } } },
        { event: "content_block_delta", data: { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '"README.md"}' } } },
        { event: "content_block_stop", data: { type: "content_block_stop", index: 1 } },
        { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "tool_use" } } },
        { event: "message_stop", data: { type: "message_stop" } },
      ]);
    }
    return sseResponse([
      { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "anthropic " } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "final" } } },
      { event: "message_stop", data: { type: "message_stop" } },
    ]);
  };
  const spec = { name: "A", modelId: "claude-x", provider: "anthropic", protocol: "anthropic-messages" };
  const executed = [];
  const result = await withFetch(stub, () =>
    queryModel(spec, "review", {
      apiKey: "k",
      tools: [READ_FILE_TOOL],
      executeTool: async (name, args) => {
        executed.push([name, args]);
        return "file body";
      },
    })
  );

  assert.deepEqual(result, { text: "anthropic final" });
  assert.equal(requests.length, 2);
  assert.match(requests[0].url, /\/v1\/messages$/);
  assert.deepEqual(requests[0].body.tools[0].input_schema, READ_FILE_TOOL.input_schema);
  assert.deepEqual(executed, [["read_file", { path: "README.md" }]]);

  const [, assistantMsg, resultMsg] = requests[1].body.messages;
  assert.equal(assistantMsg.role, "assistant");
  assert.deepEqual(
    assistantMsg.content.find((b) => b.type === "tool_use"),
    { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "README.md" } }
  );
  assert.equal(resultMsg.role, "user");
  assert.deepEqual(resultMsg.content, [
    { type: "tool_result", tool_use_id: "toolu_1", content: "file body" },
  ]);
});

test("queryModel runs the tool loop over openai-responses (streamed function_call)", async () => {
  const requests = [];
  const stub = async (url, init) => {
    requests.push({ url, body: JSON.parse(init.body) });
    if (requests.length === 1) {
      const item = { type: "function_call", id: "fc_1", call_id: "call_abc", name: "read_file", arguments: "" };
      return sseResponse([
        { event: "response.output_item.added", data: { type: "response.output_item.added", output_index: 0, item } },
        { event: "response.function_call_arguments.delta", data: { type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_1", delta: '{"path":"README.md"}' } },
        { event: "response.function_call_arguments.done", data: { type: "response.function_call_arguments.done", output_index: 0, item_id: "fc_1", arguments: '{"path":"README.md"}' } },
        { event: "response.output_item.done", data: { type: "response.output_item.done", output_index: 0, item: { ...item, arguments: '{"path":"README.md"}' } } },
        { event: "response.completed", data: { type: "response.completed", response: { output: [{ ...item, arguments: '{"path":"README.md"}' }] } } },
      ]);
    }
    return sseResponse([
      { event: "response.output_text.delta", data: { type: "response.output_text.delta", delta: "responses " } },
      { event: "response.output_text.delta", data: { type: "response.output_text.delta", delta: "final" } },
      { event: "response.completed", data: { type: "response.completed", response: { output: [] } } },
    ]);
  };
  const spec = { name: "R", modelId: "gpt-x", provider: "openai", protocol: "openai-responses", effort: "high" };
  const executed = [];
  const result = await withFetch(stub, () =>
    queryModel(spec, "review", {
      apiKey: "k",
      tools: [READ_FILE_TOOL],
      executeTool: async (name, args) => {
        executed.push([name, args]);
        return "file body";
      },
    })
  );

  assert.deepEqual(result, { text: "responses final" });
  assert.equal(requests.length, 2);
  assert.match(requests[0].url, /\/v1\/responses$/);
  assert.equal(requests[0].body.tools[0].type, "function");
  assert.equal(requests[0].body.tools[0].name, "read_file");
  assert.deepEqual(requests[0].body.reasoning, { effort: "high" });
  assert.deepEqual(executed, [["read_file", { path: "README.md" }]]);

  const input = requests[1].body.input;
  assert.ok(input.some((i) => i.type === "function_call" && i.call_id === "call_abc"));
  assert.deepEqual(input.find((i) => i.type === "function_call_output"), {
    type: "function_call_output",
    call_id: "call_abc",
    output: "file body",
  });
});

test(
  "read_file output including the truncation notice never exceeds 200_000 chars",
  withRepo(async (root) => {
    const jail = createRepoJail(root);

    writeFileSync(join(root, "oneline.txt"), "a".repeat(250_000));
    const single = await jail.execute("read_file", { path: "oneline.txt" });
    assert.ok(single.length <= 200_000, `single-line length ${single.length}`);
    assert.match(single, /truncated/i);

    writeFileSync(join(root, "multi.txt"), `${"b".repeat(99)}\n`.repeat(10_000));
    const multi = await jail.execute("read_file", { path: "multi.txt" });
    assert.ok(multi.length <= 200_000, `multiline length ${multi.length}`);
    assert.match(multi, /truncated.*showing lines 1-\d+/i);

    writeFileSync(join(root, "fits.txt"), "c".repeat(199_000));
    const fits = await jail.execute("read_file", { path: "fits.txt" });
    assert.doesNotMatch(fits, /truncated/i);
    assert.equal(fits, `L1: ${"c".repeat(199_000)}`);
  })
);

test(
  "read_file supports startLine/endLine, CRLF and trailing-newline semantics",
  withRepo(async (root) => {
    writeFileSync(join(root, "lines.txt"), "one\r\ntwo\nthree\n");
    writeFileSync(join(root, "empty.txt"), "");
    const jail = createRepoJail(root);
    assert.equal(await jail.execute("read_file", { path: "lines.txt" }), "L1: one\nL2: two\nL3: three");
    assert.equal(await jail.execute("read_file", { path: "lines.txt", startLine: 2, endLine: 2 }), "L2: two");
    assert.match(await jail.execute("read_file", { path: "lines.txt", startLine: 9 }), /exceeds file length of 3 lines/);
    assert.equal(await jail.execute("read_file", { path: "empty.txt" }), "(empty file)");
  })
);

test(
  "read_file reads a bounded number of bytes from a huge one-line file",
  withRepo(async (root) => {
    const chunks = [];
    writeFileSync(join(root, "huge.txt"), "a".repeat(50_000_000));
    const jail = createRepoJail(root, { hooks: { onChunk: (n) => chunks.push(n) } });
    const out = await jail.execute("read_file", { path: "huge.txt" });
    assert.ok(out.length <= 200_000);
    const total = chunks.reduce((a, b) => a + b, 0);
    assert.ok(chunks.length > 0, "reader must report chunked reads");
    assert.ok(total <= 1_000_000, `read ${total} bytes`);
  })
);

test(
  "read_file rejects NUL bytes anywhere in the scanned bytes, not just the first chunk",
  withRepo(async (root) => {
    const jail = createRepoJail(root);
    const head = `${"x".repeat(99)}\n`.repeat(1000);
    writeFileSync(join(root, "late-nul.txt"), Buffer.concat([Buffer.from(head), Buffer.from([0]), Buffer.from("tail\n")]));
    await assert.rejects(async () => jail.execute("read_file", { path: "late-nul.txt" }), /binary/i);

    const text = `${"y".repeat(99)}\n`.repeat(3000);
    writeFileSync(join(root, "boundary-nul.txt"), Buffer.concat([Buffer.from(text), Buffer.from("last\0\n")]));
    await assert.rejects(
      async () => jail.execute("read_file", { path: "boundary-nul.txt", startLine: 3001 }),
      /binary/i
    );
  })
);

test(
  "read_file fails closed when the file is swapped for an outside symlink after it was opened",
  withRepo(async (root, outside) => {
    writeFileSync(join(root, "a.txt"), "inside content");
    writeFileSync(join(outside, "secret.txt"), "OUTSIDE SECRET");
    let swapped = false;
    const jail = createRepoJail(root, {
      hooks: {
        afterOpen: (full) => {
          if (swapped || !full.endsWith("a.txt")) return;
          swapped = true;
          rmSync(full);
          symlinkSync(join(outside, "secret.txt"), full);
        },
      },
    });
    await assert.rejects(async () => jail.execute("read_file", { path: "a.txt" }), /Path escapes repo root/);
    assert.ok(swapped, "hook must have run");
  })
);

test(
  "read_file fails closed when an ancestor directory is swapped for an outside symlink",
  withRepo(async (root, outside) => {
    mkdirSync(join(outside, "nested"));
    writeFileSync(join(outside, "nested", "deep.js"), "OUTSIDE SECRET");
    let swapped = false;
    const jail = createRepoJail(root, {
      hooks: {
        afterOpen: () => {
          if (swapped) return;
          swapped = true;
          renameSync(join(root, "src"), join(root, "src-old"));
          symlinkSync(outside, join(root, "src"));
        },
      },
    });
    await assert.rejects(async () => jail.execute("read_file", { path: "src/nested/deep.js" }), /Path escapes repo root/);
    assert.ok(swapped);
  })
);

test(
  "read_file fails closed when the opened file is replaced by a different in-repo file",
  withRepo(async (root) => {
    writeFileSync(join(root, "a.txt"), "original");
    writeFileSync(join(root, "b.txt"), "replacement");
    let swapped = false;
    const jail = createRepoJail(root, {
      hooks: {
        afterOpen: () => {
          if (swapped) return;
          swapped = true;
          renameSync(join(root, "b.txt"), join(root, "a.txt"));
        },
      },
    });
    await assert.rejects(async () => jail.execute("read_file", { path: "a.txt" }), /changed during access/i);
  })
);

test(
  "search_code skips a file swapped for an outside symlink and reports the search as incomplete",
  withRepo(async (root, outside) => {
    writeFileSync(join(root, "a.txt"), "needle inside\n");
    writeFileSync(join(outside, "secret.txt"), "needle OUTSIDE SECRET\n");
    let swapped = false;
    const jail = createRepoJail(root, {
      hooks: {
        afterOpen: (full) => {
          if (swapped || !full.endsWith("a.txt")) return;
          swapped = true;
          rmSync(full);
          symlinkSync(join(outside, "secret.txt"), full);
        },
      },
    });
    const out = await jail.execute("search_code", { pattern: "needle", directory: "." });
    assert.ok(swapped);
    assert.doesNotMatch(out, /OUTSIDE SECRET/);
    assert.match(out, /search incomplete/i);
  })
);

test(
  "search_code has no candidate budget: finds a match after 20_000+ earlier files",
  withRepo(async (root) => {
    mkdirSync(join(root, "bulk"));
    for (let i = 0; i < 20_100; i += 1) {
      writeFileSync(join(root, "bulk", `f${String(i).padStart(5, "0")}.txt`), "x\n");
    }
    mkdirSync(join(root, "zzz"));
    writeFileSync(join(root, "zzz", "match.txt"), "the needle\n");
    const jail = createRepoJail(root);
    const out = await jail.execute("search_code", { pattern: "needle" });
    assert.match(out, /zzz\/match\.txt:1:the needle/);
  })
);

test(
  "search_code scans files larger than 1 MB",
  withRepo(async (root) => {
    writeFileSync(join(root, "large.txt"), `${"filler line\n".repeat(200_000)}the needle\n`);
    const jail = createRepoJail(root);
    const out = await jail.execute("search_code", { pattern: "needle" });
    assert.match(out, /large\.txt:200001:the needle/);
    assert.doesNotMatch(out, /incomplete/i);
  })
);

test(
  "search_code stops traversing once the result limit is reached",
  withRepo(async (root) => {
    for (let i = 0; i < 200; i += 1) {
      writeFileSync(join(root, `m${String(i).padStart(3, "0")}.txt`), "needle\n");
    }
    let opened = 0;
    const jail = createRepoJail(root, { hooks: { afterOpen: () => { opened += 1; } } });
    const out = await jail.execute("search_code", { pattern: "needle" });
    assert.equal(out.split("\n").filter((l) => /^[^\s.[].*:\d+:/.test(l)).length, 50);
    assert.match(out, /truncated/i);
    assert.ok(opened > 0 && opened <= 52, `opened ${opened} files`);
  })
);

test(
  "search_code reports an incomplete scan when a line is too long to scan fully",
  withRepo(async (root) => {
    writeFileSync(join(root, "minified.js"), `${"a".repeat(1_200_000)}needle`);
    const jail = createRepoJail(root);
    const out = await jail.execute("search_code", { pattern: "needle" });
    assert.match(out, /search incomplete/i);
    assert.doesNotMatch(out, /^No matches found\.$/);
  })
);
