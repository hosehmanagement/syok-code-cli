import { test, expect } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runAgent, compact, loadInstructions, chatUrl, briefBody, retryTiming, nearSig, NEAR_REPEAT_NOTE, NEAR_REPEAT_REFUSE, NEAR_REPEAT_TEXT, SYSTEM, BUDGET_END, budgetSummary } from "../src/agent.ts";
import { DEFAULT, pickProfile } from "../src/profiles.ts";
import { makeCtx } from "../src/tools.ts";
import { tmpProject, fakeAI, call } from "./helpers.ts";

const base = "http://fake";
test("full loop: read, edit, run tests, finish", async () => {
  const d = tmpProject({ "add.js": "exports.add = (a,b)=>a-b;\n", "test.js": "const {add}=require('./add');process.exit(add(1,2)===3?0:1)" });
  const ai = fakeAI([call("read_file", { path: "add.js" }), call("edit_file", { path: "add.js", old_text: "a-b", new_text: "a+b" }), call("run_command", { command: "node test.js" }), call("finish", { summary: "fixed add" })]);
  const r = await runAgent({ root: d, task: "fix add", base, key: "k", mode: "auto", fetchImpl: ai.f });
  expect(r.stopped).toBe("finished"); expect(r.summary).toBe("fixed add"); expect(r.touched).toEqual(["add.js"]); expect(r.ranTests).toBe(true); expect(r.steps).toBe(4);
  expect(readFileSync(join(d, "add.js"), "utf8")).toContain("a+b");
});
test("sends tools, model and a bearer key", async () => {
  const d = tmpProject({});
  let hdr = ""; const ai = fakeAI([{ role: "assistant", content: "hello" }]);
  const f = (async (u: any, o: any) => { hdr = o.headers.authorization; return ai.f(u, o); }) as any;
  const r = await runAgent({ root: d, task: "hi", base: "http://x/", key: "KEY", model: "m1", fetchImpl: f });
  expect(hdr).toBe("Bearer KEY"); expect(ai.seen[0].model).toBe("m1"); expect(ai.seen[0].tools.length).toBeGreaterThan(5); expect(r.stopped).toBe("answered");
});
test("nudges once to run tests after edits", async () => {
  const d = tmpProject({ "a.txt": "x" });
  const ai = fakeAI([call("write_file", { path: "a.txt", content: "y" }), { role: "assistant", content: "done" }, call("finish", { summary: "ok" })]);
  const r = await runAgent({ root: d, task: "t", base, key: "k", mode: "auto", fetchImpl: ai.f });
  expect(ai.seen[2].messages.some((m: any) => m.role === "user" && /not run any tests/.test(m.content))).toBe(true);
  expect(r.stopped).toBe("finished");
});
test("bad JSON arguments are reported back, not crashed", async () => {
  const d = tmpProject({});
  const bad = { role: "assistant", content: "", tool_calls: [{ id: "x", type: "function", function: { name: "list_files", arguments: "{oops" } }] };
  const ai = fakeAI([bad, call("finish", { summary: "ok" })]);
  const r = await runAgent({ root: d, task: "t", base, key: "k", fetchImpl: ai.f });
  expect(r.stopped).toBe("finished");
  expect(ai.seen[1].messages.some((m: any) => m.role === "tool" && /not valid JSON/.test(m.content))).toBe(true);
});
test("loop guard: repeated identical calls get a warning, then a stop", async () => {
  const d = tmpProject({ "a.txt": "x" });
  const same = call("read_file", { path: "a.txt" });
  const ai = fakeAI([same]);
  const r = await runAgent({ root: d, task: "t", base, key: "k", fetchImpl: ai.f, profile: { ...DEFAULT, maxSteps: 100 } }); // decision 24: stuck after 60 in a row, not 5
  expect(r.stopped).toBe("stuck");
  expect(r.messages.some((m) => m.role === "tool" && /different approach/.test(String(m.content)))).toBe(true);
});
test("stops at the step limit", async () => {
  const d = tmpProject({ "a.txt": "x" });
  let n = 0; const ai = fakeAI([() => call("search", { pattern: "q" + n++ })]);
  const r = await runAgent({ root: d, task: "t", base, key: "k", fetchImpl: ai.f, profile: { ...DEFAULT, maxSteps: 4 } });
  expect(r.stopped).toBe("max_steps"); expect(r.steps).toBe(4);
});
test("stops when the job's budget of AI calls is used up", async () => {
  const d = tmpProject({ "a.txt": "x" });
  let n = 0; const ai = fakeAI([() => call("search", { pattern: "q" + n++ })]);
  const c = makeCtx(d, "auto", async () => false, {}, DEFAULT); c.aiBudget = { limit: 5, used: 0 };
  const r = await runAgent({ root: d, task: "t", base, key: "k", fetchImpl: ai.f, profile: { ...DEFAULT, maxSteps: 100 }, ctx: c });
  expect(ai.seen.length).toBe(5); expect(c.aiBudget.used).toBe(5);
  expect(r.stopped).toBe(BUDGET_END); expect(r.summary).toBe(budgetSummary(5));
  expect(r.stats?.endReason).toBe("budget");
  // without a budget the same AI runs to its normal end
  const ai2 = fakeAI([() => call("search", { pattern: "q" + n++ })]);
  const r2 = await runAgent({ root: d, task: "t", base, key: "k", fetchImpl: ai2.f, profile: { ...DEFAULT, maxSteps: 4 } });
  expect(r2.stopped).toBe("max_steps"); expect(ai2.seen.length).toBe(4);
});
test("a helper's AI calls count towards the parent's budget", async () => {
  const d = tmpProject({ "a.txt": "x" });
  const ai = fakeAI([call("delegate", { role: "explorer", task: "look" }), call("finish", { summary: "ok" })]);
  const c = makeCtx(d, "auto", async () => false, {}, DEFAULT); c.aiBudget = { limit: 50, used: 0 };
  const r = await runAgent({ root: d, task: "t", base, key: "k", fetchImpl: ai.f, ctx: c });
  expect(r.stopped).toBe("finished");
  expect(ai.seen.length).toBeGreaterThanOrEqual(3); // the parent made 2 calls, so the helper made at least one
  expect(c.aiBudget.used).toBe(ai.seen.length); // every AI call, the helper's included, was counted once
});
test("retries a temporary server error", async () => {
  const d = tmpProject({});
  const ai = fakeAI([{ __status: 503 }, { role: "assistant", content: "ok" }]);
  const r = await runAgent({ root: d, task: "t", base, key: "k", fetchImpl: ai.f });
  expect(r.stopped).toBe("answered"); expect(ai.seen.length).toBe(2);
}, 10000);
test("gives a clear error when the AI service keeps failing", async () => {
  const d = tmpProject({});
  const ai = fakeAI([{ __status: 401 }]);
  await expect(runAgent({ root: d, task: "t", base, key: "k", fetchImpl: ai.f })).rejects.toThrow(/HTTP 401/);
});
test("compaction shortens old tool output but keeps recent", () => {
  const p = { ...DEFAULT, compactAtChars: 1000, keepRecent: 2 };
  const m: any[] = [{ role: "system", content: "s" }];
  for (let i = 0; i < 6; i++) m.push({ role: "tool", content: "X".repeat(600) + i });
  expect(compact(m, p)).toBe(4);
  expect(m[1].content).toContain("[old output shortened]"); expect(m[6].content.length).toBeGreaterThan(500);
  expect(compact(m, p)).toBe(0);
});
test("project instructions are added to the system prompt", async () => {
  const d = tmpProject({ "AGENTS.md": "Always use tabs." });
  expect(loadInstructions(d)).toContain("Always use tabs.");
  const ai = fakeAI([{ role: "assistant", content: "ok" }]);
  await runAgent({ root: d, task: "t", base, key: "k", fetchImpl: ai.f });
  expect(ai.seen[0].messages[0].content).toContain("Always use tabs.");
});
test("profiles pick by model name", () => {
  expect(pickProfile("gpt-5").name).toBe("default");
  expect(pickProfile("qwen3-coder-30b").name).toBe("open-model");
  expect(pickProfile("some-7b-instruct").name).toBe("small-context");
  expect(pickProfile("x", "mine", { mine: { maxSteps: 3 } }).maxSteps).toBe(3);
});
test("multi-turn history keeps earlier messages", async () => {
  const d = tmpProject({});
  const ai = fakeAI([{ role: "assistant", content: "first" }, { role: "assistant", content: "second" }]);
  const r1 = await runAgent({ root: d, task: "one", base, key: "k", fetchImpl: ai.f });
  await runAgent({ root: d, task: "two", base, key: "k", fetchImpl: ai.f, history: r1.messages });
  expect(ai.seen[1].messages.map((m: any) => m.content).join("|")).toContain("one");
});
test("your address works with or without /v1 and a trailing slash", () => {
  for (const b of ["https://p.example", "https://p.example/", "https://p.example/v1", "https://p.example/v1/", " https://p.example/v1 "]) expect(chatUrl(b)).toBe("https://p.example/v1/chat/completions");
});
test("a daily-limit reply stops at once instead of retrying", async () => {
  let n = 0; const f = (async () => { n++; return new Response('{"error":{"code":"daily_limit_reached","message":"This key reached its daily limit (500 requests)."}}', { status: 429 }); }) as any;
  await expect(runAgent({ root: tmpProject({}), task: "t", base, key: "k", fetchImpl: f })).rejects.toThrow(/daily limit/);
  expect(n).toBe(1);
});

