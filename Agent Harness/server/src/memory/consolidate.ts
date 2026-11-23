/**
 * The consolidation job ("dreaming", after Instinct): the ONLY writer of memory records and digests.
 *
 * For each conversation it reads the messages after its cursor and
 *   1. extracts grounded facts (extract.ts) into records, deduplicating identical facts;
 *   2. supersedes older facts that a newer one contradicts (same record + kind + overlapping key),
 *      and applies explicit corrections ("actually I can do Saturday") as dated correction facts.
 *      Superseded facts are kept with `supersededBy`, never deleted;
 *   3. rewrites that day's digest for the conversation (compaction of older messages);
 *   4. expires facts whose `validUntil` has passed.
 *
 * It is deterministic and cheap, so it runs after every inbound text (debounced) and on a timer,
 * rather than once a day like Instinct. Runs for one company never overlap.
 */
import type { Actor, CompanyProfileService, EmployeeDirectory, ServiceContext } from "../contracts";
import { classifyStaffText, MANAGER_ROLE } from "../channels/classifyStaffText";
import { dateInTimezone, timeInTimezone, WEEKDAYS } from "../util/dates";
import {
  clip, extractFacts, extractManagerPreference, MANAGER_PREFERENCE_RECORD_PREFIX, managerPreferenceRecordId,
  PHOTON_MANAGER_CHANNEL, type FactCandidate,
} from "./extract";
import type { MemoryStore } from "./store";
import type { TranscriptStore } from "./transcript";
import { factSequence, type ConsolidationReport, type MemoryFact, type MemoryRecord, type TranscriptMessage } from "./types";

const BATCH_SIZE = 5_000;

export interface ConsolidatorDeps {
  transcript: TranscriptStore;
  store: MemoryStore;
  employees: EmployeeDirectory;
  companyProfile: CompanyProfileService;
  defaultTimezone: string;
  clock: () => Date;
  log?: (line: string) => void;
}

