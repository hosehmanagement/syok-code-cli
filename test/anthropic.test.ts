import { test, expect } from "bun:test";
import { toMessagesRequest, fromMessagesResponse, readMessagesSSE } from "../src/anthropic.ts";
import { runAgent, askModel } from "../src/agent.ts";
import { doctor } from "../src/doctor.ts";
import { tmpProject } from "./helpers.ts";

type Reply = { message?: any; sse?: string; headers?: Record<string, string> };

function standInMessages(script: Array<Reply | ((req: any) => Reply)>) {
  const seen: { path: string; auth: string | null; apikey: string | null; body: any }[] = []; let i = 0;
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (req) => {
    const u = new URL(req.url); const body = req.method === "POST" ? await req.json() : undefined;
    seen.push({ path: u.pathname, auth: req.headers.get("authorization"), apikey: req.headers.get("x-api-key"), body });
    if (u.pathname !== "/v1/messages") return Response.json({ type: "error", error: { type: "not_found_error", message: "Not found" } }, { status: 404 });
    const step = script[Math.min(i++, script.length - 1)]; const r = typeof step === "function" ? step(body) : step;
    if (r.sse) return new Response(r.sse, { headers: { "content-type": "text/event-stream", ...(r.headers || {}) } });
    return Response.json({ id: "msg_1", type: "message", role: "assistant", model: body.model, content: r.message?.content || [], usage: { input_tokens: 100, cache_creation_input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 20 } }, { headers: r.headers || {} });
  } });
  const local = `http://127.0.0.1:${s.port}`;
  const anthropicFetch = ((u: any, o: any) => fetch(String(u).replace(/^https:\/\/api\.anthropic\.com/, local), o)) as typeof fetch;
  return { local, seen, anthropicFetch, stop: () => s.stop(true) };
}

async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const old: Record<string, string | undefined> = {}; for (const k of Object.keys(vars)) { old[k] = process.env[k]; if (vars[k] === undefined) delete process.env[k]; else process.env[k] = vars[k]; }
  try { return await fn(); } finally { for (const k of Object.keys(old)) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; } }
}

