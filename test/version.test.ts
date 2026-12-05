// `syok --version` must print the version of package.json, from source and from the one-file program users install,
// and the JetBrains add-on and the README must carry the same number (so a version bump cannot miss one of them).
import { test, expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "./helpers.ts";
import { VERSION } from "../src/version.ts";

const root = join(import.meta.dir, "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const env = { ...process.env, SYOK_API_KEY: "", SYOK_BASE_URL: "", HOME: tmpDir("syok-ver-home-"), USERPROFILE: tmpDir("syok-ver-home-") } as any;

test("the version is the one in package.json and looks like a version", () => {
  expect(VERSION).toBe(pkg.version);
  expect(VERSION).toMatch(/^\d+\.\d+\.\d+$/);
});

test("syok --version, -V and version print it and need no address or key", () => {
  for (const a of ["--version", "-V", "version"]) {
    const r = spawnSync("bun", [join(root, "src", "main.ts"), a], { encoding: "utf8", env });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe("Syok Code " + pkg.version);
  }
});

test("the one-file program (as installed) prints the same version, and help lists the command", () => {
  const out = join(tmpDir("syok-ver-"), "syok.js");
  const b = spawnSync("bun", ["build", join(root, "src", "main.ts"), "--target=bun", "--minify", "--outfile", out], { encoding: "utf8" });
  expect(b.status).toBe(0);
  const r = spawnSync("bun", [out, "--version"], { encoding: "utf8", env });
  expect(r.status).toBe(0);
  expect(r.stdout.trim()).toBe("Syok Code " + pkg.version);
  const built = readFileSync(out, "utf8");
  expect(built).not.toContain('"devDependencies"');   // only the version is taken from package.json, not the whole file
  expect(spawnSync("bun", [out, "--help"], { encoding: "utf8", env }).stdout).toContain("syok --version");
}, 120000);

test("the JetBrains add-on and the README carry the same version", () => {
  expect(readFileSync(join(root, "jetbrains", "build.gradle.kts"), "utf8")).toContain(`\nversion = "${pkg.version}"`);
  const [maj, min] = pkg.version.split(".");
  expect(readFileSync(join(root, "README.md"), "utf8")).toContain(`Status: early (v${maj}.${min})`);
});
