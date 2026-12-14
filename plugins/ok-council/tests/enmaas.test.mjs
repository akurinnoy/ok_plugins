import test from "node:test";
import assert from "node:assert/strict";
import { callModel } from "../lib/enmaas.mjs";

function makeByteStream(chunks) {
  let index = 0;
  return new ReadableStream({
    pull(controller) {
      if (index < chunks.length) {
        const item = chunks[index++];
        controller.enqueue(
          item instanceof Uint8Array ? item : new TextEncoder().encode(item)
        );
      } else {
        controller.close();
      }
    },
  });
}

function sseResponse(chunks, headers = {}) {
  return new Response(makeByteStream(chunks), {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      ...headers,
    },
  });
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("anthropic-messages: normalizes /v1 baseUrl, sends adaptive thinking, and reassembles split SSE chunks + JSON fallback", async () => {
  const calls = [];
  const encoder = new TextEncoder();
  const fullSse = [
    `event: message_start\n`,
    `data: {"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":42,"output_tokens":0}}}\n\n`,
    `event: content_block_delta\n`,
    `data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"internal monologue"}}\n\n`,
    `event: content_block_delta\n`,
    `data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Привіт — "}}\n\n`,
    `event: content_block_delta\n`,
    `data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"світ!"}}\n\n`,
    `event: message_delta\n`,
    `data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":19}}\n\n`,
    `event: message_stop\n`,
    `data: {"type":"message_stop"}\n\n`,
  ].join("");

  // Slice byte array mid-UTF8 character and mid-line to verify streaming TextDecoder + line buffer
  const rawBytes = encoder.encode(fullSse);
  const splitChunks = [];
  for (let i = 0; i < rawBytes.length; i += 17) {
    splitChunks.push(rawBytes.subarray(i, Math.min(i + 17, rawBytes.length)));
  }

  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return sseResponse(splitChunks);
  };

  const spec = {
    name: "claude-sonnet-5.5",
    modelId: "claude-sonnet-5-5",
    provider: "anthropic",
    protocol: "anthropic-messages",
    effort: "high",
  };

  const res = await callModel(spec, "Say hello in Ukrainian", {
    apiKey: "anth-secret",
    baseUrl: "https://api.enmaas.devshift.net/v1/",
    systemPrompt: "You are a concise advisor.",
    fetchImpl,
  });

  assert.equal(res.ok, true);
  assert.equal(res.text, "Привіт — світ!");
  assert.equal(res.tokensIn, 42);
  assert.equal(res.tokensOut, 19);
  assert.equal(res.error, null);
  assert.equal(typeof res.latencyMs, "number");
  assert.ok(res.latencyMs >= 0);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.enmaas.devshift.net/v1/messages");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers["x-api-key"], "anth-secret");
  assert.equal(calls[0].init.headers["anthropic-version"], "2023-06-01");
  assert.equal(calls[0].init.headers["accept"], "text/event-stream");
  assert.equal(calls[0].init.headers["authorization"], undefined);

  const sentBody = JSON.parse(calls[0].init.body);
  assert.deepEqual(sentBody, {
    model: "claude-sonnet-5-5",
    max_tokens: 16384,
    stream: true,
    thinking: { type: "adaptive" },
    system: "You are a concise advisor.",
    messages: [{ role: "user", content: "Say hello in Ukrainian" }],
  });
  assert.equal(sentBody.output_config, undefined);

  // JSON fallback for anthropic-messages
  const jsonRes = await callModel(spec, "Fallback test", {
    apiKey: "anth-secret",
    baseUrl: "https://api.enmaas.devshift.net",
    fetchImpl: async () =>
      jsonResponse({
        id: "msg_json",
        content: [
          { type: "thinking", thinking: "step 1" },
          { type: "text", text: "Anthropic JSON " },
          { type: "text", text: "fallback" },
        ],
        usage: { input_tokens: 11, output_tokens: 7 },
      }),
  });
  assert.equal(jsonRes.ok, true);
  assert.equal(jsonRes.text, "Anthropic JSON fallback");
  assert.equal(jsonRes.tokensIn, 11);
  assert.equal(jsonRes.tokensOut, 7);
});

