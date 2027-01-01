/**
 * Text → scheduling constraints ("schedule intake").
 *
 * Two entry modes share ONE pipeline:
 *   - "manager_request": a single message written by the manager (the normal chat case).
 *   - "group_thread":    a multi-person text thread (pasted export or structured messages from
 *                        iMessage/Photon). Each message has a speaker; first-person statements
 *                        ("I can't do Saturday") belong to the speaker.
 *
 * Pipeline (all deterministic except the optional model step):
 *   parseThread / single message  → IntakeMessage[]
 *   rule extractor                → RawCandidate[]   (origin "rule")
 *   model extractor (optional)    → RawCandidate[]   (origin "model", only for sentences the rules
 *                                                     did not cover and that look scheduling-related)
 *   validate                      → ExtractedConstraint[] with status apply | needs_confirmation | rejected
 *   toScheduleRequest             → ScheduleRequest built ONLY from status "apply" constraints
 *
 * Trust rules (enforced in validate, never in prompts):
 *   - evidence must be a verbatim substring of the message it came from;
 *   - the employee must resolve to exactly one person on THIS company's roster
 *     ("self"/"I"/"me" → the message speaker; an unknown or ambiguous name is never applied);
 *   - every time (start/end) must be stated in that message (or implied by a fixed word:
 *     "morning(s)" → end 12:00, "afternoon(s)" → start 12:00, "evening(s)"/"night(s)" → start 17:00);
 *   - a date must fall inside the requested period; a weekday is resolved within the period;
 *   - hedged or conditional statements ("might", "maybe", "not sure", "if needed") → needs_confirmation;
 *   - swap/cover offers ("I can cover Theo's Saturday") are recorded as needs_confirmation, never applied;
 *   - a speaker who is not on the roster (e.g. a customer or unknown number) cannot create constraints
 *     for themselves; statements about a named employee from a non-roster speaker → needs_confirmation;
 *   - in "group_thread" mode, a constraint about SOMEONE ELSE stated by a non-manager speaker
 *     → needs_confirmation (only the person themself or a manager can set it).
 */
import type { Employee, ScheduleRequest, Weekday } from "../../contracts";

export type IntakeMode = "manager_request" | "group_thread";

export interface IntakeMessage {
  /** 0-based position in the thread. */
  index: number;
  /** Display name / handle as it appeared; null when unknown (e.g. a single manager message uses the actor's name). */
  speaker: string | null;
  /** ISO timestamp when known (used to resolve "tomorrow"/"today" relative to when it was sent). */
  sentAt?: string;
  text: string;
}

/** Structured message input (e.g. from the Photon/iMessage interface). */
export interface IntakeMessageInput {
  speaker: string;
  text: string;
  sentAt?: string;
}

/**
 * unavailable    – CANNOT work (whole day when no times; partial when start/end).
 * available_only – CAN ONLY work within start/end (on a date/weekday, or every day when neither).
 * prefers        – soft: would like these hours (solver preference, never a hard rule).
 * avoids         – soft: would rather not work these hours.
 * swap_or_cover  – informational; always needs_confirmation.
 */
export type ConstraintKind = "unavailable" | "available_only" | "prefers" | "avoids" | "swap_or_cover";

export type ConstraintStatus = "apply" | "needs_confirmation" | "rejected";

/** What an extractor proposes before validation. */
export interface RawCandidate {
  kind: ConstraintKind;
  /** "self" for first person, otherwise the name/role exactly as written. */
  employeeRef: string;
  messageIndex: number;
  /** Verbatim quote from the message that supports this candidate. */
  evidence: string;
  date?: string; // YYYY-MM-DD
  weekday?: Weekday;
  /** Relative day words resolved later by validate: "today" | "tomorrow". */
  relativeDay?: "today" | "tomorrow";
  start?: string; // HH:MM
  end?: string; // HH:MM
  /** Set by an extractor when the wording is hedged/conditional. */
  hedged?: boolean;
  origin: "rule" | "model";
}

export interface ExtractedConstraint {
  id: string; // stable: `${messageIndex}-${n}`
  kind: ConstraintKind;
  status: ConstraintStatus;
  /** Why it is not applied (or a note when applied, e.g. "weekday resolved to 2026-11-28"). */
  reason?: string;
  employeeRef: string;
  employeeId?: string;
  employeeName?: string;
  messageIndex: number;
  speaker: string | null;
  evidence: string;
  date?: string;
  weekday?: Weekday;
  start?: string;
  end?: string;
  origin: "rule" | "model";
}

export interface IntakeQuestion {
  messageIndex: number | null;
  text: string;
}

export interface IntakeResult {
  mode: IntakeMode;
  messages: IntakeMessage[];
  period: { weekStart: string; periodEnd: string };
  constraints: ExtractedConstraint[];
  /** Follow-up questions a manager should answer (ambiguous names, missing dates, hedges, swaps). */
  questions: IntakeQuestion[];
  /** Messages with no scheduling content (kept for the UI). */
  ignoredMessageIndexes: number[];
  /** Built only from status "apply" constraints. */
  request: ScheduleRequest;
  /** Did the model extractor run, and on how many messages. */
  model: { used: boolean; messagesSent: number; error?: string };
}

export interface IntakeContext {
  mode: IntakeMode;
  roster: Employee[];
  /** Roster ids of people allowed to set constraints for others (managers). In manager_request mode the actor. */
  managerEmployeeIds: string[];
  /** Display name to use as speaker for a manager_request message. */
  actorName: string;
  timezone: string;
  /** "Now", used for relative days when a message has no sentAt. */
  now: Date;
  /** Interpret explicitly qualified weeks relative to the message time. */
  anchorExplicitWeeks?: boolean;
  period: { weekStart: string; periodEnd: string };
}

/** Optional model step. Receives only the messages the rules could not fully explain. */
export type ModelExtractor = (messages: IntakeMessage[], ctx: IntakeContext, onBatchError?: (error: string) => void) => Promise<RawCandidate[]>;
