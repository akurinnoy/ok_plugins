import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_BASE_URL } from "../lib/config.mjs";
import { createToolExecutor } from "../lib/tools.mjs";
import { normalizeBaseUrl, queryModel } from "../lib/enmaas.mjs";

async function withHttpServer(handler, fn) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const rawBody = Buffer.concat(chunks).toString("utf8");
    let parsedBody = null;
    try {
      parsedBody = rawBody ? JSON.parse(rawBody) : null;
    } catch {
      parsedBody = null;
    }
    const recorded = {
      method: req.method,
      url: req.url,
      headers: req.headers,
      rawBody,
      body: parsedBody,
    };
    requests.push(recorded);
    await handler(recorded, res, requests.length - 1);
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    return await fn({ baseUrl, requests });
  } finally {
    await new Promise((resolve) => server.close(() => resolve()));
  }
}

function createFixtureTools() {
  const dir = mkdtempSync(join(tmpdir(), "ok-pr-review-enmaas-"));
  const prDir = join(dir, "pr");
  const baseDir = join(dir, "base");
  mkdirSync(prDir, { recursive: true });
  mkdirSync(baseDir, { recursive: true });
  writeFileSync(join(prDir, "a.js"), "const foo = null;\nfoo.bar();\n");
  writeFileSync(join(baseDir, "a.js"), "const foo = { bar() {} };\nfoo.bar();\n");

  const toolExecutor = createToolExecutor(
    { pr: prDir, base: baseDir },
    { forceNodeSearch: true }
  );

  return {
    toolExecutor,
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function writeSseChunks(res, chunks, headers = {}) {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
    ...headers,
  });
  for (const chunk of chunks) {
    res.write(chunk);
  }
  res.end();
}

function writeJson(res, payload, status = 200) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

test("normalizeBaseUrl strips trailing slashes and /v1 suffix and falls back to DEFAULT_BASE_URL", () => {
  assert.equal(normalizeBaseUrl(), DEFAULT_BASE_URL);
  assert.equal(normalizeBaseUrl(""), DEFAULT_BASE_URL);
  assert.equal(normalizeBaseUrl("   "), DEFAULT_BASE_URL);
  assert.equal(
    normalizeBaseUrl("https://api.enmaas.devshift.net/v1/"),
    "https://api.enmaas.devshift.net"
  );
  assert.equal(
    normalizeBaseUrl("https://api.enmaas.devshift.net/V1///"),
    "https://api.enmaas.devshift.net"
  );
  assert.equal(
    normalizeBaseUrl("http://127.0.0.1:9999/custom/v1/"),
    "http://127.0.0.1:9999/custom"
  );
});