test("briefBody shrinks an html error page to title and code", () => {
  const html = "<!DOCTYPE html><html><head><title>syok.workers.dev | 502: Bad gateway</title></head><body><h1>Error code 502</h1><p>Bad gateway</p></body></html>";
  const out = briefBody(html);
  expect(out).toContain("502");
  expect(out.length).toBeLessThanOrEqual(300);
  expect(briefBody('{"error":"x"}')).toBe('{"error":"x"}');
});

const cfThrottle = { __status: 503, __body: "<!DOCTYPE html><html><head><title>Worker exceeded resource limits | example.workers.dev | Cloudflare</title></head><body>Error code 1102</body></html>" };
test("waits out a Cloudflare throttle instead of giving up after a few seconds", async () => {
  retryTiming.throttleWaitMs = 5; retryTiming.throttleAttempts = 10;
  const notes: string[] = [];
  const ai = fakeAI([cfThrottle, cfThrottle, cfThrottle, cfThrottle, cfThrottle, cfThrottle, cfThrottle, { role: "assistant", content: "ok" }]);
  const r = await runAgent({ root: tmpProject({}), task: "t", base, key: "k", fetchImpl: ai.f, log: (s) => notes.push(s) });
  expect(r.stopped).toBe("answered"); expect(ai.seen.length).toBe(8);
  expect(notes.some((s) => /throttled by Cloudflare/.test(s))).toBe(true);
});
test("explains a throttle that never clears", async () => {
  retryTiming.throttleWaitMs = 5; retryTiming.throttleAttempts = 3;
  const ai = fakeAI([cfThrottle]);
  await expect(runAgent({ root: tmpProject({}), task: "t", base, key: "k", fetchImpl: ai.f })).rejects.toThrow(/throttled for too long/);
  expect(ai.seen.length).toBe(4);
  retryTiming.throttleWaitMs = 45_000; retryTiming.throttleAttempts = 10;
});

