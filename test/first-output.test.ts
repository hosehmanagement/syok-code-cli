import { test, expect } from "bun:test";
import { join } from "node:path";
import { makeCtx, runTool, waitForFirstOutput } from "../src/tools.ts";
import { DEFAULT } from "../src/profiles.ts";
import { tmpProject } from "./helpers.ts";
import { stopJob } from "../src/jobs.ts";

process.env.SYOK_ENTRY = join(import.meta.dir, "..", "src", "main.ts");

/** A fake clock and sleep: time only moves when sleep is called, by the amount asked. */
function fakeClock() {
  let t = 0;
  const now = () => t;
  const sleep = async (ms: number) => { t += ms; };
  return { now, sleep, at: () => t };
}

test("waitForFirstOutput: output already there at 0 ms returns at 700", async () => {
  const c = fakeClock();
  await waitForFirstOutput(() => true, () => true, c);
  expect(c.at()).toBe(700);
});

test("waitForFirstOutput: first output at 1500 returns at 1500", async () => {
  const c = fakeClock();
  await waitForFirstOutput(() => c.at() >= 1500, () => true, c);
  expect(c.at()).toBe(1500);
});

test("waitForFirstOutput: never any output and still running returns at 3000", async () => {
  const c = fakeClock();
  await waitForFirstOutput(() => false, () => true, c);
  expect(c.at()).toBe(3000);
});

test("waitForFirstOutput: job ends silently at 900 returns at 900", async () => {
  const c = fakeClock();
  await waitForFirstOutput(() => false, () => c.at() < 900, c);
  expect(c.at()).toBe(900);
});

test("waitForFirstOutput: job ends silently at 300 returns at 700", async () => {
  const c = fakeClock();
  await waitForFirstOutput(() => false, () => c.at() < 300, c);
  expect(c.at()).toBe(700);
});

/** A fake clock whose sleep overruns by a fixed amount (optionally only on the first call). */
function slowClock(overrun: number, firstOnly = false) {
  let t = 0;
  const now = () => t;
  const sleep = async (ms: number) => { t += ms + (firstOnly && t > 0 ? 0 : overrun); };
  return { now, sleep, at: () => t };
}

test("waitForFirstOutput: first sleep overruns by 400, never any output, still running returns at 3000", async () => {
  const c = slowClock(400, true);
  await waitForFirstOutput(() => false, () => true, c);
  expect(c.at()).toBe(3000);
});

test("waitForFirstOutput: every sleep overruns by 7, never any output, still running returns at most 3007", async () => {
  const c = slowClock(7);
  await waitForFirstOutput(() => false, () => true, c);
  expect(c.at()).toBeLessThanOrEqual(3007);
});

const SLOW = "node -e \"setTimeout(()=>console.log('late line'),900); setInterval(()=>{},1000)\"";

test("job_start shows a slow job's first output", async () => {
  const d = tmpProject({});
  const c = makeCtx(d, "auto", async () => true, {}, DEFAULT);
  try {
    const r = await runTool(c, "job_start", { command: SLOW });
    expect(r).toContain("late line");
  } finally {
    stopJob(d, 1);
  }
});

test("bg_start shows a slow job's first output", async () => {
  const d = tmpProject({});
  const c = makeCtx(d, "auto", async () => true, {}, DEFAULT);
  try {
    const r = await runTool(c, "bg_start", { command: SLOW });
    expect(r).toContain("late line");
  } finally {
    c.bg.stopAll();
  }
});
