/** Long-term memory: one object the composition root wires into channels, context and tools. */
import type { Actor, CompanyProfileService, EmployeeDirectory } from "../contracts";
import type { DB } from "../local/db";
import { redactApprovalCodes } from "../harness/approvalText";
import { MemoryConsolidator } from "./consolidate";
import { managerPreferenceRecordId, PHOTON_MANAGER_CHANNEL } from "./extract";
import { MemoryRecall, type RecallLimits, DEFAULT_RECALL_LIMITS } from "./recall";
import { MemoryStore } from "./store";
import { TranscriptStore } from "./transcript";
import type { ChatType, MemoryFact } from "./types";
import { audienceOf, type TelegramGroupMemory } from "./visibility";
import { wordsOf } from "./match";

export const ASSISTANT_NAME = "Along";
export { extractManagerPreference, PHOTON_MANAGER_CHANNEL } from "./extract";

export class LongTermMemory {
  readonly transcript: TranscriptStore;
  readonly store: MemoryStore;
  readonly recall: MemoryRecall;
  readonly consolidator: MemoryConsolidator;

  constructor(deps: {
    db: DB;
    employees: EmployeeDirectory;
    companyProfile: CompanyProfileService;
    defaultTimezone: string;
    clock: () => Date;
    limits?: RecallLimits;
    telegramGroupMemory?: TelegramGroupMemory;
    /** Consolidate shortly after each text (default). Tests turn it off and call consolidate(). */
    autoConsolidate?: boolean;
    log?: (line: string) => void;
  }) {
    this.transcript = new TranscriptStore(deps.db, deps.telegramGroupMemory);
    this.store = new MemoryStore(deps.db, deps.telegramGroupMemory);
    this.recall = new MemoryRecall(this.transcript, this.store, deps.limits ?? DEFAULT_RECALL_LIMITS);
    this.consolidator = new MemoryConsolidator({ ...deps, transcript: this.transcript, store: this.store });
    this.auto = deps.autoConsolidate ?? true;
    this.clock = deps.clock;
  }

  private readonly auto: boolean;
  private readonly clock: () => Date;

  /**
   * Save one text and, if the assistant answered, its reply. Identity fields come from the trusted
   * actor only. Duplicate deliveries (same messageId) are stored once.
   */
  recordExchange(input: {
    actor: Actor;
    channel: string;
    conversationId: string;
    chatType: ChatType;
    messageId: string;
    text: string;
    sentAt: string;
    reply?: string | null;
  }): void {
    const { actor } = input;
    // The single-manager channel is one manager's own thread and keeps its established audience.
    const audience = input.channel === PHOTON_MANAGER_CHANNEL && actor.role === "manager" ? "managers" : audienceOf(input.chatType, actor);
    const base = { channel: input.channel, conversationId: input.conversationId, chatType: input.chatType, audience };
    this.transcript.record(actor.companyId, {
      ...base,
      messageId: input.messageId,
      senderKind: "person",
      senderUserId: actor.userId,
      senderRole: actor.role === "manager" ? "manager" : "employee",
      ...(actor.employeeId ? { employeeId: actor.employeeId } : {}),
      senderName: actor.displayName.replace(/\s*\(.*\)\s*$/, ""),
      text: redactApprovalCodes(input.text),
      sentAt: input.sentAt,
    });
    if (input.reply) {
      this.transcript.record(actor.companyId, {
        ...base,
        messageId: `reply:${input.messageId}`,
        senderKind: "assistant",
        senderName: ASSISTANT_NAME,
        text: redactApprovalCodes(input.reply),
        sentAt: new Date(Math.max(this.clock().getTime(), Date.parse(input.sentAt))).toISOString(),
      });
    }
    if (this.auto) this.consolidator.schedule(actor.companyId);
  }