test("toMessagesRequest: fixture conversation converts to exact expected JSON", () => {
  const body = {
    model: "claude-sonnet-5",
    messages: [
      { role: "system", content: "You are a helpful assistant." },
      { role: "user", content: "Hello" },
      { role: "assistant", content: "Hi there!", tool_calls: [
        { id: "toolu_1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "a.txt" }) } },
        { id: "toolu_2", type: "function", function: { name: "write_file", arguments: JSON.stringify({ path: "b.txt", content: "hello" }) } },
      ]},
      { role: "tool", tool_call_id: "toolu_1", content: "file content" },
      { role: "tool", tool_call_id: "toolu_2", content: "ok" },
      { role: "user", content: [{ type: "text", text: "See this:" }, { type: "image_url", image_url: { url: "data:image/png;base64,abc123" } }] },
      { role: "system", content: "Later system note" },
    ],
    tools: [{ type: "function", function: { name: "read_file", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } }],
    tool_choice: "auto",
    max_tokens: 4096,
    temperature: 0.2,
    stream: false,
  };
  const result = toMessagesRequest(body, {});
  expect(result.model).toBe("claude-sonnet-5");
  expect(result.max_tokens).toBe(4096);
  expect("temperature" in result).toBe(false);
  expect(result.system).toEqual([{ type: "text", text: "You are a helpful assistant.", cache_control: { type: "ephemeral" } }]);
  expect(result.tools).toEqual([{ name: "read_file", description: "Read a file", input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }]);
  expect(result.tool_choice).toEqual({ type: "auto" });
  // Messages: user, assistant, user (merged tool results + image + system note)
  expect(result.messages.length).toBe(3);
  expect(result.messages[0].role).toBe("user");
  expect(result.messages[0].content).toEqual([{ type: "text", text: "Hello", cache_control: { type: "ephemeral" } }]);
  expect(result.messages[1].role).toBe("assistant");
  expect(result.messages[1].content[0]).toEqual({ type: "text", text: "Hi there!" });
  expect(result.messages[1].content[1].type).toBe("tool_use");
  expect(result.messages[1].content[1].id).toBe("toolu_1");
  expect(result.messages[1].content[1].name).toBe("read_file");
  expect(result.messages[1].content[2].type).toBe("tool_use");
  expect(result.messages[1].content[2].id).toBe("toolu_2");
  expect(result.messages[1].content[2].name).toBe("write_file");
  expect(result.messages[2].role).toBe("user");
  expect(result.messages[2].content.length).toBe(5);
  expect(result.messages[2].content[0]).toEqual({ type: "tool_result", tool_use_id: "toolu_1", content: "file content" });
  expect(result.messages[2].content[1]).toEqual({ type: "tool_result", tool_use_id: "toolu_2", content: "ok" });
  expect(result.messages[2].content[2]).toEqual({ type: "text", text: "See this:" });
  expect(result.messages[2].content[3]).toEqual({ type: "image", source: { type: "base64", media_type: "image/png", data: "abc123" } });
  expect(result.messages[2].content[4]).toEqual({ type: "text", text: "[system note] Later system note", cache_control: { type: "ephemeral" } });
});

test("toMessagesRequest: cache markers at exactly 3 places on long conversation", () => {
  const messages: any[] = [
    { role: "system", content: "System 1" },
    { role: "system", content: "System 2" },
    { role: "user", content: "User 1" },
    { role: "assistant", content: "Assistant 1" },
    { role: "user", content: "User 2" },
    { role: "assistant", content: "Assistant 2" },
    { role: "user", content: "User 3" },
    { role: "assistant", content: "Assistant 3" },
    { role: "user", content: "User 4" },
  ];
  const body = { model: "claude-sonnet-5", messages, max_tokens: 1000 };
  const result = toMessagesRequest(body, {});
  // Count cache_control markers
  let markers = 0;
  if (result.system) for (const b of result.system) if (b.cache_control) markers++;
  for (const m of result.messages) for (const b of m.content) if (b.cache_control) markers++;
  expect(markers).toBe(3);
  // (a) last system block
  expect(result.system[1].cache_control).toEqual({ type: "ephemeral" });
  // (b) last block of last message
  expect(result.messages[result.messages.length - 1].content[result.messages[result.messages.length - 1].content.length - 1].cache_control).toEqual({ type: "ephemeral" });
  // (c) last block of last user message before last assistant
  const lastAssistantIdx = result.messages.findLastIndex(m => m.role === "assistant");
  const lastUserBefore = result.messages.slice(0, lastAssistantIdx).findLastIndex(m => m.role === "user");
  expect(result.messages[lastUserBefore].content[result.messages[lastUserBefore].content.length - 1].cache_control).toEqual({ type: "ephemeral" });
});

test("toMessagesRequest: only 2 markers when no earlier user turn", () => {
  const messages: any[] = [
    { role: "system", content: "System 1" },
    { role: "user", content: "User 1" },
  ];
  const body = { model: "claude-sonnet-5", messages, max_tokens: 1000 };
  const result = toMessagesRequest(body, {});
  let markers = 0;
  if (result.system) for (const b of result.system) if (b.cache_control) markers++;
  for (const m of result.messages) for (const b of m.content) if (b.cache_control) markers++;
  expect(markers).toBe(2);
});

test("toMessagesRequest: never more than 3 markers", () => {
  const messages: any[] = [
    { role: "system", content: "S1" },
    { role: "system", content: "S2" },
    { role: "system", content: "S3" },
    { role: "user", content: "U1" },
    { role: "assistant", content: "A1" },
    { role: "user", content: "U2" },
    { role: "assistant", content: "A2" },
    { role: "user", content: "U3" },
    { role: "assistant", content: "A3" },
    { role: "user", content: "U4" },
    { role: "assistant", content: "A4" },
    { role: "user", content: "U5" },
  ];
  const body = { model: "claude-sonnet-5", messages, max_tokens: 1000 };
  const result = toMessagesRequest(body, {});
  let markers = 0;
  if (result.system) for (const b of result.system) if (b.cache_control) markers++;
  for (const m of result.messages) for (const b of m.content) if (b.cache_control) markers++;
  expect(markers).toBeLessThanOrEqual(3);
});

test("fromMessagesResponse: text + tool_use + usage with cache fields gives exact expected object", () => {
  const json = {
    model: "claude-sonnet-5",
    content: [
      { type: "text", text: "Here is the answer." },
      { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "a.txt" } },
    ],
    usage: { input_tokens: 100, cache_creation_input_tokens: 20, cache_read_input_tokens: 30, output_tokens: 50 },
  };
  const result = fromMessagesResponse(json);
  expect(result).toEqual({
    model: "claude-sonnet-5",
    choices: [{
      message: {
        role: "assistant",
        content: "Here is the answer.",
        tool_calls: [{ id: "toolu_1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "a.txt" }) } }],
      },
    }],
    usage: {
      prompt_tokens: 150, // 100 + 20 + 30
      completion_tokens: 50,
      total_tokens: 200,
      cache_read_input_tokens: 30,
      cache_creation_input_tokens: 20,
    },
  });
});

test("readMessagesSSE: recorded stream with text, tool_use split over input_json_delta, message_delta usage gives right result", async () => {
  const chunk = (event: string, data: any) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  const stream = 
    chunk("message_start", { message: { id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-5", content: [], usage: { input_tokens: 100, cache_creation_input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 0 } } }) +
    chunk("content_block_start", { index: 0, content_block: { type: "text", text: "" } }) +
    chunk("content_block_delta", { index: 0, delta: { type: "text_delta", text: "Hello " } }) +
    chunk("content_block_delta", { index: 0, delta: { type: "text_delta", text: "world" } }) +
    chunk("content_block_stop", { index: 0 }) +
    chunk("content_block_start", { index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "read_file", input: {} } }) +
    chunk("content_block_delta", { index: 1, delta: { type: "input_json_delta", partial_json: '{"path"' } }) +
    chunk("content_block_delta", { index: 1, delta: { type: "input_json_delta", partial_json: ': "a.txt"}' } }) +
    chunk("content_block_stop", { index: 1 }) +
    chunk("message_delta", { delta: { stop_reason: "tool_use" }, usage: { output_tokens: 50 } }) +
    "data: [DONE]\n\n";
  const body = new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(stream)); controller.close(); },
  });
  let streamed = "";
  const result = await readMessagesSSE(body, (s) => { streamed += s; });
  expect(streamed).toBe("Hello world");
  expect(result.__streamed).toBe(true);
  expect(result.__model).toBe("claude-sonnet-5");
  expect(result.choices[0].message.content).toBe("Hello world");
  expect(result.choices[0].message.tool_calls).toEqual([{ id: "toolu_1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "a.txt" }) } }]);
  expect(result.usage).toEqual({
    prompt_tokens: 115, // 100 + 10 + 5
    completion_tokens: 50,
    total_tokens: 165,
    cache_read_input_tokens: 5,
    cache_creation_input_tokens: 10,
  });
});

test("readMessagesSSE: error event throws", async () => {
  const chunk = (event: string, data: any) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  const stream = chunk("error", { error: { type: "overloaded_error", message: "Overloaded" } });
  const body = new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(stream)); controller.close(); },
  });
  await expect(readMessagesSSE(body, () => {})).rejects.toThrow("Overloaded");
});

