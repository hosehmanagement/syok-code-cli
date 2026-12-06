import { readFileSync, writeFileSync, existsSync, statSync, mkdirSync, readdirSync, unlinkSync, realpathSync } from "node:fs";
import { memoryDir, addNote, forgetNote, noteProblem, tidy } from "./memory.ts";
import { LspSet, lspTool, lspAvailable, planRename, tellChanged } from "./lsp.ts";
import { workerLimit, isGitProject } from "./parallel.ts";
import { resolve, relative, dirname, join, sep, isAbsolute } from "node:path";
import { spawnSync } from "node:child_process";
import { spawnCommand, killTree, cleanEnv } from "./shell.ts";
import { editBlocked, SECRET_LIKE, allowEdit, allowCommand, checkCommand, type Mode, type Asker, type Settings, type WorkflowEdits } from "./perm.ts";
import type { Profile } from "./profiles.ts";
import { unifiedDiff } from "./diff.ts";
import { Bg } from "./bg.ts";
import { Pty, ptySupported, PTY_UNSUPPORTED, bareShell, typedProblem } from "./pty.ts";
import { startJob, jobLog, stopJob, describeJobs, jobInfo } from "./jobs.ts";
import { webFetch, webSearch, checkUrl, hostOf, type WebDeps } from "./web.ts";
import { quickCheck, quickLine } from "./checks.ts";
import { agentsHint, loadAgents, type Agent } from "./agents.ts";
import { loadSkills, skillLabel, skillText, uniqueSkills } from "./skills.ts";
import { pluginEnv } from "./plugins.ts";
import { findSymbol, describeSymbol, outline as symbolOutline, describeOutline, readSmall } from "./symbols.ts";
import { applyTodo, TODO_MAX_ITEMS, TODO_MAX_TEXT, type TodoItem } from "./todo.ts";
import { peekFile, PEEK_MODES } from "./peek.ts";
import { loadImage } from "./image.ts";

/** Wait for a just-started job's first output: at least 700 ms, then keep checking every 100 ms while it prints nothing and still runs, at most 3000 ms in total. */
export async function waitForFirstOutput(
  hasOutput: () => boolean,
  isRunning: () => boolean,
  deps: { sleep?: (ms: number) => Promise<void>; now?: () => number } = {},
): Promise<void> {
  const sleep = deps.sleep || ((ms: number) => new Promise<void>((ok) => setTimeout(ok, ms)));
  const now = deps.now || (() => Date.now());
  const t0 = now();
  await sleep(Math.min(700, 3000 - (now() - t0)));
  while (now() - t0 < 3000 && !hasOutput() && isRunning()) await sleep(Math.min(100, 3000 - (now() - t0)));
}

/** Seconds a run_command may take: the AI's request, limited by the user's settings (default max 10 minutes, hard ceiling 24 hours). */
export function commandTimeout(s: Settings, asked?: number): number {
  const envMax = Number(process.env.SYOK_MAX_TIMEOUT) || 0;
  const cap = Math.min(86400, Math.max(5, s.max_timeout_sec || envMax || 600));
  const def = Math.min(cap, Math.max(5, s.timeout_sec || 120));
  return Math.min(cap, Math.max(5, asked || def));
}
import type { ToolServer as McpClient } from "./mcp.ts";

