import { DEFAULT_BASE_URL, DEFAULT_TIMEOUT_MS } from "./config.mjs";

export function normalizeBaseUrl(baseUrl) {
  const raw =
    typeof baseUrl === "string" && baseUrl.trim().length > 0
      ? baseUrl.trim()
      : DEFAULT_BASE_URL;
  return raw.replace(/\/+$/, "").replace(/\/v1$/i, "").replace(/\/+$/, "");
}

function stripLeadingSpace(value) {
  return value.startsWith(" ") ? value.slice(1) : value;
}

function extractErrorMessage(payload) {
  if (!payload || typeof payload !== "object") {
    return null;
  }
  if (typeof payload.error === "string" && payload.error.trim().length > 0) {
    return payload.error.trim();
  }
  if (
    payload.error &&
    typeof payload.error === "object" &&
    typeof payload.error.message === "string" &&
    payload.error.message.trim().length > 0
  ) {
    return payload.error.message.trim();
  }
  if (typeof payload.detail === "string" && payload.detail.trim().length > 0) {
    return payload.detail.trim();
  }
  if (Array.isArray(payload.detail) && payload.detail.length > 0) {
    return JSON.stringify(payload.detail);
  }
  if (
    typeof payload.message === "string" &&
    payload.message.trim().length > 0
  ) {
    return payload.message.trim();
  }
  return null;
}

function formatHttpError(status, statusText, rawBody) {
  const trimmed = typeof rawBody === "string" ? rawBody.trim() : "";
  if (trimmed.length > 0) {
    try {
      const parsed = JSON.parse(trimmed);
      const extracted = extractErrorMessage(parsed);
      if (extracted) {
        return `HTTP ${status}: ${extracted}`;
      }
    } catch {
      // Non-JSON error body; fall through to raw text
    }
    return `HTTP ${status}: ${trimmed.slice(0, 500)}`;
  }
  return statusText ? `HTTP ${status}: ${statusText}` : `HTTP ${status}`;
}

function formatCaughtError(err, timeoutMs) {
  if (!err) {
    return "Unknown request error";
  }
  const name = err.name ?? "";
  const message = typeof err.message === "string" ? err.message : String(err);
  if (
    name === "TimeoutError" ||
    name === "AbortError" ||
    /timed?\s*out|aborted/i.test(message)
  ) {
    return `Request timed out after ${timeoutMs}ms (${message || name})`;
  }
  return message || name || "Request failed";
}

function buildRequest(modelSpec, prompt, opts, chatOpts) {
  const root = normalizeBaseUrl(opts.baseUrl);
  const apiKey = opts.apiKey;
  const systemPrompt =
    typeof opts.systemPrompt === "string" && opts.systemPrompt.length > 0
      ? opts.systemPrompt
      : undefined;

  switch (modelSpec.protocol) {
    case "anthropic-messages":
      return {
        url: `${root}/v1/messages`,
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: {
          model: modelSpec.modelId,
          max_tokens: 16384,
          stream: true,
          thinking: { type: "adaptive" },
          ...(systemPrompt ? { system: systemPrompt } : {}),
          messages: [{ role: "user", content: prompt }],
        },
      };

    case "openai-responses":
      return {
        url: `${root}/v1/responses`,
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
          authorization: `Bearer ${apiKey}`,
        },
        body: {
          model: modelSpec.modelId,
          stream: true,
          ...(modelSpec.effort ? { reasoning: { effort: modelSpec.effort } } : {}),
          ...(systemPrompt ? { instructions: systemPrompt } : {}),
          input: prompt,
        },
      };

    case "openai-chat":
      return {
        url: `${root}/v1/chat/completions`,
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
          authorization: `Bearer ${apiKey}`,
        },
        body: {
          model: modelSpec.modelId,
          stream: true,
          ...(chatOpts.includeStreamOptions
            ? { stream_options: { include_usage: true } }
            : {}),
          ...(chatOpts.includeEffort && modelSpec.effort
            ? { reasoning_effort: modelSpec.effort }
            : {}),
          messages: [
            ...(systemPrompt ? [{ role: "system", content: systemPrompt }] : []),
            { role: "user", content: prompt },
          ],
        },
      };

    default:
      throw new Error(`Unsupported EnMaaS protocol "${modelSpec.protocol}"`);
  }
}

