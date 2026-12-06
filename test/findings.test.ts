import { test, expect } from "bun:test";
import { runAgent, BUDGET_END, budgetSummary, NEAR_REPEAT_TEXT, REPORT_ASK, REPORT_THANKS, FINDINGS_HEADING } from "../src/agent.ts";
import { DEFAULT } from "../src/profiles.ts";
import { makeCtx } from "../src/tools.ts";
import { tmpProject, fakeAI, call } from "./helpers.ts";

const base = "http://fake";
const findings = "## Findings\nThe four failing tests are: (1) agent.test.ts 'stops at the step limit' fails because maxSteps is checked after the step counter grows; (2) the budget test fails because the budget is read after the increment; (3) the near-repeat test fails because the count is cleared too early; (4) the answered test fails because the summary is set before the break. Each cause is a small off-by-one in the loop.";
const long = "x".repeat(5000);

test("stuck with findings: the stop message carries the AI's last written words", async () => {
  const d = tmpProject({ "a.txt": "x" });
  const same = call("read_file", { path: "a.txt" });
  const ai = fakeAI([{ role: "assistant", content: findings, tool_calls: same.tool_calls }, same]);
  const r = await runAgent({ root: d, task: "t", base, key: "k", fetchImpl: ai.f, profile: { ...DEFAULT, maxSteps: 100 } });
  expect(r.stopped).toBe("stuck");
  expect(r.summary.startsWith("Stopped: ")).toBe(true);
  expect(r.summary).toContain(FINDINGS_HEADING + "\n" + findings);
});

test("stuck without any text: the stop message is unchanged", async () => {
  const d = tmpProject({ "a.txt": "x" });
  const same = call("read_file", { path: "a.txt" });
  const ai = fakeAI([same]);
  const r = await runAgent({ root: d, task: "t", base, key: "k", fetchImpl: ai.f, profile: { ...DEFAULT, maxSteps: 100 } });
  expect(r.stopped).toBe("stuck");
  expect(r.summary).not.toContain(FINDINGS_HEADING);
});

test("budget with findings: the summary carries them", async () => {
  const d = tmpProject({ "a.txt": "x" });
  const ai = fakeAI([{ role: "assistant", content: findings, tool_calls: call("search", { pattern: "q" }).tool_calls }, call("search", { pattern: "q" })]);
  const c = makeCtx(d, "auto", async () => false, {}, DEFAULT); c.aiBudget = { limit: 3, used: 0 };
  const r = await runAgent({ root: d, task: "t", base, key: "k", fetchImpl: ai.f, profile: { ...DEFAULT, maxSteps: 100 }, ctx: c });
  expect(r.stopped).toBe(BUDGET_END);
  expect(r.summary.startsWith(budgetSummary(3))).toBe(true);
  expect(r.summary).toContain(findings);
});

test("findings are cut to 4000 characters", async () => {
  const d = tmpProject({ "a.txt": "x" });
  const same = call("read_file", { path: "a.txt" });
  const ai = fakeAI([{ role: "assistant", content: long, tool_calls: same.tool_calls }, same]);
  const r = await runAgent({ root: d, task: "t", base, key: "k", fetchImpl: ai.f, profile: { ...DEFAULT, maxSteps: 100 } });
  expect(r.stopped).toBe("stuck");
  expect(r.summary).toContain(FINDINGS_HEADING + "\n" + "x".repeat(4000) + "…");
});

function fakeRunner() {
  const ran: string[] = [];
  const ctx = makeCtx(tmpProject({}), "auto", async () => true, {}, DEFAULT);
  ctx.sandbox = async (cmd) => { ran.push(cmd); return "done"; };
  return { ran, ctx };
}
const scratch = (n: number) => `cd /tmp/t; cat > run${n}.ts <<'EOF'\nconsole.log(${n})\nEOF\nbun run${n}.ts`;

test("a refused command is followed by a written report", async () => {
  const { ran, ctx } = fakeRunner();
  const script: any[] = Array.from({ length: 16 }, (_, i) => call("run_command", { command: scratch(i + 1) }));
  script.push({ role: "assistant", content: "I am blocked by X" });
  script.push(call("finish", { summary: "ok" }));
  const ai = fakeAI(script);
  const r = await runAgent({ root: ctx.root, task: "t", base, key: "k", mode: "auto", fetchImpl: ai.f, ctx, profile: { ...DEFAULT, nudgeTests: false } });
  expect(ran.length).toBe(15);
  const outs = ai.seen.slice(1, 17).map((req: any) => req.messages.filter((m: any) => m.role === "tool").at(-1).content);
  expect(outs[15].endsWith(REPORT_ASK)).toBe(true);
  expect(r.stopped).toBe("finished");
  expect(ai.seen[17].messages.some((m: any) => m.role === "user" && m.content === REPORT_THANKS)).toBe(true);
});

test("the report is preferred over longer earlier messages", async () => {
  const { ran, ctx } = fakeRunner();
  const script: any[] = Array.from({ length: 16 }, (_, i) => call("run_command", { command: scratch(i + 1) }));
  script.push({ role: "assistant", content: "I am blocked by X" });
  script.push(call("run_command", { command: scratch(99) }));
  const ai = fakeAI(script);
  const r = await runAgent({ root: ctx.root, task: "t", base, key: "k", mode: "auto", fetchImpl: ai.f, ctx, profile: { ...DEFAULT, nudgeTests: false, maxSteps: 100 } });
  expect(r.stopped).toBe("stuck");
  const at = r.summary.indexOf(FINDINGS_HEADING);
  expect(at).toBeGreaterThan(-1);
  expect(r.summary.slice(at)).toContain("I am blocked by X");
});

test("a text-only reply with no report due still ends the run as answered", async () => {
  const d = tmpProject({});
  const ai = fakeAI([{ role: "assistant", content: "all done here" }]);
  const r = await runAgent({ root: d, task: "t", base, key: "k", fetchImpl: ai.f });
  expect(r.stopped).toBe("answered");
  expect(r.summary).toBe("all done here");
});

test("a successful edit cancels a pending report: the next text-only reply ends the run as answered", async () => {
  const { ctx } = fakeRunner();
  const script: any[] = Array.from({ length: 16 }, (_, i) => call("run_command", { command: scratch(i + 1) }));
  script.push(call("write_file", { path: "fix.txt", content: "fixed\n" })); // a real change after the refusal
  script.push({ role: "assistant", content: "Done: fix.txt written." });
  const ai = fakeAI(script);
  const r = await runAgent({ root: ctx.root, task: "t", base, key: "k", mode: "auto", fetchImpl: ai.f, ctx, profile: { ...DEFAULT, nudgeTests: false } });
  expect(r.stopped).toBe("answered"); expect(r.summary).toBe("Done: fix.txt written.");
  expect(ai.seen.at(-1).messages.some((m: any) => m.role === "user" && m.content === REPORT_THANKS)).toBe(false);
});
