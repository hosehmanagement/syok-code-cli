import { test, expect } from "bun:test";
import { foldMessages, isTooManyMessages } from "../src/fold.ts";
import { runAgent } from "../src/agent.ts";
import { DEFAULT } from "../src/profiles.ts";
import { tmpProject, fakeAI, call } from "./helpers.ts";

/** A long chat: system, task, then n steps of (assistant with tool call, tool result). */
function longChat(steps: number) {
  const m: any[] = [{ role: "system", content: "SYS" }, { role: "user", content: "TASK: fix it" }];
  for (let i = 0; i < steps; i++) {
    const k = i % 3;
    const [name, args, out] = k === 0 ? ["read_file", { path: `f${i}.ts` }, "code"] : k === 1 ? ["edit_file", { path: `f${i}.ts`, old_text: "a", new_text: "b" }, "edited"] : ["run_command", { command: `bun test ${i}` }, `ok\n[exit code ${i % 2}]`];
    m.push({ role: "assistant", content: "", tool_calls: [{ id: "t" + i, type: "function", function: { name, arguments: JSON.stringify(args) } }] });
    m.push({ role: "tool", tool_call_id: "t" + i, name, content: out });
  }
  return m;
}
function noUserPairs(m: any[]) { for (let i = 1; i < m.length; i++) expect(m[i].role === "user" && m[i - 1].role === "user").toBe(false); }
function noOrphans(m: any[]) {
  for (let i = 0; i < m.length; i++) {
    if (m[i].role !== "tool") continue;
    let j = i; while (j > 0 && m[j - 1].role === "tool") j--;
    const a = m[j - 1];
    expect(a?.role).toBe("assistant");
    expect(a.tool_calls.some((c: any) => c.id === m[i].tool_call_id)).toBe(true);
  }
  for (let i = 0; i < m.length; i++) if (m[i].tool_calls?.length) for (const c of m[i].tool_calls) expect(m.some((x) => x.role === "tool" && x.tool_call_id === c.id)).toBe(true);
}

test("400 messages in: at most maxMessages out, head and recent turns verbatim, no orphans", () => {
  const m = longChat(200); expect(m.length).toBe(402);
  const todos = [{ id: "1", text: "fix bug", status: "in_progress" as const }];
  const r = foldMessages(m, { maxMessages: 180, keepRecent: 6, todos });
  expect(r.folded).toBeGreaterThan(0);
  expect(r.messages.length).toBeLessThanOrEqual(180);
  expect(r.messages[0]).toBe(m[0]); expect(r.messages[1].role).toBe("user");
  expect(r.messages[1].content.startsWith("TASK: fix it\n\n")).toBe(true); noUserPairs(r.messages);
  const s = r.messages[1];
  expect(s.content).toContain("f0.ts"); expect(s.content).toMatch(/bun test 188 -> passed/);
  expect(s.content).toMatch(/bun test 191 -> failed/); expect(s.content).toContain("f1.ts"); expect(s.content).toContain("fix bug");
  expect(r.messages.slice(-12)).toEqual(m.slice(-12)); // the newest 6 turns untouched
  for (const x of r.messages.slice(-12)) expect(m).toContain(x);
  noOrphans(r.messages);
});
test("under the limit nothing changes", () => {
  const m = longChat(10); const r = foldMessages(m, { maxMessages: 180, keepRecent: 6 });
  expect(r.folded).toBe(0); expect(r.messages).toBe(m);
});
test("a tool call with many results is never split", () => {
  const m: any[] = [{ role: "system", content: "S" }, { role: "user", content: "T" }];
  for (let i = 0; i < 30; i++) {
    const ids = [0, 1, 2].map((j) => `x${i}_${j}`);
    m.push({ role: "assistant", content: "", tool_calls: ids.map((id) => ({ id, type: "function", function: { name: "read_file", arguments: '{"path":"a"}' } })) });
    for (const id of ids) m.push({ role: "tool", tool_call_id: id, name: "read_file", content: "x" });
  }
  for (const max of [10, 11, 12, 13, 20, 50]) { const r = foldMessages(m, { maxMessages: max, keepRecent: 6 }); expect(r.messages.length).toBeLessThanOrEqual(max); noOrphans(r.messages); }
});
test("folding twice keeps what the first fold remembered", () => {
  const r1 = foldMessages(longChat(200), { maxMessages: 180, keepRecent: 6 });
  const more = [...r1.messages, ...longChat(100).slice(2)];
  const r2 = foldMessages(more, { maxMessages: 180, keepRecent: 6 });
  expect(r2.messages.length).toBeLessThanOrEqual(180); const t = r2.messages[1].content;
  expect(t).toContain("f0.ts"); expect(t.startsWith("TASK: fix it\n\n")).toBe(true); noOrphans(r2.messages); noUserPairs(r2.messages);
  expect(t.split("[Earlier steps, folded]").length).toBe(2); // the fold block never appears twice
});
test("a task with pictures (content parts) still carries the fold note in its text part", () => {
  const m = longChat(100); m[1] = { role: "user", content: [{ type: "text", text: "TASK: pic" }, { type: "image_url", image_url: { url: "data:x" } }] };
  const r = foldMessages(m, { maxMessages: 50, keepRecent: 4 });
  expect(r.messages.length).toBeLessThanOrEqual(50); noUserPairs(r.messages); noOrphans(r.messages);
  const parts = r.messages[1].content; expect(parts[0].text.startsWith("TASK: pic\n\n[Earlier steps, folded]")).toBe(true); expect(parts[1]).toEqual(m[1].content[1]);
});
test("recognises the Syok 'max 200' answer", () => {
  expect(isTooManyMessages(new Error("The AI service failed: HTTP 400 from syok: messages is required (max 200)"))).toBe(true);
  expect(isTooManyMessages(new Error("The AI service failed: HTTP 401 from syok: bad key"))).toBe(false);
});
test("the profile default is 180 messages", () => { expect(DEFAULT.maxMessages).toBe(180); });