test("openai-responses: streams delta events, handles response.completed fallback without deltas, and supports JSON fallback", async () => {
  const calls = [];
  const spec = {
    name: "gpt-6-luna",
    modelId: "gpt-6-luna",
    provider: "openai",
    protocol: "openai-responses",
    effort: "xhigh",
  };

  // 1) Normal delta stream + response.completed (must not duplicate delta text)
  const deltaRes = await callModel(spec, "Design the API", {
    apiKey: "oa-key",
    baseUrl: "https://api.enmaas.devshift.net",
    systemPrompt: "System instructions here",
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return sseResponse([
        `event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Part 1 + "}`,
        `\n\nevent: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Part 2"}\n\n`,
        `event: response.completed\ndata: {"type":"response.completed","response":{"output":[{"type":"message","content":[{"type":"output_text","text":"Part 1 + Part 2"}]}],"usage":{"input_tokens":120,"output_tokens":64}}}\n\n`,
      ]);
    },
  });

  assert.equal(deltaRes.ok, true);
  assert.equal(deltaRes.text, "Part 1 + Part 2");
  assert.equal(deltaRes.tokensIn, 120);
  assert.equal(deltaRes.tokensOut, 64);
  assert.equal(calls[0].url, "https://api.enmaas.devshift.net/v1/responses");
  assert.equal(calls[0].init.headers["authorization"], "Bearer oa-key");
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    model: "gpt-6-luna",
    stream: true,
    reasoning: { effort: "xhigh" },
    instructions: "System instructions here",
    input: "Design the API",
  });

  // 2) SSE where only response.completed arrives without prior delta events
  const completedOnlyRes = await callModel(
    { ...spec, effort: undefined },
    "No delta stream",
    {
      apiKey: "oa-key",
      baseUrl: "https://api.enmaas.devshift.net/v1",
      fetchImpl: async () =>
        sseResponse([
          `event: response.completed\ndata: {"type":"response.completed","response":{"output":[{"type":"reasoning","summary":[]},{"type":"message","content":[{"type":"output_text","text":"Recovered from completed"}]}],"usage":{"input_tokens":15,"output_tokens":9}}}\n\n`,
        ]),
    }
  );
  assert.equal(completedOnlyRes.ok, true);
  assert.equal(completedOnlyRes.text, "Recovered from completed");
  assert.equal(completedOnlyRes.tokensIn, 15);
  assert.equal(completedOnlyRes.tokensOut, 9);

  // 3) Content-Type: application/json fallback
  const jsonFallbackRes = await callModel(spec, "JSON fallback", {
    apiKey: "oa-key",
    baseUrl: "https://api.enmaas.devshift.net",
    fetchImpl: async () =>
      jsonResponse({
        id: "resp_1",
        output: [
          {
            type: "message",
            content: [{ type: "output_text", text: "Responses JSON body" }],
          },
        ],
        usage: { input_tokens: 30, output_tokens: 12 },
      }),
  });
  assert.equal(jsonFallbackRes.ok, true);
  assert.equal(jsonFallbackRes.text, "Responses JSON body");
  assert.equal(jsonFallbackRes.tokensIn, 30);
  assert.equal(jsonFallbackRes.tokensOut, 12);
});

