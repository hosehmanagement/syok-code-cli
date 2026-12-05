// Decision 24 (3 Dec 2026): Syok Code keeps working until a multi-file job is finished. No small step limit, no stop after
// a handful of refused re-reads, a clean hand-over before GitHub's 6-hour limit with an automatic follow-up job, and a
// machine-readable weakness log on every job.
import { test, expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { runAgent, NO_PROGRESS_STOP, ESCALATE_EVERY } from "../src/agent.ts";
import { actionOptions, runAction, statsBlock, STATS_MARK, writeJobSummary, continueTask, WORKFLOW, type AgentOutcome } from "../src/action.ts";
import { realRun, type Run } from "../src/pr.ts";
import { DEFAULT } from "../src/profiles.ts";
import { tmpProject, tmpDir, fakeAI, call } from "./helpers.ts";

const base = "http://fake";
const lines = (n: number, tag = "line") => Array.from({ length: n }, (_, i) => `${tag} ${i + 1} ` + "x".repeat(40)).join("\n");

// ---------- 1. the step limit ----------
test("1: action.maxSteps goes up to 100000 (effectively no limit); autoContinue is read and clamped", () => {
  const logs: string[] = []; const log = (s: string) => logs.push(s);
  expect(actionOptions({ settings: { action: { maxSteps: 100000 } }, log }).maxSteps).toBe(100000);
  expect(actionOptions({ settings: { action: { maxSteps: 5000 } }, log }).maxSteps).toBe(5000);
  expect(actionOptions({ settings: { action: { maxSteps: 9_000_000 } }, log }).maxSteps).toBe(100000);
  expect(actionOptions({ settings: {}, log }).autoContinue).toBe(0);
  expect(actionOptions({ settings: { action: { autoContinue: 10 } }, log }).autoContinue).toBe(10);
  expect(actionOptions({ settings: { action: { autoContinue: 500 } }, log }).autoContinue).toBe(20);
  expect(actionOptions({ settings: { action: { autoContinue: -3 } }, log }).autoContinue).toBe(0);
  logs.length = 0;
  expect(actionOptions({ settings: { action: { autoContinue: "lots" } }, log }).autoContinue).toBe(0);
  expect(logs.join("\n")).toContain("action.autoContinue");
});

// ---------- 2. refused re-reads do not end the job ----------
test("2a: more than 8 refused re-reads no longer stop the job; it finishes when the AI moves on", async () => {
  const d = tmpProject({ "a.txt": lines(20), "b.txt": lines(20) });
  const script: any[] = [call("read_file", { path: "a.txt" }), call("read_file", { path: "b.txt" })];
  for (let i = 0; i < 20; i++) script.push(call("read_file", { path: i % 2 ? "b.txt" : "a.txt" }));
  script.push(call("finish", { summary: "done" }));
  const ai = fakeAI(script.map((s) => () => s));
  const r = await runAgent({ root: d, task: "t", base, key: "k", fetchImpl: ai.f, profile: { ...DEFAULT, maxSteps: 200 } });
  expect(r.stopped).toBe("finished");
  expect(r.stats!.refusedRepeats).toBe(20);
});

test("2b: after repeated refusals the AI gets the read note again plus a one-line instruction to act", async () => {
  const d = tmpProject({ "a.txt": lines(20), "b.txt": lines(20) });
  const script: any[] = [call("read_file", { path: "a.txt" }), call("read_file", { path: "b.txt" })];
  for (let i = 0; i < ESCALATE_EVERY; i++) script.push(call("read_file", { path: i % 2 ? "b.txt" : "a.txt" }));
  script.push(call("finish", { summary: "done" }));
  const ai = fakeAI(script.map((s) => () => s));
  const r = await runAgent({ root: d, task: "t", base, key: "k", fetchImpl: ai.f, profile: { ...DEFAULT, maxSteps: 200 } });
  const tools = r.messages.filter((m) => m.role === "tool").map((m) => String(m.content));
  const first = tools[2], last = tools[2 + ESCALATE_EVERY - 1];
  expect(first).toMatch(/^You already read a\.txt lines 1-20/); expect(first).not.toContain("Stop reading");
  expect(last).toMatch(/^You already read/);
  expect(last).toContain("line 1 "); // the read note: path, range and first lines again
  expect(last).toMatch(/Stop reading\. Act now: make the edit .*edit_file.* or run the tests/);
  expect(r.stats!.escalations).toBe(1);
});

test("2c: a run that only re-reads stops as stuck after NO_PROGRESS_STOP actions in a row without progress", async () => {
  expect(NO_PROGRESS_STOP).toBe(60);
  const d = tmpProject({ "a.txt": lines(20), "b.txt": lines(20) });
  let n = 0; const ai = fakeAI([() => call("read_file", { path: n++ % 2 ? "b.txt" : "a.txt" })]);
  const r = await runAgent({ root: d, task: "t", base, key: "k", fetchImpl: ai.f, profile: { ...DEFAULT, maxSteps: 500 } });
  expect(r.stopped).toBe("stuck"); expect(r.steps).toBe(2 + NO_PROGRESS_STOP);
  expect(r.summary).toMatch(/re-read/); expect(r.stats!.endReason).toBe("stuck");
});

test("2d: an edit, a command or a new read resets the count; identical calls count as no progress too", async () => {
  const d = tmpProject({ "a.txt": lines(20), "b.txt": lines(20) });
  const script: any[] = [call("read_file", { path: "a.txt" }), call("read_file", { path: "b.txt" })];
  for (let i = 0; i < 50; i++) script.push(call("read_file", { path: i % 2 ? "b.txt" : "a.txt" }));
  script.push(call("run_command", { command: "echo hi" }));
  for (let i = 0; i < 50; i++) script.push(call("read_file", { path: i % 2 ? "b.txt" : "a.txt" }));
  script.push(call("finish", { summary: "done" }));
  const ai = fakeAI(script.map((s) => () => s));
  const r = await runAgent({ root: d, task: "t", base, key: "k", mode: "auto", fetchImpl: ai.f, profile: { ...DEFAULT, maxSteps: 500 } });
  expect(r.stopped).toBe("finished");
  const same = call("list_files", {}); const ai2 = fakeAI([same]);
  const r2 = await runAgent({ root: d, task: "t", base, key: "k", fetchImpl: ai2.f, profile: { ...DEFAULT, maxSteps: 500 } });
  expect(r2.stopped).toBe("stuck"); expect(r2.steps).toBeGreaterThanOrEqual(NO_PROGRESS_STOP); expect(r2.steps).toBeLessThan(NO_PROGRESS_STOP + 5);
});

// ---------- 3. the wall-clock deadline ----------
test("3a: a deadline already passed stops the job before the first AI call, as time_limit", async () => {
  const d = tmpProject({ "a.txt": "x" });
  const ai = fakeAI([call("finish", { summary: "ok" })]);
  const r = await runAgent({ root: d, task: "t", base, key: "k", fetchImpl: ai.f, deadline: Date.now() - 1 });
  expect(r.stopped).toBe("time_limit"); expect(r.steps).toBe(0); expect(ai.seen.length).toBe(0);
  expect(r.summary).toMatch(/time limit/i);
});

test("3b: the deadline is checked before every step", async () => {
  const d = tmpProject({ "a.txt": "x" });
  let clock = 1000; let n = 0;
  const ai = fakeAI([() => { clock += 100; return call("search", { pattern: "q" + n++ }); }]);
  const r = await runAgent({ root: d, task: "t", base, key: "k", fetchImpl: ai.f, deadline: 1450, now: () => clock, profile: { ...DEFAULT, maxSteps: 100 } });
  expect(r.stopped).toBe("time_limit"); expect(r.steps).toBe(5);
});

// ---------- 4. the weakness log ----------
test("4a: every run returns its stats: tool calls by type, refusals, failed edits, test runs, steps, tokens, end reason", async () => {
  const d = tmpProject({ "a.txt": "hello\n" });
  const ai = fakeAI([call("read_file", { path: "a.txt" }), call("read_file", { path: "a.txt" }), call("edit_file", { path: "a.txt", old_text: "nope", new_text: "x" }),
    call("edit_file", { path: "a.txt", old_text: "hello", new_text: "bye" }), call("run_command", { command: "echo test" }), call("finish", { summary: "ok" })]);
  const r = await runAgent({ root: d, task: "t", base, key: "k", mode: "auto", fetchImpl: ai.f, profile: { ...DEFAULT, nudgeTests: false } });
  const s = r.stats!;
  expect(s.toolCalls).toEqual({ read_file: 2, edit_file: 2, run_command: 1, finish: 1 });
  expect(s.refusedRepeats).toBe(1); expect(s.failedEdits).toBe(1); expect(s.testRuns).toBe(1);
  expect(s.steps).toBe(6); expect(s.tokens).toBe(60); expect(s.endReason).toBe("finished");
  expect(s.compactions).toBe(0); expect(s.providerSwitches).toBe(0);
});

test("4b: a provider switch and a compaction are counted", async () => {
  const d = tmpProject({ "a.txt": lines(200) });
  let n = 0; const provs = ["deepseek", "qwen", "qwen"];
  const f = (async (_u: any, o: any) => {
    const i = n++; const msg = i < 2 ? call("read_file", { path: "a.txt", start_line: i * 100 + 1, end_line: i * 100 + 100 }) : call("finish", { summary: "ok" });
    return new Response(JSON.stringify({ choices: [{ message: msg }], usage: { total_tokens: 5 } }), { status: 200, headers: { "x-syok-provider": provs[i] || "qwen", "x-syok-model": "m" } });
  }) as unknown as typeof fetch;
  const r = await runAgent({ root: d, task: "t", base, key: "k", fetchImpl: f, noSummary: true, profile: { ...DEFAULT, compactAtChars: 3000, keepRecent: 0, maxToolChars: 1000 } } as any);
  expect(r.stats!.providerSwitches).toBe(1);
  expect(r.stats!.compactions).toBeGreaterThanOrEqual(1);
});

test("4c: the stats block is machine-readable and goes to the job summary file", () => {
  const stats = { steps: 3, aiCalls: 3, tokens: 30, endReason: "time_limit", toolCalls: { read_file: 2 }, refusedRepeats: 1, duplicateCalls: 0, escalations: 0, compactions: 0, failedEdits: 0, testRuns: 0, providerSwitches: 0, nearRepeats: 0 };
  const b = statsBlock(stats, { chain: 2 });
  expect(b).toContain(STATS_MARK);
  const json = JSON.parse(/```json\n([\s\S]*?)\n```/.exec(b)![1]);
  expect(json).toEqual({ ...stats, chain: 2 });
  const file = join(tmpDir("sum-"), "summary.md"); writeFileSync(file, "before\n");
  writeJobSummary({ GITHUB_STEP_SUMMARY: file }, stats, { chain: 2 });
  const text = readFileSync(file, "utf8"); expect(text).toStartWith("before\n"); expect(text).toContain('"endReason": "time_limit"');
  writeJobSummary({}, stats); // no summary file: nothing happens, no error
});

// ---------- 3 (action side). hand-over and the automatic follow-up job ----------
const git = (cwd: string, ...a: string[]) => { const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", ...a], { cwd, encoding: "utf8" }); if (r.status !== 0) throw new Error("git " + a.join(" ") + ": " + r.stderr); return r.stdout.trim(); };
function repo() {
  const remote = tmpDir("remote-"); git(remote, "init", "-q", "--bare");
  const work = tmpProject({ "a.js": "module.exports = 1;\n" }); git(work, "init", "-q"); git(work, "add", "-A"); git(work, "commit", "-qm", "first"); git(work, "branch", "-M", "main"); git(work, "remote", "add", "origin", remote); git(work, "push", "-q", "-u", "origin", "main");
  return { remote, work };
}
const issueComment = { action: "created", comment: { id: 77, body: "@syok build the big feature", user: { login: "lau", type: "User" }, author_association: "OWNER" }, issue: { number: 12, title: "Big feature", body: "Change many files.", user: { login: "lau" } } };
const STATS = { steps: 5, aiCalls: 5, tokens: 50, endReason: "time_limit", toolCalls: { edit_file: 1 }, refusedRepeats: 0, duplicateCalls: 0, escalations: 0, compactions: 0, failedEdits: 0, testRuns: 0, providerSwitches: 0, nearRepeats: 0 };
function harness(ev: any, name: string, out: Partial<AgentOutcome>, o: { autoContinue?: number; prBranch?: string; summaryFile?: string; edit?: boolean } = {}) {
  const r = repo(); const evFile = join(tmpDir("ev-"), "event.json"); writeFileSync(evFile, JSON.stringify(ev));
  if (o.prBranch) { git(r.work, "checkout", "-q", "-b", o.prBranch); writeFileSync(join(r.work, "pr.txt"), "earlier work\n"); git(r.work, "add", "-A"); git(r.work, "commit", "-qm", "earlier work"); git(r.work, "push", "-q", "-u", "origin", o.prBranch); git(r.work, "checkout", "-q", "main"); }
  const ghCalls: string[][] = []; const bodies: string[] = []; const tasks: string[] = [];
  const run: Run = (cmd, args, cwd) => {
    if (cmd !== "gh") return realRun(cmd, args, cwd);
    ghCalls.push(args);
    const i = args.indexOf("--body-file"); if (i >= 0) bodies.push(readFileSync(args[i + 1], "utf8"));
    if (args[0] === "pr" && args[1] === "checkout") { const c = realRun("git", ["checkout", "-q", o.prBranch || "main"], cwd); realRun("git", ["fetch", "-q", "origin"], cwd); return { code: c.code, out: c.out }; }
    if (args[0] === "pr" && args[1] === "view" && args.includes("isCrossRepository")) return { code: 0, out: "false" };
    if (args[0] === "pr" && args[1] === "view") return { code: 0, out: JSON.stringify({ title: "Syok Code: #12 build the big feature", body: "Half done.\n\nCloses #12.", baseRefName: "main", headRefName: o.prBranch || "main" }) };
    if (args[0] === "issue" && args[1] === "view") return { code: 0, out: JSON.stringify({ title: "Big feature", body: "Change many files." }) };
    if (args[0] === "pr" && args[1] === "create") return { code: 0, out: "https://github.com/me/app/pull/99\n" };
    return { code: 0, out: "" };
  };
  const go = () => runAction({ options: { autoContinue: o.autoContinue ?? 10 }, run, log: () => {}, root: r.work,
    env: { GITHUB_EVENT_NAME: name, GITHUB_EVENT_PATH: evFile, GITHUB_REPOSITORY: "me/app", GITHUB_WORKFLOW_REF: "me/app/.github/workflows/syok.yml@refs/heads/main", SYOK_BASE_URL: "https://me.example", SYOK_API_KEY: "syk_x", ...(o.summaryFile ? { GITHUB_STEP_SUMMARY: o.summaryFile } : {}) },
    agent: async (task) => { tasks.push(task); if (o.edit !== false) writeFileSync(join(r.work, "a.js"), "module.exports = 2;\n"); return { summary: "Did part of it.", stopped: "finished", touched: ["a.js"], stats: STATS, ...out } as AgentOutcome; } });
  return { ...r, go, ghCalls, bodies, tasks };
}
const dispatches = (calls: string[][]) => calls.filter((c) => c[0] === "workflow" && c[1] === "run" && c[2] === "syok.yml");

test("3c: a job that ran out of time pushes a draft pull request, then starts the follow-up job on it", async () => {
  const h = harness(issueComment, "issue_comment", { stopped: "time_limit", summary: "Stopped: the time limit is near.", todos: "3. update the docs" });
  const res = await h.go();
  expect(res.did).toBe("opened pull request");
  expect(h.ghCalls.find((c) => c[1] === "create")).toContain("--draft");
  const d = dispatches(h.ghCalls); expect(d.length).toBe(1);
  expect(d[0]).toContain("pr=99"); expect(d[0]).toContain("chain=1");
  const note = d[0].find((x) => x.startsWith("note="))!; expect(note).toContain("update the docs");
  expect(h.bodies.at(-1)).toMatch(/started follow-up job 1 of 10/i);
});

test("3d: a finished job, a job that changed nothing, and a job at the chain limit start no follow-up", async () => {
  const done = harness(issueComment, "issue_comment", { stopped: "finished" }); await done.go(); expect(dispatches(done.ghCalls).length).toBe(0);
  const off = harness(issueComment, "issue_comment", { stopped: "stuck" }, { autoContinue: 0 }); await off.go(); expect(dispatches(off.ghCalls).length).toBe(0);
  const ev = { inputs: { pr: "99", chain: "10", note: "finish the docs" }, sender: { login: "github-actions[bot]", type: "Bot" } };
  const last = harness(ev, "workflow_dispatch", { stopped: "time_limit" }, { prBranch: "syok/issue-12-big" });
  await last.go(); expect(dispatches(last.ghCalls).length).toBe(0);
  expect(last.bodies.at(-1)).toMatch(/follow-up limit \(10\)/);
  const nothing = harness(ev, "workflow_dispatch", { stopped: "stuck" }, { prBranch: "syok/issue-12-big", edit: false });
  const nr = await nothing.go(); expect(dispatches(nothing.ghCalls).length).toBe(0); expect(nr.code).toBe(1);
});

test("3e: the follow-up job continues on the pull request's branch and re-reads the issue and the diff, not starting over", async () => {
  const ev = { inputs: { pr: "99", chain: "1", note: "update the docs" }, sender: { login: "github-actions[bot]", type: "Bot" } };
  const h = harness(ev, "workflow_dispatch", { stopped: "time_limit" }, { prBranch: "syok/issue-12-big" });
  const res = await h.go();
  expect(res.did).toBe("pushed to pull request");
  const t = h.tasks[0];
  expect(t).toContain("Continue from the current branch"); expect(t).toContain("Remaining work: update the docs");
  expect(t).toContain("Big feature"); expect(t).toContain("Change many files."); // the issue, read again
  expect(t).toContain("pr.txt"); // the branch's diff so far
  expect(t).toMatch(/do not start over/i);
  expect(git(h.work, "rev-parse", "--abbrev-ref", "HEAD")).toBe("syok/issue-12-big");
  const d = dispatches(h.ghCalls); expect(d.length).toBe(1); expect(d[0]).toContain("chain=2"); expect(d[0]).toContain("pr=99");
});

test("3f: workflow_dispatch input is checked: a missing or bad pull request number does nothing", async () => {
  const bad = harness({ inputs: { pr: "12; rm -rf /", chain: "1" } }, "workflow_dispatch", {}); const r = await bad.go();
  expect(r.did).toMatch(/^skipped/); expect(bad.tasks.length).toBe(0);
  expect(continueTask({ pr: 5, chain: 1, note: "x".repeat(9000), title: "t", body: "b", issue: "", diff: "" }).length).toBeLessThan(20000);
});

test("4d: the weakness log goes into the pull request comment and the job summary", async () => {
  const file = join(tmpDir("sum-"), "summary.md"); writeFileSync(file, "");
  const h = harness(issueComment, "issue_comment", { stopped: "time_limit" }, { summaryFile: file });
  await h.go();
  expect(h.bodies.at(-1)).toContain(STATS_MARK); expect(h.bodies.at(-1)).toContain('"endReason": "time_limit"');
  expect(readFileSync(file, "utf8")).toContain('"endReason": "time_limit"');
});

test("3g: the workflow written by syok github-action can be started for a follow-up and stops in time to hand over", () => {
  expect(WORKFLOW).toContain("workflow_dispatch:"); expect(WORKFLOW).toMatch(/pr:\s*\n\s*description/);
  expect(WORKFLOW).toContain("SYOK_STOP_BY"); expect(WORKFLOW).toContain("github.event_name == 'workflow_dispatch'");
  expect(WORKFLOW).toContain("inputs.pr");
});

test("3h: the follow-up job finds the issue a pull request belongs to (Closes #N, Fixes #N, Refs #N, Draft fix for #N)", async () => {
  const { linkedIssue } = await import("../src/action.ts");
  expect(linkedIssue("Half done.\n\nCloses #12.")).toBe(12);
  expect(linkedIssue("Draft fix for #431, written by Syok Code.")).toBe(431);
  expect(linkedIssue("refs #7")).toBe(7);
  expect(linkedIssue("no issue here, see PR #5 discussion")).toBe(0);
});
