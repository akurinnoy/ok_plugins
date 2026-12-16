import { DEFAULT_BASE_URL, DEFAULT_TIMEOUT_MS } from "./config.mjs";

const DEFAULT_MAX_STEPS = 8;
const FINAL_STEP_INSTRUCTION =
  "Maximum tool-call rounds reached. Do not call any more tools; produce your final response now using the evidence gathered so far.";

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

function isToolsRejection400(errBodyText) {
  const text = typeof errBodyText === "string" ? errBodyText : "";
  if (
    /maximum context length|context_length_exceeded|too many tokens|prompt is too long/i.test(
      text
    )
  ) {
    return false;
  }
  return /\b(?:tools?|tool_calls?|tool_choice|functions?|function_call|json_schema|input_schema|schema)\b/i.test(
    text
  );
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

function formatAnthropicTools(definitions) {
  return definitions.map((d) => ({
    name: d.name,
    description: d.description,
    input_schema: d.parameters,
  }));
}

function formatResponsesTools(definitions) {
  return definitions.map((d) => ({
    type: "function",
    name: d.name,
    description: d.description,
    parameters: d.parameters,
  }));
}

function formatChatTools(definitions) {
  return definitions.map((d) => ({
    type: "function",
    function: {
      name: d.name,
      description: d.description,
      parameters: d.parameters,
    },
  }));
}

function buildTextToolInstructions(definitions) {
  const toolDocs = definitions
    .map(
      (d) =>
        `- ${d.name}: ${d.description}\n  Parameters JSON schema: ${JSON.stringify(d.parameters)}`
    )
    .join("\n");
  return [
    "You have access to the following read-only tools:",
    toolDocs,
    "",
    "To call a tool, output one or more XML blocks in this exact format:",
    '<tool_call>{"name":"<tool_name>","arguments":{...}}</tool_call>',
    "Wait for the <tool_result> response before continuing. When you have enough evidence, provide your final answer without any <tool_call> blocks.",
  ].join("\n");
}

function parseTextToolCalls(text) {
  if (typeof text !== "string" || !text.includes("<tool_call>")) {
    return [];
  }
  const calls = [];
  const regex = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g;
  let match;
  let idx = 0;
  while ((match = regex.exec(text)) !== null) {
    const rawBlock = match[1].trim();
    const id = `txt_call_${idx++}`;
    try {
      const parsed = JSON.parse(rawBlock);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        calls.push({
          id,
          name: "unknown",
          rawArgs: rawBlock,
          parseError: "Expected a JSON object with name and arguments",
        });
        continue;
      }
      const name = typeof parsed.name === "string" ? parsed.name : "";
      const rawArgs =
        parsed.arguments !== undefined
          ? parsed.arguments
          : parsed.input !== undefined
            ? parsed.input
            : {};
      const argCheck = parseToolArguments(rawArgs);
      if (!argCheck.ok) {
        calls.push({
          id,
          name: name || "unknown",
          rawArgs,
          parseError: argCheck.error,
        });
      } else {
        calls.push({
          id,
          name,
          rawArgs: argCheck.args,
        });
      }
    } catch (err) {
      calls.push({
        id,
        name: "unknown",
        rawArgs: rawBlock,
        parseError: err.message,
      });
    }
  }
  return calls;
}