function isUnknownParamText(errBodyText) {
  const text = typeof errBodyText === "string" ? errBodyText : "";
  return /unknown\s+(?:parameter|field|argument)|extra\s+(?:inputs|fields|parameters|parameter)|unrecognized\s+(?:parameter|field)|unexpected\s+keyword\s+argument|additional\s+properties|unsupported\s+(?:parameter|field)/i.test(
    text
  );
}

function computeChat400Retry(errBodyText, chatOpts) {
  const text = typeof errBodyText === "string" ? errBodyText : "";
  const mentionsEffort = /reasoning_effort/i.test(text);
  const mentionsStreamOptions = /stream_options|include_usage/i.test(text);
  const genericUnknown =
    isUnknownParamText(text) && !mentionsEffort && !mentionsStreamOptions;

  const dropEffort =
    chatOpts.includeEffort && (mentionsEffort || genericUnknown);
  const dropStreamOptions =
    chatOpts.includeStreamOptions && (mentionsStreamOptions || genericUnknown);

  if (!dropEffort && !dropStreamOptions) {
    return null;
  }

  return {
    includeEffort: chatOpts.includeEffort && !dropEffort,
    includeStreamOptions: chatOpts.includeStreamOptions && !dropStreamOptions,
  };
}

function extractResponsesOutputText(resp) {
  const parts = [];
  if (Array.isArray(resp?.output)) {
    for (const item of resp.output) {
      if (item?.type === "message" || Array.isArray(item?.content)) {
        for (const contentPart of item.content ?? []) {
          if (
            (contentPart?.type === "output_text" ||
              contentPart?.type === "text") &&
            typeof contentPart.text === "string"
          ) {
            parts.push(contentPart.text);
          }
        }
      }
    }
  }
  if (parts.length > 0) {
    return parts.join("");
  }
  return typeof resp?.output_text === "string" ? resp.output_text : "";
}

function parseJsonBody(protocol, json) {
  if (!json || typeof json !== "object") {
    throw new Error("Invalid JSON response from EnMaaS");
  }

  if (protocol === "anthropic-messages") {
    if (json.type === "error" || json.error) {
      throw new Error(extractErrorMessage(json) || "Anthropic API error");
    }
    const text = Array.isArray(json.content)
      ? json.content
          .filter((b) => b?.type === "text" && typeof b.text === "string")
          .map((b) => b.text)
          .join("")
      : "";
    return {
      text,
      tokensIn:
        typeof json.usage?.input_tokens === "number"
          ? json.usage.input_tokens
          : null,
      tokensOut:
        typeof json.usage?.output_tokens === "number"
          ? json.usage.output_tokens
          : null,
    };
  }

  if (protocol === "openai-responses") {
    if (json.type === "error" || json.error) {
      throw new Error(
        extractErrorMessage(json) || "OpenAI Responses API error"
      );
    }
    const resp = json.response ?? json;
    return {
      text: extractResponsesOutputText(resp),
      tokensIn:
        typeof resp?.usage?.input_tokens === "number"
          ? resp.usage.input_tokens
          : null,
      tokensOut:
        typeof resp?.usage?.output_tokens === "number"
          ? resp.usage.output_tokens
          : null,
    };
  }

  if (protocol === "openai-chat") {
    if (json.error) {
      throw new Error(extractErrorMessage(json) || "OpenAI Chat API error");
    }
    const msgContent = json.choices?.[0]?.message?.content;
    let text = "";
    if (typeof msgContent === "string") {
      text = msgContent;
    } else if (Array.isArray(msgContent)) {
      text = msgContent
        .filter((p) => p?.type === "text" && typeof p.text === "string")
        .map((p) => p.text)
        .join("");
    }
    return {
      text,
      tokensIn:
        typeof json.usage?.prompt_tokens === "number"
          ? json.usage.prompt_tokens
          : null,
      tokensOut:
        typeof json.usage?.completion_tokens === "number"
          ? json.usage.completion_tokens
          : null,
    };
  }

  throw new Error(`Unsupported EnMaaS protocol "${protocol}"`);
}