test("openai-chat: uses system+user roles (never developer), ignores keepalive comments, handles mid-UTF8/CRLF splits, trailing line without newline, and JSON fallback", async () => {
  const calls = [];
  const spec = {
    name: "glm-5.3",
    modelId: "rits/zai-org/glm-5-3",
    provider: "zai",
    protocol: "openai-chat",
  };

  const encoder = new TextEncoder();
  const emojiBytes = encoder.encode(
    `data: {"choices":[{"delta":{"content":"рішення 🚀"}}]}\r\n\r\n`
  );
  // Split right inside the 4-byte 🚀 UTF-8 sequence (last bytes before \r\n\r\n)
  const rocketIdx = emojiBytes.length - 8;

  const streamChunks = [
    encoder.encode(`: keepalive ping\r`),
    encoder.encode(`\n\r\ndata: {"choices":[{"delta":{"reasoning_content":"deep thought"}}]}\r\n\r\n`),
    emojiBytes.subarray(0, rocketIdx),
    emojiBytes.subarray(rocketIdx),
    encoder.encode(`: another comment\ndata: {"choices":[],"usage":{"prompt_tokens":51,"completion_tokens":88}}\n\n`),
    encoder.encode(`data: [DONE]`), // intentionally no trailing newline
  ];

  const res = await callModel(spec, "Evaluate trade-offs", {
    apiKey: "chat-key",
    baseUrl: "https://api.enmaas.devshift.net/",
    systemPrompt: "Act as a staff engineer.",
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return sseResponse(streamChunks);
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.text, "рішення 🚀");
  assert.equal(res.tokensIn, 51);
  assert.equal(res.tokensOut, 88);
  assert.equal(res.error, null);

  assert.equal(
    calls[0].url,
    "https://api.enmaas.devshift.net/v1/chat/completions"
  );
  const body = JSON.parse(calls[0].init.body);
  assert.deepEqual(body, {
    model: "rits/zai-org/glm-5-3",
    stream: true,
    stream_options: { include_usage: true },
    messages: [
      { role: "system", content: "Act as a staff engineer." },
      { role: "user", content: "Evaluate trade-offs" },
    ],
  });
  assert.equal(
    body.messages.some((m) => m.role === "developer"),
    false
  );

  // JSON fallback
  const jsonRes = await callModel(spec, "JSON mode", {
    apiKey: "chat-key",
    baseUrl: "https://api.enmaas.devshift.net/v1",
    fetchImpl: async () =>
      jsonResponse({
        choices: [{ message: { role: "assistant", content: "Chat JSON answer" } }],
        usage: { prompt_tokens: 20, completion_tokens: 10 },
      }),
  });
  assert.equal(jsonRes.ok, true);
  assert.equal(jsonRes.text, "Chat JSON answer");
  assert.equal(jsonRes.tokensIn, 20);
  assert.equal(jsonRes.tokensOut, 10);
});

test("Review Focus #1: openai-chat retries once without reasoning_effort (or stream_options) on parameter HTTP 400", async () => {
  const bodies = [];
  const spec = {
    name: "inkling-2-small",
    modelId: "rits/thinkingmachines/Inkling-2-Small",
    provider: "thinkingmachines",
    protocol: "openai-chat",
    effort: "xhigh",
  };

  let attempt = 0;
  const res = await callModel(spec, "Retry test", {
    apiKey: "key-1",
    baseUrl: "https://api.enmaas.devshift.net",
    fetchImpl: async (_url, init) => {
      attempt += 1;
      bodies.push(JSON.parse(init.body));
      if (attempt === 1) {
        return jsonResponse(
          { error: { message: "Unknown parameter: 'reasoning_effort'." } },
          400
        );
      }
      return sseResponse([
        `data: {"choices":[{"delta":{"content":"Succeeded without effort"}}]}\n\n`,
        `data: {"choices":[],"usage":{"prompt_tokens":14,"completion_tokens":6}}\n\n`,
        `data: [DONE]\n\n`,
      ]);
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.text, "Succeeded without effort");
  assert.equal(res.tokensIn, 14);
  assert.equal(res.tokensOut, 6);
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].reasoning_effort, "xhigh");
  assert.equal(bodies[1].reasoning_effort, undefined);
  assert.deepEqual(bodies[1].stream_options, { include_usage: true });

  // Also retries if stream_options causes 400
  const streamOptBodies = [];
  const streamOptRes = await callModel(
    { ...spec, effort: undefined },
    "Stream options retry",
    {
      apiKey: "key-1",
      baseUrl: "https://api.enmaas.devshift.net",
      fetchImpl: async (_url, init) => {
        const parsed = JSON.parse(init.body);
        streamOptBodies.push(parsed);
        if (streamOptBodies.length === 1) {
          return jsonResponse(
            { detail: "Extra parameter stream_options is not supported" },
            400
          );
        }
        return jsonResponse({
          choices: [{ message: { content: "Recovered without stream_options" } }],
        });
      },
    }
  );
  assert.equal(streamOptRes.ok, true);
  assert.equal(streamOptRes.text, "Recovered without stream_options");
  assert.equal(streamOptBodies.length, 2);
  assert.deepEqual(streamOptBodies[0].stream_options, { include_usage: true });
  assert.equal(streamOptBodies[1].stream_options, undefined);

  // Generic extra/unknown parameter 400 when effort is set drops BOTH reasoning_effort and stream_options on retry
  const genericRetryBodies = [];
  const genericRetryRes = await callModel(spec, "Generic extra inputs retry", {
    apiKey: "key-1",
    baseUrl: "https://api.enmaas.devshift.net",
    fetchImpl: async (_url, init) => {
      const parsed = JSON.parse(init.body);
      genericRetryBodies.push(parsed);
      if (genericRetryBodies.length === 1) {
        return jsonResponse({ detail: "Extra inputs are not permitted" }, 400);
      }
      return jsonResponse({
        choices: [
          {
            message: {
              content: "Recovered after dropping both effort and stream_options",
            },
          },
        ],
      });
    },
  });
  assert.equal(genericRetryRes.ok, true);
  assert.equal(
    genericRetryRes.text,
    "Recovered after dropping both effort and stream_options"
  );
  assert.equal(genericRetryBodies.length, 2);
  assert.equal(genericRetryBodies[0].reasoning_effort, "xhigh");
  assert.deepEqual(genericRetryBodies[0].stream_options, {
    include_usage: true,
  });
  assert.equal(genericRetryBodies[1].reasoning_effort, undefined);
  assert.equal(genericRetryBodies[1].stream_options, undefined);

  // Generic extra/unknown parameter 400 retries once, and if retry also fails, stops at 2 attempts
  let doubleFailCalls = 0;
  const doubleFailRes = await callModel(spec, "Double fail", {
    apiKey: "key-1",
    baseUrl: "https://api.enmaas.devshift.net",
    fetchImpl: async () => {
      doubleFailCalls += 1;
      return jsonResponse({ detail: "Extra inputs are not permitted" }, 400);
    },
  });
  assert.equal(doubleFailRes.ok, false);
  assert.equal(doubleFailCalls, 2);
  assert.match(doubleFailRes.error, /400.*Extra inputs/);

  // Unrelated 400 (e.g. context length) does NOT retry
  let unrelatedCalls = 0;
  const badRes = await callModel(spec, "Too long", {
    apiKey: "key-1",
    baseUrl: "https://api.enmaas.devshift.net",
    fetchImpl: async () => {
      unrelatedCalls += 1;
      return jsonResponse(
        { error: { message: "Context length exceeded maximum 32768 tokens" } },
        400
      );
    },
  });
  assert.equal(badRes.ok, false);
  assert.equal(unrelatedCalls, 1);
  assert.match(badRes.error, /400.*Context length exceeded/);
});

test("errors & timeouts: returns structured { ok: false } without throwing on HTTP 500, timeout, SSE error event, or missing apiKey", async () => {
  const spec = {
    name: "claude-opus-5.5",
    modelId: "claude-opus-5-5",
    provider: "anthropic",
    protocol: "anthropic-messages",
    timeoutMs: 25,
  };

  // 1) HTTP 500 plain text
  const err500 = await callModel(spec, "Boom", {
    apiKey: "k",
    baseUrl: "https://api.enmaas.devshift.net",
    fetchImpl: async () =>
      new Response("Upstream gateway bad gateway", {
        status: 500,
        headers: { "content-type": "text/plain" },
      }),
  });
  assert.equal(err500.ok, false);
  assert.equal(err500.text, "");
  assert.equal(err500.tokensIn, null);
  assert.equal(err500.tokensOut, null);
  assert.match(err500.error, /500.*Upstream gateway/i);

  // 2) Timeout via AbortSignal.timeout
  const timedOut = await callModel(spec, "Slow call", {
    apiKey: "k",
    baseUrl: "https://api.enmaas.devshift.net",
    fetchImpl: async (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => {
          reject(init.signal.reason ?? new DOMException("Aborted", "TimeoutError"));
        });
      }),
  });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.text, "");
  assert.equal(timedOut.tokensIn, null);
  assert.equal(timedOut.tokensOut, null);
  assert.match(timedOut.error, /timed out|timeout|abort/i);

  // 3) Missing apiKey returns { ok: false } without calling fetch
  let called = false;
  const missingKey = await callModel(spec, "No key", {
    apiKey: "",
    baseUrl: "https://api.enmaas.devshift.net",
    fetchImpl: async () => {
      called = true;
      return jsonResponse({});
    },
  });
  assert.equal(missingKey.ok, false);
  assert.equal(called, false);
  assert.match(missingKey.error, /api.?key/i);

  // 4) In-stream SSE error event
  const streamErr = await callModel(spec, "Mid-stream error", {
    apiKey: "k",
    baseUrl: "https://api.enmaas.devshift.net",
    fetchImpl: async () =>
      sseResponse([
        `event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n`,
      ]),
  });
  assert.equal(streamErr.ok, false);
  assert.equal(streamErr.text, "");
  assert.match(streamErr.error, /Overloaded/);

  // 5) Non-SSE / non-JSON 200 OK (e.g. HTML SSO login page or plain-text proxy page) returns { ok: false }
  const htmlSsoRes = await callModel(spec, "SSO intercept", {
    apiKey: "k",
    baseUrl: "https://api.enmaas.devshift.net",
    fetchImpl: async () =>
      new Response(
        "<!DOCTYPE html><html><body><h1>Sign in to SSO</h1></body></html>",
        {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        }
      ),
  });
  assert.equal(htmlSsoRes.ok, false);
  assert.equal(htmlSsoRes.text, "");
  assert.match(
    htmlSsoRes.error,
    /Unexpected non-SSE response \(text\/html; charset=utf-8\): <!DOCTYPE html>/
  );

  const plainProxyRes = await callModel(spec, "Plain proxy error", {
    apiKey: "k",
    baseUrl: "https://api.enmaas.devshift.net",
    fetchImpl: async () =>
      new Response("Upstream proxy maintenance mode", { status: 200 }),
  });
  assert.equal(plainProxyRes.ok, false);
  assert.equal(plainProxyRes.text, "");
  assert.match(
    plainProxyRes.error,
    /Unexpected non-SSE response.*Upstream proxy maintenance mode/
  );
});
