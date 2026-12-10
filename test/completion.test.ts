// The completion check of "syok action" jobs (10 Dec 2026, issues #555-#558 of syok-ai-router). The AI's own report said
// work was done that was not there ("implemented with the specified bodies", "including the hand-over tests", "twelve
// numbered tests"), and the issue's required test FILE names were ignored three times. Now Syok Code itself (code, not the
// model) reads the issue's required files and allowed list, checks them against git, runs exactly the listed test files,
// sends a gap back to the AI before it may finish (a fix round, up to a budget) and writes the report from git and the
// real test output.
import { test, expect } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseRequirements, hasRequirements, testCommandFor, evaluate, completionReport, gapMessage, COMPLETION_ROUNDS, type Requirements } from "../src/completion.ts";
import { runAgent } from "../src/agent.ts";
import { DEFAULT } from "../src/profiles.ts";
import { tmpProject, fakeAI, call } from "./helpers.ts";

// The real wording of issues #555 (R1), #556 (R2) and #557 (R3).
const R1 = "## Task: browser pane R1 (`src/agentbrowser.ts` only)\n\n### What to build — all in `src/agentbrowser.ts`\n\n### Tests first: NEW file `test/agentbrowser-pane.test.ts` (vitest, fakes only; reuse the fake socket pattern of `test/agents3.test.ts` \"browser tool\")\n1. one\n\n### Rules\n- Change only `src/agentbrowser.ts` and add `test/agentbrowser-pane.test.ts`. Do not edit `src/generated/customer-worker.txt` or `package-lock.json`. Do not touch `src/customer-worker-entry.ts` or `src/agents.ts` (the coordinator wires plan and scope later).\n- Do not weaken, skip or delete any existing test.\n";
const R2 = "## Task: browser pane R2 — the five pane route handlers (new `src/panebrowser.ts`)\n\n### What to build — new file `src/panebrowser.ts`\n\n### Tests first: NEW file `test/panebrowser-routes.test.ts` (vitest, a fake `PaneEngine` + in-memory KV; fixed thresholds)\n\n### Rules\n- Add only `src/panebrowser.ts` and `test/panebrowser-routes.test.ts`. Change no other file. Do not edit `src/generated/customer-worker.txt` or `package-lock.json`. Do not import from `src/agentbrowser.ts`.\n";

test("cc-1: the required new files, the allowed list, the forbidden files and the test files are read from the issue's words", () => {
  const r1 = parseRequirements(R1);
  expect(r1.newFiles).toEqual(["test/agentbrowser-pane.test.ts"]);
  expect(r1.allowed.sort()).toEqual(["src/agentbrowser.ts", "test/agentbrowser-pane.test.ts"]);
  expect(r1.forbidden.sort()).toEqual(["package-lock.json", "src/agents.ts", "src/customer-worker-entry.ts", "src/generated/customer-worker.txt"]);
  expect(r1.testFiles).toEqual(["test/agentbrowser-pane.test.ts"]); // test/agents3.test.ts is only a pattern to reuse, not a test to run
  const r2 = parseRequirements(R2);
  expect(r2.newFiles.sort()).toEqual(["src/panebrowser.ts", "test/panebrowser-routes.test.ts"]);
  expect(r2.allowed.sort()).toEqual(["src/panebrowser.ts", "test/panebrowser-routes.test.ts"]);
  expect(r2.forbidden).not.toContain("src/agentbrowser.ts"); // "Do not import from" is not a file rule
  expect(r2.testFiles).toEqual(["test/panebrowser-routes.test.ts"]);
});

test("cc-2: an issue without such sections asks nothing (no-op); odd text is never read as a path", () => {
  for (const t of ["Please fix the typo in the README.", "", "Make `x` faster. Use `npm test`.", "NEW file `src/*.ts`", "Change only `the button colour`."]) {
    const r = parseRequirements(t); expect(hasRequirements(r), t).toBe(false);
  }
  const none: Requirements = parseRequirements("fix it");
  const res = evaluate(none, { changed: ["a.ts"], exists: () => true, tests: null });
  expect(res.ok).toBe(true); expect(res.gaps).toEqual([]); expect(completionReport(res)).toBe("");
});