test("a tool call the model wrote as JSON text is run as a real tool call", async () => {
  const d = tmpProject({ "a.txt": "hello" });
  const ai = fakeAI([
    { role: "assistant", content: '{"type": "function", "name": "read_file", "parameters": {"path": "a.txt"}}' },
    { role: "assistant", content: "done" },
  ]);
  const r = await runAgent({ root: d, task: "t", base, key: "k", fetchImpl: ai.f });
  expect(r.stopped).toBe("answered"); expect(ai.seen.length).toBe(2);
  const toolMsg = ai.seen[1].messages.find((m: any) => m.role === "tool");
  expect(toolMsg?.content).toContain("hello");
});
test("ordinary JSON answers are not mistaken for tool calls", async () => {
  const ai = fakeAI([{ role: "assistant", content: '{"result": 42, "note": "all good"}' }]);
  const r = await runAgent({ root: tmpProject({}), task: "t", base, key: "k", fetchImpl: ai.f });
  expect(r.stopped).toBe("answered"); expect(ai.seen.length).toBe(1);
});

test("records which provider answered each step from the X-Syok headers", async () => {
  let n = 0;
  const f = (async () => { n++; return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "done" } }], usage: { total_tokens: 3 } }), { status: 200, headers: { "x-syok-provider": "claude", "x-syok-model": "claude-sonnet-5", "x-syok-attempts": "deepseek:server_error,claude:success" } }); }) as any;
  const r = await runAgent({ root: tmpProject({}), task: "t", base, key: "k", fetchImpl: f });
  expect(r.routes).toEqual([{ provider: "claude", model: "claude-sonnet-5", attempts: "deepseek:server_error,claude:success", details: "" }]);
});