function createSseAccumulator(protocol) {
  if (protocol === "anthropic-messages") {
    const textParts = [];
    let tokensIn = null;
    let tokensOut = null;

    return {
      onEvent(eventName, rawData, payload) {
        if (rawData === "[DONE]" || !payload) {
          return { stop: false };
        }
        const type = payload.type ?? eventName;
        if (type === "error" || payload.error) {
          throw new Error(
            extractErrorMessage(payload) || "Anthropic stream error"
          );
        }
        if (type === "message_start") {
          const inTok = payload.message?.usage?.input_tokens;
          if (typeof inTok === "number") {
            tokensIn = inTok;
          }
          const outTok = payload.message?.usage?.output_tokens;
          if (typeof outTok === "number" && outTok > 0 && tokensOut === null) {
            tokensOut = outTok;
          }
        } else if (type === "content_block_delta") {
          if (
            payload.delta?.type === "text_delta" &&
            typeof payload.delta.text === "string"
          ) {
            textParts.push(payload.delta.text);
          }
        } else if (type === "message_delta") {
          if (
            typeof payload.usage?.input_tokens === "number" &&
            tokensIn === null
          ) {
            tokensIn = payload.usage.input_tokens;
          }
          if (typeof payload.usage?.output_tokens === "number") {
            tokensOut = payload.usage.output_tokens;
          }
        }
        return { stop: false };
      },
      finish() {
        return { text: textParts.join(""), tokensIn, tokensOut };
      },
    };
  }

  if (protocol === "openai-responses") {
    const textParts = [];
    let sawDelta = false;
    let completedText = "";
    let tokensIn = null;
    let tokensOut = null;

    return {
      onEvent(eventName, rawData, payload) {
        if (rawData === "[DONE]") {
          return { stop: true };
        }
        if (!payload) {
          return { stop: false };
        }
        const type = payload.type ?? eventName;
        if (type === "error" || type === "response.failed" || payload.error) {
          throw new Error(
            extractErrorMessage(payload) ||
              extractErrorMessage(payload.response) ||
              "OpenAI Responses stream error"
          );
        }
        if (type === "response.output_text.delta") {
          if (typeof payload.delta === "string") {
            textParts.push(payload.delta);
            sawDelta = true;
          }
        } else if (type === "response.completed" || type === "response.done") {
          const resp = payload.response ?? payload;
          if (!sawDelta) {
            completedText = extractResponsesOutputText(resp);
          }
          if (typeof resp?.usage?.input_tokens === "number") {
            tokensIn = resp.usage.input_tokens;
          }
          if (typeof resp?.usage?.output_tokens === "number") {
            tokensOut = resp.usage.output_tokens;
          }
        }
        return { stop: false };
      },
      finish() {
        return {
          text: sawDelta ? textParts.join("") : completedText,
          tokensIn,
          tokensOut,
        };
      },
    };
  }

  if (protocol === "openai-chat") {
    const textParts = [];
    let tokensIn = null;
    let tokensOut = null;

    return {
      onEvent(_eventName, rawData, payload) {
        if (rawData === "[DONE]") {
          return { stop: true };
        }
        if (!payload) {
          return { stop: false };
        }
        if (payload.error) {
          throw new Error(
            extractErrorMessage(payload) || "OpenAI Chat stream error"
          );
        }
        const delta = payload.choices?.[0]?.delta;
        if (typeof delta?.content === "string") {
          textParts.push(delta.content);
        }
        if (typeof payload.usage?.prompt_tokens === "number") {
          tokensIn = payload.usage.prompt_tokens;
        }
        if (typeof payload.usage?.completion_tokens === "number") {
          tokensOut = payload.usage.completion_tokens;
        }
        return { stop: false };
      },
      finish() {
        return { text: textParts.join(""), tokensIn, tokensOut };
      },
    };
  }

  throw new Error(`Unsupported EnMaaS protocol "${protocol}"`);
}

