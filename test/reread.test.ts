// Issue #404: a long run re-read the same file ranges again and again after old tool output was shortened,
// then stopped at the step limit and still said "Result: answered". These tests hold the three fixes.
import { test, expect } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { runAgent, compact, keepReadsFor } from "../src/agent.ts";
import { resultLine, warningOf } from "../src/action.ts";
import { DEFAULT } from "../src/profiles.ts";
import { tmpProject, fakeAI, call } from "./helpers.ts";

const base = "http://fake";
const lines = (n: number, tag = "line") => Array.from({ length: n }, (_, i) => `${tag} ${i + 1} ` + "x".repeat(40)).join("\n");
const tool = (id: string, content: string) => ({ role: "tool", tool_call_id: id, name: "x", content });
const asks = (id: string, name: string, args: any) => ({ role: "assistant", content: "", tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] });

test("compaction leaves a note per shortened read: path, line range and the first lines", () => {
  const p = { ...DEFAULT, compactAtChars: 2000, keepRecent: 1, maxToolChars: 600 };
  const m: any[] = [{ role: "system", content: "s" }];
  const body = (s: number) => Array.from({ length: 30 }, (_, i) => `${String(s + i).padStart(5)}  const v${s + i} = ${s + i};`).join("\n");
  for (let k = 0; k < 8; k++) { m.push(asks("r" + k, "read_file", { path: "src/f" + k + ".ts", start_line: 10, end_line: 39 })); m.push(tool("r" + k, body(10))); }
  compact(m, p);
  const first = m[2].content as string;
  expect(first).toStartWith("[old output shortened]");
  expect(first).toContain("read_file src/f0.ts lines 10-39");
  expect(first).toContain("const v10 = 10;"); expect(first).toContain("const v11 = 11;");
  expect(first).toContain("read it again only if you need lines that are not shown");
});

test("compaction keeps the newest read results whole even when they are older than keepRecent", () => {
  const p = { ...DEFAULT, compactAtChars: 2000, keepRecent: 1, maxToolChars: 600 };
  const m: any[] = [{ role: "system", content: "s" }];
  for (let k = 0; k < 6; k++) { m.push(asks("r" + k, "read_file", { path: "f" + k })); m.push(tool("r" + k, lines(20, "f" + k))); }
  for (let k = 0; k < 3; k++) { m.push(asks("c" + k, "run_command", { command: "ls" })); m.push(tool("c" + k, "Y".repeat(800))); }
  compact(m, p);
  const reads = m.filter((x) => x.role === "tool" && String(x.tool_call_id).startsWith("r"));
  const kept = keepReadsFor(p);
  expect(kept).toBeGreaterThanOrEqual(1);
  expect(reads.slice(-kept).every((x) => !String(x.content).startsWith("[old output"))).toBe(true);
  expect(reads.slice(0, reads.length - kept).every((x) => String(x.content).startsWith("[old output"))).toBe(true);
  // the run_command outputs older than keepRecent are shortened as before
  expect(m.filter((x) => String(x.tool_call_id).startsWith("c")).slice(0, 2).every((x) => String(x.content).startsWith("[old output"))).toBe(true);
});

test("the read budget stays well under the compaction size for every profile", () => {
  expect(keepReadsFor(DEFAULT)).toBe(4);
  for (const p of [DEFAULT, { ...DEFAULT, compactAtChars: 40_000, maxToolChars: 6_000 }, { ...DEFAULT, compactAtChars: 30_000, maxToolChars: 5_000 }, { ...DEFAULT, compactAtChars: 60_000, maxToolChars: 8_000 }])
    expect(keepReadsFor(p) * p.maxToolChars).toBeLessThanOrEqual(p.compactAtChars / 2);
});

test("a repeated read of an unchanged range gets a short note instead of the content", async () => {
  const d = tmpProject({ "a.txt": lines(50) });
  const ai = fakeAI([call("read_file", { path: "a.txt" }), call("list_files", {}), call("read_file", { path: "a.txt", start_line: 5, end_line: 9 }), call("finish", { summary: "ok" })]);
  const r = await runAgent({ root: d, task: "t", base, key: "k", fetchImpl: ai.f });
  const tools = r.messages.filter((m) => m.role === "tool").map((m) => String(m.content));
  expect(tools[0]).toContain("line 50");
  expect(tools[2]).toBe("You already read a.txt lines 1-50 at step 1; it has not changed. Use what you read, or read a different range.");
});

test("a read is served again after the file changed, and a different range is always served", async () => {
  const d = tmpProject({ "a.txt": lines(10), "b.txt": lines(40) });
  const ai = fakeAI([call("read_file", { path: "a.txt" }), call("write_file", { path: "a.txt", content: lines(10, "new") }), call("read_file", { path: "a.txt" }),
    call("read_file", { path: "b.txt", start_line: 1, end_line: 10 }), call("read_file", { path: "b.txt", start_line: 5, end_line: 20 }), call("finish", { summary: "ok" })]);
  const r = await runAgent({ root: d, task: "t", base, key: "k", mode: "auto", fetchImpl: ai.f, profile: { ...DEFAULT, nudgeTests: false } });
  const tools = r.messages.filter((m) => m.role === "tool").map((m) => String(m.content));
  expect(tools[2]).toContain("new 1"); expect(tools[4]).toContain("line 20");
});