test("single-turn SSE and JSON responses across anthropic-messages, openai-responses, and openai-chat", async () => {
  await withHttpServer(
    async (req, res) => {
      if (req.url === "/v1/messages") {
        if (req.body.messages?.[0]?.content === "JSON mode") {
          return writeJson(res, {
            id: "msg_json",
            content: [
              { type: "thinking", thinking: "pondering", signature: "sig-0" },
              { type: "text", text: "Anthropic " },
              { type: "text", text: "JSON ok" },
            ],
            usage: { input_tokens: 10, output_tokens: 5 },
          });
        }

        const sseText = [
          `event: message_start\n`,
          `data: {"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":22,"output_tokens":0}}}\n\n`,
          `event: content_block_delta\n`,
          `data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"deep thought"}}\n\n`,
          `event: content_block_delta\n`,
          `data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Привіт — "}}\n\n`,
          `event: content_block_delta\n`,
          `data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"світ!"}}\n\n`,
          `event: message_delta\n`,
          `data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":12}}\n\n`,
          `event: message_stop\n`,
          `data: {"type":"message_stop"}\n\n`,
        ].join("");

        const rawBytes = Buffer.from(sseText, "utf8");
        const slices = [];
        for (let i = 0; i < rawBytes.length; i += 19) {
          slices.push(rawBytes.subarray(i, Math.min(i + 19, rawBytes.length)));
        }
        return writeSseChunks(res, slices);
      }

      if (req.url === "/v1/responses") {
        if (req.body.input === "JSON mode") {
          return writeJson(res, {
            id: "resp_json",
            output: [
              {
                type: "message",
                content: [{ type: "output_text", text: "Responses JSON ok" }],
              },
            ],
          });
        }
        if (req.body.input === "Completed only") {
          return writeSseChunks(res, [
            `event: response.completed\ndata: {"type":"response.completed","response":{"output":[{"type":"reasoning","id":"r_0"},{"type":"message","content":[{"type":"output_text","text":"Completed fallback ok"}]}]}}\n\n`,
          ]);
        }
        return writeSseChunks(res, [
          `event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Alpha + "}\n\n`,
          `event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Beta"}\n\n`,
          `event: response.completed\ndata: {"type":"response.completed","response":{"output":[{"type":"message","content":[{"type":"output_text","text":"Alpha + Beta"}]}]}}\n\n`,
        ]);
      }

      if (req.url === "/v1/chat/completions") {
        const lastMsg = req.body.messages?.at(-1)?.content;
        if (lastMsg === "JSON mode") {
          return writeJson(res, {
            choices: [{ message: { role: "assistant", content: "Chat JSON ok" } }],
          });
        }
        const rocket = Buffer.from(
          `data: {"choices":[{"delta":{"content":"рішення 🚀"}}]}\r\n\r\n`,
          "utf8"
        );
        const splitIdx = rocket.length - 7;
        return writeSseChunks(res, [
          Buffer.from(`: keepalive\r\n\r\n`, "utf8"),
          rocket.subarray(0, splitIdx),
          rocket.subarray(splitIdx),
          Buffer.from(`data: [DONE]`, "utf8"),
        ]);
      }

      res.writeHead(404);
      res.end("not found");
    },
    async ({ baseUrl, requests }) => {
      // 1) Anthropic SSE + /v1/ normalization
      const anthSpec = {
        name: "claude-sonnet-5.5",
        modelId: "claude-sonnet-5-5",
        provider: "anthropic",
        protocol: "anthropic-messages",
        effort: "high",
      };
      const anthSse = await queryModel(anthSpec, "Hello", {
        apiKey: "anth-key",
        baseUrl: `${baseUrl}/v1/`,
        systemPrompt: "Be concise.",
      });
      assert.equal(anthSse.ok, true);
      assert.equal(anthSse.model, "claude-sonnet-5.5");
      assert.equal(anthSse.modelId, "claude-sonnet-5-5");
      assert.equal(anthSse.content, "Привіт — світ!");
      assert.equal(anthSse.toolCallsCount, 0);
      assert.equal(anthSse.error, null);
      assert.equal(typeof anthSse.latencyMs, "number");

      assert.equal(requests[0].url, "/v1/messages");
      assert.equal(requests[0].headers["x-api-key"], "anth-key");
      assert.equal(requests[0].headers["anthropic-version"], "2023-06-01");
      assert.equal(requests[0].headers["authorization"], undefined);
      assert.deepEqual(requests[0].body, {
        model: "claude-sonnet-5-5",
        max_tokens: 16384,
        stream: true,
        thinking: { type: "adaptive" },
        system: "Be concise.",
        messages: [{ role: "user", content: "Hello" }],
      });

      const anthJson = await queryModel(anthSpec, "JSON mode", {
        apiKey: "anth-key",
        baseUrl,
      });
      assert.equal(anthJson.ok, true);
      assert.equal(anthJson.content, "Anthropic JSON ok");
      assert.equal(anthJson.toolCallsCount, 0);

      // 2) OpenAI Responses SSE, completed-only SSE, and JSON
      const oaSpec = {
        name: "gpt-6.2-astra",
        modelId: "gpt-6.2-astra",
        provider: "openai",
        protocol: "openai-responses",
        effort: "high",
      };
      const oaSse = await queryModel(oaSpec, "Stream test", {
        apiKey: "oa-key",
        baseUrl,
        systemPrompt: "Verify carefully.",
      });
      assert.equal(oaSse.ok, true);
      assert.equal(oaSse.content, "Alpha + Beta");
      assert.equal(requests[2].headers["authorization"], "Bearer oa-key");
      assert.deepEqual(requests[2].body, {
        model: "gpt-6.2-astra",
        stream: true,
        reasoning: { effort: "high" },
        instructions: "Verify carefully.",
        input: "Stream test",
      });

      const oaCompleted = await queryModel(oaSpec, "Completed only", {
        apiKey: "oa-key",
        baseUrl,
      });
      assert.equal(oaCompleted.ok, true);
      assert.equal(oaCompleted.content, "Completed fallback ok");

      const oaJson = await queryModel(oaSpec, "JSON mode", {
        apiKey: "oa-key",
        baseUrl,
      });
      assert.equal(oaJson.ok, true);
      assert.equal(oaJson.content, "Responses JSON ok");

      // 3) OpenAI Chat SSE + JSON (never developer role)
      const chatSpec = {
        name: "glm-5.3",
        modelId: "rits/zai-org/glm-5-3",
        provider: "zai",
        protocol: "openai-chat",
      };
      const chatSse = await queryModel(chatSpec, "Chat stream", {
        apiKey: "chat-key",
        baseUrl: `${baseUrl}/v1`,
        systemPrompt: "Staff reviewer.",
      });
      assert.equal(chatSse.ok, true);
      assert.equal(chatSse.content, "рішення 🚀");
      assert.equal(
        requests[5].body.messages.some((m) => m.role === "developer"),
        false
      );
      assert.deepEqual(requests[5].body.messages, [
        { role: "system", content: "Staff reviewer." },
        { role: "user", content: "Chat stream" },
      ]);

      const chatJson = await queryModel(chatSpec, "JSON mode", {
        apiKey: "chat-key",
        baseUrl,
      });
      assert.equal(chatJson.ok, true);
      assert.equal(chatJson.content, "Chat JSON ok");
    }
  );
});

