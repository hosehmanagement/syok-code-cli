// The completion check of a "syok action" job (10 Dec 2026, syok-ai-router #555-#558). The AI's own report is not proof:
// it said work was done that was not there, and the issue's required test files were never written. So Syok Code itself
// (code, not the model) reads the issue's required files and allowed list, compares them with git, runs exactly the listed
// test files, sends any gap back to the AI before it may finish (a fix round, up to a budget) and writes the final report
// from git and the real test output. An issue without such sections asks nothing: the check is then a no-op.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** What the issue's words ask for. allowed is empty when the issue sets no "only these files" rule. */
export interface Requirements { newFiles: string[]; allowed: string[]; forbidden: string[]; testFiles: string[] }
/** The real run of the listed test files (passed null: not run). */
export interface TestRun { command: string; passed: boolean | null; tail: string }
export interface CompletionResult { req: Requirements; ok: boolean; changed: string[]; missing: string[]; outside: string[]; forbiddenTouched: string[]; tests: (TestRun & { files: string[] }) | null; gaps: string[] }
/** What the agent loop needs to run the check: the requirements, the changed files (from git), the test command. */
export interface CompletionCheck { req: Requirements; changed: () => string[]; testCommand: string | null; rounds: number }
/** How many times a finish with gaps is sent back to the AI before it is accepted (and reported as NOT DONE). */
export const COMPLETION_ROUNDS = 3;
export const COMPLETION_HEADING = "### Completion check (by Syok Code, from git and a real test run)";

const PATH_RE = /^(?!\/)(?!.*\.\.)[A-Za-z0-9_@-][A-Za-z0-9_.\/@+-]*$/;
/** A file path as an issue writes it in backticks: no spaces, globs, shell characters or "..", and it has a "/" or a ".". */
export const isPath = (s: string): boolean => s.length < 200 && PATH_RE.test(s) && /[./]/.test(s) && !s.endsWith("/");
const TEST_FILE_RE = /(^|\/)(test|tests|__tests__|spec)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]+\.py$|_test\.(go|py)$/;
export const isTestFile = (p: string): boolean => TEST_FILE_RE.test(p);
const uniq = (a: string[]) => [...new Set(a)];