async function consumeResponse(protocol, response, signal) {
  const contentType = (
    response.headers?.get?.("content-type") ?? ""
  ).toLowerCase();

  if (
    !contentType.includes("text/event-stream") &&
    contentType.includes("json")
  ) {
    const textBody = await response.text();
    const parsed = JSON.parse(textBody);
    return parseJsonBody(protocol, parsed);
  }

  const accumulator = createSseAccumulator(protocol);
  let currentEvent = null;
  let dataLines = [];
  let sawSseDirective = false;
  let fallbackBuffer = "";
  let stopped = false;

  const dispatchDataLines = () => {
    if (dataLines.length === 0) {
      currentEvent = null;
      return false;
    }
    const ev = currentEvent;
    const lines = dataLines;
    currentEvent = null;
    dataLines = [];

    const joined = lines.join("\n");
    if (joined.trim() === "[DONE]") {
      const res = accumulator.onEvent(ev, "[DONE]", null);
      return Boolean(res?.stop);
    }

    try {
      const parsed = JSON.parse(joined);
      const res = accumulator.onEvent(ev, joined, parsed);
      return Boolean(res?.stop);
    } catch (err) {
      if (!(err instanceof SyntaxError)) {
        throw err;
      }
      if (lines.length > 1) {
        for (const single of lines) {
          const trimmed = single.trim();
          if (!trimmed) continue;
          if (trimmed === "[DONE]") {
            const res = accumulator.onEvent(ev, "[DONE]", null);
            if (res?.stop) return true;
            continue;
          }
          let parsedSingle = null;
          try {
            parsedSingle = JSON.parse(trimmed);
          } catch {
            continue;
          }
          const res = accumulator.onEvent(ev, trimmed, parsedSingle);
          if (res?.stop) return true;
        }
      }
      return false;
    }
  };

  const processLine = (rawLine) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line === "") {
      return dispatchDataLines();
    }
    if (line.startsWith(":")) {
      sawSseDirective = true;
      return false;
    }
    if (line.startsWith("event:")) {
      sawSseDirective = true;
      currentEvent = stripLeadingSpace(line.slice(6)).trim();
      return false;
    }
    if (line.startsWith("data:")) {
      sawSseDirective = true;
      dataLines.push(stripLeadingSpace(line.slice(5)));
      return false;
    }
    if (line.startsWith("id:") || line.startsWith("retry:")) {
      sawSseDirective = true;
      return false;
    }
    if (!sawSseDirective) {
      fallbackBuffer += `${line}\n`;
    }
    return false;
  };

  let lineBuffer = "";
  const feedText = (chunkText) => {
    lineBuffer += chunkText;
    let nlIdx = lineBuffer.indexOf("\n");
    while (nlIdx !== -1) {
      const rawLine = lineBuffer.slice(0, nlIdx);
      lineBuffer = lineBuffer.slice(nlIdx + 1);
      if (processLine(rawLine)) {
        stopped = true;
        return true;
      }
      nlIdx = lineBuffer.indexOf("\n");
    }
    return false;
  };

  if (typeof response.body?.getReader === "function") {
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    try {
      while (!stopped) {
        const { value, done } = await reader.read();
        if (done) {
          break;
        }
        const chunkText =
          typeof value === "string"
            ? value
            : decoder.decode(value, { stream: true });
        if (feedText(chunkText)) {
          await reader.cancel().catch(() => {});
          break;
        }
      }
      if (!stopped) {
        const flushed = decoder.decode();
        if (flushed) {
          feedText(flushed);
        }
      }
    } finally {
      reader.releaseLock();
    }
  } else {
    const fullText = await response.text();
    feedText(fullText);
  }

  if (!stopped && lineBuffer.length > 0) {
    processLine(lineBuffer);
    lineBuffer = "";
  }
  if (!stopped && dataLines.length > 0) {
    dispatchDataLines();
  }

  if (!sawSseDirective && fallbackBuffer.trim().startsWith("{")) {
    const parsed = JSON.parse(fallbackBuffer.trim());
    return parseJsonBody(protocol, parsed);
  }

  if (!sawSseDirective && fallbackBuffer.trim().length > 0) {
    throw new Error(
      `Unexpected non-SSE response${contentType ? ` (${contentType})` : ""}: ${fallbackBuffer.trim().slice(0, 200)}`
    );
  }

  if (signal?.aborted) {
    throw (
      signal.reason ?? new DOMException("The operation was aborted", "TimeoutError")
    );
  }

  return accumulator.finish();
}