test("a repeated identical search gets the note too, until something changes", async () => {
  const d = tmpProject({ "a.txt": "needle\n" });
  const ai = fakeAI([call("search", { pattern: "needle" }), call("list_files", {}), call("search", { pattern: "needle" }), call("finish", { summary: "ok" })]);
  const r = await runAgent({ root: d, task: "t", base, key: "k", fetchImpl: ai.f });
  const tools = r.messages.filter((m) => m.role === "tool").map((m) => String(m.content));
  expect(tools[2]).toMatch(/^You already ran this search at step 1; nothing has changed since\./);
});

test("a range whose output was shortened is served once more, then only the note", async () => {
  const d = tmpProject({ "a.txt": lines(60) });
  // read a.txt, then many other reads to push it out of the kept reads, then a.txt again twice
  const script: any[] = [call("read_file", { path: "a.txt" })];
  for (let i = 0; i < 6; i++) { writeFileSync(join(d, `o${i}.txt`), lines(60, "o" + i)); script.push(call("read_file", { path: `o${i}.txt` })); }
  script.push(call("read_file", { path: "a.txt" }), call("list_files", {}), call("read_file", { path: "a.txt" }), call("finish", { summary: "ok" }));
  const ai = fakeAI(script.map((s) => () => s));
  const r = await runAgent({ root: d, task: "t", base, key: "k", fetchImpl: ai.f, noSummary: true, profile: { ...DEFAULT, compactAtChars: 6000, keepRecent: 1, maxToolChars: 4000 } } as any);
  const tools = r.messages.filter((m) => m.role === "tool").map((m) => String(m.content));
  // the 8th result was served again (it may be shortened by now, but it is a read result, not the note)
  expect(tools[7]).not.toMatch(/^You already read/); expect(tools[7]).toMatch(/line 1 |read_file a\.txt lines 1-60/);
  const sent = ai.seen.find((q: any) => q.messages.filter((m: any) => m.role === "tool").length === 8)!;
  expect(String(sent.messages.filter((m: any) => m.role === "tool")[7].content)).toContain("line 60");
  expect(tools[9]).toMatch(/^You already read a\.txt lines 1-60 at step 8; it has not changed\./);
});

test("a range whose every copy was shortened is served again, not refused (runs on #405 and #409)", async () => {
  const d = tmpProject({ "a.txt": lines(60) });
  // a.txt is read, pushed out of the kept reads, read again, pushed out again, then read a third time
  const script: any[] = [call("read_file", { path: "a.txt" })];
  const others = (k: string) => { for (let i = 0; i < 3; i++) { writeFileSync(join(d, `${k}${i}.txt`), lines(60, k + i)); script.push(call("read_file", { path: `${k}${i}.txt` })); } };
  others("o"); script.push(call("read_file", { path: "a.txt" })); others("p"); script.push(call("read_file", { path: "a.txt" }), call("finish", { summary: "ok" }));
  const ai = fakeAI(script.map((s) => () => s));
  const r = await runAgent({ root: d, task: "t", base, key: "k", fetchImpl: ai.f, noSummary: true, profile: { ...DEFAULT, compactAtChars: 6000, keepRecent: 1, maxToolChars: 4000 } } as any);
  const tools = r.messages.filter((m) => m.role === "tool").map((m) => String(m.content));
  expect(tools[8]).not.toMatch(/^You already read/);
  const sent = ai.seen.find((q: any) => q.messages.filter((m: any) => m.role === "tool").length === 9)!;
  expect(String(sent.messages.filter((m: any) => m.role === "tool")[8].content)).toContain("line 60");
});

test("repeated re-reads count toward the loop guard and stop a run that only re-reads (after 60 in a row, decision 24)", async () => {
  const d = tmpProject({ "a.txt": lines(20), "b.txt": lines(20) });
  let n = 0; const ai = fakeAI([() => call("read_file", { path: n++ % 2 ? "b.txt" : "a.txt" })]);
  const r = await runAgent({ root: d, task: "t", base, key: "k", fetchImpl: ai.f, profile: { ...DEFAULT, maxSteps: 100 } });
  expect(r.stopped).toBe("stuck"); expect(r.steps).toBeLessThan(100);
  expect(r.summary).toMatch(/re-reading/);
});

test("the result line is honest when the step limit was hit", () => {
  expect(resultLine({ code: 1, did: "answered", limit: 120 })).toBe("Result: stopped at the step limit (120 steps) without finishing");
  expect(resultLine({ code: 0, did: "answered" })).toBe("Result: answered");
  expect(resultLine({ code: 1, did: "opened pull request", limit: 40 })).toBe("Result: stopped at the step limit (40 steps) without finishing; opened pull request");
  expect(warningOf({ summary: "", stopped: "max_steps", touched: [], steps: 120 })).toStartWith("**Not finished**: stopped at the step limit (120 steps) without finishing.");
});
