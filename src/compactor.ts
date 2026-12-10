import type { Msg } from "./agent.ts";
import { todoReminder, type TodoItem } from "./todo.ts";

export type Ask = (prompt: string) => Promise<string>;
export const SUMMARY_HEAD = "[Summary of the earlier conversation]";
/** Between the task kept word for word and the summary in the same message. */
const SUMMARY_SEP = "\n\n" + SUMMARY_HEAD + "\n";
const summaryAt = (m: Msg | undefined): number => {
  if (!m || m.role !== "user" || typeof m.content !== "string") return -1;
  if (m.content.startsWith(SUMMARY_HEAD + "\n")) return 0; // no task in front (and chats saved before the task was kept)
  const at = m.content.indexOf(SUMMARY_SEP); return at < 0 ? -1 : at + 2;
};
/** Where the summary is in a (saved) chat: the index of the user message that holds it, -1 when the chat was never
 * summarized. The message may start with the task kept word for word, so the summary is found by its heading, not by
 * the message's first words. The live todo check (test/live/gaps-live.sh) uses this too. */
export function summaryIndex(messages: Msg[]): number { return messages.findIndex((m) => summaryAt(m) >= 0); }
/** The summary part of that message alone (from its heading on), without the task in front of it. */
export function summaryText(m: Msg): string { const at = summaryAt(m); return at < 0 ? "" : String(m.content).slice(at); }
const flat = (m: Msg): string => {
  const c = typeof m.content === "string" ? m.content : Array.isArray(m.content) ? m.content.map((p: any) => (p.type === "text" ? p.text : "[image]")).join(" ") : "";
  const calls = (m.tool_calls || []).map((t: any) => t.function?.name + "(" + String(t.function?.arguments || "").slice(0, 200) + ")").join("; ");
  return m.role + ": " + c.slice(0, 1500) + (calls ? " [calls: " + calls + "]" : "");
};
/** Where the old part ends: the newest user message that leaves about keepTail messages after it (so no tool reply loses its question). */
export function cutPoint(messages: Msg[], keepTail: number): number {
  for (let i = messages.length - keepTail; i >= 2; i--) if (messages[i].role === "user") return i;
  return -1;
}
/** Replace the old middle of a long chat by one short summary written by the AI. The system message and the newest messages stay as they are. */
export async function summarizeHistory(messages: Msg[], ask: Ask, o: { keepTail?: number; focus?: string; todos?: TodoItem[]; /** The request this run was given, kept word for word. */ task?: string } = {}): Promise<{ messages: Msg[]; removed: number }> {
  const i = cutPoint(messages, o.keepTail ?? 6);
  if (i < 2) return { messages, removed: 0 };
  const old = messages.slice(1, i);
  const transcript = old.map(flat).join("\n").slice(-60000);
  const prompt = "Summarize this coding-assistant conversation so the work can continue from your summary alone. Keep: the user's goal, decisions made, files created or changed (with paths), commands run and their results, errors still open, and what remains to do. Be specific and short (under 350 words)." + (o.focus ? "\nPay special attention to: " + o.focus : "") + "\n\nConversation:\n" + transcript;
  const s = (await ask(prompt)).trim();
  if (!s) return { messages, removed: 0 };
  // The todo list goes back in word for word, right after the summary: a summary may drop steps, the list must not.
  const plan: Msg[] = o.todos?.length ? [{ role: "user", content: todoReminder(o.todos) }, { role: "assistant", content: "Understood. I will continue from my todo list." }] : [];
  // The request this run was given (o.task) stays word for word: a 350-word summary drops the issue's required files and
  // tests (the R1 fix round of 10 Dec 2026 lost them). It is the RUN's request, not the chat's first message: in a chat
  // continued over several sessions the first message is an old request ("session 1: do item 1 only"), and pinned in
  // front of the summary it was taken as the task (0.14 live run 48601877752). Not repeated when it is still among the
  // newest messages. The summary goes into the same message (never two user messages in a row), and an earlier summary
  // is replaced, never piled up. Without o.task (the /compact command of a chat) no request is pinned.
  const tail = messages.slice(i), textOf = (m: Msg) => typeof m.content === "string" ? m.content : Array.isArray(m.content) ? m.content.map((p: any) => (p.type === "text" ? p.text : "")).join("") : "";
  const task = o.task && !tail.some((m) => m.role === "user" && textOf(m) === o.task) ? o.task : "";
  return { messages: [messages[0], { role: "user", content: (task ? task + "\n\n" : "") + SUMMARY_HEAD + "\n" + s }, { role: "assistant", content: "Understood. I will continue from this summary." }, ...plan, ...messages.slice(i)], removed: old.length };
}
