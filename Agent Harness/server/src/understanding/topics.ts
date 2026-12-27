/**
 * Which core tools fit a topic. Small models pick the right tool more often, and answer faster, when they
 * see only the few that apply (Less is More, arXiv 2411.15399). This only narrows what is offered: roles are
 * still checked at execution, and optional tools (web, files, email) keep their own selection rules.
 */
import type { Topic } from "./types";

const ALWAYS = ["search_memory", "message_person", "get_company_profile"];
const SCHEDULE = ["generate_schedule", "get_schedule", "validate_schedule", "schedule_from_messages", "schedule_from_staff_texts"];
const TICKETS = ["create_ticket", "list_tickets", "update_ticket"];

const TOOLS: Partial<Record<Topic, string[]>> = {
  chat: [...ALWAYS, "list_tickets", "get_schedule"],
  company: [...ALWAYS, "update_company_profile"],
  schedule: [...ALWAYS, ...SCHEDULE],
  tasks: [...ALWAYS, ...TICKETS],
  files: [...ALWAYS, "list_tickets", "get_schedule"],
  email: ALWAYS,
  web: ALWAYS,
  math_dates: [...ALWAYS, "list_tickets", "get_schedule"],
  memory: [...ALWAYS, "list_tickets", "get_schedule"],
};

export const toolsForTopic = (topic: Topic): string[] | undefined => TOOLS[topic];