test("cc-3: missing required files, files outside the allowed list, forbidden files and failing or missing tests are gaps", () => {
  const req = parseRequirements(R1);
  const bad = evaluate(req, { changed: ["src/agentbrowser.ts", "src/agents.ts", "README.md"], exists: (p) => p !== "test/agentbrowser-pane.test.ts", tests: null });
  expect(bad.ok).toBe(false);
  expect(bad.missing).toEqual(["test/agentbrowser-pane.test.ts"]);
  expect(bad.outside.sort()).toEqual(["README.md", "src/agents.ts"]);
  expect(bad.forbiddenTouched).toEqual(["src/agents.ts"]);
  expect(bad.gaps.join("\n")).toContain("test/agentbrowser-pane.test.ts");
  const rep = completionReport(bad);
  expect(rep).toContain("NOT DONE"); expect(rep).toContain("test/agentbrowser-pane.test.ts"); expect(rep).toContain("README.md");
  const msg = gapMessage(bad); expect(msg).toContain("test/agentbrowser-pane.test.ts"); expect(msg).toContain("README.md");
  const failing = evaluate(req, { changed: ["src/agentbrowser.ts", "test/agentbrowser-pane.test.ts"], exists: () => true, tests: { command: "npx vitest run test/agentbrowser-pane.test.ts", passed: false, tail: "Tests  3 failed | 9 passed (12)" } });
  expect(failing.ok).toBe(false); expect(completionReport(failing)).toContain("3 failed | 9 passed");
  expect(completionReport(failing)).toMatch(/NOT DONE.*fail/i);
  const good = evaluate(req, { changed: ["src/agentbrowser.ts", "test/agentbrowser-pane.test.ts"], exists: () => true, tests: { command: "npx vitest run test/agentbrowser-pane.test.ts", passed: true, tail: "Tests  12 passed (12)" } });
  expect(good.ok).toBe(true); expect(completionReport(good)).not.toContain("NOT DONE"); expect(completionReport(good)).toContain("12 passed");
  // Listed test files that could not be run (no known test runner) are a gap too: never reported as passing.
  const notRun = evaluate(req, { changed: ["src/agentbrowser.ts", "test/agentbrowser-pane.test.ts"], exists: () => true, tests: { command: "", passed: null, tail: "no test runner" } });
  expect(notRun.ok).toBe(false); expect(completionReport(notRun)).toContain("NOT DONE");
});

test("cc-4: the command that runs exactly the listed test files comes from the project (vitest, jest, bun) or action.testFileCommand", () => {
  const v = tmpProject({ "package.json": JSON.stringify({ devDependencies: { vitest: "^3" } }) });
  expect(testCommandFor(v, ["test/a.test.ts", "test/b.test.ts"])).toBe("npx vitest run test/a.test.ts test/b.test.ts");
  const j = tmpProject({ "package.json": JSON.stringify({ devDependencies: { jest: "^29" } }) });
  expect(testCommandFor(j, ["test/a.test.ts"])).toBe("npx jest test/a.test.ts");
  const b = tmpProject({ "package.json": "{}", "bun.lock": "" });
  expect(testCommandFor(b, ["test/a.test.ts"])).toBe("bun test ./test/a.test.ts");
  expect(testCommandFor(v, ["test/a.test.ts"], { action: { testFileCommand: "make test FILES='{files}'" } })).toBe("make test FILES='test/a.test.ts'");
  expect(testCommandFor(tmpProject({ "x.py": "" }), ["test/a.test.ts"])).toBe(null);
  expect(testCommandFor(v, [])).toBe(null);
  expect(testCommandFor(v, ["test/a b.test.ts", "test/$(x).test.ts"])).toBe(null); // never a path the shell could misread
});

const base = "http://fake";
const R = "### Tests first: NEW file `test/x.test.ts`\n### Rules\n- Add only `src/x.ts` and `test/x.test.ts`. Change no other file.\n";

test("cc-5: a job that finishes with a required file missing is sent back with the gap (a fix round); once it is there, the finish stands", async () => {
  const d = tmpProject({ "package.json": "{}" });
  const ai = fakeAI([
    call("write_file", { path: "src/x.ts", content: "export const x = 1;\n" }),
    call("finish", { summary: "Implemented x with the specified tests." }), // false claim: no test file
    call("write_file", { path: "test/x.test.ts", content: "ok\n" }),
    call("finish", { summary: "now really done" }),
  ].map((s) => () => s));
  const changed = () => ["src/x.ts", ...(existsSync(join(d, "test/x.test.ts")) ? ["test/x.test.ts"] : [])];
  const r = await runAgent({ root: d, task: R, base, key: "k", mode: "auto", fetchImpl: ai.f, profile: { ...DEFAULT, maxSteps: 50 }, noSummary: true, completion: { req: parseRequirements(R), changed, testCommand: "true", rounds: COMPLETION_ROUNDS } });
  const sent = r.messages.filter((m) => m.role === "user").map((m) => String(m.content)).find((c) => c.includes("completion check"));
  expect(sent).toBeDefined(); expect(sent).toContain("test/x.test.ts");
  expect(r.stopped).toBe("finished"); expect(r.summary).toBe("now really done");
  expect(r.completion?.ok).toBe(true); expect(r.completion?.tests?.passed).toBe(true);
  expect(r.stats?.completionRounds).toBe(1);
});

