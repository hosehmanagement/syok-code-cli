// Keep the NUMBER of chat messages under the server's limit (Syok answers HTTP 400 "messages is required (max 200)").
// The oldest turns are folded into one note made by rule (no AI call): files read and edited, commands run with
// pass/fail, and the latest todo list. The system prompt, the task and the newest turns stay word for word.
// An assistant message that calls tools always stays together with all of its tool results, or is folded with them.
import type { Msg } from "./agent.ts";
import { renderTodos, type TodoItem } from "./todo.ts";

export const FOLD_MARK = "[Earlier steps, folded]";
const SEP = "\n\n" + FOLD_MARK;
export interface FoldOptions { maxMessages: number; keepRecent: number; todos?: TodoItem[] }

/** True for the server's "too many messages" answer (HTTP 400 mentioning max 200 / messages). */
export function isTooManyMessages(e: any): boolean {
  const s = String(e?.message || e || "");
  return /HTTP 400/.test(s) && /max 200|messages/i.test(s);
}

/** Split the chat after the head into turns: an assistant message with tool calls plus its tool results is one turn. */
function turns(m: Msg[], from: number): Msg[][] {
  const out: Msg[][] = [];
  for (let i = from; i < m.length; ) {
    const u = [m[i++]];
    if (u[0].role === "assistant" && u[0].tool_calls?.length) while (i < m.length && m[i].role === "tool") u.push(m[i++]);
    else if (u[0].role === "tool") while (i < m.length && m[i].role === "tool") u.push(m[i++]); // stray results travel together
    out.push(u);
  }
  return out;
}

function args(c: any): any { try { return JSON.parse(c?.function?.arguments || "{}"); } catch { return {}; } }
const EDITS = new Set(["edit_file", "write_file", "multi_edit", "apply_patch", "create_file"]);
const READS = new Set(["read_file", "view_image", "outline"]);
const RUNS = new Set(["run_command", "bash", "shell"]);

function summarize(folded: Msg[][], todos?: TodoItem[], prior = ""): string {
  const read = new Set<string>(), edited = new Set<string>(), cmds: string[] = [], earlier: string[] = prior ? [prior] : [];
  let lastTodo = "";
  for (const u of folded) for (const msg of u) {
    if (msg.role !== "assistant" || !msg.tool_calls) continue;
    for (const c of msg.tool_calls) {
      const name = c.function?.name, a = args(c);
      const res = u.find((x) => x.role === "tool" && x.tool_call_id === c.id);
      const out = typeof res?.content === "string" ? res.content : "";
      const p = a.path || a.file || a.file_path;
      if (EDITS.has(name) && p) edited.add(String(p));
      else if (READS.has(name) && p) read.add(String(p));
      else if (RUNS.has(name) && a.command) {
        const code = /\[exit code (-?\d+|none)\]\s*$/.exec(out)?.[1];
        const verdict = code === undefined ? "result unknown" : code === "0" ? "passed (exit 0)" : `failed (exit ${code})`;
        cmds.push(`- ${String(a.command).slice(0, 200)} -> ${verdict}`);
      } else if (name === "todo" && out) lastTodo = out;
    }
  }
  const parts = [FOLD_MARK];
  if (earlier.length) parts.push("From an earlier fold:\n" + earlier.join("\n"));
  if (read.size) parts.push("Files read: " + [...read].join(", "));
  if (edited.size) parts.push("Files edited: " + [...edited].join(", "));
  if (cmds.length) parts.push("Commands run" + (cmds.length > 60 ? ` (the newest 60 of ${cmds.length})` : "") + ":\n" + cmds.slice(-60).join("\n"));
  const t = todos?.length ? renderTodos(todos) : lastTodo;
  if (t) parts.push("Latest todo list:\n" + t);
  parts.push("Continue the task from the newest steps below.");
  return parts.join("\n\n").replace(/^\[Earlier steps, folded\]\n\n/, "");
}

/** Fold the oldest turns when the chat has more than maxMessages messages. Returns the same array when nothing changes. */
export function foldMessages(m: Msg[], o: FoldOptions): { messages: Msg[]; folded: number } {
  if (m.length <= o.maxMessages) return { messages: m, folded: 0 };
  let head = 0; while (head < m.length && m[head].role === "system") head++;
  if (head < m.length && m[head].role === "user") head++; // the original task
  const all = turns(m, head);
  // keep at most keepRecent turns, fewer if they do not fit next to the head and the one summary note
  const room = o.maxMessages - head;
  let keep = 0, used = 0;
  for (let i = all.length - 1; i >= 0 && keep < Math.max(0, o.keepRecent); i--) {
    if (used + all[i].length > room) break;
    used += all[i].length; keep++;
  }
  const cut = all.length - keep;
  if (cut <= 0) return { messages: m, folded: 0 };
  const foldedTurns = all.slice(0, cut);
  // The note goes INSIDE the task message (some providers refuse two user messages in a row).
  // The task text stays verbatim at the start; an earlier fold block is replaced, never added twice.
  const t = head > 0 ? m[head - 1] : undefined;
  if (!t || t.role !== "user") return { messages: m, folded: 0 };
  const parts: any[] | null = Array.isArray(t.content) ? t.content : null;
  const pi = parts ? parts.findIndex((p) => p?.type === "text" && typeof p.text === "string") : -1;
  const text: string | null = typeof t.content === "string" ? t.content : pi >= 0 ? parts![pi].text : null;
  if (text === null) return { messages: m, folded: 0 }; // no text to carry the note
  const at = text.indexOf(SEP);
  const task = at >= 0 ? text.slice(0, at) : text;
  const prior = at >= 0 ? text.slice(at + SEP.length).replace(/\n*Continue the task from the newest steps below\.\s*$/, "").trim() : "";
  const merged = task + SEP + "\n" + summarize(foldedTurns, o.todos, prior);
  const content = parts ? parts.map((p, i) => (i === pi ? { ...p, text: merged } : p)) : merged;
  const out = [...m.slice(0, head - 1), { ...t, content }, ...all.slice(cut).flat()];
  return { messages: out, folded: foldedTurns.reduce((n, u) => n + u.length, 0) };
}
