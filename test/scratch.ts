// A scratch folder for the confinement tests (confine, pty, lsp). It must NOT be in the temp folder: inside the confinement the
// temp folder is writable (Mac) or replaced by an empty one (Linux), so a test there could not tell whether a write outside the
// project was really refused. It must also not need the home folder to be writable: inside a Syok Code job on GitHub every
// command, the test run included, is itself confined, and the home folder is read-only there. The project's own folder is
// writable in both places and is neither of the two, so the scratch folders live in <repository>/.test-scratch (git ignores it).
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { join } from "node:path";

export const SCRATCH_ROOT = join(import.meta.dir, "..", ".test-scratch");

/** A new, empty folder for one test, under SCRATCH_ROOT. The caller removes it when done. */
export function scratchBase(prefix: string): string {
  mkdirSync(SCRATCH_ROOT, { recursive: true });
  return realpathSync(mkdtempSync(join(SCRATCH_ROOT, prefix)));
}
