/** Pure functions to translate between OpenAI-style and Anthropic Messages API. No network. */
import { maxTokensFromEnv } from "./agent.ts";

/** The OpenAI-style body that chat() already builds. */
export interface OpenAIBody {
  model: string;
  messages: any[];
  tools?: any[];
  tool_choice?: any;
  max_tokens?: number;
  temperature?: number;
  stream?: boolean;
}

/** Convert OpenAI-style body to Anthropic Messages API body. */
export function toMessagesRequest(body: OpenAIBody, env: Record<string, string | undefined> = process.env): any {
  const { model, messages, tools, tool_choice, max_tokens, temperature, stream } = body;

  // System messages before the first non-system message become system blocks
  const systemBlocks: any[] = [];
  const nonSystemMessages: any[] = [];
  let seenNonSystem = false;
  for (const m of messages) {
    if (m.role === "system" && !seenNonSystem) {
      const text = typeof m.content === "string" ? m.content : "";
      if (text.trim()) systemBlocks.push({ type: "text", text });
    } else {
      seenNonSystem = true;
      nonSystemMessages.push(m);
    }
  }

  // Convert remaining messages to Anthropic format: tool results and later system notes go in user messages
  const anthropicMessages: any[] = [];
  let currentMsg: { role: string; content: any[] } | null = null;
  const push = (role: string, blocks: any[]) => {
    if (currentMsg && currentMsg.role === role) currentMsg.content.push(...blocks); // Anthropic requires alternating roles: merge
    else { if (currentMsg) anthropicMessages.push(currentMsg); currentMsg = { role, content: blocks }; }
  };
  for (const m of nonSystemMessages) {
    const role = m.role === "assistant" ? "assistant" : "user"; // tool results and later system notes are user-side
    push(role, messageToBlocks(m));
  }
  if (currentMsg) anthropicMessages.push(currentMsg);

  // If the first message is not a user message, put one before it (Anthropic requires the conversation to start with user)
  if (anthropicMessages.length > 0 && anthropicMessages[0].role !== "user") {
    anthropicMessages.unshift({ role: "user", content: [{ type: "text", text: "[conversation start]" }] });
  }

  // Ensure no empty messages
  for (const msg of anthropicMessages) {
    if (!msg.content || msg.content.length === 0) {
      msg.content = [{ type: "text", text: "(empty)" }];
    }
    // Remove empty/whitespace-only text blocks
    msg.content = msg.content.filter((b: any) => !(b.type === "text" && !b.text.trim()));
    if (msg.content.length === 0) {
      msg.content = [{ type: "text", text: "(empty)" }];
    }
  }

  // Build tools array
  const anthropicTools = tools?.filter((t: any) => t.type === "function").map((t: any) => ({
    name: t.function.name,
    description: t.function.description || "",
    input_schema: t.function.parameters,
  })) || [];

  // Build tool_choice
  let anthropicToolChoice: any;
  if (tool_choice === "auto") anthropicToolChoice = { type: "auto" };
  else if (tool_choice === "none") anthropicToolChoice = { type: "none" };
  else if (tool_choice === "required") anthropicToolChoice = { type: "any" };
  else if (tool_choice?.type === "function" && tool_choice.function?.name) {
    anthropicToolChoice = { type: "tool", name: tool_choice.function.name };
  }
  // else undefined (absent)

  // Determine max_tokens
  let finalMaxTokens = max_tokens;
  if (finalMaxTokens === undefined) {
    finalMaxTokens = maxTokensFromEnv(env);
  }
  if (finalMaxTokens === undefined) {
    finalMaxTokens = 32000;
  }

  // Build the request body
  const request: any = {
    model,
    max_tokens: finalMaxTokens,
    messages: anthropicMessages,
  };

  if (systemBlocks.length > 0) request.system = systemBlocks;
  if (anthropicTools.length > 0) request.tools = anthropicTools;
  if (anthropicToolChoice !== undefined) request.tool_choice = anthropicToolChoice;
  if (stream) request.stream = true;

  // Add cache_control markers (at most 3)
  addCacheMarkers(request);

  return request;
}

