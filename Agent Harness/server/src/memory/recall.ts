/**
 * Reading memory (the agent never writes it). Two paths, as in Instinct:
 *
 *   - injected every turn: a profile (index of remembered facts the actor may see) and, for a
 *     text conversation, its daily digests plus the most recent messages verbatim
 *   - on demand: search_memory, keyword/alias search over records, digests and the raw transcript
 *
 * Everything is filtered by canSee() before it reaches the model.
 */
import { dateInTimezone, timeInTimezone, weekdayOf } from "../util/dates";
import { clip } from "./extract";
import { rank, timeIn, wordsOf } from "./match";
import type { MemoryStore } from "./store";
import type { TranscriptStore } from "./transcript";
import { factSequence, type MemoryFact, type MemoryRecord, type TranscriptMessage } from "./types";
import { canSee, describeAudience, type Viewer } from "./visibility";

export interface RecallViewer extends Viewer {
  companyId: string;
}

export interface RecallLimits {
  profileChars: number;
  digestDays: number;
  digestChars: number;
  recentMessages: number;
  recentChars: number;
}

export const DEFAULT_RECALL_LIMITS: RecallLimits = {
  profileChars: 2500,
  digestDays: 7,
  digestChars: 2000,
  recentMessages: 30,
  recentChars: 4000,
};

export class MemoryRecall {
  constructor(
    private readonly transcript: TranscriptStore,
    private readonly store: MemoryStore,
    private readonly limits: RecallLimits = DEFAULT_RECALL_LIMITS,
  ) {}

  /** Prompt section for one turn. `excludeMessageId` is the message being answered (already the user turn). */
  render(viewer: RecallViewer, opts: {
    conversationId?: string;
    digestChannel?: string;
    excludeMessageId?: string;
    includeRecent?: boolean;
    /** The text being answered: what relates to it is put first, and older related texts are added. */
    query?: string;
    now: Date;
    timezone: string;
  }): string {
    const parts: string[] = [];
    const profile = this.profile(viewer, opts.query);
    if (profile) parts.push(profile);
    if (opts.conversationId) {
      const today = dateInTimezone(opts.now, opts.timezone);
      const digests = this.store
        .listDigests(viewer.companyId, {
          conversationId: opts.conversationId, channel: opts.digestChannel, before: today, limit: this.limits.digestDays,
        })
        .filter((d) => canSee(viewer, d.audience));
      if (digests.length) {
        const text = fit(digests.reverse().map((d) => `${cap(weekdayOf(d.date))} ${d.date}: ${d.summary}`), this.limits.digestChars, "keep-newest");
        parts.push(`Earlier in this conversation (daily digests, oldest first):\n${text}`);
      }
      if (opts.includeRecent !== false) {
        const recent = this.transcript
          .list(viewer.companyId, opts.conversationId, { limit: this.limits.recentMessages + 1, viewer })
          .filter((m) => m.messageId !== opts.excludeMessageId)
          .slice(-this.limits.recentMessages);
        if (recent.length) {
          const lines = recent.map((m) => `[${stampOf(m, opts.timezone)}] ${m.senderKind === "assistant" ? "You (assistant)" : m.senderName}: ${clip(m.text, 400)}`);
          parts.push(`Recent messages in this conversation (oldest first; the new message comes after these):\n${fit(lines, this.limits.recentChars, "keep-newest")}`);
        }
      }
    }
    if (opts.query) {
      const related = this.related(viewer, opts.query, opts);
      if (related) parts.push(related);
    }
    return parts.join("\n\n");
  }

  /**
   * Older texts that relate to this one, so the assistant uses what it knows without being told to search.
   * Needs two matching words, or one that is rare, to keep ordinary chatter out of the prompt.
   */
  private related(viewer: RecallViewer, query: string, opts: { conversationId?: string; timezone: string }): string {
    const terms = wordsOf(query);
    if (!terms.length) return "";
    const shown = new Set(opts.conversationId
      ? this.transcript.list(viewer.companyId, opts.conversationId, { limit: this.limits.recentMessages, viewer }).map((m) => m.seq) : []);
    const pool = this.candidates(viewer, terms).filter((m) => !shown.has(m.seq) && m.senderKind === "person");
    const scores = rank(terms, pool.map((m) => ({ words: wordsOf(m.text) })));
    const best = pool.map((m, i) => ({ m, ...scores[i] }))
      .filter((x) => x.hits >= 2 || (x.hits === 1 && terms.length <= 2 && pool.length <= 3))
      .sort((a, b) => b.score - a.score || b.m.seq - a.m.seq).slice(0, 3);
    if (!best.length) return "";
    return `Older texts that may relate to the new message (check the date before relying on them):\n` +
      best.map(({ m }) => `[${stampOf(m, opts.timezone)}] ${m.senderName}: ${clip(m.text, 200)}`).join("\n");
  }

  private candidates(viewer: RecallViewer, terms: string[]): TranscriptMessage[] {
    return this.transcript.search(viewer.companyId, viewer, terms.map((t) => t.slice(0, Math.max(4, t.length - 1))), 200);
  }