export class MemoryConsolidator {
  private readonly running = new Map<string, Promise<ConsolidationReport>>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly deps: ConsolidatorDeps) {}

  /** Run now. Concurrent calls for the same company wait for the current run, then run again. */
  run(companyId: string): Promise<ConsolidationReport> {
    const previous = this.running.get(companyId) ?? Promise.resolve(null);
    const next = previous.catch(() => null).then(() => this.consolidate(companyId));
    this.running.set(companyId, next);
    void next.finally(() => { if (this.running.get(companyId) === next) this.running.delete(companyId); }).catch(() => {});
    return next;
  }

  /** Run soon (after a burst of texts settles). Errors are logged, never thrown into the reply path. */
  schedule(companyId: string, delayMs = 1500): void {
    clearTimeout(this.timers.get(companyId));
    const timer = setTimeout(() => {
      this.timers.delete(companyId);
      this.run(companyId).catch((err) => this.deps.log?.(`memory consolidation failed: ${String(err)}`));
    }, delayMs);
    timer.unref?.();
    this.timers.set(companyId, timer);
  }

  /** Wait for any scheduled or running consolidation (tests, shutdown). */
  async flush(companyId: string): Promise<void> {
    if (this.timers.has(companyId)) {
      clearTimeout(this.timers.get(companyId));
      this.timers.delete(companyId);
      await this.run(companyId);
    }
    await this.running.get(companyId)?.catch(() => null);
  }

  private async consolidate(companyId: string): Promise<ConsolidationReport> {
    const { transcript, store } = this.deps;
    const now = this.deps.clock();
    const system: ServiceContext = { companyId, actor: { userId: "system:memory", role: "manager" } };
    const roster = await this.deps.employees.listEmployees(system);
    const profile = await this.deps.companyProfile.getCompanyProfile(system).catch(() => null);
    const timezone = profile?.timezone ?? this.deps.defaultTimezone;
    const today = dateInTimezone(now, timezone);
    const report: ConsolidationReport = {
      companyId, conversations: 0, messages: 0, recordsTouched: [], factsAdded: 0, factsSuperseded: 0,
      factsExpired: 0, factsRejected: 0, digestsWritten: 0, modelErrors: [],
    };
    const records = new Map(store.listRecords(companyId).map((r) => [r.id, r]));
    const touched = new Set<string>();
    const stamp = now.toISOString();

    for (const { conv, fresh, firstBatch } of this.pendingBatches(companyId)) {
      if (firstBatch) report.conversations++;
      report.messages += fresh.length;

      for (const m of fresh) {
        if (m.senderKind !== "person") continue;
        const statedOn = dateInTimezone(new Date(m.sentAt), timezone);
        if (m.channel === PHOTON_MANAGER_CHANNEL) {
          if (m.senderRole !== "manager" || m.chatType !== "dm" || m.audience !== "managers" || !m.senderUserId) continue;
          const preference = extractManagerPreference(m.text);
          if (!preference) continue;
          const saved = saveManagerPreference(records, transcript, m, m.senderUserId, preference, statedOn, stamp);
          if (saved) {
            touched.add(saved.recordId);
            report.factsAdded += saved.added;
            report.factsSuperseded += saved.superseded;
          } else {
            report.factsRejected++;
          }
          continue;
        }
        const speaker = roster.find((e) => e.id === m.employeeId);
        const isManager = m.senderRole === "manager" || MANAGER_ROLE.test(speaker?.role ?? "");
        const constraints = speaker
          ? (await classifyStaffText({
              text: m.text,
              sentAt: m.sentAt,
              actor: actorFor(m, companyId, isManager),
              speaker,
              roster,
              timezone,
              now: new Date(m.sentAt),
            })).constraints
          : [];
        const extraction = extractFacts({
          text: m.text, speaker, speakerIsManager: isManager, constraints, roster,
          today: statedOn,
        });
        const added: MemoryFact[] = [];
        extraction.facts.forEach((c, i) => {
          const record = upsertRecord(records, companyId, c, stamp);
          if (record.facts.some((f) => f.status === "current" && norm(f.text) === norm(c.text) && f.audience === m.audience)) return;
          const fact: MemoryFact = {
            id: `f${m.seq}-${i}`,
            kind: c.kind,
            text: c.text,
            keys: c.keys,
            statedOn,
            audience: m.audience,
            status: "current",
            ...(c.validUntil ? { validUntil: c.validUntil } : {}),
            source: { conversationId: m.conversationId, messageId: m.messageId, speaker: m.senderName, quote: clip(m.text, 220), seq: m.seq },
          };
          // A newer fact replaces an older one on the same subject and topic (same day/date or topic word).
          for (const old of record.facts) {
            // A correction is about the same topic as what it corrected, so a later statement replaces it too.
            const sameTopic = old.kind === fact.kind || old.kind === "correction";
            if (old.status !== "current" || !sameTopic || old.source.messageId === m.messageId) continue;
            if (!overlaps(old.keys, fact.keys) || !sameScope(old, fact)) continue;
            // Equipment: "fixed" replaces "broken" and a new "broken" replaces "fixed"; two reports both stand.
            if (fact.kind === "operations" && resolves(old.text) === resolves(fact.text)) continue;
            supersede(old, fact.id);
            report.factsSuperseded++;
          }
          record.facts.push(fact);
          record.updatedAt = stamp;
          if (speaker && record.id !== `person-${speaker.id}`) linkRecords(records, record.id, `person-${speaker.id}`);
          touched.add(record.id);
          added.push(fact);
          report.factsAdded++;
        });

        if (extraction.correction) {
          report.factsSuperseded += this.applyCorrection(records, m, extraction.correctionKeys, added, statedOn, stamp, touched);
        }
      }

      // Rewrite the digest for every day this batch touched (compaction of the raw transcript).
      const throughSeq = fresh[fresh.length - 1].seq;
      const days = new Set(fresh.map((m) => dateInTimezone(new Date(m.sentAt), timezone)));
      if (days.size) {
        const messagesByDay = new Map<string, TranscriptMessage[]>();
        for (const message of transcript.list(companyId, conv.conversationId, { throughSeq, limit: BATCH_SIZE })) {
          const day = dateInTimezone(new Date(message.sentAt), timezone);
          if (!days.has(day)) continue;
          const messages = messagesByDay.get(day);
          if (messages) messages.push(message);
          else messagesByDay.set(day, [message]);
        }
        const notable = new Set<string>();
        for (const r of records.values()) for (const f of r.facts) if (f.source.conversationId === conv.conversationId) notable.add(f.source.messageId);
        for (const [day, msgs] of messagesByDay) {
          store.putDigest({
            companyId,
            conversationId: conv.conversationId,
            date: day,
            audience: conv.audience,
            summary: digestOf(msgs, notable, timezone),
            messageCount: msgs.length,
            updatedAt: stamp,
          });
          report.digestsWritten++;
        }
      }
      store.transaction(() => {
        for (const id of touched) store.putRecord(records.get(id)!);
        store.setCursor(companyId, conv.conversationId, throughSeq);
      });
    }

    // Forgetting: dated facts expire once their day has passed (they stay on the record as expired).
    for (const r of records.values()) {
      let changed = false;
      for (const f of r.facts) {
        if (f.status === "current" && f.validUntil && f.validUntil < today) {
          f.status = "expired";
          changed = true;
          report.factsExpired++;
        }
      }
      if (changed) {
        r.updatedAt = stamp;
        store.putRecord(r);
        touched.add(r.id);
      }
    }
    report.recordsTouched = [...touched];
    if (report.messages || report.factsExpired) {
      this.deps.log?.(`memory ${companyId}: ${report.messages} msgs → +${report.factsAdded} facts, ${report.factsSuperseded} superseded, ${report.factsExpired} expired, ${report.digestsWritten} digests`);
    }
    return report;
  }

  /** Page from oldest to newest through the snapshot taken when this run started. */
  private *pendingBatches(companyId: string) {
    const { transcript, store } = this.deps;
    for (const conv of transcript.conversations(companyId)) {
      let afterSeq = store.cursor(companyId, conv.conversationId);
      let firstBatch = true;
      while (afterSeq < conv.lastSeq) {
        const fresh = transcript.list(companyId, conv.conversationId, { afterSeq, throughSeq: conv.lastSeq, limit: BATCH_SIZE });
        if (!fresh.length) break;
        yield { conv, fresh, firstBatch };
        afterSeq = fresh[fresh.length - 1].seq;
        firstBatch = false;
      }
    }
  }

  /**
   * "Actually I can do Saturday", "never mind": supersede what the speaker said before on that topic
   * with a dated correction fact. With no topic words, the speaker's most recent fact is corrected.
   */
  private applyCorrection(
    records: Map<string, MemoryRecord>, m: TranscriptMessage, keys: string[], added: MemoryFact[],
    statedOn: string, stamp: string, touched: Set<string>,
  ): number {
    const own = [...records.values()]
      .filter((r) => !r.id.startsWith(MANAGER_PREFERENCE_RECORD_PREFIX))
      .flatMap((r) => r.facts.filter((f) => f.status === "current" && f.source.speaker === m.senderName && f.source.messageId !== m.messageId
        && f.audience === m.audience).map((f) => ({ r, f })));
    if (!own.length) return 0;
    let targets = own.filter(({ f }) => overlaps(f.keys, keys));
    if (!targets.length && !added.length) {
      const latest = own.reduce((a, b) => (factSequence(b.f) > factSequence(a.f) ? b : a));
      targets = [latest];
    }
    for (const [i, { r, f }] of targets.entries()) {
      const correction: MemoryFact = {
        id: `f${m.seq}-c${i}`,
        kind: "correction",
        text: `${m.senderName} corrected: ${clip(m.text, 200)}`,
        keys: unique([...f.keys, ...keys]),
        statedOn,
        audience: m.audience,
        status: "current",
        source: { conversationId: m.conversationId, messageId: m.messageId, speaker: m.senderName, quote: clip(m.text, 220), seq: m.seq },
      };
      supersede(f, correction.id);
      r.facts.push(correction);
      r.updatedAt = stamp;
      touched.add(r.id);
    }
    return targets.length;
  }
}