test("full runAgent tool round trip against local stand-in for /v1/messages", async () => {
  const d = tmpProject({ "a.txt": "hello from a\n" });
  const s = standInMessages([
    { message: { content: [{ type: "text", text: "" }, { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "a.txt" } }] } },
    (req) => {
      const tool = req.messages.find((m: any) => m.role === "user" && m.content.some((b: any) => b.type === "tool_result"));
      return { message: tool && tool.content.some((b: any) => b.tool_use_id === "toolu_1" && b.content.includes("hello from a")) ? { content: [{ type: "text", text: "done" }] } : { content: [{ type: "text", text: "tool result missing" }] } };
    },
  ]);
  try {
    const r = await withEnv({ SYOK_ANTHROPIC_COMPAT: undefined }, () => runAgent({ root: d, task: "read a.txt", base: "https://api.anthropic.com", key: "sk-ant-test", model: "claude-sonnet-5", mode: "auto", fetchImpl: s.anthropicFetch, noSummary: true }));
  expect(r.stopped).toBe("answered");
    expect(r.summary).toBe("done");
    expect(r.steps).toBe(2);
    const sent = s.seen.filter((x) => x.path === "/v1/messages").map((x) => x.body);
    expect(sent.length).toBe(2);
    for (const b of sent) {
      expect(b.model).toBe("claude-sonnet-5");
      expect(b.max_tokens).toBe(32000);
      expect("temperature" in b).toBe(false);
      expect(b.tools.length).toBeGreaterThan(5);
    }
    expect(s.seen.every((x) => x.auth === null)).toBe(true); // no authorization header
    expect(s.seen.every((x) => x.apikey === "sk-ant-test")).toBe(true); // the key goes in x-api-key
  expect(r.usage.by).toEqual({ "anthropic / claude-sonnet-5": { steps: 2, input: 230, output: 40, cacheRead: 10, cacheWrite: 20 } }); // (100+10+5) per call
  expect(r.usage.cacheRead === 10).toBe(true);
  expect(r.usage.cacheWrite === 20).toBe(true);
  } finally { s.stop(); }
});