test("Review Focus #2 (anthropic-messages): multi-turn SSE and JSON echo thinking + signature + redacted_thinking + tool_use before tool_result", async () => {
  const fixture = createFixtureTools();
  try {
    // 1) SSE multi-turn with streamed thinking_delta, signature_delta, redacted_thinking, and input_json_delta
    await withHttpServer(
      async (_req, res, turnIdx) => {
        if (turnIdx === 0) {
          return writeSseChunks(res, [
            `event: message_start\ndata: {"type":"message_start","message":{"id":"m1","usage":{"input_tokens":30,"output_tokens":0}}}\n\n`,
            `event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n`,
            `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"check "}}\n\n`,
            `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"foo"}}\n\n`,
            `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig-"}}\n\n`,
            `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"123"}}\n\n`,
            `event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n`,
            `event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"redacted_thinking","data":"enc-data"}}\n\n`,
            `event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n`,
            `event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"tu_1","name":"read_file","input":{}}}\n\n`,
            `event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"root\\":\\"pr\\","}}\n\n`,
            `event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"\\"path\\":\\"a.js\\"}"}}\n\n`,
            `event: content_block_stop\ndata: {"type":"content_block_stop","index":2}\n\n`,
            `event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":25}}\n\n`,
            `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
          ]);
        }
        return writeSseChunks(res, [
          `event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n`,
          `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Found bug"}}\n\n`,
          `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
        ]);
      },
      async ({ baseUrl, requests }) => {
        const spec = {
          name: "claude-opus-5.5",
          modelId: "claude-opus-5-5",
          provider: "anthropic",
          protocol: "anthropic-messages",
          effort: "medium",
        };
        const res = await queryModel(spec, "Inspect a.js", {
          apiKey: "anth-k",
          baseUrl,
          toolExecutor: fixture.toolExecutor,
        });

        assert.equal(res.ok, true);
        assert.equal(res.content, "Found bug");
        assert.equal(res.toolCallsCount, 1);
        assert.equal(res.error, null);
        assert.equal(requests.length, 2);

        // Verify Turn 1 tools schema uses input_schema
        assert.equal(requests[0].body.tools.length, 3);
        assert.equal(requests[0].body.tools[0].name, "read_file");
        assert.ok(requests[0].body.tools[0].input_schema);
        assert.equal(requests[0].body.tools[0].parameters, undefined);

        // Verify Turn 2 echoes exact thinking + signature + redacted_thinking + tool_use and sends tool_result
        assert.deepEqual(requests[1].body.messages, [
          { role: "user", content: "Inspect a.js" },
          {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "check foo", signature: "sig-123" },
              { type: "redacted_thinking", data: "enc-data" },
              {
                type: "tool_use",
                id: "tu_1",
                name: "read_file",
                input: { root: "pr", path: "a.js" },
              },
            ],
          },
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "tu_1",
                content: "L1: const foo = null;\nL2: foo.bar();",
              },
            ],
          },
        ]);
      }
    );

    // 2) JSON multi-turn mode
    await withHttpServer(
      async (_req, res, turnIdx) => {
        if (turnIdx === 0) {
          return writeJson(res, {
            id: "msg_j1",
            content: [
              { type: "thinking", thinking: "check foo", signature: "sig-123" },
              {
                type: "tool_use",
                id: "tu_1",
                name: "read_file",
                input: { root: "pr", path: "a.js" },
              },
            ],
          });
        }
        return writeJson(res, {
          id: "msg_j2",
          content: [{ type: "text", text: "Found bug" }],
        });
      },
      async ({ baseUrl, requests }) => {
        const spec = {
          name: "claude-opus-5.5",
          modelId: "claude-opus-5-5",
          provider: "anthropic",
          protocol: "anthropic-messages",
        };
        const res = await queryModel(spec, "Inspect JSON", {
          apiKey: "anth-k",
          baseUrl,
          toolExecutor: fixture.toolExecutor,
        });

        assert.equal(res.ok, true);
        assert.equal(res.content, "Found bug");
        assert.equal(res.toolCallsCount, 1);
        assert.deepEqual(requests[1].body.messages[1], {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "check foo", signature: "sig-123" },
            {
              type: "tool_use",
              id: "tu_1",
              name: "read_file",
              input: { root: "pr", path: "a.js" },
            },
          ],
        });
        assert.deepEqual(requests[1].body.messages[2], {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu_1",
              content: "L1: const foo = null;\nL2: foo.bar();",
            },
          ],
        });
      }
    );
  } finally {
    fixture.cleanup();
  }
});

test("openai-responses: multi-turn SSE and JSON preserve reasoning + function_call items and append function_call_output", async () => {
  const fixture = createFixtureTools();
  try {
    // 1) SSE via response.output_item.done + response.completed
    await withHttpServer(
      async (_req, res, turnIdx) => {
        if (turnIdx === 0) {
          return writeSseChunks(res, [
            `event: response.output_item.done\ndata: {"type":"response.output_item.done","output_index":0,"item":{"type":"reasoning","id":"rs_1","summary":[]}}\n\n`,
            `event: response.output_item.done\ndata: {"type":"response.output_item.done","output_index":1,"item":{"type":"function_call","id":"fc_item_1","call_id":"fc_1","name":"read_file","arguments":"{\\"root\\":\\"pr\\",\\"path\\":\\"a.js\\"}"}}\n\n`,
            `event: response.completed\ndata: {"type":"response.completed","response":{"output":[{"type":"reasoning","id":"rs_1","summary":[]},{"type":"function_call","id":"fc_item_1","call_id":"fc_1","name":"read_file","arguments":"{\\"root\\":\\"pr\\",\\"path\\":\\"a.js\\"}"}]}}\n\n`,
          ]);
        }
        return writeSseChunks(res, [
          `event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Null deref on L2"}\n\n`,
          `event: response.completed\ndata: {"type":"response.completed","response":{"output":[{"type":"message","content":[{"type":"output_text","text":"Null deref on L2"}]}]}}\n\n`,
        ]);
      },
      async ({ baseUrl, requests }) => {
        const spec = {
          name: "gpt-6.2-astra",
          modelId: "gpt-6.2-astra",
          provider: "openai",
          protocol: "openai-responses",
          effort: "high",
        };
        const res = await queryModel(spec, "Check PR file", {
          apiKey: "oa-k",
          baseUrl,
          toolExecutor: fixture.toolExecutor,
        });

        assert.equal(res.ok, true);
        assert.equal(res.content, "Null deref on L2");
        assert.equal(res.toolCallsCount, 1);
        assert.equal(requests.length, 2);

        assert.equal(requests[0].body.tools[0].type, "function");
        assert.equal(requests[0].body.tools[0].name, "read_file");
        assert.ok(requests[0].body.tools[0].parameters);
        assert.deepEqual(requests[0].body.input, [
          { role: "user", content: "Check PR file" },
        ]);

        assert.deepEqual(requests[1].body.input, [
          { role: "user", content: "Check PR file" },
          { type: "reasoning", id: "rs_1", summary: [] },
          {
            type: "function_call",
            id: "fc_item_1",
            call_id: "fc_1",
            name: "read_file",
            arguments: '{"root":"pr","path":"a.js"}',
          },
          {
            type: "function_call_output",
            call_id: "fc_1",
            output: "L1: const foo = null;\nL2: foo.bar();",
          },
        ]);
      }
    );

    // 2) JSON mode + SSE with output_item.done without response.completed.output
    await withHttpServer(
      async (_req, res, turnIdx) => {
        if (turnIdx === 0) {
          return writeJson(res, {
            output: [
              { type: "reasoning", id: "rs_j" },
              {
                type: "function_call",
                call_id: "fc_j",
                name: "list_files",
                arguments: '{"root":"pr"}',
              },
            ],
          });
        }
        return writeJson(res, {
          output: [
            {
              type: "message",
              content: [{ type: "output_text", text: "Listed a.js" }],
            },
          ],
        });
      },
      async ({ baseUrl, requests }) => {
        const spec = {
          name: "gpt-5.4-mini",
          modelId: "gpt-5.4-mini",
          provider: "openai",
          protocol: "openai-responses",
        };
        const res = await queryModel(spec, "List files", {
          apiKey: "oa-k",
          baseUrl,
          toolExecutor: fixture.toolExecutor,
        });
        assert.equal(res.ok, true);
        assert.equal(res.content, "Listed a.js");
        assert.equal(res.toolCallsCount, 1);
        assert.deepEqual(requests[1].body.input[1], {
          type: "reasoning",
          id: "rs_j",
        });
        assert.deepEqual(requests[1].body.input[3], {
          type: "function_call_output",
          call_id: "fc_j",
          output: "a.js",
        });
      }
    );
  } finally {
    fixture.cleanup();
  }
});

test("openai-chat: multi-turn streamed tool_calls deltas and non-stream JSON tool_calls", async () => {
  const fixture = createFixtureTools();
  try {
    // 1) Streamed delta tool_calls (2 parallel calls in one turn)
    await withHttpServer(
      async (_req, res, turnIdx) => {
        if (turnIdx === 0) {
          return writeSseChunks(res, [
            `data: {"choices":[{"delta":{"role":"assistant","content":null,"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"read_file","arguments":"{\\"root\\":\\"pr\\","}}]}}]}\n\n`,
            `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"arguments":"\\"path\\":\\"a.js\\"}"}},{"index":1,"id":"call_2","type":"function","function":{"name":"read_file","arguments":"{\\"root\\":\\"base\\",\\"path\\":\\"a.js\\"}"}}]}}]}\n\n`,
            `data: [DONE]\n\n`,
          ]);
        }
        return writeSseChunks(res, [
          `data: {"choices":[{"delta":{"content":"Compared pr vs base"}}]}\n\n`,
          `data: [DONE]\n\n`,
        ]);
      },
      async ({ baseUrl, requests }) => {
        const spec = {
          name: "gemini-4-carbon",
          modelId: "gemini-4-carbon",
          provider: "google",
          protocol: "openai-chat",
        };
        const res = await queryModel(spec, "Compare pr and base", {
          apiKey: "chat-k",
          baseUrl,
          systemPrompt: "Compare carefully.",
          toolExecutor: fixture.toolExecutor,
        });

        assert.equal(res.ok, true);
        assert.equal(res.content, "Compared pr vs base");
        assert.equal(res.toolCallsCount, 2);
        assert.equal(requests.length, 2);
        assert.equal(requests[0].body.tools[0].type, "function");
        assert.equal(requests[0].body.tools[0].function.name, "read_file");

        assert.deepEqual(requests[1].body.messages, [
          { role: "system", content: "Compare carefully." },
          { role: "user", content: "Compare pr and base" },
          {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call_1",
                type: "function",
                function: {
                  name: "read_file",
                  arguments: '{"root":"pr","path":"a.js"}',
                },
              },
              {
                id: "call_2",
                type: "function",
                function: {
                  name: "read_file",
                  arguments: '{"root":"base","path":"a.js"}',
                },
              },
            ],
          },
          {
            role: "tool",
            tool_call_id: "call_1",
            content: "L1: const foo = null;\nL2: foo.bar();",
          },
          {
            role: "tool",
            tool_call_id: "call_2",
            content: "L1: const foo = { bar() {} };\nL2: foo.bar();",
          },
        ]);
      }
    );

    // 2) Non-stream JSON tool_calls
    await withHttpServer(
      async (_req, res, turnIdx) => {
        if (turnIdx === 0) {
          return writeJson(res, {
            choices: [
              {
                message: {
                  role: "assistant",
                  content: "Checking files...",
                  tool_calls: [
                    {
                      id: "call_json_1",
                      type: "function",
                      function: {
                        name: "search_code",
                        arguments: '{"root":"pr","pattern":"foo\\\\.bar"}',
                      },
                    },
                  ],
                },
              },
            ],
          });
        }
        return writeJson(res, {
          choices: [{ message: { role: "assistant", content: "Found match" } }],
        });
      },
      async ({ baseUrl, requests }) => {
        const spec = {
          name: "glm-5.3",
          modelId: "rits/zai-org/glm-5-3",
          provider: "zai",
          protocol: "openai-chat",
        };
        const res = await queryModel(spec, "Search foo.bar", {
          apiKey: "chat-k",
          baseUrl,
          toolExecutor: fixture.toolExecutor,
        });
        assert.equal(res.ok, true);
        assert.equal(res.content, "Found match");
        assert.equal(res.toolCallsCount, 1);
        assert.equal(requests[1].body.messages[1].content, "Checking files...");
        assert.deepEqual(requests[1].body.messages[2], {
          role: "tool",
          tool_call_id: "call_json_1",
          content: "a.js:2:foo.bar();",
        });
      }
    );
  } finally {
    fixture.cleanup();
  }
});

