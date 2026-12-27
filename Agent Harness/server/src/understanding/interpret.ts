/** The model-backed interpreter: one short, schema-constrained call at temperature 0. */
import { z } from "zod";
import type { LLMClient } from "../harness/types";
import { INTENTS, TOPICS, type InterpretInput, type Interpreter, type Understanding } from "./types";

const ANSWERS = ["yes", "no", "other", "none"] as const;
const CHANGES = ["done", "start", "reopen", "rename", "due", "assign", "none"] as const;
const field = z.string().max(1000).transform((s) => s.trim());
const understandingSchema = z.object({
  acts: z.array(z.object({
    intent: z.enum(INTENTS), person: field, text: field, answer: z.enum(ANSWERS), task: field, change: z.enum(CHANGES), due: field,
  })).min(1).max(4),
  topic: z.enum(TOPICS),
});

const text = { type: "string" };
export const UNDERSTANDING_FORMAT = {
  type: "object",
  properties: {
    acts: {
      type: "array", minItems: 1, maxItems: 3,
      items: {
        type: "object",
        properties: {
          intent: { type: "string", enum: INTENTS }, person: text, text, answer: { type: "string", enum: ANSWERS },
          task: text, change: { type: "string", enum: CHANGES }, due: text,
        },
        required: ["intent", "person", "text", "answer", "task", "change", "due"],
      },
    },
    topic: { type: "string", enum: TOPICS },
  },
  required: ["acts", "topic"],
};

const INSTRUCTIONS = `You read one new text message sent to Along, a team's text assistant, and fill in a form saying what the sender wants. You never reply to them. Use the recent texts to understand short follow-ups.

One act per thing the sender wants (usually one). intent:
- pass_message: tell someone something ("tell X …", "let X know …").
- ask_person: ask someone a question or for permission ("ask X if …"). Asking for time off, to leave early or to swap a shift is ask_person to "the manager", even when no one is named ("can I have Monday off?", "I need the 5th off").
- answer_request: the sender answers a question listed under "Waiting for the sender's answer", in any wording ("yep", "tell her that's fine", "not this week").
- create_task: add a task, to-do or reminder, or give the missing details of a task being set up in the recent texts.
- change_task: an existing task is finished, started, renamed, moved to another date or given to someone else.
- list_tasks: see tasks.
- check_messages: did someone reply, does someone have a question, is there anything for me, what did they answer.
- availability: the sender states a fact about when THEY can or cannot work ("I can't work Sunday", "free after 5").
- other: everything else: greetings, small talk, company questions, making or reading schedules, documents, PDFs, spreadsheets, email, web lookups, math, reporting something broken.

Fields ("" when not said, never guess):
- person: who it is for or about. A name, "the manager", "everyone", or "me" for the sender. Work out "him", "her", "them" from the recent texts.
- text: the words to pass on or the answer, copied from the text. For other acts, the part of the text it came from.
- answer: only for answer_request, or a yes/no the sender wants passed on. Otherwise "none".
- task: the task's name in the sender's own words, without "a task called". For change_task, which task. "" if they have not named it.
- change: only for change_task. For rename, text is the new name.
- due: the sender's words for the deadline, like "tomorrow" or "next friday 5pm".
topic: what the text is about.

Examples (other people, other company):
Waiting: Omar asks "can I swap Tuesday with Lee?" | "sure thing" → answer_request, person Omar, text "sure thing", answer yes
"let omar know the van is here, and remind me to call the bank monday" → pass_message, person Omar, text "the van is here" + create_task, person me, task "call the bank", due "monday"
Along: What should I call the task? | "restock cups, give it to lee" → create_task, person Lee, task "restock cups"
"done with the cups" → change_task, change done, task "cups"
"has omar gotten back to me" → check_messages, person Omar
"who's working tomorrow" → other, topic schedule`;

export class ModelInterpreter implements Interpreter {
  constructor(private readonly llm: LLMClient, private readonly opts: { timeoutMs?: number; log?: (line: string) => void } = {}) {}

  async interpret(input: InterpretInput): Promise<Understanding | null> {
    const timeout = AbortSignal.timeout(this.opts.timeoutMs ?? 20_000);
    try {
      const response = await this.llm.chat({
        // The instructions come first and never change, so the model server can reuse its prompt cache.
        messages: [{ role: "system", content: INSTRUCTIONS }, { role: "user", content: situation(input) }],
        format: UNDERSTANDING_FORMAT,
        maxOutputTokens: 500,
        signal: input.signal ? AbortSignal.any([input.signal, timeout]) : timeout,
      });
      return understandingSchema.parse(JSON.parse(response.content));
    } catch (err) {
      input.signal?.throwIfAborted();
      this.opts.log?.(`understanding failed, using keyword routing: ${err instanceof Error ? err.name : "error"}`);
      return null;
    }
  }
}

const oneLine = (s: string, max = 240) => { const t = s.replace(/\s+/g, " ").trim(); return t.length > max ? `${t.slice(0, max - 1)}…` : t; };
const list = (title: string, lines: string[]) => (lines.length ? `${title}:\n${lines.map((l) => `- ${l}`).join("\n")}\n` : "");

export function situation(i: InterpretInput): string {
  return [
    `Sender: ${i.sender.name} (${i.sender.level}). Managers: ${i.managers.join(", ") || "none"}. Team: ${i.team.join(", ")}.\n`,
    list("Waiting for the sender's answer", i.waitingForSender.map((r) => `${r.from} asks "${oneLine(r.text)}"`)),
    list("The sender asked", i.askedBySender.map((r) => `${r.to}: "${oneLine(r.text)}" (${r.status})`)),
    list("Open tasks", i.tasks.map((t) => `#${t.id} ${oneLine(t.title, 80)} (${t.assignee})`)),
    list("Recent texts, oldest first", i.recent.map((m) => `${m.from}: ${oneLine(m.text)}`)),
    `New text from ${i.sender.name}: ${i.text.slice(0, 2000)}`,
  ].filter(Boolean).join("\n");
}