test("full runAgent tool round trip with streaming", async () => {
  const d = tmpProject({});
  const chunk = (event: string, data: any) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  const sse1 = 
    chunk("message_start", { message: { id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-5", content: [], usage: { input_tokens: 100, cache_creation_input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 0 } } }) +
    chunk("content_block_start", { index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "read_file", input: {} } }) +
    chunk("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: '{"path": "a.txt"}' } }) +
    chunk("content_block_stop", { index: 0 }) +
    chunk("message_delta", { delta: { stop_reason: "tool_use" }, usage: { output_tokens: 20 } }) +
    "data: [DONE]\n\n";
  const sse2 = 
    chunk("message_start", { message: { id: "msg_2", type: "message", role: "assistant", model: "claude-sonnet-5", content: [], usage: { input_tokens: 100, cache_creation_input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 0 } } }) +
    chunk("content_block_start", { index: 0, content_block: { type: "text", text: "" } }) +
    chunk("content_block_delta", { index: 0, delta: { type: "text_delta", text: "done" } }) +
    chunk("content_block_stop", { index: 0 }) +
    chunk("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 10 } }) +
    "data: [DONE]\n\n";
  const s = standInMessages([{ sse: sse1 }, { sse: sse2 }]);
  try {
    let streamed = "";
    const r = await withEnv({ SYOK_ANTHROPIC_COMPAT: undefined }, () => runAgent({ root: d, task: "read a.txt", base: "https://api.anthropic.com", key: "sk-ant-test", model: "claude-sonnet-5", mode: "auto", fetchImpl: s.anthropicFetch, onToken: (t) => { streamed += t; }, noSummary: true }));
    expect(r.stopped).toBe("answered");
    expect(streamed).toContain("done");
    const sent = s.seen.filter((x) => x.path === "/v1/messages").map((x) => x.body);
    expect(sent.length).toBe(2);
    expect(sent[0].stream).toBe(true);
    expect(sent[1].stream).toBe(true);
  } finally { s.stop(); }
});

test("askModel one-question call uses /v1/messages", async () => {
  const s = standInMessages([{ message: { content: [{ type: "text", text: "a summary" }] } }]);
  try {
    const out = await withEnv({ SYOK_ANTHROPIC_COMPAT: undefined }, () => askModel("https://api.anthropic.com", "sk-ant-test", "claude-sonnet-5", "summarize", s.anthropicFetch));
    expect(out).toBe("a summary");
    const sent = s.seen.filter((x) => x.path === "/v1/messages").map((x) => x.body);
    expect(sent.length).toBe(1);
    expect(sent[0].model).toBe("claude-sonnet-5");
    expect(sent[0].max_tokens).toBe(32000);
    expect("temperature" in sent[0]).toBe(false);
  } finally { s.stop(); }
});

test("SYOK_MAX_TOKENS=8192 sends max_tokens 8192", async () => {
  const d = tmpProject({});
  const s = standInMessages([{ message: { content: [{ type: "text", text: "ok" }] } }]);
  try {
    await withEnv({ SYOK_MAX_TOKENS: "8192", SYOK_ANTHROPIC_COMPAT: undefined }, () => runAgent({ root: d, task: "t", base: "https://api.anthropic.com", key: "k", model: "claude-sonnet-5", fetchImpl: s.anthropicFetch, noSummary: true }));
    const sent = s.seen.filter((x) => x.path === "/v1/messages").map((x) => x.body);
    expect(sent[0].max_tokens).toBe(8192);
  } finally { s.stop(); }
});

test("toMessagesRequest: empty or whitespace-only tool result content becomes (empty)", () => {
const body = { model: "claude-sonnet-5", max_tokens: 100, messages: [
  { role: "user", content: "hi" },
  { role: "assistant", content: "", tool_calls: [{ id: "toolu_1", type: "function", function: { name: "read_file", arguments: "{}" } }] },
  { role: "tool", tool_call_id: "toolu_1", content: "" },
  { role: "assistant", content: "", tool_calls: [{ id: "toolu_2", type: "function", function: { name: "read_file", arguments: "{}" } }] },
  { role: "tool", tool_call_id: "toolu_2", content: "   \n\t" },
] };
const result = toMessagesRequest(body, {});
const toolResults = result.messages.flatMap((m: any) => m.content).filter((b: any) => b.type === "tool_result").map((b: any) => ({ type: b.type, tool_use_id: b.tool_use_id, content: b.content }));
expect(toolResults).toEqual([
  { type: "tool_result", tool_use_id: "toolu_1", content: "(empty)" },
  { type: "tool_result", tool_use_id: "toolu_2", content: "(empty)" },
]);
});

test("readMessagesSSE: splits events on \\r\\n blank lines", async () => {
const stream = "event: message_start\r\ndata: " + JSON.stringify({ message: { model: "claude-sonnet-5", usage: { input_tokens: 10, output_tokens: 0 } } }) + "\r\n\r\n" +
  "event: content_block_delta\r\ndata: " + JSON.stringify({ delta: { type: "text_delta", text: "hi" } }) + "\r\n\r\n";
const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(stream)); c.close(); } });
let streamed = "";
const result = await readMessagesSSE(body, (s) => { streamed += s; });
expect(streamed).toBe("hi");
expect(result.__model).toBe("claude-sonnet-5");
});