const SKIP = new Set([".git", "node_modules", ".venv", "__pycache__", "dist", "build", ".next", "target"]);
const fn = (name: string, description: string, properties: any, required: string[]) => ({ type: "function", function: { name, description, parameters: { type: "object", properties, required } } });
export const TOOLS = [
  fn("list_files", "List files and folders in a directory (relative to the project root). Use '.' for the root.", { path: { type: "string" } }, ["path"]),
  fn("read_file", "Read a text file with line numbers. Optional 1-based start_line and end_line for big files.", { path: { type: "string" }, start_line: { type: "integer" }, end_line: { type: "integer" } }, ["path"]),
  fn("search", "Search file contents with a regular expression. Returns file:line:text. Optional glob such as '*.ts' limits files.", { pattern: { type: "string" }, path: { type: "string" }, glob: { type: "string" } }, ["pattern"]),
  fn("find_files", "Find files by name pattern, for example '**/*.test.js'.", { pattern: { type: "string" } }, ["pattern"]),
  fn("find_symbol", "Find where a function, class, type or variable is DEFINED and where it is USED, by its exact name (case-sensitive). Faster and more exact than search for names: definitions and uses come back separately with file and line. show: 'both' (default), 'definition' or 'usages'.", { name: { type: "string" }, show: { type: "string", enum: ["both", "definition", "usages"] }, path: { type: "string" } }, ["name"]),
  fn("remember", "Save one short note to your memory, which you are given again at the start of every later chat. Use it sparingly, for facts worth having next time that are NOT already in the project's instruction files or obvious from the code: how to build, test or run this project when it took effort to find out; a decision the user made; a preference the user stated. One plain sentence, at most 280 characters. Never a key, password or token. about 'project' (default) is for this project only; about 'user' is read in every project and the user is asked first. To correct a note, pass forget with a few words of the old note (and text with the new one if there is one).", { text: { type: "string", description: "the note: one sentence" }, about: { type: "string", enum: ["project", "user"] }, forget: { type: "string", description: "a few words of an existing note to remove" } }, []),
  fn("lsp", "Exact code intelligence from the language's own tooling (a language helper is installed for this project). Use it when the answer must be exact: action 'definition' = where the name on a line is really defined (follows imports and types); 'references' = every real use of it across the project, the right ones only even when other things share the name; 'hover' = its type and documentation; 'diagnostics' = the errors and warnings the compiler reports for a file (use after editing, before running the tests); 'symbols' = what a file defines, or with query (and no path) a search for a name across the project; 'rename' = rename the name everywhere it is really used (imports and other files included, other things with the same name left alone) to new_name: it lists the files and changes, and applies them like edit_file (the user approves the whole rename at once; /undo reverts it); preview true only lists them. For definition, references, hover and rename give path, line and symbol (the name as written on that line), or line and column.", { action: { type: "string", enum: ["definition", "references", "hover", "diagnostics", "symbols", "rename"] }, path: { type: "string" }, line: { type: "integer", description: "line number, starting at 1" }, symbol: { type: "string", description: "the name on that line to ask about" }, column: { type: "integer", description: "instead of symbol: the column of the name on that line, starting at 1" }, query: { type: "string", description: "for symbols without a path: the name to search for" }, new_name: { type: "string", description: "for rename: the new name (one identifier)" }, preview: { type: "boolean", description: "for rename: only list what would change" } }, ["action"]),
  fn("outline", "List what a code file defines (functions, classes, types, methods) with line numbers, without reading the whole file. Use it before read_file on a big file, then read only the lines you need.", { path: { type: "string" } }, ["path"]),
  fn("peek_file", "Look inside a file too big to read (large logs, big JSON lines or CSV, any size): it is read as a stream and the answer is short. mode 'summary' (default) = size, line count, first and last 20 lines, line lengths, the format (log, json, jsonl, csv, other); 'patterns' = the most frequent kinds of line (numbers, ids, timestamps replaced) with counts and first line, and the most frequent ERROR/WARN/Exception lines; 'sample' = evenly spaced windows of lines from the whole file; 'around' = the lines around the first matches of a regular expression, with the total number of matches; 'columns' (csv, jsonl) = field names, types and the values of fields with few distinct values.", { path: { type: "string" }, mode: { type: "string", enum: [...PEEK_MODES] }, top: { type: "integer", description: "patterns: how many (default 20)" }, pattern: { type: "string", description: "around: the regular expression" }, ignore_case: { type: "boolean" }, max_matches: { type: "integer", description: "around: matches shown (default 10)" }, context: { type: "integer", description: "around: lines before and after (default 3)" }, windows: { type: "integer", description: "sample: how many windows (default 8)" }, lines: { type: "integer", description: "sample: lines per window (default 10)" }, max_rows: { type: "integer", description: "columns: rows to read at most (default 200000)" } }, ["path"]),
  fn("edit_file", "Replace text in an existing file. old_text must match exactly and be unique (add surrounding lines if not). Set replace_all to change every match.", { path: { type: "string" }, old_text: { type: "string" }, new_text: { type: "string" }, replace_all: { type: "boolean" } }, ["path", "old_text", "new_text"]),
  fn("write_file", "Create a new file or fully replace a file with new content.", { path: { type: "string" }, content: { type: "string" } }, ["path", "content"]),
  fn("run_command", "Run a shell command in the project root (tests, build, git status...). Output is cut if long. timeout_sec defaults to 120 (the user can change the default and the maximum). For anything that may run longer than a few minutes use job_start instead.",{ command: { type: "string" }, timeout_sec: { type: "integer" } }, ["command"]),
  fn("bg_start", "Start a long-running command in the background (dev server, watcher). Returns a job id. Use bg_output to read it and bg_stop to stop it.", { command: { type: "string" } }, ["command"]),
  fn("bg_output", "Read the latest output of a background job. Without id, lists all jobs.", { id: { type: "integer" } }, []),
  fn("bg_stop", "Stop a background job.", { id: { type: "integer" } }, ["id"]),
  fn("pty_start", "Start a program that waits for typed input in a real terminal (python -m pdb, gdb, a REPL, npm init, an installer that asks questions, an ssh prompt). Returns a terminal id and the first output. Then type with pty_send and read with pty_read; stop it with pty_stop when done. Plain shells (bash, sh, zsh, powershell, cmd...) are refused: use run_command for shell commands. At most 3 at once.", { command: { type: "string" }, cols: { type: "integer" }, rows: { type: "integer" } }, ["command"]),
  fn("pty_send", "Type into a terminal started with pty_start. Key names in angle brackets are pressed as keys: <Enter>, <Tab>, <Up>, <Down>, <Left>, <Right>, <Esc>, <Backspace>, <Ctrl-C>, <Ctrl-D>, <Ctrl-Z>. enter=true presses Enter after the text. Never type keys or passwords: ask the user to.", { id: { type: "integer" }, text: { type: "string" }, enter: { type: "boolean" } }, ["id", "text"]),
  fn("pty_read", "Read what a terminal printed since the last read, as plain text, and whether it is still running or exited (with its exit code). Waits up to wait_ms (default 1500) for output to arrive and settle. max_chars (default 4000) limits how much is shown. Without id, lists the terminals.", { id: { type: "integer" }, wait_ms: { type: "integer" }, max_chars: { type: "integer" } }, []),
  fn("pty_stop", "Stop a terminal (and everything it started).", { id: { type: "integer" } }, ["id"]),
  fn("job_start", "Start a long script or heavy task that must KEEP RUNNING even after Syok Code exits (training, a big build, a scraper, a data job). Output goes to a log file in .syok/jobs. Returns a job id. Check it later with job_output (also in a new session) and stop it with job_stop. max_minutes is optional (0 = no limit). Use bg_start instead for a dev server you only need during this session.", { command: { type: "string" }, max_minutes: { type: "number" } }, ["command"]),
  fn("job_output", "Read the end of a saved job's log and whether it is still running or finished (with its exit code). Without id, lists all saved jobs. Optional tail = how many characters of the log to show (default 4000).", { id: { type: "integer" }, tail: { type: "integer" } }, []),
  fn("job_stop", "Stop a saved job (and everything it started).", { id: { type: "integer" } }, ["id"]),
  fn("web_search", "Search the web. Returns a numbered list of titles, addresses and short snippets. Use it for current facts, documentation, error messages and library versions you are not sure about; then read the best page with web_fetch.", { query: { type: "string" }, max_results: { type: "integer" } }, ["query"]),
  fn("web_fetch", "Read one web page (http or https) as plain text. Long pages come in parts: the reply says which characters are shown and the start value for the next part. Never put secrets or the user's private data in the address.", { url: { type: "string" }, start: { type: "integer" }, max_chars: { type: "integer" } }, ["url"]),
  fn("delegate", "Hand a sub-task to a helper with a fresh, empty context so it does not fill your memory. role 'explorer' (default) is read-only: use it to search or read a lot and get a short answer; several explorers in one message run in parallel. role 'worker' may edit files and run commands; use it for one self-contained change. Give a complete, specific task.", { task: { type: "string" }, role: { type: "string", description: "explorer, worker, or the name of one of the user's helpers" } }, ["task"]),
  fn("parallel_edit", "Run two or more workers AT THE SAME TIME, each making one change in its own separate copy of the project; afterwards their changes are joined into the real project. Use it when a job splits into independent changes that touch DIFFERENT files (for example: three modules that each need the same kind of update, or a feature plus its documentation). Do not use it for changes to the same file or for steps that depend on each other: do those yourself, in order. Each worker starts with an empty memory, so every task must be complete on its own: what to change, in which files, and how to check it. A worker whose change overlaps with another's is not joined, and you are told so you can redo it. After it returns, run the project's tests on the joined result.", { tasks: { type: "array", description: "two to eight tasks", items: { type: "object", properties: { name: { type: "string", description: "a short name, for example api or docs" }, task: { type: "string", description: "complete, specific instructions" } }, required: ["name", "task"] } } }, ["tasks"]),
  fn("todo", `Your todo list for a long task with several steps. It is kept with this chat and given back to you whenever the chat is shortened, so you never lose your place. Use it when a task has 3 or more steps: action 'set' replaces the whole list (items: {id, text, status}); 'update' changes one item's status or text by id; 'list' shows it. status is pending, in_progress or done; at most one item may be in_progress at a time. Mark an item in_progress when you start it and done as soon as it is finished. At most ${TODO_MAX_ITEMS} items of ${TODO_MAX_TEXT} characters each.`, { action: { type: "string", enum: ["set", "update", "list"] }, items: { type: "array", description: "for set: the whole new list", items: { type: "object", properties: { id: { type: "string" }, text: { type: "string" }, status: { type: "string", enum: ["pending", "in_progress", "done"] } }, required: ["id", "text"] } }, id: { type: "string", description: "for update: the item to change" }, status: { type: "string", enum: ["pending", "in_progress", "done"] }, text: { type: "string", description: "for update: a new text" } }, ["action"]),
  fn("finish", "Call when the task is done (or cannot be done). Give a short plain summary.", { summary: { type: "string" } }, ["summary"]),
  fn("view_image", "Look at a picture file in the project (png, jpg, jpeg, gif or webp, at most 5 MB): a screenshot, a chart or an image you made. The picture is shown to you in the next message, so you can check what it really looks like. Needs a model that can see images.", { path: { type: "string" } }, ["path"]),
  fn("skill", "Open one of the user's skills (listed in your instructions under \"Skills you can use\") and get its full instructions. Call it before doing a task the skill is for, then follow it. Optional args = the details of what the user wants, as the skill expects them.", { name: { type: "string" }, args: { type: "string" } }, ["name"]),
];