function parseToolArguments(rawArguments) {
  if (typeof rawArguments === "string") {
    if (rawArguments.trim() === "") {
      return { ok: true, args: {} };
    }
    try {
      return { ok: true, args: JSON.parse(rawArguments) };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }
  if (rawArguments === undefined || rawArguments === null) {
    return { ok: true, args: {} };
  }
  return { ok: true, args: rawArguments };
}

function finalizeAnthropicToolUse(id, name, initialInput, jsonParts) {
  const safeId = typeof id === "string" && id.length > 0 ? id : "toolu_0";
  const safeName = typeof name === "string" ? name : "";

  if (Array.isArray(jsonParts) && jsonParts.length > 0) {
    const joined = jsonParts.join("");
    if (joined.trim() === "") {
      return {
        block: { type: "tool_use", id: safeId, name: safeName, input: {} },
        call: { id: safeId, name: safeName, rawArgs: {} },
      };
    }
    const parsed = parseToolArguments(joined);
    if (!parsed.ok) {
      return {
        block: { type: "tool_use", id: safeId, name: safeName, input: {} },
        call: {
          id: safeId,
          name: safeName,
          rawArgs: joined,
          parseError: parsed.error,
        },
      };
    }
    const inputObj =
      parsed.args &&
      typeof parsed.args === "object" &&
      !Array.isArray(parsed.args)
        ? parsed.args
        : {};
    return {
      block: { type: "tool_use", id: safeId, name: safeName, input: inputObj },
      call: { id: safeId, name: safeName, rawArgs: parsed.args },
    };
  }

  const parsed = parseToolArguments(initialInput);
  if (!parsed.ok) {
    return {
      block: { type: "tool_use", id: safeId, name: safeName, input: {} },
      call: {
        id: safeId,
        name: safeName,
        rawArgs: initialInput,
        parseError: parsed.error,
      },
    };
  }
  const inputObj =
    parsed.args &&
    typeof parsed.args === "object" &&
    !Array.isArray(parsed.args)
      ? parsed.args
      : {};
  return {
    block: { type: "tool_use", id: safeId, name: safeName, input: inputObj },
    call: { id: safeId, name: safeName, rawArgs: parsed.args },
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

function extractResponsesCalls(outputItems) {
  const calls = [];
  for (let i = 0; i < outputItems.length; i += 1) {
    const item = outputItems[i];
    if (item?.type !== "function_call") {
      continue;
    }
    const callId =
      typeof item.call_id === "string" && item.call_id.length > 0
        ? item.call_id
        : typeof item.id === "string" && item.id.length > 0
          ? item.id
          : `fc_${i}`;
    const name = typeof item.name === "string" ? item.name : "";
    const parsed = parseToolArguments(item.arguments);
    if (!parsed.ok) {
      calls.push({
        callId,
        name,
        rawArgs: item.arguments,
        parseError: parsed.error,
      });
    } else {
      calls.push({
        callId,
        name,
        rawArgs: parsed.args,
      });
    }
  }
  return calls;
}

function parseJsonBody(protocol, json) {
  if (!json || typeof json !== "object") {
    throw new Error("Invalid JSON response from EnMaaS");
  }

  if (protocol === "anthropic-messages") {
    if (json.type === "error" || json.error) {
      throw new Error(extractErrorMessage(json) || "Anthropic API error");
    }
    const assistantBlocks = [];
    const textParts = [];
    const toolCalls = [];

    if (Array.isArray(json.content)) {
      for (let i = 0; i < json.content.length; i += 1) {
        const b = json.content[i];
        if (!b || typeof b !== "object") continue;
        if (b.type === "thinking") {
          const block = {
            type: "thinking",
            thinking: typeof b.thinking === "string" ? b.thinking : "",
          };
          if (b.signature !== undefined) {
            block.signature = b.signature;
          }
          assistantBlocks.push(block);
        } else if (b.type === "redacted_thinking") {
          assistantBlocks.push({
            type: "redacted_thinking",
            data: typeof b.data === "string" ? b.data : "",
          });
        } else if (b.type === "text") {
          const t = typeof b.text === "string" ? b.text : "";
          textParts.push(t);
          assistantBlocks.push({ type: "text", text: t });
        } else if (b.type === "tool_use") {
          const finalized = finalizeAnthropicToolUse(
            b.id || `toolu_${i}`,
            b.name,
            b.input,
            []
          );
          assistantBlocks.push(finalized.block);
          toolCalls.push(finalized.call);
        } else {
          assistantBlocks.push(b);
        }
      }
    }

    return {
      text: textParts.join(""),
      assistantBlocks,
      toolCalls,
    };
  }

  if (protocol === "openai-responses") {
    if (json.type === "error" || json.error) {
      throw new Error(
        extractErrorMessage(json) || "OpenAI Responses API error"
      );
    }
    const resp = json.response ?? json;
    const outputItems = Array.isArray(resp?.output) ? resp.output : [];
    return {
      text: extractResponsesOutputText(resp),
      outputItems,
      toolCalls: extractResponsesCalls(outputItems),
    };
  }

  if (protocol === "openai-chat") {
    if (json.error) {
      throw new Error(extractErrorMessage(json) || "OpenAI Chat API error");
    }
    const msg = json.choices?.[0]?.message ?? {};
    const msgContent = msg.content;
    let text = "";
    if (typeof msgContent === "string") {
      text = msgContent;
    } else if (Array.isArray(msgContent)) {
      text = msgContent
        .filter((p) => p?.type === "text" && typeof p.text === "string")
        .map((p) => p.text)
        .join("");
    }

    const assistantToolCalls = [];
    const toolCalls = [];
    if (Array.isArray(msg.tool_calls)) {
      for (let i = 0; i < msg.tool_calls.length; i += 1) {
        const tc = msg.tool_calls[i];
        if (!tc || typeof tc !== "object") continue;
        const id =
          typeof tc.id === "string" && tc.id.length > 0 ? tc.id : `call_${i}`;
        const name =
          typeof tc.function?.name === "string" ? tc.function.name : "";
        const rawArguments = tc.function?.arguments;
        const argString =
          typeof rawArguments === "string"
            ? rawArguments
            : JSON.stringify(rawArguments ?? {});
        assistantToolCalls.push({
          id,
          type: "function",
          function: {
            name,
            arguments: argString,
          },
        });
        const parsed = parseToolArguments(rawArguments);
        if (!parsed.ok) {
          toolCalls.push({
            id,
            name,
            rawArgs: rawArguments,
            parseError: parsed.error,
          });
        } else {
          toolCalls.push({
            id,
            name,
            rawArgs: parsed.args,
          });
        }
      }
    }

    return {
      text,
      assistantToolCalls,
      toolCalls,
    };
  }

  throw new Error(`Unsupported EnMaaS protocol "${protocol}"`);
}

function createSseAccumulator(protocol) {
  if (protocol === "anthropic-messages") {
    const blocksByIndex = new Map();

    const ensureBlock = (index, fallbackType) => {
      if (!blocksByIndex.has(index)) {
        if (fallbackType === "thinking") {
          blocksByIndex.set(index, {
            type: "thinking",
            thinking: "",
            signature: undefined,
          });
        } else if (fallbackType === "redacted_thinking") {
          blocksByIndex.set(index, {
            type: "redacted_thinking",
            data: "",
          });
        } else if (fallbackType === "tool_use") {
          blocksByIndex.set(index, {
            type: "tool_use",
            id: `toolu_${index}`,
            name: "",
            initialInput: undefined,
            jsonParts: [],
          });
        } else {
          blocksByIndex.set(index, {
            type: "text",
            text: "",
          });
        }
      }
      return blocksByIndex.get(index);
    };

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
        if (type === "content_block_start") {
          const idx = typeof payload.index === "number" ? payload.index : 0;
          const cb = payload.content_block ?? {};
          if (cb.type === "thinking") {
            blocksByIndex.set(idx, {
              type: "thinking",
              thinking: typeof cb.thinking === "string" ? cb.thinking : "",
              signature: cb.signature !== undefined ? cb.signature : undefined,
            });
          } else if (cb.type === "redacted_thinking") {
            blocksByIndex.set(idx, {
              type: "redacted_thinking",
              data: typeof cb.data === "string" ? cb.data : "",
            });
          } else if (cb.type === "tool_use") {
            blocksByIndex.set(idx, {
              type: "tool_use",
              id:
                typeof cb.id === "string" && cb.id.length > 0
                  ? cb.id
                  : `toolu_${idx}`,
              name: typeof cb.name === "string" ? cb.name : "",
              initialInput: cb.input,
              jsonParts: [],
            });
          } else if (cb.type === "text") {
            blocksByIndex.set(idx, {
              type: "text",
              text: typeof cb.text === "string" ? cb.text : "",
            });
          } else {
            blocksByIndex.set(idx, { type: "raw", block: cb });
          }
        } else if (type === "content_block_delta") {
          const idx = typeof payload.index === "number" ? payload.index : 0;
          const delta = payload.delta ?? {};
          if (delta.type === "thinking_delta") {
            const b = ensureBlock(idx, "thinking");
            if (typeof delta.thinking === "string") {
              b.thinking += delta.thinking;
            }
          } else if (delta.type === "signature_delta") {
            const b = ensureBlock(idx, "thinking");
            if (typeof delta.signature === "string") {
              b.signature = (b.signature ?? "") + delta.signature;
            }
          } else if (delta.type === "text_delta") {
            const b = ensureBlock(idx, "text");
            if (typeof delta.text === "string") {
              b.text += delta.text;
            }
          } else if (delta.type === "input_json_delta") {
            const b = ensureBlock(idx, "tool_use");
            if (typeof delta.partial_json === "string") {
              b.jsonParts.push(delta.partial_json);
            }
          }
        }
        return { stop: false };
      },
      finish() {
        const sorted = [...blocksByIndex.entries()].sort((a, b) => a[0] - b[0]);
        const assistantBlocks = [];
        const textParts = [];
        const toolCalls = [];

        for (const [idx, b] of sorted) {
          if (b.type === "thinking") {
            const block = { type: "thinking", thinking: b.thinking };
            if (b.signature !== undefined) {
              block.signature = b.signature;
            }
            assistantBlocks.push(block);
          } else if (b.type === "redacted_thinking") {
            assistantBlocks.push({ type: "redacted_thinking", data: b.data });
          } else if (b.type === "text") {
            textParts.push(b.text);
            assistantBlocks.push({ type: "text", text: b.text });
          } else if (b.type === "tool_use") {
            const finalized = finalizeAnthropicToolUse(
              b.id || `toolu_${idx}`,
              b.name,
              b.initialInput,
              b.jsonParts
            );
            assistantBlocks.push(finalized.block);
            toolCalls.push(finalized.call);
          } else if (b.type === "raw" && b.block) {
            assistantBlocks.push(b.block);
          }
        }

        return {
          text: textParts.join(""),
          assistantBlocks,
          toolCalls,
        };
      },
    };
  }

  if (protocol === "openai-responses") {
    const textParts = [];
    let sawDelta = false;
    let completedText = "";
    let completedOutput = null;
    const itemsByIndex = new Map();
    let nextSyntheticIndex = 0;

    const findEntryByItemId = (itemId) => {
      if (!itemId) return null;
      for (const entry of itemsByIndex.values()) {
        if (entry.item?.id === itemId) {
          return entry;
        }
      }
      return null;
    };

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
        } else if (type === "response.output_item.added") {
          const idx =
            typeof payload.output_index === "number"
              ? payload.output_index
              : nextSyntheticIndex++;
          if (idx >= nextSyntheticIndex) {
            nextSyntheticIndex = idx + 1;
          }
          itemsByIndex.set(idx, {
            item: payload.item ? { ...payload.item } : {},
            argParts: [],
            done: false,
          });
        } else if (type === "response.function_call_arguments.delta") {
          const entry =
            (typeof payload.output_index === "number"
              ? itemsByIndex.get(payload.output_index)
              : null) ?? findEntryByItemId(payload.item_id);
          if (entry && typeof payload.delta === "string") {
            entry.argParts.push(payload.delta);
          }
        } else if (type === "response.function_call_arguments.done") {
          const entry =
            (typeof payload.output_index === "number"
              ? itemsByIndex.get(payload.output_index)
              : null) ?? findEntryByItemId(payload.item_id);
          if (entry && typeof payload.arguments === "string") {
            entry.item.arguments = payload.arguments;
          }
        } else if (type === "response.output_item.done") {
          const idx =
            typeof payload.output_index === "number"
              ? payload.output_index
              : nextSyntheticIndex++;
          if (idx >= nextSyntheticIndex) {
            nextSyntheticIndex = idx + 1;
          }
          if (payload.item && typeof payload.item === "object") {
            itemsByIndex.set(idx, {
              item: payload.item,
              argParts: [],
              done: true,
            });
          }
        } else if (type === "response.completed" || type === "response.done") {
          const resp = payload.response ?? payload;
          if (!sawDelta) {
            completedText = extractResponsesOutputText(resp);
          }
          if (Array.isArray(resp?.output) && resp.output.length > 0) {
            completedOutput = resp.output;
          }
        }
        return { stop: false };
      },
      finish() {
        let outputItems = completedOutput;
        if (!outputItems) {
          outputItems = [...itemsByIndex.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([, entry]) => {
              if (
                entry.item?.type === "function_call" &&
                !entry.done &&
                entry.argParts.length > 0
              ) {
                return {
                  ...entry.item,
                  arguments: entry.argParts.join(""),
                };
              }
              return entry.item;
            });
        }
        const finalText = sawDelta
          ? textParts.join("")
          : completedText || extractResponsesOutputText({ output: outputItems });
        return {
          text: finalText,
          outputItems,
          toolCalls: extractResponsesCalls(outputItems),
        };
      },
    };
  }

  if (protocol === "openai-chat") {
    const textParts = [];
    const toolCallsByIndex = new Map();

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
        if (Array.isArray(delta?.tool_calls)) {
          for (let arrIdx = 0; arrIdx < delta.tool_calls.length; arrIdx += 1) {
            const tc = delta.tool_calls[arrIdx];
            if (!tc || typeof tc !== "object") continue;
            const idx = typeof tc.index === "number" ? tc.index : arrIdx;
            let entry = toolCallsByIndex.get(idx);
            if (!entry) {
              entry = { id: "", name: "", argParts: [] };
              toolCallsByIndex.set(idx, entry);
            }
            if (typeof tc.id === "string" && tc.id.length > 0 && !entry.id) {
              entry.id = tc.id;
            }
            if (
              typeof tc.function?.name === "string" &&
              tc.function.name.length > 0
            ) {
              if (!entry.name) {
                entry.name = tc.function.name;
              } else if (entry.name !== tc.function.name) {
                entry.name += tc.function.name;
              }
            }
            if (typeof tc.function?.arguments === "string") {
              entry.argParts.push(tc.function.arguments);
            }
          }
        }
        return { stop: false };
      },
      finish() {
        const sorted = [...toolCallsByIndex.entries()].sort(
          (a, b) => a[0] - b[0]
        );
        const assistantToolCalls = [];
        const toolCalls = [];

        for (const [idx, entry] of sorted) {
          const id = entry.id || `call_${idx}`;
          const rawArgsString = entry.argParts.join("");
          assistantToolCalls.push({
            id,
            type: "function",
            function: {
              name: entry.name,
              arguments: rawArgsString,
            },
          });
          const parsed = parseToolArguments(rawArgsString);
          if (!parsed.ok) {
            toolCalls.push({
              id,
              name: entry.name,
              rawArgs: rawArgsString,
              parseError: parsed.error,
            });
          } else {
            toolCalls.push({
              id,
              name: entry.name,
              rawArgs: parsed.args,
            });
          }
        }

        return {
          text: textParts.join(""),
          assistantToolCalls,
          toolCalls,
        };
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
      signal.reason ??
      new DOMException("The operation was aborted", "TimeoutError")
    );
  }

  return accumulator.finish();
}

