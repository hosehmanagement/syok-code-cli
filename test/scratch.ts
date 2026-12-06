import { mkdtempSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Returns a writable base folder for tests that need a scratch area outside the temp folder.
 * In the Syok Code job, the home folder is read-only (EROFS), so we use a subfolder of /tmp
 * which is writable both on the host and inside the confinement (mounted as --tmpfs).
 * The caller must clean up the returned folder (or use the withScratch helper).
 */
export function scratchBase(prefix = "syok-test-"): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

/**
 * Runs a test function with a scratch base folder that is automatically cleaned up.
 * The folder is created in a writable location (under /tmp) and passed to the function.
 */
export async function withScratch<T>(fn: (base: string) => Promise<T>, prefix = "syok-test-"): Promise<T> {
  const base = scratchBase(prefix);
  try {
    return await fn(base);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

/**
 * Creates a standard confinement test structure under the given base folder.
 * Returns { proj, fakeHome, outside, base }.
 * The caller must clean up base.
 */
export function makeConfinementStructure(base: string) {
  const proj = join(base, "proj");
  const fakeHome = join(base, "home");
  const outside = join(base, "outside");
  for (const d of [
    proj,
    join(proj, ".git", "hooks"),
    join(proj, ".syok"),
    outside,
    join(fakeHome, ".ssh"),
    join(fakeHome, ".aws"),
    join(fakeHome, ".npm"),
  ]) {
    require("node:fs").mkdirSync(d, { recursive: true });
  }
  const fs = require("node:fs");
  fs.writeFileSync(join(fakeHome, ".ssh", "id_rsa"), "TOP-SECRET-SSH-KEY");
  fs.writeFileSync(join(fakeHome, ".netrc"), "TOP-SECRET-NETRC");
  fs.writeFileSync(join(fakeHome, ".aws", "credentials"), "TOP-SECRET-AWS");
  fs.writeFileSync(join(fakeHome, "notes.txt"), "plain notes");
  fs.writeFileSync(join(outside, "keep.txt"), "keep me");
  fs.writeFileSync(join(proj, ".syok", "settings.json"), "{}");
  fs.writeFileSync(join(proj, ".git", "hooks", "pre-commit.sample"), "sample");
  return { proj, fakeHome, outside, base };
}