function saveManagerPreference(
  records: Map<string, MemoryRecord>, transcript: TranscriptStore, m: TranscriptMessage, userId: string,
  preference: NonNullable<ReturnType<typeof extractManagerPreference>>, statedOn: string, stamp: string,
): { recordId: string; added: number; superseded: number } | null {
  const recordId = managerPreferenceRecordId(userId);
  const record = records.get(recordId);
  const active = record?.facts.filter((fact) => fact.status === "current" && fact.kind === "preference" &&
    fact.audience === "managers" && fact.source.userId === userId && fact.source.conversationId === m.conversationId) ?? [];
  const source = {
    conversationId: m.conversationId, messageId: m.messageId, speaker: m.senderName, quote: clip(m.text, 220), userId, seq: m.seq,
  };
  const arrivedLate = (fact: MemoryFact) => {
    const savedAt = transcript.sentAt(m.companyId, m.channel, fact.source.conversationId, fact.source.messageId);
    // Transcript writes normalize both timestamps to UTC. Ties use arrival order,
    // and older snapshots without a corresponding transcript row still have a local date.
    return savedAt === undefined ? statedOn < fact.statedOn : m.sentAt < savedAt;
  };
  const duplicate = active.find((fact) => norm(fact.text) === norm(preference.text));
  if (record && duplicate) {
    if (arrivedLate(duplicate)) return null;
    // Keep one active fact and point to the latest statement. The prior statements stay in the transcript.
    duplicate.source = source;
    duplicate.statedOn = statedOn;
    record.updatedAt = stamp;
    return { recordId, added: 0, superseded: 0 };
  }

  // A new preference about the identical value can change its priority or reverse it.
  const subject = (text: string) => norm(text).slice(text.indexOf(" ") + 1);
  let replaced = active.find((fact) => subject(fact.text) === subject(preference.text));
  if (preference.kind === "correct" && !replaced) {
    const topic = new Set(preference.keys.filter((key) => !PREFERENCE_TIME_WORDS.has(key)));
    const ranked = active.map((fact) => ({ fact, matches: fact.keys.filter((key) => topic.has(key)).length }))
      .sort((a, b) => b.matches - a.matches);
    if (!ranked[0]?.matches || ranked[0].matches === ranked[1]?.matches) return null;
    replaced = ranked[0].fact;
  }
  if (replaced && arrivedLate(replaced)) return null;

  const target = record ?? upsertRecord(records, m.companyId, {
    recordId, recordType: "preference", title: "Manager preferences", aliases: ["manager", "preference", "preferences", "priority", "priorities"],
    kind: "preference", text: preference.text, keys: preference.keys,
  }, stamp);
  const fact: MemoryFact = {
    id: `f${m.seq}-0`, kind: "preference", text: preference.text, keys: preference.keys, statedOn,
    audience: "managers", status: "current", source,
  };
  if (replaced) supersede(replaced, fact.id);
  target.facts.push(fact);
  target.updatedAt = stamp;
  return { recordId, added: 1, superseded: replaced ? 1 : 0 };
}