// ---------- near-repeat guard (issue #64) ----------

test("nearSig: heredoc body ignored, digits replaced, whitespace collapsed", () => {
  const a = "cd /tmp/t; cat > run9.ts <<'EOF'\nimport x\nEOF\nbun run9.ts";
  const b = "cd /tmp/t; cat > run10.ts <<'EOF'\nsomething else\nEOF";
  expect(nearSig(a)).toBe(nearSig(b));
  expect(nearSig(a)).toBe("cd /tmp/t; cat > run#.ts");
  expect(nearSig("bun test ./test/a.test.ts")).not.toBe(nearSig("bun test ./test/b.test.ts"));
  // only the number in a numbered FILE NAME is ignored; other numbers are part of the command
  expect(nearSig("bun run9.ts")).toBe(nearSig("bun run10.ts")); expect(nearSig("python3 /tmp/x/ex100.py")).toBe("python3 /tmp/x/ex#.py");
  expect(nearSig("sleep 5")).not.toBe(nearSig("sleep 10"));
  expect(nearSig("sed -n 100,140p src/agent.ts")).not.toBe(nearSig("sed -n 140,180p src/agent.ts")); // paging through a file is not a repeat
  expect(nearSig("bun test ./test/a.test.ts")).toBe("bun test ./test/a.test.ts"); // no heredoc
  expect(nearSig('cat <<"END" <<-"END2"')).toBe("cat"); // quoted, dashed heredoc start
  expect(NEAR_REPEAT_NOTE).toBe(8); expect(NEAR_REPEAT_REFUSE).toBe(16);
  expect(NEAR_REPEAT_TEXT).toContain("almost the same command");
});

test("SYSTEM tells the AI to report contradictions instead of inventing a rule", () => {
  expect(SYSTEM).toContain("If the instructions you were given contradict each other, or doing what they say would break an existing test, do not invent a rule of your own to satisfy both: say so plainly in your answer, naming the instruction and the test, and leave that part undone.");
});

test("nearRepeats is part of the stats object the job comment shows", () => {
  const { statsBlock } = require("../src/action.ts");
  const s = { steps: 1, aiCalls: 1, tokens: 1, endReason: "finished", toolCalls: {}, refusedRepeats: 0, duplicateCalls: 0, escalations: 0, compactions: 0, failedEdits: 0, testRuns: 0, providerSwitches: 0, nearRepeats: 3 };
  expect(statsBlock(s as any)).toContain('"nearRepeats": 3');
});

/** A run_command runner that records what it ran and returns a fixed output. */
function fakeRunner() {
  const ran: string[] = [];
  const ctx = makeCtx(tmpProject({}), "auto", async () => true, {}, DEFAULT);
  ctx.sandbox = async (cmd) => { ran.push(cmd); return "done"; };
  return { ran, ctx };
}
const scratch = (n: number) => `cd /tmp/t; cat > run${n}.ts <<'EOF'\nconsole.log(${n})\nEOF\nbun run${n}.ts`;