export const WEB_TOOLS = new Set(["web_search", "web_fetch"]);
export const PTY_TOOLS = new Set(["pty_start", "pty_send", "pty_read", "pty_stop"]);
/** A command that runs tests or checks. */
export const TEST_RE = /\b(test|pytest|unittest|jest|vitest|go test|cargo test|check)\b/;
export const READONLY = new Set(["list_files", "read_file", "search", "find_files", "find_symbol", "outline", "peek_file", "lsp", "finish", "skill", "view_image"]);
export function toolDefs(c: Ctx): any[] {
  let t: any[] = TOOLS.filter((x) => !c.allowed || c.allowed.has(x.function.name));
  if (c.depth > 0) t = t.filter((x) => x.function.name !== "delegate");
  else if (c.agents?.length) t = t.map((x) => x.function.name === "delegate" ? { ...x, function: { ...x.function, description: x.function.description + agentsHint(c.agents!) } } : x);
  if (c.settings.web === false) t = t.filter((x) => !WEB_TOOLS.has(x.function.name));
  if (!lspAvailable(c.root, c.settings.lsp)) t = t.filter((x) => x.function.name !== "lsp");
  if (c.settings.memory === false || c.depth > 0) t = t.filter((x) => x.function.name !== "remember");
  if (c.depth > 0 || c.mode === "plan" || workerLimit(c.settings) < 1 || !isGitProject(c.root)) t = t.filter((x) => x.function.name !== "parallel_edit");
  if (!c.skillsOn) t = t.filter((x) => x.function.name !== "skill");
  if (c.depth > 0) t = t.filter((x) => x.function.name !== "todo"); // the main agent's own plan; helpers report back instead
  if (c.mode === "plan" || c.sandbox || !ptySupported()) t = t.filter((x) => !PTY_TOOLS.has(x.function.name));
  return c.allowed ? t : [...t, ...c.mcp.flatMap((m) => m.defs())];
}
/** Everything changed in this session, as a unified diff (for /diff). */
export function sessionDiff(c: Ctx): string {
  const out: string[] = [];
  for (const [rel, orig] of c.snapshots) {
    const abs = resolve(c.root, rel);
    const now = existsSync(abs) ? readFileSync(abs, "utf8") : "";
    const d = unifiedDiff(orig ?? "", now, rel); if (d) out.push(d);
  }
  return out.join("\n\n");
}
export interface Ctx { /** Where memory notes are kept, when not the usual place (tests). */ memoryDir?: string; /** Language helpers started for this project, if any. */ lsp?: LspSet; agents?: Agent[]; root: string; mode: Mode; ask: Asker; settings: Settings; profile: Profile; snapshots: Map<string, string | null>; touched: Set<string>; ran: { tests: boolean; commands: number; declined: number }; bg: Bg; /** Interactive terminals (made on first use). */ pty?: Pty; mcp: McpClient[]; depth: number; allowed?: Set<string>; web?: WebDeps; webOk?: { hosts: Set<string>; search: boolean }; sandbox?: (cmd: string, secs: number) => Promise<string>; sandboxPut?: (rel: string, content: string | null) => Promise<string>; /** The user has skills the AI may open by itself (the skill tool). */ skillsOn?: boolean; /** The main agent's todo list (saved with the chat). */ todos?: TodoItem[]; /** Set when the todo tool changed the list, so the loop can show it. */ todoChanged?: boolean; /** Workflow-file edits the user allowed (never from a project's settings); unset = blocked. */ workflowEdits?: WorkflowEdits; /** Pictures from view_image and tool servers, waiting to be shown to the AI after this step's tool results. */ images?: { label: string; url: string }[]; /** This job's budget of AI calls (action.maxAiCalls): one shared counter for the whole job, helpers included. */ aiBudget?: { limit: number; used: number } }
export function makeCtx(root: string, mode: Mode, ask: Asker, settings: Settings, profile: Profile): Ctx {
  return { root: resolve(root), mode, ask, settings, profile, snapshots: new Map(), touched: new Set(), ran: { tests: false, commands: 0, declined: 0 }, bg: new Bg(), mcp: [], depth: 0, webOk: { hosts: new Set(), search: false }, agents: settings.agents === false ? [] : loadAgents(resolve(root)) };
}
function safePath(c: Ctx, p: string): { abs: string; rel: string } {
  const abs = resolve(c.root, p || ".");
  const rel = relative(c.root, abs).split(sep).join("/");
  if (rel.startsWith("..") || resolve(abs) !== abs) throw new Error("That path is outside the project folder.");
  return { abs, rel: rel || "." };
}
const cut = (s: string, n: number) => (s.length <= n ? s : s.slice(0, Math.floor(n * 0.6)) + `\n...[${s.length - n} characters cut]...\n` + s.slice(-Math.floor(n * 0.4)));
function globRe(g: string): RegExp {
  let r = "";
  for (let i = 0; i < g.length; i++) {
    const ch = g[i];
    if (ch === "*") { if (g[i + 1] === "*") { r += ".*"; i++; if (g[i + 1] === "/") i++; } else r += "[^/]*"; }
    else if (ch === "?") r += "[^/]"; else r += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp("^" + r + "$");
}
function walk(dir: string, root: string, out: string[] = [], limit = 5000): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (out.length >= limit) break;
    if (e.isDirectory()) { if (!SKIP.has(e.name)) walk(join(dir, e.name), root, out, limit); }
    else out.push(relative(root, join(dir, e.name)).split(sep).join("/"));
  }
  return out;
}
function snapshot(c: Ctx, abs: string, rel: string) { if (!c.snapshots.has(rel)) c.snapshots.set(rel, existsSync(abs) ? readFileSync(abs, "utf8") : null); }
function norm(s: string) { return s.split("\n").map((l) => l.replace(/\s+$/, "")).join("\n"); }
function fuzzyFind(text: string, old: string): { start: number; end: number; fileLines: string[]; oldLines: string[] } | null {
  const tl = text.split("\n"), ol = norm(old).split("\n").map((l) => l.trim());
  const oldLines = norm(old).split("\n");
  while (ol.length && ol[ol.length - 1] === "") { ol.pop(); oldLines.pop(); }
  if (!ol.length) return null;
  const hits: number[] = [];
  for (let i = 0; i + ol.length <= tl.length; i++) if (ol.every((l, k) => tl[i + k].trim() === l)) hits.push(i);
  if (hits.length !== 1) return null;
  const i = hits[0];
  const start = tl.slice(0, i).join("\n").length + (i ? 1 : 0);
  return { start, end: start + tl.slice(i, i + ol.length).join("\n").length, fileLines: tl.slice(i, i + ol.length), oldLines };
}
/**
 * On the fuzzy path the AI's old_text/new_text may carry a different indentation from the file. Shift the indentation
 * of new_text so it follows the file: deeper lines keep their extra depth, shallower lines lose the same amount, and
 * any line whose words are unchanged comes out byte-for-byte as it was in the file.
 */