/** The sentence that starts at `from` in text: up to ". " + capital letter, or the end of the line. Backticked spans are skipped. */
function sentenceFrom(text: string, from: number): string {
  let i = from, inTick = false;
  for (; i < text.length; i++) {
    const c = text[i];
    if (c === "`") { inTick = !inTick; continue; }
    if (inTick) continue;
    if (c === "\n") break;
    if (c === "." && /^\s+[A-Z]/.test(text.slice(i + 1, i + 4))) break;
  }
  return text.slice(from, i);
}
const ticked = (s: string): string[] => [...s.matchAll(/`([^`\n]+)`/g)].map((m) => m[1].trim()).filter(isPath);

/** Reads the issue's required new files ("NEW file `x`"), its allowed list ("Change only `a` and add `b`", "Add only ..."),
 * its forbidden files ("Do not edit `x`") and the test files among them. Anything else in the text is ignored. */
export function parseRequirements(text: string): Requirements {
  const t = String(text || "");
  const newFiles: string[] = [];
  for (const m of t.matchAll(/\bnew\s+files?\b\s*:?/gi)) {
    let rest = t.slice(m.index! + m[0].length);
    for (let k = 0; k < 20; k++) {
      const n = /^\s*(?:,|and|\+|&)?\s*`([^`\n]+)`/i.exec(rest); if (!n) break;
      if (isPath(n[1].trim())) newFiles.push(n[1].trim());
      rest = rest.slice(n[0].length);
    }
  }
  const allowed: string[] = [];
  for (const m of t.matchAll(/\b(?:change|add|edit|touch|modify)\s+only\b/gi)) allowed.push(...ticked(sentenceFrom(t, m.index!)));
  const forbidden: string[] = [];
  for (const m of t.matchAll(/\b(?:do\s+not|don't|never)\s+(?:edit|touch|change|modify)\b/gi)) forbidden.push(...ticked(sentenceFrom(t, m.index!)));
  const nf = uniq(newFiles), al = allowed.length ? uniq([...allowed, ...nf]) : [];
  const fb = uniq(forbidden).filter((f) => !al.includes(f) && !nf.includes(f));
  return { newFiles: nf, allowed: al, forbidden: fb, testFiles: uniq([...nf, ...al]).filter(isTestFile) };
}
export const hasRequirements = (r: Requirements): boolean => r.newFiles.length + r.allowed.length + r.forbidden.length > 0;

/** The command that runs exactly these test files: action.testFileCommand ("... {files} ...") in .syok/settings.json, else
 * vitest or jest from package.json, else bun test in a Bun project. null when no runner is known or a path is unsafe. */
export function testCommandFor(root: string, files: string[], settings: any = {}): string | null {
  if (!files.length || !files.every(isPath)) return null;
  const list = files.join(" ");
  const own = settings?.action?.testFileCommand;
  if (typeof own === "string" && own.includes("{files}")) return own.split("{files}").join(list);
  let pkg: any = null; try { pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")); } catch {}
  const deps = { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) };
  if (deps.vitest) return "npx vitest run " + list;
  if (deps.jest) return "npx jest " + list;
  if (["bun.lock", "bun.lockb", "bunfig.toml"].some((f) => existsSync(join(root, f)))) return "bun test " + files.map((f) => "./" + f).join(" ");
  return null;
}

/** Compares what the issue asks for with what git shows and what the test run said. Never uses the AI's own words. */
export function evaluate(req: Requirements, o: { changed: string[]; exists: (p: string) => boolean; tests: TestRun | null }): CompletionResult {
  const changed = uniq(o.changed).sort();
  const missing = req.newFiles.filter((f) => !o.exists(f));
  const outside = req.allowed.length ? changed.filter((f) => !req.allowed.includes(f)) : [];
  const forbiddenTouched = changed.filter((f) => req.forbidden.includes(f));
  const tests = req.testFiles.length ? (o.tests ? { ...o.tests, files: req.testFiles } : { command: "", passed: null, tail: "", files: req.testFiles }) : null;
  const gaps: string[] = [];
  for (const f of missing) gaps.push(`the required new file \`${f}\` does not exist`);
  if (outside.length) gaps.push(`files changed outside the allowed list (${req.allowed.map((f) => "`" + f + "`").join(", ")}): ${outside.map((f) => "`" + f + "`").join(", ")}`);
  if (forbiddenTouched.length) gaps.push(`files the issue says not to change were changed: ${forbiddenTouched.map((f) => "`" + f + "`").join(", ")}`);
  if (tests && tests.passed === false) gaps.push(`the listed test file${tests.files.length === 1 ? "" : "s"} ${tests.files.map((f) => "`" + f + "`").join(", ")} fail${tests.files.length === 1 ? "s" : ""} (\`${tests.command}\`)`);
  if (tests && tests.passed === null) gaps.push(`the listed test file${tests.files.length === 1 ? " was" : "s were"} not run${tests.command ? ` (\`${tests.command}\` did not finish)` : " (no test runner is known for this project; set action.testFileCommand in .syok/settings.json)"}: ${tests.files.map((f) => "`" + f + "`").join(", ")}`);
  return { req, ok: gaps.length === 0, changed, missing, outside, forbiddenTouched, tests, gaps };
}

const fence = (s: string) => "```text\n" + s.replace(/```/g, "ʼʼʼ").trim() + "\n```";
/** The report for the comment and the pull request: facts from git and the test run; every gap starts with NOT DONE. "" when the issue asked nothing. */
export function completionReport(r: CompletionResult): string {
  if (!hasRequirements(r.req)) return "";
  const q = (a: string[]) => a.map((f) => "`" + f + "`").join(", ");
  const lines = [COMPLETION_HEADING, "", `- Files changed (from git): ${r.changed.length ? q(r.changed) : "none"}`];
  if (r.req.newFiles.length) lines.push(`- Required new files: ${r.req.newFiles.map((f) => r.missing.includes(f) ? "`" + f + "` **missing**" : "`" + f + "` present").join(", ")}`);
  if (r.req.allowed.length) lines.push(`- Allowed files: ${q(r.req.allowed)}${r.outside.length ? ` (changed outside it: ${q(r.outside)})` : " (nothing changed outside it)"}`);
  if (r.req.forbidden.length) lines.push(`- Files not to change: ${q(r.req.forbidden)}${r.forbiddenTouched.length ? ` (changed: ${q(r.forbiddenTouched)})` : " (untouched)"}`);
  if (r.tests) lines.push(`- Listed tests: ${q(r.tests.files)}: ${r.tests.passed === true ? "passed" : r.tests.passed === false ? "**failed**" : "**not run**"}${r.tests.command ? ` (\`${r.tests.command}\`)` : ""}` + (r.tests.tail.trim() ? "\n\n" + fence(r.tests.tail.slice(-1500)) : ""));
  if (r.gaps.length) lines.push("", ...r.gaps.map((g) => `**NOT DONE:** ${g}.`));
  else lines.push("", "Everything the issue names (files and tests) is there, and the listed tests pass.");
  return lines.join("\n");
}
/** What the AI is told when it tries to finish with gaps. */
export function gapMessage(r: CompletionResult): string {
  return "Syok Code's completion check (made from git and a real run of the listed tests, not from your summary) found that the task is not done yet:\n"
    + r.gaps.map((g) => "- " + g).join("\n")
    + (r.tests && r.tests.passed === false && r.tests.tail.trim() ? `\n\nOutput of \`${r.tests.command}\` (end):\n${r.tests.tail.slice(-3000)}` : "")
    + "\n\nFix these now (write the missing files, undo changes to files outside the allowed list, make the listed tests pass), then finish again. Do not say a part is done unless git and the test run show it.";
}
