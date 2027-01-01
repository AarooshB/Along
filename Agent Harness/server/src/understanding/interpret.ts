/** The model-backed interpreter: one short, schema-constrained call at temperature 0. */
import { z } from "zod";
import type { LLMClient } from "../harness/types";
import { INTENTS, TOPICS, type Act, type InterpretInput, type Interpreter, type Understanding } from "./types";

const ANSWERS = ["yes", "no", "other", "none"] as const;
const CHANGES = ["done", "start", "reopen", "rename", "due", "assign", "none"] as const;
const field = z.string().max(1000).transform((s) => s.trim());
const understandingSchema = z.object({
  acts: z.array(z.object({
    intent: z.enum(INTENTS), person: field, text: field, answer: z.enum(ANSWERS), task: field, change: z.enum(CHANGES), due: field,
  })).min(1).max(3),
  topic: z.enum(TOPICS),
});

const text = { type: "string" };
/** The choice for a name that isn't on the team list, so the model is never forced onto the wrong person. */
export const NOT_ON_TEAM = "someone not on the team list";

/**
 * The form for this moment. What can't be true isn't offered: no answering when nothing is waiting, no
 * changing tasks when there are none, and only real people as `person`.
 */
export function formatFor(i: InterpretInput) {
  const intents = INTENTS.filter((x) => (x !== "answer_request" || i.waitingForSender.length) && (x !== "change_task" || i.tasks.length));
  const person = { type: "string", enum: [...new Set(["", "me", "everyone", "the manager", ...i.team, NOT_ON_TEAM])] };
  return {
    type: "object",
    properties: {
      acts: {
        type: "array", minItems: 1, maxItems: 3,
        items: {
          type: "object",
          properties: {
            intent: { type: "string", enum: intents }, person, text, answer: { type: "string", enum: ANSWERS },
            task: text, change: { type: "string", enum: CHANGES }, due: text,
          },
          required: ["intent", "person", "text", "answer", "task", "change", "due"],
        },
      },
      topic: { type: "string", enum: TOPICS },
    },
    required: ["acts", "topic"],
  };
}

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
- person: who it is for or about. A name, "the manager", "everyone", or "me" for the sender. Work out "him", "her", "them" from the recent texts. A name that isn't on the team: "someone not on the team list".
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
Along just asked: Who should do it? | "lee" → create_task, person Lee, with the task and due from the recent texts
"again" or "check again" → the same thing the sender last asked for
"who's working tomorrow" → other, topic schedule`;

// Exact, self-contained reads. No person lookup, task choice, answer, correction
// or write can originate here. Unrecognized wording and combinations go through
// the regular interpreter. The normal code still checks access and reads records.
function simpleRead(text: string): Understanding | undefined {
  const query = text.toLowerCase().trim().replace(/[‘’]/g, "'").replace(/\s+/g, " ")
    .replace(/^please /, "").replace(/[.?!]+$/, "").replace(/,? please$/, "");
  const read = (intent: Act["intent"], topic: Understanding["topic"]): Understanding => ({
    topic, acts: [{ intent, person: intent === "list_tasks" ? "me" : "", text, answer: "none", task: "", change: "none", due: "" }],
  });
  if (/^(?:(?:show(?: me)?|list|what are) my (?:open )?(?:tasks|to-?dos)|what(?:'s| is) on my (?:list|plate)|my (?:open )?tasks)$/.test(query))
    return read("list_tasks", "tasks");
  if (/^(?:any (?:new )?(?:messages|replies|responses)(?: for me)?|(?:check|show(?: me)?) my (?:messages|replies)|did (?:anyone|anybody) (?:reply|respond))$/.test(query))
    return read("check_messages", "chat");
  if (/^(?:when do i work|when am i (?:working|scheduled)|(?:show(?: me)? )?my (?:shifts|schedule)|(?:am i working|do i work|who(?:'s| is) (?:working|on)) (?:today|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday))$/.test(query))
    return read("other", "schedule");
  // The agent still sees the company profile, retrieval tools and memory corrections.
  if (/^(?:what(?:'s| is) (?:the|our) (?:(?:business|company) (?:name|called)|address|phone number)|what are (?:the|our) (?:business |opening )?hours|what time do we (?:open|close)(?: today| tomorrow)?)$/.test(query))
    return read("other", "company");
}

export class ModelInterpreter implements Interpreter {
  constructor(private readonly llm: LLMClient, private readonly opts: { timeoutMs?: number; log?: (line: string) => void } = {}) {}

  async interpret(input: InterpretInput): Promise<Understanding | null> {
    input.signal?.throwIfAborted();
    const read = simpleRead(input.text);
    if (read) return read;
    const timeout = AbortSignal.timeout(this.opts.timeoutMs ?? 20_000);
    try {
      const response = await this.llm.chat({
        // The instructions come first and never change, so the model server can reuse its prompt cache.
        messages: [{ role: "system", content: INSTRUCTIONS }, { role: "user", content: situation(input) }],
        format: formatFor(input),
        maxOutputTokens: 500,
        signal: input.signal ? AbortSignal.any([input.signal, timeout]) : timeout,
      });
      input.signal?.throwIfAborted();
      // A provider may emit a complete-looking first act before a truncation.
      // The interpreter is a form only and never requests tool calls.
      if (timeout.aborted || response.incomplete || response.toolCalls.length) return null;
      // Some providers do not enforce length bounds in structured output.
      // Splitting a folded act can also exceed the stated limit of three.
      const parsed = tidy(understandingSchema.parse(JSON.parse(response.content)));
      if (parsed.acts.length > 3) return null;
      return parsed;
    } catch (err) {
      input.signal?.throwIfAborted();
      this.opts.log?.(`understanding failed, using keyword routing: ${err instanceof Error ? err.name : "error"}`);
      return null;
    }
  }
}

/** Small models write "none" into empty fields, and fold a second request into the first act's spare fields. */
function tidy(u: Understanding): Understanding {
  const blank = (s: string) => (/^(?:none|n\/a|null|unknown|not said)$/i.test(s) ? "" : s);
  const acts = u.acts.flatMap((raw): Act[] => {
    const act = { ...raw, person: blank(raw.person), text: blank(raw.text), task: blank(raw.task), due: blank(raw.due) };
    const folded = ["pass_message", "ask_person", "availability"].includes(act.intent) && act.task && act.text &&
      !act.text.toLowerCase().includes(act.task.toLowerCase()) && !act.task.toLowerCase().includes(act.text.toLowerCase());
    if (!folded) return [act];
    return [{ ...act, task: "" }, { intent: "create_task", person: "me", text: act.task, answer: "none", task: act.task, change: "none", due: act.due }];
  });
  return { ...u, acts };
}

const oneLine = (s: string, max = 240) => { const t = s.replace(/\s+/g, " ").trim(); return t.length > max ? `${t.slice(0, max - 1)}…` : t; };
const list = (title: string, lines: string[]) => (lines.length ? `${title}:\n${lines.map((l) => `- ${l}`).join("\n")}\n` : "");

/** A short text after a question from the assistant is nearly always the answer to it. */
function lastQuestion(i: InterpretInput): string {
  const last = i.recent.at(-1);
  // Messages from other people follow the assistant's own words, so its question need not be the last line.
  const asked = last?.from === "Along" ? last.text.split("\n").filter((line) => /\?\s*$/.test(line)).at(-1) : undefined;
  return asked ? `Along just asked: ${oneLine(asked)}\n` : "";
}

export function situation(i: InterpretInput): string {
  return [
    `Sender: ${i.sender.name} (${i.sender.level}). Managers: ${i.managers.join(", ") || "none"}. Team: ${i.team.join(", ")}.\n`,
    list("Waiting for the sender's answer", i.waitingForSender.slice(-12).map((r) => `${r.from} asks "${oneLine(r.text)}"`)),
    list("The sender asked", i.askedBySender.map((r) => `${r.to}: "${oneLine(r.text)}" (${r.status})`)),
    list("Open tasks", i.tasks.map((t) => `#${t.id} ${oneLine(t.title, 80)} (${t.assignee})`)),
    list("Recent texts, oldest first", i.recent.map((m) => `${m.from}: ${oneLine(m.text)}`)),
    lastQuestion(i),
    // The gateway already limits this to 4000 characters. Keep any corrections at the end.
    `New text from ${i.sender.name}: ${i.text}`,
  ].filter(Boolean).join("\n");
}
