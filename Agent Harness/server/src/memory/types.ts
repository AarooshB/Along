/**
 * Long-term memory, modelled on Instinct's design (docs/memory.md):
 *
 *   1. transcript  – every text in every conversation, kept verbatim (channel_messages)
 *   2. records     – dated facts grouped into records with id, type, aliases and [[links]]
 *   3. digests     – one summary per conversation per day; older messages are compacted into them
 *   4. profile     – an index of the records, injected into every turn
 *
 * A background consolidation job ("dreaming") is the only writer of records and digests.
 * The agent reads memory (profile in the prompt, search_memory tool) and never writes it.
 *
 * Every fact carries the audience of the conversation it came from, so a staff member's
 * DM is never shown to their coworkers:
 *   company           – group message, subject to the provider's DM sharing policy
 *   managers          – said by a manager in a DM
 *   owners            – said by the owner in a DM (not visible to managers)
 *   person:<employee> – said in that employee's DM (visible to them and to managers)
 */
export type Audience = "company" | "managers" | "owners" | `person:${string}`;

export const MEMORY_TYPES = ["person", "preference", "fact", "decision", "workstream"] as const;
export type MemoryType = (typeof MEMORY_TYPES)[number];

export const FACT_KINDS = ["availability", "preference", "personal", "decision", "operations", "correction"] as const;
export type FactKind = (typeof FACT_KINDS)[number];

export interface MemoryFact {
  id: string;
  kind: FactKind;
  /** Corrections replace one kind of fact. An unrelated new preference shouldn't reopen an absence. */
  correctedKind?: FactKind;
  /** Grounded: either the speaker's own words or a rule-parsed description of them. */
  text: string;
  /** Lowercase match keys (weekdays, dates, topic words). A newer fact with an overlapping key supersedes. */
  keys: string[];
  /** Local date the fact was stated (YYYY-MM-DD). Newer beats older. */
  statedOn: string;
  audience: Audience;
  /** Other words someone might search with, added by the background job. Search keys only, never shown. */
  aliases?: string[];
  status: "current" | "superseded" | "expired";
  /** The fact stops being true after this date (e.g. "out this weekend"); it is then expired. */
  validUntil?: string;
  /** Id of the fact that corrected this one. Corrections are kept, not overwritten. */
  supersededBy?: string;
  source: {
    conversationId: string; messageId: string; speaker: string; quote: string;
    /** Optional for existing databases. A legacy fact with no verified channel stays out of group replies. */
    channel?: string; sentAt?: string; userId?: string; employeeId?: string; seq?: number;
  };
}

export function factSequence(fact: MemoryFact): number {
  return fact.source.seq ?? Number(fact.id.match(/^f(\d+)/)?.[1] ?? 0);
}

export interface MemoryRecord {
  id: string;
  companyId: string;
  type: MemoryType;
  title: string;
  /** Keyword recall: search matches aliases first (Instinct uses keyword search, not vectors). */
  aliases: string[];
  /** Roster employee the record is about, if any. */
  subjectEmployeeId?: string;
  /** [[id]] links to related records. */
  links: string[];
  facts: MemoryFact[];
  createdAt: string;
  updatedAt: string;
}

export type ChatType = "dm" | "group";

export interface TranscriptInput {
  channel: string;
  conversationId: string;
  chatType: ChatType;
  messageId: string;
  senderKind: "person" | "assistant";
  senderUserId?: string;
  senderRole?: "manager" | "employee";
  employeeId?: string;
  senderName: string;
  text: string;
  sentAt: string;
  audience: Audience;
}

export interface TranscriptMessage extends TranscriptInput {
  seq: number;
  companyId: string;
}

export interface Digest {
  companyId: string;
  conversationId: string;
  date: string;
  audience: Audience;
  summary: string;
  messageCount: number;
  updatedAt: string;
}

export interface ConsolidationReport {
  companyId: string;
  conversations: number;
  messages: number;
  recordsTouched: string[];
  factsAdded: number;
  factsSuperseded: number;
  factsExpired: number;
  factsRejected: number;
  digestsWritten: number;
  modelErrors: string[];
}