function buildProtocolRequest({
  modelSpec,
  rootUrl,
  apiKey,
  systemPrompt,
  definitions,
  includeTools,
  state,
  chatOpts,
}) {
  if (modelSpec.protocol === "anthropic-messages") {
    return {
      url: `${rootUrl}/v1/messages`,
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
        ...(includeTools ? { tools: formatAnthropicTools(definitions) } : {}),
        messages: state.messages,
      },
    };
  }

  if (modelSpec.protocol === "openai-responses") {
    return {
      url: `${rootUrl}/v1/responses`,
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
        ...(includeTools ? { tools: formatResponsesTools(definitions) } : {}),
        input: state.input,
      },
    };
  }

  if (modelSpec.protocol === "openai-chat") {
    return {
      url: `${rootUrl}/v1/chat/completions`,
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
        ...(includeTools ? { tools: formatChatTools(definitions) } : {}),
        messages: state.messages,
      },
    };
  }

  throw new Error(`Unsupported EnMaaS protocol "${modelSpec.protocol}"`);
}

async function executeSingleToolCall(toolExecutor, call) {
  if (call.parseError) {
    return `ERROR: Invalid JSON tool arguments${call.name ? ` for ${call.name}` : ""}: ${call.parseError}`;
  }
  try {
    const output = await toolExecutor.execute(call.name, call.rawArgs);
    return typeof output === "string" ? output : String(output ?? "");
  } catch (err) {
    return `ERROR: ${err?.message ?? String(err)}`;
  }
}

