// 4 Dec 2026, live on a Syok Bot computer: with the computer's model route switched off, `syok -p ...` printed a page of minified
// source, a stack trace and "missing sourcemaps" around the route's one useful sentence. A refused AI call must end with ONE plain
// line (the server's own message when it sends one), exit code 1, and no source, stack or Bun notes.
import { test, expect, beforeAll } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpDir } from "./helpers.ts";

const bundle = join(tmpDir("syok-err-"), "syok.js");
beforeAll(() => { const r = spawnSync("bun", ["build", join(import.meta.dir, "..", "src", "main.ts"), "--target=bun", "--minify", "--outfile", bundle], { encoding: "utf8" }); if (r.status !== 0) throw new Error(r.stderr); }, 120000);

const MSG = "The model route for your computer is off. Turn it on in settings.";
async function run(status: number, body: string) {
  const ai = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(body, { status, headers: { "content-type": "application/json" } }) });
  const home = tmpDir("home-");
  try {
    return await new Promise<{ out: string; code: number | null }>((res) => {
      const p = spawn("bun", [bundle, "-p", "say hi", "--no-confine", "--cwd", home], { env: { PATH: process.env.PATH, HOME: home, SYOK_BASE_URL: `http://127.0.0.1:${ai.port}/v1`, SYOK_API_KEY: "k", SYOK_MODEL: "m" } });
      let o = ""; p.stdout.on("data", (d) => (o += d)); p.stderr.on("data", (d) => (o += d)); p.on("exit", (c) => res({ out: o, code: c }));
    });
  } finally { ai.stop(true); }
}

test("a 403 with an OpenAI-style error body: one plain line with the server's message, exit 1, no source or stack", async () => {
  const r = await run(403, JSON.stringify({ error: { message: MSG, type: "authentication_error", code: "model_route_off" } }));
  expect(r.code).toBe(1);
  expect(r.out).toContain(MSG);
  expect(r.out).not.toMatch(/^\s*\d+ \| /m);           // no source excerpt
  expect(r.out).not.toMatch(/^\s+at /m);               // no stack frames
  expect(r.out).not.toMatch(/sourcemap|Bun v\d/i);     // no Bun crash notes
  expect(r.out).not.toContain('"type":"authentication_error"'); // the message, not the raw JSON
}, 60000);

test("a 401 with a plain-text body still ends in one plain line, exit 1", async () => {
  const r = await run(401, "nope, bad key");
  expect(r.code).toBe(1);
  expect(r.out).toContain("nope, bad key");
  expect(r.out).not.toMatch(/^\s+at /m);
  expect(r.out).not.toMatch(/sourcemap|Bun v\d/i);
}, 60000);
