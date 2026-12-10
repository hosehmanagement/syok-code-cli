// A Syok key saved with a line break or space around it (a secret pasted with its final newline, for example).
// Syok Code must send and guard the key without that blank space, and the live checks must never pass or fail on it
// by accident: in run 48577793157 a key ending in a line break made `grep -q "$SYOK_API_KEY"` look for an empty pattern,
// which matches every line, so "the key was printed" failed although only "syk_" was printed.
import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { askModel } from "../src/agent.ts";
import { sandboxCall } from "../src/sandbox.ts";
import { webSearch } from "../src/web.ts";
import { typedProblem } from "../src/pty.ts";
import { keyShape } from "../src/doctor.ts";

const KEY = "syk_FAKEfakeFAKEfakeFAKEfakeFAKEfakeFAKE01"; // not a real key
const ROOT = join(import.meta.dir, "..");
const capture = (answer: () => Response) => {
  const seen: any[] = [];
  const f = (async (u: any, init: any) => { seen.push({ url: String(u), headers: init?.headers || {} }); return answer(); }) as unknown as typeof fetch;
  return { f, seen };
};

for (const [name, raw] of [["a final line break", KEY + "\n"], ["a final CR LF", KEY + "\r\n"], ["a space before and a line break after", " " + KEY + "\n"]] as const) {
  test(`the key with ${name} is sent without it (AI calls, the sandbox, web search)`, async () => {
    const ai = capture(() => Response.json({ choices: [{ message: { role: "assistant", content: "OK" } }] }));
    expect(await askModel("https://router.example", raw, "syok-coder", "hi", ai.f)).toBe("OK");
    expect(ai.seen[0].headers.authorization).toBe("Bearer " + KEY);
    const sb = capture(() => Response.json({ ok: true }));
    await sandboxCall({ base: "https://router.example", key: raw, f: sb.f }, "status");
    expect(sb.seen[0].headers.authorization).toBe("Bearer " + KEY);
    const ws = capture(() => Response.json({ hits: [{ title: "A", url: "https://a.example/", snippet: "s" }] }));
    await webSearch({ query: "bun test" }, { f: ws.f, base: "https://router.example", key: raw });
    expect(ws.seen[0].headers.authorization).toBe("Bearer " + KEY);
  });
}

test("syok doctor still sees the key as saved, so it can tell the owner about the blank space (and never shows the key)", () => {
  const r = keyShape(KEY + "\n");
  expect(r.ok).toBe(false); expect(r.text).toContain("has a space or line break in it"); expect(r.text).not.toContain(KEY.slice(5));
  expect(keyShape(KEY).ok).toBe(true);
});

test("typing the key into a terminal is refused even when the saved key ends in a line break", () => {
  expect(typedProblem("echo abcdefghijkl1234", {}, { SYOK_API_KEY: "abcdefghijkl1234\n" })).toContain("own keys");
  expect(typedProblem("echo abcdefghijkl1234", {}, { SYOK_API_KEY: "  abcdefghijkl1234 " })).toContain("own keys");
});

test("the bench scrub removes a key whose variable ends in a line break", () => {
  const d = mkdtempSync(join(tmpdir(), "key-ws-scrub-"));
  try {
    mkdirSync(join(d, "logs"), { recursive: true }); writeFileSync(join(d, "logs", "x.txt"), `401 for key ${KEY}.\n`);
    const c = spawnSync("bun", ["bench/swebench/scrub.ts", d, "SYOK_API_KEY"], { cwd: ROOT, encoding: "utf8", env: { PATH: process.env.PATH!, HOME: process.env.HOME || d, SYOK_API_KEY: KEY + "\n" } });
    expect(c.status).toBe(0); expect(c.stdout + c.stderr).not.toContain(KEY);
    expect(readFileSync(join(d, "logs", "x.txt"), "utf8")).toBe("401 for key <hidden>.\n");
  } finally { rmSync(d, { recursive: true, force: true }); }
});

// test/live/secret-check.sh, used by the live scripts: 0 = the secret is in a file, 1 = it is not, 2 = it cannot be checked.
const check = (min: number, secret: string, file: string) =>
  spawnSync("bash", ["-c", '. "$1"; secret_printed "$2" "$SECRET" "$3"', "x", join(ROOT, "test/live/secret-check.sh"), String(min), file], { encoding: "utf8", env: { PATH: process.env.PATH!, SECRET: secret } });
test.skipIf(process.platform === "win32")("live secret check: blank space around the secret never makes it match everything, and a short secret cannot pass", () => {
  const d = mkdtempSync(join(tmpdir(), "key-ws-live-"));
  try {
    const doc = join(d, "doctor.txt");
    // what syok doctor printed in run 48577793157: the length and the first characters, never the key
    writeFileSync(doc, "NOTE  Syok key: 44 characters, starts with syk_, has a space or line break in it\nOK    Reach Syok\n");
    for (const raw of [KEY + "\n", "\n" + KEY, KEY + "\r\n", KEY + "\n\n", " " + KEY + " ", KEY]) expect(check(20, raw, doc).status).toBe(1);
    // the key itself in the output is still found, with or without blank space around the secret
    writeFileSync(doc, "OK    Syok key: " + KEY + "\n");
    for (const raw of [KEY + "\n", " " + KEY, KEY]) expect(check(20, raw, doc).status).toBe(0);
    // a secret that is empty or short after trimming would make the check say nothing: it is reported as not checkable
    for (const raw of ["", "\n", "  \n", "syk_"]) { const r = check(20, raw, doc); expect(r.status).toBe(2); expect(r.stdout + r.stderr).not.toContain(KEY); }
    // blank space inside the secret: grep would split it into several patterns, so it is not checkable either
    expect(check(20, KEY.slice(0, 22) + "\n" + KEY.slice(22), doc).status).toBe(2);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

// The live script's own setup lines: in 37e7d4b a comment put after the new tool key swallowed STANDIN_PORT and
// STANDIN_LOG on the same line, so the stand-in wrote its log elsewhere and "the server received no call" failed
// although the call was made (live run 48606846283). Each export line is run here and its variables are checked.
test.skipIf(process.platform === "win32")("gaps-live.sh: the hosted-tools setup line sets the key, the port and the log", () => {
  const script = readFileSync(join(ROOT, "test/live/gaps-live.sh"), "utf8").split("\n");
  const line = script.find((l) => l.includes("export STANDIN_KEY=") && l.includes('P="$W/mcp"'));
  expect(line).toBeDefined();
  const d = mkdtempSync(join(tmpdir(), "key-ws-setup-"));
  try {
    const r = spawnSync("bash", ["-c", `W="$1"; ${line}\nprintf '%s|%s|%s' "\${#STANDIN_KEY}" "\${STANDIN_PORT-unset}" "\${STANDIN_LOG-unset}"`, "x", d], { encoding: "utf8", env: { PATH: process.env.PATH! } });
    const [len, port, log] = r.stdout.split("|");
    expect(+len).toBeGreaterThanOrEqual(20); expect(port).toBe("8791"); expect(log).toBe(join(d, "standin.log"));
  } finally { rmSync(d, { recursive: true, force: true }); }
});