/** Convert a single OpenAI message to Anthropic content blocks. */
function messageToBlocks(m: any): any[] {
  const blocks: any[] = [];

  if (m.role === "user") {
    if (typeof m.content === "string") {
      if (m.content.trim()) blocks.push({ type: "text", text: m.content });
    } else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (part.type === "text" && part.text?.trim()) {
          blocks.push({ type: "text", text: part.text });
        } else if (part.type === "image_url" && part.image_url?.url) {
          const url = part.image_url.url;
          if (url.startsWith("data:")) {
            // data:<media>;base64,<data>
            const match = url.match(/^data:([^;]+);base64,(.+)$/);
            if (match) {
              blocks.push({
                type: "image",
                source: { type: "base64", media_type: match[1], data: match[2] },
              });
            }
          } else if (url.startsWith("http://") || url.startsWith("https://")) {
            blocks.push({ type: "image", source: { type: "url", url } });
          }
        }
      }
    }
  } else if (m.role === "assistant") {
    if (typeof m.content === "string" && m.content.trim()) {
      blocks.push({ type: "text", text: m.content });
    }
    if (Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        let input: any;
        try {
          input = JSON.parse(tc.function?.arguments || "{}");
          if (typeof input !== "object" || input === null || Array.isArray(input)) {
            input = { _unparsed: tc.function?.arguments || "" };
          }
        } catch {
          input = { _unparsed: tc.function?.arguments || "" };
        }
        blocks.push({
          type: "tool_use",
          id: tc.id,
          name: tc.function?.name,
          input,
        });
      }
    }
  } else if (m.role === "tool") {
    // tool results become tool_result blocks in a user message
    blocks.push({
      type: "tool_result",
      tool_use_id: m.tool_call_id,
      content: String(m.content || "").trim() ? String(m.content) : "(empty)",
    });
  } else if (m.role === "system") {
    // System message that came after first non-system: becomes user text block
    const text = typeof m.content === "string" ? m.content : "";
    if (text.trim()) blocks.push({ type: "text", text: `[system note] ${text}` });
  }

  return blocks;
}

/** Add cache_control markers at up to 3 positions. */
function addCacheMarkers(request: any): void {
  const markers: { msgIdx: number; blockIdx: number }[] = [];

  // (a) Last system block
  if (request.system && request.system.length > 0) {
    markers.push({ msgIdx: -1, blockIdx: request.system.length - 1 }); // -1 means system array
  }

  // (b) Last block of the LAST message
  if (request.messages.length > 0) {
    const lastMsg = request.messages[request.messages.length - 1];
    if (lastMsg.content && lastMsg.content.length > 0) {
      markers.push({ msgIdx: request.messages.length - 1, blockIdx: lastMsg.content.length - 1 });
    }
  }

  // (c) Last block of the last user message before the last assistant message
  let lastAssistantIdx = -1;
  for (let i = request.messages.length - 1; i >= 0; i--) {
    if (request.messages[i].role === "assistant") {
      lastAssistantIdx = i;
      break;
    }
  }
  if (lastAssistantIdx > 0) {
    // Find last user message before that assistant
    for (let i = lastAssistantIdx - 1; i >= 0; i--) {
      if (request.messages[i].role === "user") {
        const msg = request.messages[i];
        if (msg.content && msg.content.length > 0) {
          const blockIdx = msg.content.length - 1;
          // Skip if same as (b)
          const isSameAsB = markers.some(m => m.msgIdx === i && m.blockIdx === blockIdx);
          if (!isSameAsB) {
            markers.push({ msgIdx: i, blockIdx });
          }
        }
        break;
      }
    }
  }

  // Apply markers (max 3)
  for (const m of markers.slice(0, 3)) {
    if (m.msgIdx === -1) {
      request.system[m.blockIdx].cache_control = { type: "ephemeral" };
    } else {
      request.messages[m.msgIdx].content[m.blockIdx].cache_control = { type: "ephemeral" };
    }
  }
}

/** Convert Anthropic Messages API response to OpenAI shape. */
export function fromMessagesResponse(json: any): any {
  const contentBlocks = json.content || [];

  let textContent = "";
  const toolCalls: any[] = [];

  for (const block of contentBlocks) {
    if (block.type === "text") {
      textContent += block.text;
    } else if (block.type === "tool_use") {
      toolCalls.push({
        id: block.id,
        type: "function",
        function: {
          name: block.name,
          arguments: JSON.stringify(block.input),
        },
      });
    }
    // Ignore thinking blocks
  }

  const usage = json.usage || {};
  const inputTokens = usage.input_tokens || 0;
  const cacheCreation = usage.cache_creation_input_tokens || 0;
  const cacheRead = usage.cache_read_input_tokens || 0;
  const outputTokens = usage.output_tokens || 0;

  return {
    model: json.model,
    choices: [{
      message: {
        role: "assistant",
        content: textContent,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      },
    }],
    usage: {
      prompt_tokens: inputTokens + cacheCreation + cacheRead,
      completion_tokens: outputTokens,
      total_tokens: inputTokens + cacheCreation + cacheRead + outputTokens,
      cache_read_input_tokens: cacheRead,
      cache_creation_input_tokens: cacheCreation,
    },
  };
}