export function reindentToFile(fileLines: string[], oldLines: string[], newText: string): string {
  const lead = (l: string) => /^[ \t]*/.exec(l)![0];
  const blank = (l: string) => l.trim() === "";
  let fileIndent = "", oldIndent = "";
  for (let i = 0; i < fileLines.length && i < oldLines.length; i++) {
    if (!blank(fileLines[i]) && !blank(oldLines[i])) { fileIndent = lead(fileLines[i]); oldIndent = lead(oldLines[i]); break; }
  }
  // Detect new_text's base indentation (first non-blank line).
  const newTextLines = newText.split("\n");
  let newIndent = "";
  for (const l of newTextLines) {
    if (!blank(l)) { newIndent = lead(l); break; }
  }
  // One decision for the whole new_text: shift every line unless the AI wrote new_text
  // in the file's own indentation (and not in old_text's).
  const shift = !(newIndent === fileIndent && newIndent !== oldIndent);
  const out = newTextLines.map((l) => {
    if (blank(l)) return l;
    if (!shift) return l;
    const ind = lead(l);
    if (ind.startsWith(oldIndent)) {
      return fileIndent + l.slice(oldIndent.length);
    }
    if (oldIndent.startsWith(ind)) {
      // A shallower line loses from the END of fileIndent exactly as many characters as it is
      // shallower than oldIndent (never below zero).
      const shallowerBy = oldIndent.length - ind.length;
      return fileIndent.slice(0, Math.max(0, fileIndent.length - shallowerBy)) + l.slice(ind.length);
    }
    return l;
  });
  // Safety net: a line the AI wrote exactly as it wrote a line of old_text (same words AND same indentation) is unchanged,
  // so it comes out byte-for-byte as that line is in the file (this keeps tabs when the AI wrote spaces). The indentation
  // must match too: a new nested "}" has the same words as the block's own "}" but is a different line, and must keep its depth.
  let fi = 0;
  for (let k = 0; k < out.length; k++) {
    if (blank(out[k])) continue;
    const mine = newTextLines[k], words = mine.trim(), ind = lead(mine);
    const j = oldLines.findIndex((ol, idx) => idx >= fi && idx < fileLines.length && !blank(ol) && ol.trim() === words && lead(ol) === ind && fileLines[idx].trim() === words);
    if (j >= 0) { out[k] = lead(fileLines[j]) + words; fi = j + 1; }
  }
  return out.join("\n");
}

