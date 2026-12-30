/**
 * Understanding a text before acting on it. The model's only job here is to fill in this form; code then
 * checks every field against what was really said, applies permissions, and does the work.
 */
export const INTENTS = [
  "pass_message", "ask_person", "answer_request", "create_task", "change_task", "list_tasks", "check_messages", "availability", "other",
] as const;
export type Intent = (typeof INTENTS)[number];

export const TOPICS = ["chat", "company", "schedule", "tasks", "files", "email", "web", "math_dates", "memory"] as const;
export type Topic = (typeof TOPICS)[number];

export interface Act {
  intent: Intent;
  /** Who it concerns: "me", "everyone", "the manager" or a name. Empty when not said. */
  person: string;
  /** The words to pass on, the answer given, or this act's part of the text. */
  text: string;
  answer: "yes" | "no" | "other" | "none";
  task: string;
  change: "done" | "start" | "reopen" | "rename" | "due" | "assign" | "none";
  due: string;
}

export interface Understanding {
  acts: Act[];
  /** For "other": what it is about, used to offer the agent only the tools that fit. */
  topic: Topic;
}

export interface InterpretInput {
  text: string;
  sender: { name: string; level: string };
  managers: string[];
  team: string[];
  /** The last few texts of this conversation, oldest first. */
  recent: { from: string; text: string }[];
  /** Questions this person has been shown and has not answered. */
  waitingForSender: { from: string; text: string }[];
  /** Questions this person asked others. */
  askedBySender: { to: string; text: string; status: string }[];
  /** Open tasks this person may see. */
  tasks: { id: number; title: string; assignee: string }[];
  signal?: AbortSignal;
}

export interface Interpreter {
  /** null when the text could not be read (model down, malformed output): the caller falls back. */
  interpret(input: InterpretInput): Promise<Understanding | null>;
}