test("cc-6: failing listed tests are run for real and sent back; after the budget of rounds the finish is accepted but the result says NOT DONE", async () => {
  const d = tmpProject({ "package.json": "{}", "src/x.ts": "", "test/x.test.ts": "" });
  const ai = fakeAI([() => call("finish", { summary: "All twelve tests pass." })]);
  const r = await runAgent({ root: d, task: R, base, key: "k", mode: "auto", fetchImpl: ai.f, profile: { ...DEFAULT, maxSteps: 50 }, noSummary: true, completion: { req: parseRequirements(R), changed: () => ["src/x.ts", "test/x.test.ts"], testCommand: "echo 'Tests  2 failed | 10 passed (12)'; exit 1", rounds: 2 } });
  const rounds = r.messages.filter((m) => m.role === "user" && String(m.content).includes("completion check"));
  expect(rounds.length).toBe(2);
  expect(String(rounds[0].content)).toContain("2 failed | 10 passed");
  expect(r.stopped).toBe("finished");
  expect(r.completion?.ok).toBe(false); expect(r.completion?.tests?.passed).toBe(false);
  expect(completionReport(r.completion!)).toContain("NOT DONE");
  expect(r.stats?.completionRounds).toBe(2);
});

test("cc-7: without requirements nothing changes: no test run, no extra message", async () => {
  const d = tmpProject({ "a.txt": "a" });
  let ran = 0;
  const ai = fakeAI([call("finish", { summary: "only" })].map((s) => () => s));
  const r = await runAgent({ root: d, task: "fix it", base, key: "k", mode: "auto", fetchImpl: ai.f, profile: { ...DEFAULT, maxSteps: 50 }, completion: { req: parseRequirements("fix it"), changed: () => { ran++; return []; }, testCommand: null, rounds: 3 } });
  expect(r.summary).toBe("only"); expect(r.completion).toBeUndefined(); expect(ran).toBe(0);
});

import { summarizeHistory } from "../src/compactor.ts";
test("cc-8: summarizing a long run keeps the task word for word (the R1 fix round lost the issue's tests after its summary)", async () => {
  const task = "Task:\n" + "Section text. ".repeat(600) + "\n### Tests first: NEW file `test/keep-me.test.ts`\n";
  const msgs: any[] = [{ role: "system", content: "sys" }, { role: "user", content: task }];
  for (let i = 0; i < 20; i++) msgs.push({ role: "assistant", content: "step " + i }, { role: "user", content: "result " + i });
  const r = await summarizeHistory(msgs, async () => "short summary", { task }); // the run's request, as agent.ts passes it
  expect(r.removed).toBeGreaterThan(0);
  expect(r.messages[0].content).toBe("sys"); expect(String(r.messages[1].content).startsWith(task)).toBe(true); expect(r.messages[2].role).toBe("assistant"); // never two user messages in a row
  expect(r.messages.some((m) => String(m.content).includes("short summary"))).toBe(true);
  expect(r.messages.filter((m) => String(m.content).includes("test/keep-me.test.ts")).length).toBe(1);
});
test("cc-9: a second summary keeps the task once and replaces the first summary (no pile-up)", async () => {
  const task = "Task: build R1 with NEW file `test/r1.test.ts`";
  const mk = (head: any[]) => { const m: any[] = [...head]; for (let i = 0; i < 20; i++) m.push({ role: "assistant", content: "s" + i }, { role: "user", content: "r" + i }); return m; };
  const one = await summarizeHistory(mk([{ role: "system", content: "sys" }, { role: "user", content: task }]), async () => "FIRST", { task });
  const two = await summarizeHistory(mk(one.messages.slice(0, 3)), async () => "SECOND", { task });
  const head = String(two.messages[1].content);
  expect(head.startsWith(task)).toBe(true); expect(head).toContain("SECOND"); expect(head).not.toContain("FIRST");
  expect(head.split("test/r1.test.ts").length).toBe(2);
});
