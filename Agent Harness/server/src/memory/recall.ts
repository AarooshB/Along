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
import { clip, keywords } from "./extract";
import type { MemoryStore } from "./store";
import type { TranscriptStore } from "./transcript";
import { ASSISTANT_NAME, factSequence, type MemoryFact, type MemoryRecord, type TranscriptMessage } from "./types";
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
    now: Date;
    timezone: string;
  }): string {
    const parts: string[] = [];
    const profile = this.profile(viewer);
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
          const lines = recent.map((m) => `[${stampOf(m, opts.timezone)}] ${m.senderKind === "assistant" ? (m.senderName === ASSISTANT_NAME ? "You (assistant)" : m.senderName) : m.senderName}: ${clip(m.text, 400)}`);
          parts.push(`Recent messages in this conversation (oldest first; the new message comes after these):\n${fit(lines, this.limits.recentChars, "keep-newest")}`);
        }
      }
    }
    return parts.join("\n\n");
  }

  /** Index of current remembered facts, the actor's own first, newest first. */
  profile(viewer: RecallViewer): string {
    const rows: { own: boolean; fact: MemoryFact; record: MemoryRecord }[] = [];
    for (const record of this.store.listRecords(viewer.companyId)) {
      for (const fact of record.facts) {
        if (fact.status !== "current" || !canSee(viewer, fact.audience)) continue;
        rows.push({ own: !!viewer.employeeId && record.subjectEmployeeId === viewer.employeeId, fact, record });
      }
    }
    if (!rows.length) return "";
    rows.sort((a, b) => Number(b.own) - Number(a.own) || mostRecentFirst(a.fact, b.fact));
    const lines = rows.map(({ fact, record }) => {
      const replaced = record.facts.filter((f) => f.supersededBy === fact.id && canSee(viewer, f.audience)).map((f) => `"${f.text}"`);
      const when = fact.kind === "availability" && fact.validUntil ? `, for ${fact.validUntil}` : fact.validUntil ? `, until ${fact.validUntil}` : "";
      return `- [[${record.id}]] ${record.title}: ${fact.text} (stated ${fact.statedOn} in a ${describeAudience(fact.audience)}${when})` +
        (replaced.length ? ` — this REPLACES the earlier ${replaced.join(", ")}` : "");
    });
    return `Team memory (notes kept from earlier texts; dated, newer facts replace older ones; may be out of date; call search_memory for more):\n${fit(lines, this.limits.profileChars, "keep-first")}`;
  }

  /** search_memory: aliases first, then fact text, digests and the raw transcript. */
  search(viewer: RecallViewer, query: string, limit = 8) {
    const terms = keywords(query);
    if (!terms.length) return { terms, records: [], messages: [] };
    const matches = (word: string, term: string) => word === term || (term.length >= 4 && (word.startsWith(term) || term.startsWith(word) && word.length >= 4));
    const hit = (text: string) => terms.filter((t) => keywords(text).some((w) => matches(w, t))).length;

    const records = this.store
      .listRecords(viewer.companyId)
      .map((r) => {
        const facts = r.facts.filter((f) => canSee(viewer, f.audience));
        const aliasScore = terms.filter((t) => r.aliases.some((a) => a.split(/\s+/).some((w) => matches(w, t)))).length * 3;
        const scored = facts.map((f) => ({ f, s: hit(f.text) + hit(f.keys.join(" ")) }));
        const score = aliasScore + hit(r.title) * 2 + scored.reduce((n, x) => n + x.s, 0);
        const shown = (aliasScore ? facts : scored.filter((x) => x.s > 0).map((x) => x.f))
          .sort((a, b) => Number(b.status === "current") - Number(a.status === "current") || mostRecentFirst(a, b))
          .slice(0, 8);
        return { r, score, shown };
      })
      .filter((x) => x.score > 0 && x.shown.length)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map(({ r, shown }) => ({
        id: r.id,
        title: r.title,
        links: r.links,
        facts: shown.map((f) => ({
          text: f.text,
          stated: f.statedOn,
          status: f.status,
          ...(f.validUntil ? { until: f.validUntil } : {}),
          where: describeAudience(f.audience),
          speaker: f.source.speaker,
        })),
      }));

    const messages = this.transcript
      .search(viewer.companyId, viewer, terms.map((t) => t.slice(0, Math.max(4, t.length - 1))), limit)
      .map((m) => ({ at: m.sentAt, from: m.senderKind === "assistant" ? "assistant" : m.senderName, where: describeAudience(m.audience), text: clip(m.text, 240) }));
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