test("readMessagesSSE: event with no event: line uses the type field in its data JSON", async () => {
const stream = "data: " + JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "yo" } }) + "\n\n";
const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(stream)); c.close(); } });
let streamed = "";
await readMessagesSSE(body, (s) => { streamed += s; });
expect(streamed).toBe("yo");
});

test("readMessagesSSE: error event throws the server's error.message; non-JSON data uses the raw text", async () => {
const mk = (data: string) => new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("event: error\ndata: " + data + "\n\n")); c.close(); } });
await expect(readMessagesSSE(mk(JSON.stringify({ error: { type: "overloaded_error", message: "Overloaded" } })), () => {})).rejects.toThrow("Overloaded");
await expect(readMessagesSSE(mk("not json"), () => {})).rejects.toThrow("Anthropic stream error: not json");
});

test("readMessagesSSE: __streamed is false for a tool-only answer", async () => {
const chunk = (event: string, data: any) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const stream =
  chunk("message_start", { message: { model: "claude-sonnet-5", usage: { input_tokens: 10, output_tokens: 0 } } }) +
  chunk("content_block_start", { index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "read_file", input: {} } }) +
  chunk("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: "{}" } }) +
  chunk("content_block_stop", { index: 0 }) +
  chunk("message_delta", { delta: {}, usage: { output_tokens: 5 } });
const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(stream)); c.close(); } });
const result = await readMessagesSSE(body, () => {});
expect(result.__streamed).toBe(false);
expect(result.choices[0].message.tool_calls.length).toBe(1);
});

test("syok doctor on the new path: AI answer goes to /v1/messages with x-api-key and no authorization", async () => {
const d = tmpProject({});
const s = standInMessages([{ message: { content: [{ type: "text", text: "OK" }] } }]);
const models = (inner: typeof fetch) => (async (u: any, o: any) => (String(u).endsWith("/v1/models") ? Response.json({ data: [{ id: "claude-sonnet-5" }] }) : inner(u, o))) as typeof fetch;
try {
  const r = await withEnv({ SYOK_ANTHROPIC_COMPAT: undefined }, () => doctor({ base: "https://api.anthropic.com", key: "sk-ant-test", model: "claude-sonnet-5", root: d, has: () => true, platform: "linux", fetchImpl: models(s.anthropicFetch) }));
  const line = r.lines.find((l) => l.name === "AI answer");
  expect(line?.level).toBe("ok");
  expect(line?.detail).toContain("OK");
  const msgs = s.seen.filter((x) => x.path === "/v1/messages");
  expect(msgs.length).toBe(1);
  expect(msgs[0].apikey).toBe("sk-ant-test");
  expect(msgs[0].auth).toBeNull();
  expect(msgs[0].body.max_tokens).toBe(16);
} finally { s.stop(); }
});
test("readMessagesSSE: a \\r\\n split across two network chunks still ends the event", async () => {
  const ev = (o: any) => "event: " + o.type + "\r\ndata: " + JSON.stringify(o) + "\r\n\r\n";
  const all = ev({ type: "message_start", message: { model: "claude-sonnet-5", usage: { input_tokens: 5, output_tokens: 1 } } }) + ev({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) + ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hi" } }) + ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: " there" } }) + ev({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } });
  // cut every "\r\n" between its \r and its \n, so each chunk ends with a lone \r
  const parts = all.split("\n").flatMap((x, i, a) => (i < a.length - 1 ? [x, "\n"] : [x])).filter((x) => x !== "");
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({ start(c) { for (const p of parts) c.enqueue(enc.encode(p)); c.close(); } });
  let seen = ""; const r = await readMessagesSSE(body, (t) => { seen += t; });
  expect(seen).toBe("Hi there");
  expect(r.choices[0].message.content).toBe("Hi there");
  expect(r.usage.completion_tokens).toBe(3);
  expect(r.__model).toBe("claude-sonnet-5");
});