export async function runTool(c: Ctx, name: string, a: any): Promise<string> {
  try {
    if (c.allowed && !c.allowed.has(name)) return `Error: ${name} is not available to this helper.`;
    if (name.startsWith("mcp__")) {
      const [, srv, ...rest] = name.split("__");
      const m = c.mcp.find((x) => x.name === srv);
      if (!m) return `Error: no tool server named ${srv}.`;
      if (c.mode !== "auto" && !(c.settings.allow || []).includes("mcp__" + srv) && !(await c.ask("use tool " + name, JSON.stringify(a).slice(0, 500)))) return "The user did not allow this tool.";
      const pics: string[] = [];
      const text = cut(await m.call(rest.join("__"), a, pics), c.profile.maxToolChars);
      if (pics.length) (c.images ||= []).push(...pics.map((url) => ({ label: name, url })));
      return text;
    }
    switch (name) {
      case "view_image": {
        const r = loadImage(c.root, String(a.path || ""));
        if ("error" in r) return `Error: ${String(a.path || "")}: ${r.error}.`;
        (c.images ||= []).push({ label: r.rel, url: r.url });
        return `${r.rel} (${Math.max(1, Math.round(r.bytes / 1000))} KB) is shown to you as a picture in the next message.`;
      }
      case "list_files": {
        const { abs, rel } = safePath(c, a.path);
        const es = readdirSync(abs, { withFileTypes: true }).filter((e) => !SKIP.has(e.name)).map((e) => (e.isDirectory() ? e.name + "/" : e.name)).sort();
        return es.length ? es.join("\n") : `(${rel} is empty)`;
      }
      case "read_file": {
        const { abs, rel } = safePath(c, a.path);
        if (!existsSync(abs)) return `Error: ${rel} does not exist. Use list_files or find_files.`;
        if (statSync(abs).isDirectory()) return `Error: ${rel} is a folder. Use list_files.`;
        if (statSync(abs).size > 2_000_000) return "Error: file is larger than 2 MB. Use peek_file (summary, patterns, sample, around, columns) or search.";
        const lines = readFileSync(abs, "utf8").split("\n");
        const s = Math.max(1, a.start_line || 1), e = Math.min(lines.length, a.end_line || lines.length);
        const body = lines.slice(s - 1, e).map((l, i) => `${String(s + i).padStart(5)}  ${l}`).join("\n");
        return cut(body, c.profile.maxToolChars) + (e < lines.length && !a.end_line ? "" : "");
      }
      case "search": {
        const { abs } = safePath(c, a.path || ".");
        let re: RegExp; try { re = new RegExp(a.pattern); } catch { return "Error: that is not a valid regular expression."; }
        const gre = a.glob ? globRe(a.glob.includes("/") ? a.glob : "**/" + a.glob) : null;
        const files = statSync(abs).isDirectory() ? walk(abs, c.root) : [relative(c.root, abs)];
        const out: string[] = [];
        for (const f of files) {
          if (gre && !gre.test(f)) continue;
          let t: string; try { const p = resolve(c.root, f); if (statSync(p).size > 1_000_000) continue; t = readFileSync(p, "utf8"); } catch { continue; }
          if (t.includes("\0")) continue;
          t.split("\n").forEach((l, i) => { if (out.length < 200 && re.test(l)) out.push(`${f}:${i + 1}:${l.slice(0, 200)}`); });
          if (out.length >= 200) break;
        }
        return out.length ? out.join("\n") : "No matches.";
      }
      case "find_symbol": {
        const name = String(a.name || "").trim();
        if (!/^[A-Za-z_$][A-Za-z0-9_$]*[?!]?$/.test(name)) return "Error: give one name (letters, digits, _ or $), for example find_symbol name=parseConfig. For other text use search.";
        const { abs } = safePath(c, a.path || ".");
        const files = statSync(abs).isDirectory() ? walk(abs, c.root) : [relative(c.root, abs).split(sep).join("/")];
        return cut(describeSymbol(name, findSymbol(name, files, readSmall(c.root)), a.show === "definition" || a.show === "usages" ? a.show : "both"), c.profile.maxToolChars);
      }
      case "remember": {
        if (c.settings.memory === false) return "Error: memory is switched off in the settings.";
        if (c.depth > 0) return "Error: only the main agent saves notes. Put what you learned in your report instead.";
        const dir = c.memoryDir || memoryDir(); const scope = a.about === "user" ? "me" : "project"; const said: string[] = [];
        if (a.forget) said.push(forgetNote(dir, scope, c.root, String(a.forget)).message);
        if (a.text) {
          const text = tidy(a.text); const bad = noteProblem(text);
          if (bad) said.push("Not saved: " + bad + ".");
          else if (scope === "me" && c.mode === "auto") said.push("Not saved: a note about the user is read in every project, so it needs the user's yes, and nobody can be asked in this mode. If it helps this project, save it with about 'project'.");
          else if (scope === "me" && !(await c.ask("Remember this about you, for every project?", text))) said.push("The user said no: not saved.");
          else said.push(addNote(dir, scope, c.root, text).message);
        }
        return said.join("\n") || "Error: give text (a note to save) or forget (words of a note to remove).";
      }
      case "lsp": {
        if (c.settings.lsp === false) return "Error: language helpers are switched off in the settings.";
        const set = (c.lsp ||= new LspSet(c.root, c.settings.lsp));
        if (a.action === "rename") { try { return cut(await lspRename(c, set, a), c.profile.maxToolChars); } catch (e: any) { return "Error: " + String(e?.message || e).slice(0, 500); } }
        try { return cut(await lspTool(set, c.root, a, [...c.touched].map((f) => join(c.root, f))), c.profile.maxToolChars); }
        catch (e: any) { return "Error: " + String(e?.message || e).slice(0, 500); }
      }
      case "peek_file": {
        const { abs, rel } = safePath(c, a.path);
        if (!existsSync(abs)) return `Error: ${rel} does not exist. Use list_files or find_files.`;
        const real = relative(realpathSync(c.root), realpathSync(abs)); if (real.startsWith("..") || isAbsolute(real)) return "Error: that file is a link to a place outside the project folder.";
        return cut(await peekFile(abs, rel, a), c.profile.maxToolChars || 12000);
      }
      case "outline": {
        const { abs, rel } = safePath(c, a.path);
        if (!existsSync(abs)) return `Error: ${rel} does not exist. Use list_files or find_files.`;
        if (statSync(abs).isDirectory()) return `Error: ${rel} is a folder. Use list_files.`;
        const text = readSmall(c.root)(rel); if (text === null) return "Error: that file is too large or is not text.";
        return cut(describeOutline(rel, symbolOutline(text, rel), text.split("\n").length), c.profile.maxToolChars);
      }
      case "find_files": {
        const re = globRe(a.pattern.includes("/") ? a.pattern : "**/" + a.pattern);
        const out = walk(c.root, c.root).filter((f) => re.test(f)).slice(0, 200);
        return out.length ? out.join("\n") : "No files match.";
      }
      case "write_file": {
        const { abs, rel } = safePath(c, a.path);
        const blocked = editBlocked(c.mode, c.workflowEdits, rel); if (blocked) return blocked;
        if (SECRET_LIKE.test(a.content || "")) return "Error: the content looks like a secret key or token. Not written.";
        if (!(await allowEdit(c.mode, c.ask, rel, existsSync(abs) ? unifiedDiff(readFileSync(abs, "utf8"), a.content ?? "", rel) : "new file " + rel + "\n" + (a.content || "").slice(0, 1200), c.workflowEdits))) return "The user did not allow this change.";
        snapshot(c, abs, rel); mkdirSync(dirname(abs), { recursive: true }); writeFileSync(abs, a.content ?? ""); c.touched.add(rel);
        return `Wrote ${rel} (${(a.content || "").split("\n").length} lines).` + (await afterEdit(c, abs, rel));
      }
      case "edit_file": {
        const { abs, rel } = safePath(c, a.path);
        const blocked = editBlocked(c.mode, c.workflowEdits, rel); if (blocked) return blocked;
        if (!existsSync(abs)) return `Error: ${rel} does not exist. Use write_file to create it.`;
        if (SECRET_LIKE.test(a.new_text || "")) return "Error: the new text looks like a secret key or token. Not written.";
        const text = readFileSync(abs, "utf8"); const old = a.old_text ?? "";
        if (!old) return "Error: old_text is empty.";
        let next: string;
        const count = text.split(old).length - 1;
        if (count === 1 || (count > 1 && a.replace_all)) next = a.replace_all ? text.split(old).join(a.new_text) : text.replace(old, () => a.new_text);
        else if (count > 1) return `Error: old_text matches ${count} places in ${rel}. Add more surrounding lines to make it unique, or set replace_all.`;
        else {
          const f = c.profile.fuzzyEdit ? fuzzyFind(text, old) : null;
          if (!f) { const first = old.split("\n").find((l) => l.trim()) || ""; const at = first.trim() ? text.split("\n").findIndex((l) => l.includes(first.trim())) : -1; return `Error: old_text was not found in ${rel}.` + (at >= 0 ? ` A similar line exists at line ${at + 1}; read the file again and copy the text exactly.` : " Read the file again and copy the text exactly."); }
          next = text.slice(0, f.start) + reindentToFile(f.fileLines, f.oldLines, a.new_text) + text.slice(f.end);
        }
        if (!(await allowEdit(c.mode, c.ask, rel, unifiedDiff(text, next, rel), c.workflowEdits))) return "The user did not allow this change.";
        snapshot(c, abs, rel); writeFileSync(abs, next); c.touched.add(rel);
        return `Edited ${rel}.` + (await afterEdit(c, abs, rel));
      }
      case "run_command": {
        const cmd = String(a.command || "");
        const p = await allowCommand(c.mode, c.ask, cmd, c.settings);
        if (!p.ok) { c.ran.declined++; return "Not run. " + p.why; }
        c.ran.commands++;
        if (TEST_RE.test(cmd)) c.ran.tests = true;
        const secs = commandTimeout(c.settings, a.timeout_sec);
        return c.sandbox ? await c.sandbox(cmd, secs) : await sh(c, cmd, secs);
      }
      case "bg_start": {
        const cmd = String(a.command || "");
        const p = await allowCommand(c.mode, c.ask, cmd, c.settings);
        if (!p.ok) { c.ran.declined++; return "Not run. " + p.why; }
        c.ran.commands++;
        const id = c.bg.start(cmd, c.root);
        await waitForFirstOutput(() => { const j = c.bg.jobs.get(id); return !!j && j.out.length > 0; }, () => { const j = c.bg.jobs.get(id); return !!j && j.code === null; });
        return `Started background job ${id}. Output so far:\n` + c.bg.output(id, 1500);
      }
      case "job_start": {
        const cmd = String(a.command || "");
        const p = await allowCommand(c.mode, c.ask, cmd, c.settings);
        if (!p.ok) { c.ran.declined++; return "Not run. " + p.why; }
        c.ran.commands++;
        const mins = Math.max(0, Number(a.max_minutes) || 0);
        const id = startJob(c.root, cmd, Math.round(mins * 60));
        await waitForFirstOutput(() => { try { return statSync(join(c.root, ".syok", "jobs", String(id), "out.log")).size > 0; } catch { return false; } }, () => jobInfo(c.root, id)?.state === "running");
        return `Started saved job ${id}. It keeps running even if Syok Code exits. Log: .syok/jobs/${id}/out.log. Output so far:\n` + jobLog(c.root, id, 1500);
      }
      case "job_output": return a.id == null ? describeJobs(c.root) : jobLog(c.root, +a.id, a.tail || 4000);
      case "job_stop": return stopJob(c.root, +a.id);
      case "pty_start": {
        if (!ptySupported()) return PTY_UNSUPPORTED;
        if (c.sandbox) return "Error: interactive terminals are not available with --sandbox (commands run in the sandbox there). Use run_command.";
        if (c.mode === "plan") return "Not run. Plan mode: interactive terminals are not available. Finish with your plan; the user approves it before anything changes.";
        const cmd = String(a.command || "").trim();
        if (!cmd) return "Error: give the command to start.";
        if (checkCommand(cmd, c.settings) === "deny") { c.ran.declined++; return "Not run. That command is blocked by Syok Code's safety rules."; }
        const bare = bareShell(cmd);
        if (bare) { c.ran.declined++; return `Not run. ${cmd.slice(0, 80)} would start ${bare}. A shell inside a terminal would let typed commands skip Syok Code's checks (and in ask mode, your approval of each command), so plain shells are refused. Run shell commands with run_command, and use pty_start for the program itself (for example: python3 -m pdb app.py).`; }
        const p = await allowCommand(c.mode, (_w, d) => c.ask("start an interactive terminal", d + "\n(Once started, the AI types into it without asking again. What it types is checked: blocked commands, keys and shells are refused.)"), cmd, c.settings);
        if (!p.ok) { c.ran.declined++; return "Not run. " + p.why; }
        const pty = (c.pty ||= new Pty());
        const id = pty.start(cmd, c.root, a.cols, a.rows);
        if (typeof id === "string") return id;
        c.ran.commands++;
        return `Started terminal ${id}. Type with pty_send id=${id}, read with pty_read id=${id}, stop with pty_stop id=${id}. Output so far:\n` + (await pty.read(id, { wait_ms: 1500 }));
      }
      case "pty_send": {
        const pty = c.pty; if (!pty || !pty.sessions.has(+a.id)) return `Error: no terminal ${a.id}. Start one with pty_start.`;
        const text = String(a.text ?? "");
        const bad = typedProblem(pty.line(+a.id) + text, c.settings); // the whole line it makes, not only the new letters
        if (bad) { c.ran.declined++; return "Not typed: " + bad; }
        return pty.send(+a.id, text, { enter: !!a.enter });
      }
      case "pty_read": return a.id == null ? (c.pty?.list() || "No terminals.") : c.pty ? cut(await c.pty.read(+a.id, { wait_ms: a.wait_ms, max_chars: a.max_chars }), Math.max(c.profile.maxToolChars, 2000)) : `Error: no terminal ${a.id}.`;
      case "pty_stop": return c.pty ? c.pty.stop(+a.id) : `Error: no terminal ${a.id}.`;
      case "bg_output": return a.id == null ? c.bg.list() : c.bg.output(+a.id, 4000);
      case "bg_stop": return c.bg.stop(+a.id);
      case "skill": {
        const m = loadSkills(c.root); const want = String(a.name || "").trim().replace(/^\//, "").toLowerCase();
        if (!want || want === "list") return uniqueSkills(m).filter((x) => x.modelInvocable).map((x) => `- ${skillLabel(m, x)}: ${x.description.replace(/\s+/g, " ")}`).join("\n").slice(0, 30000) || "No skills.";
        const sk = m.get(want);
        if (!sk) return `Error: there is no skill called "${want.slice(0, 60)}". Skills: ${uniqueSkills(m).filter((x) => x.modelInvocable).map((x) => skillLabel(m, x)).join(", ") || "none"}.`;
        if (!sk.modelInvocable) return `The skill "${want}" is only started by the user (/${want}). Do the task without it, or tell the user they can run /${want}.`;
        return cut(`=== Skill: ${skillLabel(m, sk)} ===\n` + skillText(sk, String(a.args || ""), c.root) + "\n=== End of skill ===\nFollow it now. Run the commands it needs yourself with run_command.", 24000);
      }
      case "web_search": {
        if (c.settings.web === false) return "Error: web tools are switched off in this project's settings.";
        const ok = (c.webOk ||= { hosts: new Set(), search: false });
        if (c.mode !== "auto" && !ok.search) {
          if (!(await c.ask("search the web", String(a.query || "").slice(0, 300)))) { c.ran.declined++; return "The user did not allow a web search."; }
          ok.search = true;
        }
        return cut(await webSearch({ query: a.query, max_results: a.max_results }, c.web || {}), c.profile.maxToolChars);
      }
      case "web_fetch": {
        if (c.settings.web === false) return "Error: web tools are switched off in this project's settings.";
        const chk = await checkUrl(a.url, c.web || {});
        if (!chk.ok) return "Error: " + chk.why;
        const ok = (c.webOk ||= { hosts: new Set(), search: false }), host = hostOf(chk.url!);
        if (c.mode !== "auto" && !ok.hosts.has(host) && !hostAllowed(host, c.settings.allow_hosts)) {
          if (!(await c.ask("read a web page", chk.url!.href.slice(0, 500) + (chk.local ? "\n(this address is on your own computer or private network)" : "")))) { c.ran.declined++; return "The user did not allow reading that web page."; }
          ok.hosts.add(host);
        }
        return await webFetch({ url: a.url, start: a.start, max_chars: Math.min(a.max_chars || 12000, c.profile.maxToolChars || 12000) }, c.web || {}, chk);
      }
      case "todo": {
        if (c.depth > 0) return "Error: only the main agent keeps a todo list. Put your progress in your report instead.";
        const r = applyTodo(c.todos, a);
        if (r.changed) { c.todos = r.items; c.todoChanged = true; }
        return r.out;
      }
      case "delegate": return "Error: delegate only works in the main agent loop.";
      case "parallel_edit": return "Error: parallel_edit only works in the main agent loop.";
      default: return `Error: unknown tool ${name}.`;
    }
  } catch (e: any) { return "Error: " + (e?.message || e); }
}
/** lsp rename: the language helper lists every change; they are shown (and asked about once, in ask mode) as one diff, then
 *  written the same way edit_file writes, so /undo, /diff and checkpoints include them. Read-only helpers and planning mode
 *  (or preview: true) only get the list of what would change. */
async function lspRename(c: Ctx, set: LspSet, a: any): Promise<string> {
  const plan = await planRename(set, c.root, a, [...c.touched].map((f) => join(c.root, f)));
  if (typeof plan === "string") return plan;
  const total = plan.files.reduce((n, f) => n + f.edits, 0); const what = `${plan.from ? `"${plan.from}" ` : ""}to "${plan.to}"`;
  const list = plan.files.map((f) => `  ${f.rel}: ${f.edits} change${f.edits === 1 ? "" : "s"}`).join("\n");
  const head = `${total} change${total === 1 ? "" : "s"} in ${plan.files.length} file${plan.files.length === 1 ? "" : "s"}`;
  const readOnly = c.mode === "plan" || (c.allowed && !c.allowed.has("edit_file"));
  if (readOnly || a.preview) return `Renaming ${what} would make ${head}:\n${list}\nNothing was changed (${a.preview ? "preview only" : c.mode === "plan" ? "planning mode" : "this helper may not change files"}).`;
  const locked = plan.files.map((f) => editBlocked(c.mode, c.workflowEdits, f.rel)).filter(Boolean); if (locked.length) return `${locked[0]} (The rename would change it.) Nothing was changed.`;
  const diff = plan.files.map((f) => unifiedDiff(f.before, f.after, f.rel)).join("\n");
  if (!(await allowEdit(c.mode, c.ask, `${plan.files.length} file${plan.files.length === 1 ? "" : "s"} (rename ${what})`, diff, c.workflowEdits))) return "The user did not allow this rename. Nothing was changed.";
  // A file may have changed on the disk while the user was deciding: then nothing is written.
  const moved = plan.files.filter((f) => { try { return readFileSync(f.abs, "utf8") !== f.before; } catch { return true; } });
  if (moved.length) return `Error: ${moved.map((f) => f.rel).join(", ")} changed while the rename was being prepared. Nothing was changed; ask for the rename again.`;
  const done: typeof plan.files = [];
  try { for (const f of plan.files) { snapshot(c, f.abs, f.rel); writeFileSync(f.abs, f.after); done.push(f); c.touched.add(f.rel); } }
  catch (e: any) { for (const f of done) { try { writeFileSync(f.abs, f.before); } catch {} } return `Error: the rename could not be written (${e?.message || e}). The files already written were put back.`; }
  await tellChanged(set, plan.files.map((f) => f.abs));
  let notes = ""; for (const f of plan.files) notes += (await afterEdit(c, f.abs, f.rel)).replace(/^\n(Syntax check)/, `\n${f.rel}: $1`);
  return `Renamed ${what}: ${head}:\n${list}` + notes;
}
/** allow_hosts entries match the host itself and its sub-domains ("python.org" allows docs.python.org). */
export function hostAllowed(host: string, list?: string[]): boolean {
  const h = host.toLowerCase().replace(/:\d+$/, "");
  return (list || []).some((x) => { const a = String(x).toLowerCase().trim().replace(/^\*?\./, ""); return !!a && (h === a || h.endsWith("." + a)); });
}
/** The syntax check that follows every successful edit (switched off with "checks": false). A check that cannot run never blocks the edit. */
async function afterEdit(c: Ctx, abs: string, rel: string): Promise<string> {
  let out = "";
  if (c.settings.checks !== false) { try { out += quickLine(await quickCheck(abs, rel, c.root)); } catch {} }
  // With --sandbox, commands run in the sandbox's copy of the project: copy the edit there too.
  if (c.sandboxPut) out += "\n" + (await syncSandbox(c, [rel])).join("\n");
  return out;
}
/** Copy the current state of these project files into the sandbox (a file that no longer exists is removed there). */
export async function syncSandbox(c: Ctx, rels: string[]): Promise<string[]> {
  const notes: string[] = [];
  for (const rel of rels) {
    if (!c.sandboxPut) break;
    const abs = join(c.root, rel);
    try { notes.push(await c.sandboxPut(rel, existsSync(abs) ? readFileSync(abs, "utf8") : null)); }
    catch (e: any) { notes.push("WARNING: this edit is NOT in the sandbox (" + (e?.message || e) + ")."); }
  }
  return notes;
}
/** Run one command line in the project and return its output and exit code (used for the project check before finishing). */
export async function runCheckCommand(c: Ctx, cmd: string, secs: number): Promise<{ code: number | null; output: string }> {
  // With --sandbox the check runs where the commands run: in the sandbox.
  const raw = c.sandbox ? await c.sandbox(cmd, secs) : await sh(c, cmd, secs);
  const m = /\n?\[exit code (-?\d+|none)\]$/.exec(raw);
  return { code: m && m[1] !== "none" ? +m[1] : null, output: m ? raw.slice(0, m.index) : raw };
}
function sh(c: Ctx, cmd: string, secs: number): Promise<string> {
  return new Promise((res) => {
    const env = pluginEnv(c.root, cleanEnv());
    const ch = spawnCommand(cmd, c.root, env, ["ignore", "pipe", "pipe"]);
    let out = "", done = false;
    const add = (d: Buffer) => { out += d.toString(); if (out.length > 400_000) out = out.slice(-200_000); };
    ch.stdout!.on("data", add); ch.stderr!.on("data", add);
    const kill = () => killTree(ch);
    const t = setTimeout(() => { if (!done) { kill(); out += `\n[stopped after ${secs} seconds]`; } }, secs * 1000);
    ch.on("close", (code) => { done = true; clearTimeout(t); res(cut(out.trim(), c.profile.maxToolChars) + `\n[exit code ${code ?? "none"}]`); });
    ch.on("error", (e) => { done = true; clearTimeout(t); res("Error: " + e.message); });
  });
}
export function undoAll(c: Ctx): string[] {
  const done: string[] = [];
  for (const [rel, orig] of c.snapshots) {
    const abs = resolve(c.root, rel);
    if (orig === null) { try { unlinkSync(abs); } catch {} } else writeFileSync(abs, orig);
    done.push(rel);
  }
  c.snapshots.clear(); c.touched.clear(); return done;
}
export { spawnSync };