  /** A message the assistant sent into someone's own chat without being texted first. */
  recordSent(input: { actor: Actor; channel: string; conversationId: string; messageId: string; text: string }): void {
    this.transcript.record(input.actor.companyId, {
      channel: input.channel, conversationId: input.conversationId, chatType: "dm", audience: audienceOf("dm", input.actor),
      messageId: input.messageId, senderKind: "assistant", senderName: ASSISTANT_NAME, text: input.text, sentAt: this.clock().toISOString(),
    });
    if (this.auto) this.consolidator.schedule(input.actor.companyId);
  }

  consolidate(companyId: string) {
    return this.consolidator.run(companyId);
  }

  /**
   * Second half of the background job: for facts it has not looked at yet, `suggest` returns other words
   * people might search with ("pasta" → italian, noodles, food). They are only ever search keys, so a poor
   * suggestion can surface a real fact at a bad moment but can never change or invent one.
   */
  async enrich(companyId: string, suggest: (facts: string[]) => Promise<string[][]>, limit = 8): Promise<number> {
    // Never mix groups or private audiences in a model call. A stray word from a different input
    // could otherwise make a public fact discoverable using someone else's private details.
    const candidates = this.store.listRecords(companyId)
      .flatMap((r) => r.facts.filter((f) => f.status === "current" && f.source.channel && !f.aliases)
        .map((f) => ({ recordId: r.id, fact: f })));
    const first = candidates[0]?.fact;
    if (!first) return 0;
    const waiting = candidates.filter(({ fact }) => fact.audience === first.audience &&
      fact.source.channel === first.source.channel && fact.source.conversationId === first.source.conversationId).slice(0, limit);
    if (!waiting.length) return 0;
    const words = await suggest(waiting.map((w) => w.fact.text));
    if (words.length !== waiting.length) return 0;
    // Re-read before writing: a text may have been consolidated while the model was thinking.
    let updated = 0;
    this.store.transaction(() => {
      waiting.forEach(({ recordId, fact }, i) => {
        const record = this.store.getRecord(companyId, recordId);
        const current = record?.facts.find((f) => f.id === fact.id && f.text === fact.text && f.status === "current" &&
          f.audience === fact.audience && f.source.seq === fact.source.seq && !f.aliases);
        if (!record || !current) return;
        current.aliases = [...new Set(words[i].flatMap((w) => wordsOf(w.slice(0, 40))))].slice(0, 10);
        this.store.putRecord(record);
        updated++;
      });
    });
    return updated;
  }

  /** Acknowledge a preference only after consolidation persisted it for this sender and message. */
  findManagerPreference(actor: Actor, conversationId: string, messageId: string): MemoryFact | undefined {
    if (actor.role !== "manager") return undefined;
    return this.store.getRecord(actor.companyId, managerPreferenceRecordId(actor.userId))?.facts.find((fact) =>
      fact.kind === "preference" && fact.status === "current" && fact.audience === "managers" &&
      fact.source.userId === actor.userId && fact.source.conversationId === conversationId && fact.source.messageId === messageId);
  }

  /** Recompute all records and digests from the saved transcript (after changing the rules). */
  async rebuild(companyId: string) {
    return this.consolidator.run(companyId, { rebuild: true });
  }

  chatTypeOf(companyId: string, conversationId: string): ChatType | undefined {
    if (this.transcript.groupOf(companyId, conversationId) !== undefined) return "group";
    return this.transcript.list(companyId, conversationId, { limit: 1 })[0]?.chatType;
  }

  /** A saved session has no group (undefined), one group, or ambiguous groups (null). */
  groupOf(companyId: string, conversationId: string) {
    const group = this.transcript.groupOf(companyId, conversationId);
    // Telegram launched with verified room IDs. A caller-chosen legacy session ID
    // is never proof of membership and cannot resume a topic's model history.
    if (group?.channel === "telegram") throw new Error("Please use the original Telegram group or topic.");
    return group;
  }
}

export type { MemoryRecall } from "./recall";