function actorFor(m: TranscriptMessage, companyId: string, isManager: boolean): Actor {
  return {
    userId: m.senderUserId ?? `staff:${companyId}:${m.employeeId}`,
    companyId,
    role: isManager ? "manager" : "employee",
    employeeId: m.employeeId,
    displayName: m.senderName,
  } as Actor;
}

function upsertRecord(records: Map<string, MemoryRecord>, companyId: string, c: FactCandidate, stamp: string): MemoryRecord {
  let r = records.get(c.recordId);
  if (!r) {
    r = {
      id: c.recordId, companyId, type: c.recordType, title: c.title, aliases: c.aliases,
      ...(c.subjectEmployeeId ? { subjectEmployeeId: c.subjectEmployeeId } : {}),
      links: [], facts: [], createdAt: stamp, updatedAt: stamp,
    };
    records.set(r.id, r);
  }
  return r;
}

function linkRecords(records: Map<string, MemoryRecord>, a: string, b: string) {
  const ra = records.get(a);
  const rb = records.get(b);
  if (ra && !ra.links.includes(b)) ra.links.push(b);
  if (rb && !rb.links.includes(a)) rb.links.push(a);
}

function supersede(f: MemoryFact, by: string) {
  f.status = "superseded";
  f.supersededBy = by;
}

const overlaps = (a: string[], b: string[]) => a.some((k) => b.includes(k));
const sameScope = (a: MemoryFact, b: MemoryFact) => a.audience === b.audience || a.source.speaker === b.source.speaker || b.audience === "company";
const resolves = (text: string) => /\b(fixed|repaired|restocked|replaced|working again|back up|sorted|resolved)\b/i.test(text);
const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
const unique = (xs: string[]) => [...new Set(xs)];
const PREFERENCE_TIME_WORDS = new Set<string>([
  ...WEEKDAYS, "weekend", "weekends", "weekday", "weekdays", "daily", "weekly", "monthly", "yearly",
  "morning", "mornings", "afternoon", "afternoons", "evening", "evenings",
]);

/** One day of one conversation, compacted: who talked, how much, and the lines that mattered. */
function digestOf(msgs: TranscriptMessage[], notable: Set<string>, timezone: string): string {
  const people = unique(msgs.map((m) => m.senderName));
  const keep = msgs.filter((m) =>
    notable.has(m.messageId) ||
    (m.senderKind === "assistant" && /\b(ticket|task|draft|schedule|#\d+)\b/i.test(m.text)));
  const lines = (keep.length >= 2 ? keep : unique([msgs[0], ...keep, msgs[msgs.length - 1]].map((m) => m.messageId))
    .map((id) => msgs.find((m) => m.messageId === id)!)).slice(-10);
  const shown = new Set<string>();
  const body = lines
    .filter((m) => !shown.has(m.messageId) && shown.add(m.messageId))
    .map((m) => `- ${timeInTimezone(new Date(m.sentAt), timezone)} ${m.senderName}: ${clip(m.text, 160)}`);
  return [`${msgs.length} message(s) from ${people.join(", ")}.`, ...body].join("\n");
}