export async function callModel(modelSpec, prompt, opts = {}) {
  const startedAt = performance.now();
  const elapsedMs = () => Math.max(0, Math.round(performance.now() - startedAt));

  if (!modelSpec || typeof modelSpec !== "object") {
    return {
      ok: false,
      text: "",
      tokensIn: null,
      tokensOut: null,
      latencyMs: elapsedMs(),
      error: "Invalid modelSpec passed to callModel",
    };
  }

  const apiKey = typeof opts.apiKey === "string" ? opts.apiKey.trim() : "";
  if (!apiKey) {
    return {
      ok: false,
      text: "",
      tokensIn: null,
      tokensOut: null,
      latencyMs: elapsedMs(),
      error: "Missing ENMAAS_API_KEY",
    };
  }

  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    return {
      ok: false,
      text: "",
      tokensIn: null,
      tokensOut: null,
      latencyMs: elapsedMs(),
      error: "No fetch implementation available",
    };
  }

  const timeoutMs =
    modelSpec.timeoutMs ?? opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  let chatOpts = {
    includeEffort: Boolean(modelSpec.effort),
    includeStreamOptions: true,
  };

  try {
    let req = buildRequest(modelSpec, prompt, { ...opts, apiKey }, chatOpts);
    let signal = AbortSignal.timeout(timeoutMs);
    let response = await fetchImpl(req.url, {
      method: "POST",
      headers: req.headers,
      body: JSON.stringify(req.body),
      signal,
    });

    if (!response.ok && response.status === 400 && modelSpec.protocol === "openai-chat") {
      let errBodyText = "";
      try {
        errBodyText = await response.text();
      } catch {
        errBodyText = "";
      }

      const retryOpts = computeChat400Retry(errBodyText, chatOpts);
      if (retryOpts) {
        chatOpts = retryOpts;
        req = buildRequest(modelSpec, prompt, { ...opts, apiKey }, chatOpts);
        const remainingMs = Math.max(1, timeoutMs - elapsedMs());
        signal = AbortSignal.timeout(remainingMs);
        response = await fetchImpl(req.url, {
          method: "POST",
          headers: req.headers,
          body: JSON.stringify(req.body),
          signal,
        });
      } else {
        return {
          ok: false,
          text: "",
          tokensIn: null,
          tokensOut: null,
          latencyMs: elapsedMs(),
          error: formatHttpError(response.status, response.statusText, errBodyText),
        };
      }
    }

    if (!response.ok) {
      let errBodyText = "";
      try {
        errBodyText = await response.text();
      } catch {
        errBodyText = "";
      }
      return {
        ok: false,
        text: "",
        tokensIn: null,
        tokensOut: null,
        latencyMs: elapsedMs(),
        error: formatHttpError(response.status, response.statusText, errBodyText),
      };
    }

    const { text, tokensIn, tokensOut } = await consumeResponse(
      modelSpec.protocol,
      response,
      signal
    );

    return {
      ok: true,
      text,
      tokensIn,
      tokensOut,
      latencyMs: elapsedMs(),
      error: null,
    };
  } catch (err) {
    return {
      ok: false,
      text: "",
      tokensIn: null,
      tokensOut: null,
      latencyMs: elapsedMs(),
      error: formatCaughtError(err, timeoutMs),
    };
  }
}