test("8 near-identical scratch scripts: the 8th carries the note, all 8 ran", async () => {
  const { ran, ctx } = fakeRunner();
  const ai = fakeAI(Array.from({ length: 8 }, (_, i) => call("run_command", { command: scratch(i + 1) })).concat([call("finish", { summary: "ok" })]));
  const r = await runAgent({ root: ctx.root, task: "t", base, key: "k", mode: "auto", fetchImpl: ai.f, ctx, profile: { ...DEFAULT, nudgeTests: false } });
  expect(ran.length).toBe(8);
  const outs = ai.seen.slice(1, 9).map((req: any) => req.messages.filter((m: any) => m.role === "tool").at(-1).content);
  expect(outs.slice(0, 7).some((c: string) => c.includes(NEAR_REPEAT_TEXT))).toBe(false);
  expect(outs[7].endsWith(NEAR_REPEAT_TEXT)).toBe(true);
  expect(r.stats!.nearRepeats).toBe(1);
});

test("a successful edit between commands resets the near-repeat count", async () => {
  const { ran, ctx } = fakeRunner();
  writeFileSync(join(ctx.root, "a.txt"), "x\n");
  const script: any[] = [];
  for (let i = 0; i < 7; i++) script.push(call("run_command", { command: scratch(i + 1) }));
  script.push(call("edit_file", { path: "a.txt", old_text: "x", new_text: "y" }));
  for (let i = 7; i < 14; i++) script.push(call("run_command", { command: scratch(i + 1) }));
  script.push(call("finish", { summary: "ok" }));
  const ai = fakeAI(script);
  const r = await runAgent({ root: ctx.root, task: "t", base, key: "k", mode: "auto", fetchImpl: ai.f, ctx, profile: { ...DEFAULT, nudgeTests: false } });
  expect(ran.length).toBe(14);
  const outs = ai.seen.map((req: any) => (req.messages.filter((m: any) => m.role === "tool").at(-1)?.content) || "").join("\n--\n");
  expect(outs.includes(NEAR_REPEAT_TEXT)).toBe(false);
  expect(r.stats!.nearRepeats).toBe(0);
});

test("the 16th near-identical command in a row is not run", async () => {
  const { ran, ctx } = fakeRunner();
  const ai = fakeAI(Array.from({ length: 16 }, (_, i) => call("run_command", { command: scratch(i + 1) })).concat([call("finish", { summary: "ok" })]));
  const r = await runAgent({ root: ctx.root, task: "t", base, key: "k", mode: "auto", fetchImpl: ai.f, ctx, profile: { ...DEFAULT, nudgeTests: false } });
  expect(ran.length).toBe(15); // the 16th was refused
  const outs = ai.seen.slice(1, 17).map((req: any) => req.messages.filter((m: any) => m.role === "tool").at(-1).content);
  expect(outs[15].startsWith("This command was not run.")).toBe(true);
  expect(outs[15]).toContain(NEAR_REPEAT_TEXT);
  expect(r.stats!.nearRepeats).toBe(9); // 8 notes (the 8th to the 15th) and one refusal (the 16th)
});

test("the same test command 20 times, each after an edit, never gets the note", async () => {
  const { ran, ctx } = fakeRunner();
  writeFileSync(join(ctx.root, "a.txt"), "x\n");;
  const script: any[] = [];
  for (let i = 0; i < 20; i++) { script.push(call("edit_file", { path: "a.txt", old_text: "x", new_text: "x" })); script.push(call("run_command", { command: "bun test ./test/a.test.ts" })); }
  script.push(call("finish", { summary: "ok" }));
  const ai = fakeAI(script);
  const r = await runAgent({ root: ctx.root, task: "t", base, key: "k", mode: "auto", fetchImpl: ai.f, ctx, profile: { ...DEFAULT, nudgeTests: false } });
  expect(ran.length).toBe(20);
  const outs = ai.seen.map((req: any) => (req.messages.filter((m: any) => m.role === "tool").at(-1)?.content) || "").join("\n--\n");
  expect(outs.includes(NEAR_REPEAT_TEXT)).toBe(false);
  expect(r.stats!.nearRepeats).toBe(0);
});
