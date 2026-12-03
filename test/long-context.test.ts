// Issue #425 run 3 (3 Dec 2026): a Syok Code job on syok-glm (GLM-5.3, 1,048,576-token window on Workers AI; its free fallback
// Nemotron 3 Ultra also 1M) shortened old output 938 times in 2,457 steps and re-read files 1,015 times, because every model
// used the default 120,000-character threshold (~30k tokens). Long-window models get a larger threshold so work is not thrown away.
import { test, expect } from "bun:test";
import { pickProfile, DEFAULT } from "../src/profiles.ts";
import { compact } from "../src/agent.ts";

test("syok-glm, glm-5.3 and glm-5.x get the long-context profile; other models are unchanged", () => {
  for (const m of ["syok-glm", "glm-5.3", "@cf/zai-org/glm-5.3", "zai-org/glm-5.2"]) {
    const p = pickProfile(m);
    expect(p.name).toBe("long-context");
    expect(p.compactAtChars).toBeGreaterThanOrEqual(400_000);
    expect(p.keepRecent).toBeGreaterThan(DEFAULT.keepRecent);
  }
  expect(pickProfile("gpt-6.1-sol").compactAtChars).toBe(DEFAULT.compactAtChars);
  expect(pickProfile("glm-4.7-flash").name).not.toBe("long-context");
});

test("on the long-context profile, 300k characters of tool output are kept whole; on the default they are shortened", () => {
  const build = () => { const m: any[] = [{ role: "system", content: "s" }, { role: "user", content: "t" }];
    for (let i = 0; i < 30; i++) { m.push({ role: "assistant", content: "", tool_calls: [{ id: "c" + i, type: "function", function: { name: "run_command", arguments: "{}" } }] }); m.push({ role: "tool", tool_call_id: "c" + i, name: "run_command", content: "x".repeat(10_000) }); }
    return m; };
  expect(compact(build(), pickProfile("syok-glm"))).toBe(0);
  expect(compact(build(), DEFAULT)).toBeGreaterThan(0);
});