  /** Index of current remembered facts: what relates to `query` first, then the actor's own, newest first. */
  profile(viewer: RecallViewer, query?: string): string {
    const rows: { own: boolean; fact: MemoryFact; record: MemoryRecord }[] = [];
    for (const record of this.store.listRecords(viewer.companyId)) {
      for (const fact of record.facts) {
        if (fact.status !== "current" || !canSee(viewer, fact.audience)) continue;
        rows.push({ own: !!viewer.employeeId && record.subjectEmployeeId === viewer.employeeId, fact, record });
      }
    }
    if (!rows.length) return "";
    const terms = query ? wordsOf(query) : [];
    const relevance = new Map(terms.length
      ? rank(terms, rows.map(({ fact, record }) => ({ words: [...wordsOf(fact.text), ...record.aliases], extra: fact.aliases }))).map((r, i) => [rows[i].fact, r.score]) : []);
    rows.sort((a, b) => (relevance.get(b.fact) ?? 0) - (relevance.get(a.fact) ?? 0) || Number(b.own) - Number(a.own) || mostRecentFirst(a.fact, b.fact));
    const lines = rows.map(({ fact, record }) => {
      const replaced = record.facts.filter((f) => f.supersededBy === fact.id && canSee(viewer, f.audience)).map((f) => `"${f.text}"`);
      const when = fact.kind === "availability" && fact.validUntil ? `, for ${fact.validUntil}` : fact.validUntil ? `, until ${fact.validUntil}` : "";
      return `- [[${record.id}]] ${record.title}: ${fact.text} (stated ${fact.statedOn} in a ${describeAudience(fact.audience)}${when})` +
        (replaced.length ? ` — this REPLACES the earlier ${replaced.join(", ")}` : "");
    });
    return `Team memory (notes kept from earlier texts; dated, newer facts replace older ones; may be out of date; call search_memory for more):\n${fit(lines, this.limits.profileChars, "keep-first")}`;
  }

  /** search_memory: remembered facts, then the raw transcript, best match first. */
  search(viewer: RecallViewer, query: string, opts: { limit?: number; now?: Date; timezone?: string } = {}) {
    const limit = opts.limit ?? 8;
    const timezone = opts.timezone ?? "UTC";
    const time = opts.now ? timeIn(query, dateInTimezone(opts.now, timezone)) : undefined;
    const terms = wordsOf(time?.rest ?? query);
    if (!terms.length) return { terms, records: [], messages: [] };
    const during = (date: string) => !time || (date >= time.from && date <= time.to);

    const rows = this.store.listRecords(viewer.companyId).flatMap((r) =>
      r.facts.filter((f) => canSee(viewer, f.audience) && during(f.statedOn)).map((f) => ({ r, f })));
    const scores = rank(terms, rows.map(({ r, f }) => ({ words: [...wordsOf(f.text), ...f.keys, ...r.aliases.flatMap((a) => a.split(/\s+/)), ...wordsOf(r.title)], extra: f.aliases })));
    const byRecord = new Map<string, { r: MemoryRecord; score: number; facts: { f: MemoryFact; score: number }[] }>();
    rows.forEach(({ r, f }, i) => {
      if (scores[i].hits === 0) return;
      const entry = byRecord.get(r.id) ?? { r, score: 0, facts: [] };
      // What is true now outranks what used to be.
      const score = scores[i].score * (f.status === "current" ? 1 : 0.5);
      entry.facts.push({ f, score });
      entry.score = Math.max(entry.score, score);
      byRecord.set(r.id, entry);
    });
    const records = [...byRecord.values()].sort((a, b) => b.score - a.score).slice(0, limit).map(({ r, facts }) => ({
      id: r.id,
      title: r.title,
      links: r.links,
      facts: facts.sort((a, b) => Number(b.f.status === "current") - Number(a.f.status === "current") || b.score - a.score || mostRecentFirst(a.f, b.f))
        .slice(0, 8).map(({ f }) => ({
          text: f.text,
          stated: f.statedOn,
          status: f.status,
          ...(f.validUntil ? { until: f.validUntil } : {}),
          where: describeAudience(f.audience),
          speaker: f.source.speaker,
        })),
    }));

    const pool = this.candidates(viewer, terms).filter((m) => during(dateInTimezone(new Date(m.sentAt), timezone)));
    const ranked = rank(terms, pool.map((m) => ({ words: [...wordsOf(m.text), ...wordsOf(m.senderName)] })));
    const messages = pool.map((m, i) => ({ m, score: ranked[i].score * (m.senderKind === "person" ? 1 : 0.7) }))
      .sort((a, b) => b.score - a.score || b.m.seq - a.m.seq).slice(0, limit)
      .map(({ m }) => ({ at: m.sentAt, from: m.senderKind === "assistant" ? "assistant" : m.senderName, where: describeAudience(m.audience), text: clip(m.text, 240) }));
    return { terms, records, messages };
  }
}

const mostRecentFirst = (a: MemoryFact, b: MemoryFact) =>
  b.statedOn.localeCompare(a.statedOn) || factSequence(b) - factSequence(a);

function stampOf(m: TranscriptMessage, timezone: string) {
  const d = new Date(m.sentAt);
  return `${cap(weekdayOf(dateInTimezone(d, timezone))).slice(0, 3)} ${dateInTimezone(d, timezone).slice(5)} ${timeInTimezone(d, timezone)}`;
}

/** Join lines within a character budget, dropping from the start (keep-newest) or the end (keep-first). */
function fit(lines: string[], budget: number, mode: "keep-newest" | "keep-first"): string {
  const out: string[] = [];
  let used = 0;
  const ordered = mode === "keep-newest" ? [...lines].reverse() : lines;
  for (const line of ordered) {
    if (used + line.length + 1 > budget) break;
    out.push(line);
    used += line.length + 1;
  }
  const kept = mode === "keep-newest" ? out.reverse() : out;
  const dropped = lines.length - kept.length;
  if (!dropped) return kept.join("\n");
  return mode === "keep-newest" ? [`(${dropped} older line(s) omitted)`, ...kept].join("\n") : [...kept, `(${dropped} more; use search_memory)`].join("\n");
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