test("agent folds before calling the AI so the request stays within maxMessages", async () => {
  const d = tmpProject(Object.fromEntries(Array.from({ length: 40 }, (_, i) => ["a" + i + ".txt", "x"])));
  const steps = Array.from({ length: 40 }, (_, i) => call("read_file", { path: "a" + i + ".txt" }));
  const ai = fakeAI([...steps, call("finish", { summary: "done" })]);
  const r = await runAgent({ root: d, task: "t", base: "http://fake", key: "k", mode: "auto", fetchImpl: ai.f, profile: { ...DEFAULT, maxSteps: 60, maxMessages: 20, keepRecent: 3 } });
  expect(r.stopped).toBe("finished");
  for (const s of ai.seen) { expect(s.messages.length).toBeLessThanOrEqual(20); noOrphans(s.messages); noUserPairs(s.messages); expect(s.messages[1].content.startsWith("Task:\nt\n")).toBe(true); }
});
test("on HTTP 400 'max 200' the agent folds harder and retries the step once", async () => {
  const d = tmpProject(Object.fromEntries(Array.from({ length: 30 }, (_, i) => ["a" + i + ".txt", "x"]))); let failed = 0;
  const script: any[] = Array.from({ length: 30 }, (_, i) => call("read_file", { path: "a" + i + ".txt" }));
  script.push((req: any) => { if (!failed) { failed = req.messages.length; return { __status: 400, __body: '{"error":"messages is required (max 200)"}' }; } return call("finish", { summary: "done" }).valueOf(); });
  const ai = fakeAI(script);
  const r = await runAgent({ root: d, task: "t", base: "http://fake", key: "k", mode: "auto", fetchImpl: ai.f, profile: { ...DEFAULT, maxSteps: 60, maxMessages: 180, keepRecent: 6 } });
  expect(r.stopped).toBe("finished");
  const last = ai.seen[ai.seen.length - 1];
  expect(last.messages.length).toBeLessThan(failed); noOrphans(last.messages);
  expect(last.messages[1].content).toContain("[Earlier steps, folded]"); noUserPairs(last.messages);
});
test("a second 400 after the retry ends the run as before", async () => {
  const d = tmpProject({ "a.txt": "x" });
  const script: any[] = [call("read_file", { path: "a.txt" }), call("read_file", { path: "a.txt" }), { __status: 400, __body: "messages is required (max 200)" }];
  const ai = fakeAI(script);
  await expect(runAgent({ root: d, task: "t", base: "http://fake", key: "k", mode: "auto", fetchImpl: ai.f })).rejects.toThrow(/HTTP 400/);
  expect(ai.seen.length).toBe(4);
});