/** Read Anthropic SSE stream and call onText for each text delta. Returns OpenAI shape. */
export async function readMessagesSSE(body: ReadableStream<Uint8Array>, onText: (s: string) => void): Promise<any> {
  const rd = body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let content = "";
  let streamed = false;
  let model = "";
  let usage: any = {};
  let currentToolUse: any = null;
  let partialJson = "";
  const toolCalls: any[] = [];

  const handleEvent = (eventType: string, data: string) => {
    if (!eventType) {
      // No event: line — use the type field inside the data JSON
      try { eventType = JSON.parse(data)?.type || ""; } catch {}
    }
    if (eventType === "ping" || !eventType) return;
    if (eventType === "error") {
      let err: any; try { err = JSON.parse(data); } catch {}
      throw new Error(err?.error?.message ?? "Anthropic stream error: " + data);
    }

    let j: any;
    try {
      j = JSON.parse(data);
    } catch {
      return;
    }

    if (eventType === "message_start") {
      if (j.message?.usage) usage = { ...j.message.usage };
      if (j.message?.model) model = j.message.model;
    } else if (eventType === "content_block_start") {
      if (j.content_block?.type === "tool_use") {
        currentToolUse = {
          id: j.content_block.id,
          name: j.content_block.name,
          input: "",
        };
        partialJson = "";
      }
    } else if (eventType === "content_block_delta") {
      if (j.delta?.type === "text_delta" && j.delta.text) {
        content += j.delta.text;
        onText(j.delta.text);
        streamed = true;
      } else if (j.delta?.type === "input_json_delta" && j.delta.partial_json) {
        partialJson += j.delta.partial_json;
      }
    } else if (eventType === "content_block_stop") {
      if (currentToolUse) {
        let input: any;
        try {
          input = JSON.parse(partialJson || "{}");
          if (typeof input !== "object" || input === null || Array.isArray(input)) {
            input = { _unparsed: partialJson };
          }
        } catch {
          input = { _unparsed: partialJson };
        }
        toolCalls.push({
          id: currentToolUse.id,
          type: "function",
          function: {
            name: currentToolUse.name,
            arguments: JSON.stringify(input),
          },
        });
        currentToolUse = null;
        partialJson = "";
      }
    } else if (eventType === "message_delta") {
      if (j.usage?.output_tokens !== undefined) {
        usage.output_tokens = j.usage.output_tokens; // cumulative, keep last
      }
    }
  };

  for (;;) {
    const { done, value } = await rd.read();
    if (done) break;
    buf = (buf + dec.decode(value, { stream: true })).replace(/\r\n/g, "\n"); // a \r\n split across two chunks is joined first
    let i: number;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const chunk = buf.slice(0, i);
      buf = buf.slice(i + 2);
      // Parse SSE chunk
      let eventType = "";
      let eventData = "";
      for (const line of chunk.split("\n")) {
        if (line.startsWith("event:")) eventType = line.slice(6).trim();
        else if (line.startsWith("data:")) eventData = line.slice(5).trim();
      }
      if (eventData) handleEvent(eventType, eventData);
    }
  }
  if (buf.trim()) {
    // Handle remaining
    let eventType = "";
    let eventData = "";
    for (const line of buf.split("\n")) {
      if (line.startsWith("event:")) eventType = line.slice(6).trim();
      else if (line.startsWith("data:")) eventData = line.slice(5).trim();
    }
    if (eventData) handleEvent(eventType, eventData);
  }

  // Finalize any pending tool use
  if (currentToolUse) {
    let input: any;
    try {
      input = JSON.parse(partialJson || "{}");
      if (typeof input !== "object" || input === null || Array.isArray(input)) {
        input = { _unparsed: partialJson };
      }
    } catch {
      input = { _unparsed: partialJson };
    }
    toolCalls.push({
      id: currentToolUse.id,
      type: "function",
      function: {
        name: currentToolUse.name,
        arguments: JSON.stringify(input),
      },
    });
  }

  const inputTokens = usage.input_tokens || 0;
  const cacheCreation = usage.cache_creation_input_tokens || 0;
  const cacheRead = usage.cache_read_input_tokens || 0;
  const outputTokens = usage.output_tokens || 0;

  return {
    choices: [{
      message: {
        role: "assistant",
        content,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      },
    }],
    usage: {
      prompt_tokens: inputTokens + cacheCreation + cacheRead,
      completion_tokens: outputTokens,
      total_tokens: inputTokens + cacheCreation + cacheRead + outputTokens,
      cache_read_input_tokens: cacheRead,
      cache_creation_input_tokens: cacheCreation,
    },
    __streamed: streamed,
    __model: model,
  };
}