export async function queryModel(modelSpec, prompt, opts = {}) {
  const startedAt = performance.now();
  const elapsedMs = () => Math.max(0, Math.round(performance.now() - startedAt));
  let toolCallsCount = 0;

  const modelName =
    typeof modelSpec?.name === "string" ? modelSpec.name : "";
  const modelId =
    typeof modelSpec?.modelId === "string" ? modelSpec.modelId : "";

  const fail = (error) => ({
    ok: false,
    model: modelName,
    modelId,
    content: "",
    latencyMs: elapsedMs(),
    toolCallsCount,
    error,
  });

  if (!modelSpec || typeof modelSpec !== "object") {
    return fail("Invalid modelSpec passed to queryModel");
  }

  if (typeof prompt !== "string") {
    return fail("Invalid prompt passed to queryModel");
  }

  const apiKey = typeof opts.apiKey === "string" ? opts.apiKey.trim() : "";
  if (!apiKey) {
    return fail("Missing ENMAAS_API_KEY");
  }

  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    return fail("No fetch implementation available");
  }

  const timeoutMs =
    modelSpec.timeoutMs ?? opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxSteps =
    opts.maxSteps === undefined || opts.maxSteps === null
      ? DEFAULT_MAX_STEPS
      : Math.max(0, Math.floor(Number(opts.maxSteps)));
  if (!Number.isFinite(maxSteps)) {
    return fail("Invalid maxSteps passed to queryModel");
  }

  const rootUrl = normalizeBaseUrl(opts.baseUrl);
  const baseSystemPrompt =
    typeof opts.systemPrompt === "string" && opts.systemPrompt.length > 0
      ? opts.systemPrompt
      : undefined;

  const toolExecutor =
    opts.toolExecutor &&
    typeof opts.toolExecutor.execute === "function" &&
    Array.isArray(opts.toolExecutor.definitions) &&
    opts.toolExecutor.definitions.length > 0
      ? opts.toolExecutor
      : null;

  const hasTools = Boolean(toolExecutor) && maxSteps > 0;
  const definitions = toolExecutor ? toolExecutor.definitions : [];

  let chatOpts = {
    includeEffort: Boolean(modelSpec.effort),
    includeStreamOptions: true,
  };

  const nextSignal = () => {
    const remaining = timeoutMs - elapsedMs();
    if (remaining <= 0) {
      throw new DOMException(
        "The operation was aborted due to timeout",
        "TimeoutError"
      );
    }
    return AbortSignal.timeout(remaining);
  };

  const sendTurn = async ({
    systemPrompt,
    includeTools,
    state,
    allowTextToolFallback,
  }) => {
    let req = buildProtocolRequest({
      modelSpec,
      rootUrl,
      apiKey,
      systemPrompt,
      definitions,
      includeTools,
      state,
      chatOpts,
    });
    let signal = nextSignal();
    let response = await fetchImpl(req.url, {
      method: "POST",
      headers: req.headers,
      body: JSON.stringify(req.body),
      signal,
    });

    if (
      !response.ok &&
      response.status === 400 &&
      modelSpec.protocol === "openai-chat"
    ) {
      let errBodyText = "";
      try {
        errBodyText = await response.text();
      } catch {
        errBodyText = "";
      }

      const explicitParamReject =
        /reasoning_effort|stream_options|include_usage/i.test(errBodyText);

      if (
        allowTextToolFallback &&
        !explicitParamReject &&
        isToolsRejection400(errBodyText)
      ) {
        return { switchToTextTools: true };
      }

      const retryChatOpts = computeChat400Retry(errBodyText, chatOpts);
      if (retryChatOpts) {
        chatOpts = retryChatOpts;
        req = buildProtocolRequest({
          modelSpec,
          rootUrl,
          apiKey,
          systemPrompt,
          definitions,
          includeTools,
          state,
          chatOpts,
        });
        signal = nextSignal();
        response = await fetchImpl(req.url, {
          method: "POST",
          headers: req.headers,
          body: JSON.stringify(req.body),
          signal,
        });

        if (
          !response.ok &&
          response.status === 400 &&
          allowTextToolFallback
        ) {
          let errBodyText2 = "";
          try {
            errBodyText2 = await response.text();
          } catch {
            errBodyText2 = "";
          }
          if (
            isToolsRejection400(errBodyText2) ||
            isUnknownParamText(errBodyText2)
          ) {
            return { switchToTextTools: true };
          }
          return {
            ok: false,
            error: formatHttpError(
              response.status,
              response.statusText,
              errBodyText2
            ),
          };
        }
      } else {
        return {
          ok: false,
          error: formatHttpError(
            response.status,
            response.statusText,
            errBodyText
          ),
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
        error: formatHttpError(
          response.status,
          response.statusText,
          errBodyText
        ),
      };
    }

    const parsed = await consumeResponse(modelSpec.protocol, response, signal);
    return { ok: true, parsed };
  };

  try {
    // Fast path: single-turn without tools
    if (!hasTools) {
      const state =
        modelSpec.protocol === "openai-responses"
          ? { input: prompt }
          : {
              messages:
                modelSpec.protocol === "openai-chat"
                  ? [
                      ...(baseSystemPrompt
                        ? [{ role: "system", content: baseSystemPrompt }]
                        : []),
                      { role: "user", content: prompt },
                    ]
                  : [{ role: "user", content: prompt }],
            };

      const turn = await sendTurn({
        systemPrompt: baseSystemPrompt,
        includeTools: false,
        state,
        allowTextToolFallback: false,
      });
      if (!turn.ok) {
        return fail(turn.error);
      }
      return {
        ok: true,
        model: modelName,
        modelId,
        content: turn.parsed.text,
        latencyMs: elapsedMs(),
        toolCallsCount,
        error: null,
      };
    }

    // Multi-turn native tool loop
    const state =
      modelSpec.protocol === "openai-responses"
        ? { input: [{ role: "user", content: prompt }] }
        : {
            messages:
              modelSpec.protocol === "openai-chat"
                ? [
                    ...(baseSystemPrompt
                      ? [{ role: "system", content: baseSystemPrompt }]
                      : []),
                    { role: "user", content: prompt },
                  ]
                : [{ role: "user", content: prompt }],
          };

    let textToolMode = false;

    for (let step = 0; step < maxSteps; step += 1) {
      const turn = await sendTurn({
        systemPrompt: baseSystemPrompt,
        includeTools: true,
        state,
        allowTextToolFallback:
          step === 0 && modelSpec.protocol === "openai-chat",
      });

      if (turn.switchToTextTools) {
        textToolMode = true;
        break;
      }
      if (!turn.ok) {
        return fail(turn.error);
      }

      const { parsed } = turn;
      const calls = parsed.toolCalls ?? [];
      if (calls.length === 0) {
        return {
          ok: true,
          model: modelName,
          modelId,
          content: parsed.text,
          latencyMs: elapsedMs(),
          toolCallsCount,
          error: null,
        };
      }

      const outputs = await Promise.all(
        calls.map((call) => executeSingleToolCall(toolExecutor, call))
      );
      toolCallsCount += calls.length;

      const isFinalToolRound = step + 1 >= maxSteps;

      if (modelSpec.protocol === "anthropic-messages") {
        state.messages.push({
          role: "assistant",
          content: parsed.assistantBlocks,
        });
        const userBlocks = calls.map((call, idx) => ({
          type: "tool_result",
          tool_use_id: call.id,
          content: outputs[idx],
        }));
        if (isFinalToolRound) {
          userBlocks.push({ type: "text", text: FINAL_STEP_INSTRUCTION });
        }
        state.messages.push({ role: "user", content: userBlocks });
      } else if (modelSpec.protocol === "openai-responses") {
        state.input.push(...parsed.outputItems);
        for (let idx = 0; idx < calls.length; idx += 1) {
          state.input.push({
            type: "function_call_output",
            call_id: calls[idx].callId,
            output: outputs[idx],
          });
        }
        if (isFinalToolRound) {
          state.input.push({ role: "user", content: FINAL_STEP_INSTRUCTION });
        }
      } else if (modelSpec.protocol === "openai-chat") {
        state.messages.push({
          role: "assistant",
          content: parsed.text || null,
          tool_calls: parsed.assistantToolCalls,
        });
        for (let idx = 0; idx < calls.length; idx += 1) {
          state.messages.push({
            role: "tool",
            tool_call_id: calls[idx].id,
            content: outputs[idx],
          });
        }
        if (isFinalToolRound) {
          state.messages.push({
            role: "user",
            content: FINAL_STEP_INSTRUCTION,
          });
        }
      }

      if (isFinalToolRound) {
        const finalTurn = await sendTurn({
          systemPrompt: baseSystemPrompt,
          includeTools: false,
          state,
          allowTextToolFallback: false,
        });
        if (!finalTurn.ok) {
          return fail(finalTurn.error);
        }
        return {
          ok: true,
          model: modelName,
          modelId,
          content: finalTurn.parsed.text,
          latencyMs: elapsedMs(),
          toolCallsCount,
          error: null,
        };
      }
    }

    // Prompt-guided <tool_call> fallback loop for openai-chat endpoints rejecting `tools`
    if (textToolMode) {
      const toolSystemBlock = buildTextToolInstructions(definitions);
      const combinedSystem = baseSystemPrompt
        ? `${baseSystemPrompt}\n\n${toolSystemBlock}`
        : toolSystemBlock;
      const textState = {
        messages: [
          { role: "system", content: combinedSystem },
          { role: "user", content: prompt },
        ],
      };

      for (let step = 0; step < maxSteps; step += 1) {
        const turn = await sendTurn({
          systemPrompt: combinedSystem,
          includeTools: false,
          state: textState,
          allowTextToolFallback: false,
        });
        if (!turn.ok) {
          return fail(turn.error);
        }

        const assistantText = turn.parsed.text;
        const calls = parseTextToolCalls(assistantText);
        if (calls.length === 0) {
          return {
            ok: true,
            model: modelName,
            modelId,
            content: assistantText,
            latencyMs: elapsedMs(),
            toolCallsCount,
            error: null,
          };
        }

        const outputs = await Promise.all(
          calls.map((call) => executeSingleToolCall(toolExecutor, call))
        );
        toolCallsCount += calls.length;

        textState.messages.push({
          role: "assistant",
          content: assistantText,
        });

        const formattedResults = calls
          .map((call, idx) => {
            const safeName =
              String(call.name || "unknown").replace(/["<>&]/g, "") || "unknown";
            return `<tool_result name="${safeName}">\n${outputs[idx]}\n</tool_result>`;
          })
          .join("\n\n");

        const isFinalToolRound = step + 1 >= maxSteps;
        textState.messages.push({
          role: "user",
          content: isFinalToolRound
            ? `${formattedResults}\n\n${FINAL_STEP_INSTRUCTION}`
            : formattedResults,
        });

        if (isFinalToolRound) {
          const finalTurn = await sendTurn({
            systemPrompt: combinedSystem,
            includeTools: false,
            state: textState,
            allowTextToolFallback: false,
          });
          if (!finalTurn.ok) {
            return fail(finalTurn.error);
          }
          const cleaned = finalTurn.parsed.text
            .replace(/<tool_call>[\s\S]*?<\/tool_call>/g, "")
            .trim();
          return {
            ok: true,
            model: modelName,
            modelId,
            content: cleaned || finalTurn.parsed.text,
            latencyMs: elapsedMs(),
            toolCallsCount,
            error: null,
          };
        }
      }
    }

    return fail("Unexpected end of tool loop");
  } catch (err) {
    return fail(formatCaughtError(err, timeoutMs));
  }
}
