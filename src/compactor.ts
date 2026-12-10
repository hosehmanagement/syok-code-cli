import type { Msg } from "./agent.ts";
import { todoReminder, type TodoItem } from "./todo.ts";

export type Ask = (prompt: string) => Promise<string>;
export const SUMMARY_HEAD = "[Summary of the earlier conversation]";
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
export async function summarizeHistory(messages: Msg[], ask: Ask, o: { keepTail?: number; focus?: string; todos?: TodoItem[] } = {}): Promise<{ messages: Msg[]; removed: number }> {
  const i = cutPoint(messages, o.keepTail ?? 6);
  if (i < 2) return { messages, removed: 0 };
  const old = messages.slice(1, i);
  const transcript = old.map(flat).join("\n").slice(-60000);
  const prompt = "Summarize this coding-assistant conversation so the work can continue from your summary alone. Keep: the user's goal, decisions made, files created or changed (with paths), commands run and their results, errors still open, and what remains to do. Be specific and short (under 350 words)." + (o.focus ? "\nPay special attention to: " + o.focus : "") + "\n\nConversation:\n" + transcript;
  const s = (await ask(prompt)).trim();
  if (!s) return { messages, removed: 0 };
  // The todo list goes back in word for word, right after the summary: a summary may drop steps, the list must not.
  const plan: Msg[] = o.todos?.length ? [{ role: "user", content: todoReminder(o.todos) }, { role: "assistant", content: "Understood. I will continue from my todo list." }] : [];
  // The task (the first user message) stays word for word: a 350-word summary drops the issue's required files and tests
  // (the R1 fix round of 10 Dec 2026 lost them). The summary goes into the same message (never two user messages in a
  // row), and an earlier summary in it is replaced, never piled up.
  const first = messages[1];
  const task = first?.role === "user" && typeof first.content === "string" && !first.content.startsWith(SUMMARY_HEAD) ? first.content.split("\n\n" + SUMMARY_HEAD + "\n")[0] : "";
  return { messages: [messages[0], { role: "user", content: (task ? task + "\n\n" : "") + SUMMARY_HEAD + "\n" + s }, { role: "assistant", content: "Understood. I will continue from this summary." }, ...plan, ...messages.slice(i)], removed: old.length };
}
