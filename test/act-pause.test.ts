// Issue #425 (3 Dec 2026): two decision-24 jobs showed the same weakness. Run 1: 823 steps, 608 reads, 2 changes,
// ended "answered" with half the task undone. Run 2: 108 steps, only reads, 57 identical calls, stopped as stuck.
// Fix 1: once the loop guard has told the AI to act, reading is paused until it edits or runs a command.
// Fix 2: a cloud job is asked once, before finishing, to check every part of the task against what it changed.
import { test, expect } from "bun:test";
import { runAgent, ESCALATE_EVERY, NO_PROGRESS_STOP, READ_PAUSE_TEXT, JOB_CHECK } from "../src/agent.ts";
import { DEFAULT } from "../src/profiles.ts";
import { tmpProject, fakeAI, call } from "./helpers.ts";

const base = "http://fake";
const lines = (n: number, tag = "line") => Array.from({ length: n }, (_, i) => `${tag} ${i + 1} ` + "x".repeat(40)).join("\n");
const names = (req: any) => (req.tools || []).map((t: any) => t.function.name);

test("act-1: after the act-now note, read tools leave the request and a read is answered without running", async () => {
  const d = tmpProject({ "a.txt": lines(20), "b.txt": lines(20), "c.txt": "SECRET-NEW-CONTENT" });
  const script: any[] = [call("read_file", { path: "a.txt" }), call("read_file", { path: "b.txt" })];
  for (let i = 0; i < ESCALATE_EVERY; i++) script.push(call("read_file", { path: i % 2 ? "b.txt" : "a.txt" }));
  script.push(call("read_file", { path: "c.txt" }));          // a new read while paused: refused
  script.push(call("run_command", { command: "echo hi" }));   // progress: ends the pause
  script.push(call("read_file", { path: "c.txt" }));          // allowed again
  script.push(call("finish", { summary: "done" }));
  const ai = fakeAI(script.map((s) => () => s));
  const r = await runAgent({ root: d, task: "t", base, key: "k", mode: "auto", fetchImpl: ai.f, profile: { ...DEFAULT, maxSteps: 200 } });
  const before = ai.seen[2 + ESCALATE_EVERY - 1], paused = ai.seen[2 + ESCALATE_EVERY], after = ai.seen[2 + ESCALATE_EVERY + 2];
  expect(names(before)).toContain("read_file");
  expect(names(paused)).not.toContain("read_file"); expect(names(paused)).not.toContain("search");
  expect(names(paused)).toContain("edit_file"); expect(names(paused)).toContain("run_command"); expect(names(paused)).toContain("finish");
  const tools = r.messages.filter((m) => m.role === "tool").map((m) => String(m.content));
  expect(tools[2 + ESCALATE_EVERY]).toBe(READ_PAUSE_TEXT);
  expect(tools.join("\n").split("SECRET-NEW-CONTENT").length).toBe(2); // read once, after the pause only
  expect(names(after)).toContain("read_file");
  expect(r.stopped).toBe("finished");
});

test("act-2: a run that keeps reading while paused still stops as stuck at NO_PROGRESS_STOP", async () => {
  const d = tmpProject({ "a.txt": lines(20), "b.txt": lines(20) });
  let n = 0; const ai = fakeAI([() => call("read_file", { path: n++ % 2 ? "b.txt" : "a.txt" })]);
  const r = await runAgent({ root: d, task: "t", base, key: "k", fetchImpl: ai.f, profile: { ...DEFAULT, maxSteps: 500 } });
  expect(r.stopped).toBe("stuck"); expect(r.steps).toBe(2 + NO_PROGRESS_STOP);
});

test("act-3: a job is asked once to check every part of the task, with the changed files named; the next finish stands", async () => {
  const d = tmpProject({ "a.txt": "a" });
  const ai = fakeAI([call("write_file", { path: "b.txt", content: "b" }), call("finish", { summary: "first" }), call("finish", { summary: "second" })].map((s) => () => s));
  const r = await runAgent({ root: d, task: "Part A ... Part B ...", base, key: "k", mode: "auto", fetchImpl: ai.f, profile: { ...DEFAULT, maxSteps: 50 }, jobCheck: true, noSummary: true });
  const asked = r.messages.filter((m) => m.role === "user").map((m) => String(m.content)).find((c) => c.startsWith(JOB_CHECK));
  expect(asked).toBeDefined(); expect(asked).toContain("b.txt");
  expect(r.summary).toBe("second"); expect(r.stopped).toBe("finished");
});

test("act-4: with no file changed the check says so; without jobCheck nothing is asked", async () => {
  const d = tmpProject({ "a.txt": "a" });
  const ai = fakeAI([call("finish", { summary: "first" }), call("finish", { summary: "second" })].map((s) => () => s));
  const r = await runAgent({ root: d, task: "t", base, key: "k", mode: "auto", fetchImpl: ai.f, profile: { ...DEFAULT, maxSteps: 50 }, jobCheck: true });
  expect(r.messages.some((m) => m.role === "user" && String(m.content).includes("You have not changed any file"))).toBe(true);
  const ai2 = fakeAI([call("finish", { summary: "only" })].map((s) => () => s));
  const r2 = await runAgent({ root: d, task: "t", base, key: "k", mode: "auto", fetchImpl: ai2.f, profile: { ...DEFAULT, maxSteps: 50 } });
  expect(r2.summary).toBe("only");
});
