// Prompt-cache counting (issue #82): addUsage/mergeUsage pick up Anthropic's cache_read_input_tokens /
// cache_creation_input_tokens and OpenAI-style prompt_tokens_details.cached_tokens, and instanceCost prices them.
import { test, expect } from "bun:test";
import { addUsage, mergeUsage, emptyUsage, describeUsage } from "../src/agent.ts";
import { instanceCost } from "../bench/swebench/run.ts";
import { syok } from "../bench/adapters/syok.ts";

const route = { provider: "anthropic", model: "claude-sonnet-5", attempts: "1", details: "" };

test("addUsage: Anthropic-style cache fields are counted, keys only when above 0", () => {
  const u = emptyUsage();
  addUsage(u, { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100, cache_read_input_tokens: 800, cache_creation_input_tokens: 150 }, route);
  expect(u).toEqual({ input: 1000, output: 100, total: 1100, steps: 1, cacheRead: 800, cacheWrite: 150, by: { "anthropic / claude-sonnet-5": { steps: 1, input: 1000, output: 100, cacheRead: 800, cacheWrite: 150 } } });
});

test("addUsage: OpenAI-style prompt_tokens_details.cached_tokens count as cache reads", () => {
  const u = emptyUsage();
  addUsage(u, { prompt_tokens: 500, completion_tokens: 50, total_tokens: 550, prompt_tokens_details: { cached_tokens: 400 } }, route);
  expect(u).toEqual({ input: 500, output: 50, total: 550, steps: 1, cacheRead: 400, by: { "anthropic / claude-sonnet-5": { steps: 1, input: 500, output: 50, cacheRead: 400 } } });
});

test("addUsage: no cache fields means no cache keys", () => {
  const u = emptyUsage();
  addUsage(u, { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 }, route);
  addUsage(u, undefined, undefined);
  expect(u).toEqual({ input: 100, output: 10, total: 110, steps: 2, by: { "anthropic / claude-sonnet-5": { steps: 1, input: 100, output: 10 } } });
  expect(describeUsage(u)).not.toContain("cache");
});

test("mergeUsage: cache counts add up, keys only when above 0", () => {
  const a = emptyUsage();
  addUsage(a, { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, cache_read_input_tokens: 60, cache_creation_input_tokens: 20 }, route);
  const b = emptyUsage();
  addUsage(b, { prompt_tokens: 50, completion_tokens: 5, total_tokens: 55 }, route);
  const into = emptyUsage();
  mergeUsage(into, a); mergeUsage(into, b);
  expect(into).toEqual({ input: 150, output: 15, total: 165, steps: 2, cacheRead: 60, cacheWrite: 20, by: { "anthropic / claude-sonnet-5": { steps: 2, input: 150, output: 15, cacheRead: 60, cacheWrite: 20 } } });
  const none = emptyUsage();
  mergeUsage(none, b);
  expect(none).toEqual({ input: 50, output: 5, total: 55, steps: 1, by: { "anthropic / claude-sonnet-5": { steps: 1, input: 50, output: 5 } } });
});

test("describeUsage: cache reads appear in the summary line only when above 0", () => {
  const u = emptyUsage();
  addUsage(u, { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100, cache_read_input_tokens: 800 }, route);
  expect(describeUsage(u)).toBe("1 AI call, 1.0k tokens in, 100 out, 800 read from cache; answered by anthropic / claude-sonnet-5 (1 step)");
});

const sonnet5 = { "claude-sonnet-5": { in: 2, out: 10, cache_read: 0.2, cache_write_5m: 2.5 } };

test("instanceCost: cache counts are priced at the cache prices (claude-sonnet-5)", () => {
  // (10000 - 8000 - 1000) * 2 + 8000 * 0.2 + 1000 * 2.5 + 2000 * 10 = 2000 + 1600 + 2500 + 20000 = 26100 per million
  const r = instanceCost({ costUsd: null, byModel: { "anthropic / claude-sonnet-5": { input: 10000, output: 2000, cacheRead: 8000, cacheWrite: 1000 } } }, sonnet5);
  expect(r).toEqual({ usd: 0.0261, source: "prices" });
});

test("instanceCost: without cache counts the result is exactly today's", () => {
  const r = instanceCost({ costUsd: null, byModel: { "anthropic / claude-sonnet-5": { input: 10000, output: 2000 } } }, sonnet5);
  expect(r).toEqual({ usd: (10000 * 2 + 2000 * 10) / 1e6, source: "prices" });
});

test("instanceCost: cache counts but no cache price means unknown, never guessed", () => {
  const noCachePrice = { "claude-sonnet-5": { in: 2, out: 10 } };
  const r = instanceCost({ costUsd: null, byModel: { "anthropic / claude-sonnet-5": { input: 10000, output: 2000, cacheRead: 8000 } } }, noCachePrice);
  expect(r).toEqual({ usd: null, source: "unknown" });
});

test("syok adapter parse: cacheReadTokens from usage.cacheRead, null when absent, byModel keeps cache counts", () => {
  const u = syok.parse('{"stopped":"finished","usage":{"input":20,"output":10,"total":30,"cacheRead":15,"by":{"anthropic / claude-x":{"steps":1,"input":20,"output":10,"cacheRead":15,"cacheWrite":5}}}}', "");
  expect(u.cacheReadTokens).toBe(15);
  expect(u.byModel).toEqual({ "anthropic / claude-x": { steps: 1, input: 20, output: 10, cacheRead: 15, cacheWrite: 5 } });
  expect(syok.parse('{"stopped":"finished","usage":{"input":20,"output":10,"total":30}}', "").cacheReadTokens).toBeNull();
});