test("Review Focus #2: malformed tool arguments JSON feeds 'ERROR: Invalid JSON tool arguments...' back to model without crashing", async () => {
  const fixture = createFixtureTools();
  try {
    // 1) openai-chat with "{bad json"
    await withHttpServer(
      async (_req, res, turnIdx) => {
        if (turnIdx === 0) {
          return writeJson(res, {
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "bad_1",
                      type: "function",
                      function: { name: "read_file", arguments: "{bad json" },
                    },
                  ],
                },
              },
            ],
          });
        }
        return writeJson(res, {
          choices: [
            {
              message: {
                role: "assistant",
                content: "Recovered after invalid JSON error",
              },
            },
          ],
        });
      },
      async ({ baseUrl, requests }) => {
        const spec = {
          name: "glm-5.3",
          modelId: "rits/zai-org/glm-5-3",
          provider: "zai",
          protocol: "openai-chat",
        };
        const res = await queryModel(spec, "Try malformed args", {
          apiKey: "k",
          baseUrl,
          toolExecutor: fixture.toolExecutor,
        });

        assert.equal(res.ok, true);
        assert.equal(res.content, "Recovered after invalid JSON error");
        assert.equal(res.toolCallsCount, 1);
        const toolReply = requests[1].body.messages.find(
          (m) => m.role === "tool"
        );
        assert.ok(toolReply);
        assert.match(
          toolReply.content,
          /^ERROR: Invalid JSON tool arguments/
        );
      }
    );

    // 2) anthropic-messages SSE with malformed partial_json "{bad json"
    await withHttpServer(
      async (_req, res, turnIdx) => {
        if (turnIdx === 0) {
          return writeSseChunks(res, [
            `event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"hmm","signature":"sig-bad"}}\n\n`,
            `event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"tu_bad","name":"read_file","input":{}}}\n\n`,
            `event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{bad json"}}\n\n`,
            `event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n`,
            `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
          ]);
        }
        return writeJson(res, {
          content: [{ type: "text", text: "Anthropic recovered" }],
        });
      },
      async ({ baseUrl, requests }) => {
        const spec = {
          name: "claude-opus-5.5",
          modelId: "claude-opus-5-5",
          provider: "anthropic",
          protocol: "anthropic-messages",
        };
        const res = await queryModel(spec, "Try malformed anthropic args", {
          apiKey: "k",
          baseUrl,
          toolExecutor: fixture.toolExecutor,
        });

        assert.equal(res.ok, true);
        assert.equal(res.content, "Anthropic recovered");
        assert.equal(res.toolCallsCount, 1);
        const userTurn2 = requests[1].body.messages[2];
        assert.equal(userTurn2.content[0].type, "tool_result");
        assert.equal(userTurn2.content[0].tool_use_id, "tu_bad");
        assert.match(
          userTurn2.content[0].content,
          /^ERROR: Invalid JSON tool arguments/
        );
      }
    );
  } finally {
    fixture.cleanup();
  }
});

test("openai-chat: turn-1 HTTP 400 rejecting tools schema falls back to <tool_call> text mode and completes loop", async () => {
  const fixture = createFixtureTools();
  try {
    await withHttpServer(
      async (req, res, callIdx) => {
        if (callIdx === 0) {
          assert.ok(Array.isArray(req.body.tools));
          return writeJson(
            res,
            {
              error: {
                message:
                  "Unknown parameter: 'tools'. Function tool schema is not supported on this endpoint.",
              },
            },
            400
          );
        }
        if (callIdx === 1) {
          assert.equal(req.body.tools, undefined);
          return writeSseChunks(res, [
            `data: {"choices":[{"delta":{"content":"Let me read a.js\\n<tool_call>{\\"name\\":\\"read_file\\",\\"arguments\\":{\\"root\\":\\"pr\\",\\"path\\":\\"a.js\\"}}</tool_call>"}}]}\n\n`,
            `data: [DONE]\n\n`,
          ]);
        }
        assert.equal(req.body.tools, undefined);
        return writeJson(res, {
          choices: [
            {
              message: {
                role: "assistant",
                content: "Fallback mode found foo.bar() null dereference",
              },
            },
          ],
        });
      },
      async ({ baseUrl, requests }) => {
        const spec = {
          name: "muse-spark-open",
          modelId: "rits/meta-models/Muse-Spark-Open-816B-A42B-NVFP4",
          provider: "meta",
          protocol: "openai-chat",
        };
        const res = await queryModel(spec, "Review a.js", {
          apiKey: "rits-k",
          baseUrl,
          systemPrompt: "You are a code reviewer.",
          toolExecutor: fixture.toolExecutor,
        });

        assert.equal(res.ok, true);
        assert.equal(
          res.content,
          "Fallback mode found foo.bar() null dereference"
        );
        assert.equal(res.toolCallsCount, 1);
        assert.equal(requests.length, 3);

        // Call 1 (retry) injected <tool_call> instructions into system message without tools field
        assert.equal(requests[1].body.tools, undefined);
        assert.match(requests[1].body.messages[0].content, /<tool_call>/);
        assert.match(requests[1].body.messages[0].content, /read_file/);

        // Call 2 fed back <tool_result name="read_file"> in user message
        const feedbackMsg = requests[2].body.messages.at(-1);
        assert.equal(feedbackMsg.role, "user");
        assert.match(
          feedbackMsg.content,
          /<tool_result name="read_file">[\s\S]*L1: const foo = null;[\s\S]*<\/tool_result>/
        );
      }
    );

    // Malformed <tool_call>{bad json</tool_call> in fallback mode feeds ERROR back without crashing
    await withHttpServer(
      async (_req, res, callIdx) => {
        if (callIdx === 0) {
          return writeJson(
            res,
            { error: { message: "tool_choice / tools schema unsupported" } },
            400
          );
        }
        if (callIdx === 1) {
          return writeJson(res, {
            choices: [
              {
                message: {
                  role: "assistant",
                  content: "<tool_call>{bad json</tool_call>",
                },
              },
            ],
          });
        }
        return writeJson(res, {
          choices: [
            {
              message: {
                role: "assistant",
                content: "Recovered from malformed <tool_call>",
              },
            },
          ],
        });
      },
      async ({ baseUrl, requests }) => {
        const spec = {
          name: "muse-spark-open",
          modelId: "rits/meta-models/Muse-Spark-Open-816B-A42B-NVFP4",
          provider: "meta",
          protocol: "openai-chat",
        };
        const res = await queryModel(spec, "Malformed text tool call", {
          apiKey: "rits-k",
          baseUrl,
          toolExecutor: fixture.toolExecutor,
        });
        assert.equal(res.ok, true);
        assert.equal(res.content, "Recovered from malformed <tool_call>");
        assert.equal(res.toolCallsCount, 1);
        assert.match(
          requests[2].body.messages.at(-1).content,
          /ERROR: Invalid JSON tool arguments/
        );
      }
    );
  } finally {
    fixture.cleanup();
  }
});

test("openai-chat: retries without reasoning_effort / stream_options on parameter HTTP 400 (including when tools are enabled)", async () => {
  const fixture = createFixtureTools();
  try {
    await withHttpServer(
      async (req, res, callIdx) => {
        if (callIdx === 0) {
          assert.equal(req.body.reasoning_effort, "xhigh");
          assert.ok(Array.isArray(req.body.tools));
          return writeJson(
            res,
            {
              error: {
                message:
                  "Unknown parameter: 'reasoning_effort'. Allowed: model, messages, tools, stream.",
              },
            },
            400
          );
        }
        assert.equal(req.body.reasoning_effort, undefined);
        assert.ok(Array.isArray(req.body.tools));
        return writeJson(res, {
          choices: [{ message: { content: "Recovered without effort while keeping native tools" } }],
        });
      },
      async ({ baseUrl, requests }) => {
        const spec = {
          name: "inkling-2-small",
          modelId: "rits/thinkingmachines/Inkling-2-Small",
          provider: "thinkingmachines",
          protocol: "openai-chat",
          effort: "xhigh",
        };
        const res = await queryModel(spec, "Test effort retry", {
          apiKey: "k",
          baseUrl,
          toolExecutor: fixture.toolExecutor,
        });
        assert.equal(res.ok, true);
        assert.equal(
          res.content,
          "Recovered without effort while keeping native tools"
        );
        assert.equal(requests.length, 2);
      }
    );
  } finally {
    fixture.cleanup();
  }
});

test("maxSteps (default 8 and custom): sends final completion turn without tools after maxSteps tool rounds", async () => {
  const fixture = createFixtureTools();
  try {
    // 1) Custom maxSteps = 2
    await withHttpServer(
      async (req, res, turnIdx) => {
        if (turnIdx < 2) {
          assert.ok(Array.isArray(req.body.tools));
          return writeJson(res, {
            content: [
              {
                type: "thinking",
                thinking: `step ${turnIdx + 1}`,
                signature: `sig-${turnIdx + 1}`,
              },
              {
                type: "tool_use",
                id: `tu_${turnIdx + 1}`,
                name: "list_files",
                input: { root: "pr" },
              },
            ],
          });
        }
        // Turn 3 (index 2): tools MUST be omitted so model finishes cleanly
        assert.equal(req.body.tools, undefined);
        return writeJson(res, {
          content: [{ type: "text", text: "Final synthesis after maxSteps=2" }],
        });
      },
      async ({ baseUrl, requests }) => {
        const spec = {
          name: "claude-sonnet-5.5",
          modelId: "claude-sonnet-5-5",
          provider: "anthropic",
          protocol: "anthropic-messages",
        };
        const res = await queryModel(spec, "Keep listing", {
          apiKey: "k",
          baseUrl,
          toolExecutor: fixture.toolExecutor,
          maxSteps: 2,
        });

        assert.equal(res.ok, true);
        assert.equal(res.content, "Final synthesis after maxSteps=2");
        assert.equal(res.toolCallsCount, 2);
        assert.equal(requests.length, 3);
        assert.equal(requests[2].body.tools, undefined);
        const lastUserContent = requests[2].body.messages.at(-1).content;
        assert.equal(lastUserContent[0].type, "tool_result");
        assert.equal(lastUserContent[1].type, "text");
        assert.match(lastUserContent[1].text, /final/i);
      }
    );

    // 2) Default maxSteps = 8 (9 total HTTP turns: 8 with tools + 1 final without tools)
    await withHttpServer(
      async (req, res, turnIdx) => {
        if (Array.isArray(req.body.tools)) {
          return writeJson(res, {
            output: [
              {
                type: "function_call",
                call_id: `fc_${turnIdx}`,
                name: "list_files",
                arguments: '{"root":"pr"}',
              },
            ],
          });
        }
        return writeJson(res, {
          output: [
            {
              type: "message",
              content: [{ type: "output_text", text: "Completed after 8 default rounds" }],
            },
          ],
        });
      },
      async ({ baseUrl, requests }) => {
        const spec = {
          name: "gpt-6.2-astra",
          modelId: "gpt-6.2-astra",
          provider: "openai",
          protocol: "openai-responses",
        };
        const res = await queryModel(spec, "Loop until default maxSteps", {
          apiKey: "k",
          baseUrl,
          toolExecutor: fixture.toolExecutor,
        });

        assert.equal(res.ok, true);
        assert.equal(res.content, "Completed after 8 default rounds");
        assert.equal(res.toolCallsCount, 8);
        assert.equal(requests.length, 9);
        assert.ok(Array.isArray(requests[7].body.tools));
        assert.equal(requests[8].body.tools, undefined);
      }
    );
  } finally {
    fixture.cleanup();
  }
});

test("errors and timeouts return structured { ok: false } without throwing", async () => {
  const spec = {
    name: "claude-opus-5.5",
    modelId: "claude-opus-5-5",
    provider: "anthropic",
    protocol: "anthropic-messages",
    timeoutMs: 40,
  };

  // Missing API key
  let fetchCalled = false;
  const missingAuthRes = await queryModel(spec, "Hello", {
    apiKey: "",
    fetchImpl: async () => {
      fetchCalled = true;
      return new Response("{}");
    },
  });
  assert.equal(missingAuthRes.ok, false);
  assert.equal(missingAuthRes.model, spec.name);
  assert.equal(missingAuthRes.modelId, spec.modelId);
  assert.equal(missingAuthRes.content, "");
  assert.equal(missingAuthRes.toolCallsCount, 0);
  assert.equal(fetchCalled, false);
  assert.match(missingAuthRes.error, /ENMAAS_API_KEY/i);

  // HTTP 500, SSE stream error, HTML SSO intercept, and timeout over real HTTP server
  await withHttpServer(
    async (req, res) => {
      const mode = req.body?.messages?.[0]?.content;
      if (mode === "500") {
        res.writeHead(500, { "content-type": "text/plain" });
        return res.end("Bad gateway upstream");
      }
      if (mode === "sse-error") {
        return writeSseChunks(res, [
          `event: error\ndata: {"type":"error","error":{"message":"Model overloaded"}}\n\n`,
        ]);
      }
      if (mode === "html") {
        res.writeHead(200, { "content-type": "text/html" });
        return res.end("<!DOCTYPE html><html>Sign in</html>");
      }
      if (mode === "slow") {
        await new Promise((r) => setTimeout(r, 250));
        return writeJson(res, { content: [{ type: "text", text: "too late" }] });
      }
    },
    async ({ baseUrl }) => {
      const err500 = await queryModel(spec, "500", { apiKey: "k", baseUrl });
      assert.equal(err500.ok, false);
      assert.match(err500.error, /HTTP 500.*Bad gateway upstream/);

      const sseErr = await queryModel(spec, "sse-error", { apiKey: "k", baseUrl });
      assert.equal(sseErr.ok, false);
      assert.match(sseErr.error, /Model overloaded/);

      const htmlErr = await queryModel(spec, "html", { apiKey: "k", baseUrl });
      assert.equal(htmlErr.ok, false);
      assert.match(htmlErr.error, /Unexpected non-SSE response/);

      const slowErr = await queryModel(spec, "slow", { apiKey: "k", baseUrl });
      assert.equal(slowErr.ok, false);
      assert.match(slowErr.error, /timed out|timeout|abort/i);
    }
  );
});

test("openai-chat: context-length HTTP 400 errors do not trigger wasted <tool_call> text fallback retries", async () => {
  const fixture = createFixtureTools();
  try {
    const contextMessages = [
      "This model's maximum context length is 131072 tokens. However, your messages and functions resulted in 145000 tokens.",
      "InvalidRequestError: context_length_exceeded in input_schema / messages",
      "Request rejected: too many tokens in prompt + tools",
      "prompt is too long: 210000 tokens > 200000 maximum (including tool definitions)",
    ];

    for (const errMessage of contextMessages) {
      await withHttpServer(
        async (_req, res) => {
          return writeJson(res, { error: { message: errMessage } }, 400);
        },
        async ({ baseUrl, requests }) => {
          const spec = {
            name: "glm-5.3",
            modelId: "rits/zai-org/glm-5-3",
            provider: "zai",
            protocol: "openai-chat",
          };
          const res = await queryModel(spec, "Huge PR diff", {
            apiKey: "rits-k",
            baseUrl,
            toolExecutor: fixture.toolExecutor,
          });
          assert.equal(res.ok, false);
          assert.equal(
            requests.length,
            1,
            `Expected no fallback retry for context-length error: "${errMessage}", got ${requests.length} requests`
          );
          assert.match(res.error, /HTTP 400/);
        }
      );
    }
  } finally {
    fixture.cleanup();
  }
});
