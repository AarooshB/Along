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
import { classifyStaffText } from "../channels/classifyStaffText";
import { addDays, dateInTimezone, timeInTimezone, WEEKDAYS, zonedToUtc } from "../util/dates";
import {
  clip, extractFacts, extractManagerPreference, MANAGER_PREFERENCE_RECORD_PREFIX, managerPreferenceRecordId,
  PHOTON_MANAGER_CHANNEL, type FactCandidate,
} from "./extract";
import type { MemoryStore } from "./store";
import type { TranscriptStore } from "./transcript";
import { factSequence, type ConsolidationReport, type Digest, type MemoryFact, type MemoryRecord, type TranscriptMessage } from "./types";
import { bareRetraction, correctedBy, reconcile, supersede } from "./updates";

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
  run(companyId: string, opts: { rebuild?: boolean } = {}): Promise<ConsolidationReport> {
    const previous = this.running.get(companyId) ?? Promise.resolve(null);
    const next = previous.catch(() => null).then(() => this.consolidate(companyId, opts.rebuild ?? false));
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

  private async consolidate(companyId: string, rebuild: boolean): Promise<ConsolidationReport> {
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
    const records = new Map((rebuild ? [] : store.listRecords(companyId)).map((r) => [r.id, r]));
    const touched = new Set<string>();
    const digests = new Map<string, Digest>();
    const cursors = new Map<string, number>();
    const localDay = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
    });
    const stamp = now.toISOString();

    for (const { conv, fresh, firstBatch, afterSeq } of this.pendingBatches(companyId, rebuild)) {
      if (firstBatch) report.conversations++;
      report.messages += fresh.length;

      const byDay = new Map<string, TranscriptMessage[]>();
      for (const m of fresh) {
        const statedOn = localDay.format(new Date(m.sentAt));
        const day = byDay.get(statedOn);
        if (day) day.push(m);
        else byDay.set(statedOn, [m]);
        if (m.senderKind !== "person") continue;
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
        const isManager = m.senderRole === "manager";
        const reading = speaker
          ? await classifyStaffText({
              text: m.text,
              sentAt: m.sentAt,
              actor: actorFor(m, companyId, isManager),
              speaker,
              roster,
              timezone,
              now: new Date(m.sentAt),
            })
          : undefined;
        // An oversized statement stays searchable, but cannot pin this company's cursor forever.
        if (reading?.reviewOnly) { report.factsRejected++; continue; }
        const extraction = extractFacts({
          text: m.text, speaker, speakerIsManager: isManager, roster, today: statedOn,
          constraints: reading?.constraints.filter((c) => c.kind !== "available") ?? [],
          releases: reading?.releases ?? [],
        });
        extraction.facts.forEach((c, i) => {
          const record = upsertRecord(records, companyId, c, stamp);
          const fact: MemoryFact = {
            id: `f${m.seq}-${i}`,
            kind: c.kind,
            text: c.text,
            keys: c.keys,
            statedOn,
            audience: m.audience,
            status: "current",
            ...(c.validUntil ? { validUntil: c.validUntil } : {}),
            source: sourceOf(m),
          };
          const change = reconcile(record.facts, fact, extraction.correction, c.release);
          if (!change) { report.factsRejected++; return; }
          report.factsAdded += change.added;
          report.factsSuperseded += change.superseded;
          record.updatedAt = stamp;
          if (speaker && record.id !== `person-${speaker.id}`) linkRecords(records, record.id, `person-${speaker.id}`);
          touched.add(record.id);
        });

        if (extraction.correction && !extraction.facts.length) {
          const corrected = this.applyCorrection(records, m, extraction.correctionKeys, statedOn, stamp, touched);
          report.factsAdded += corrected;
          report.factsSuperseded += corrected;
        }
      }

      // A late arrival may touch a day a year back. Read only that local day before the cursor,
      // including earlier pages of a busy day. The cursor batch size is not a transcript limit.
      const notable = new Set<number>();
      for (const r of records.values()) for (const f of r.facts) if (f.source.conversationId === conv.conversationId) notable.add(factSequence(f));
      for (const [day, messages] of byDay) {
        const prior = !afterSeq ? [] : transcript.list(companyId, conv.conversationId, {
          throughSeq: afterSeq, limit: Number.MAX_SAFE_INTEGER,
          from: zonedToUtc(day, "00:00", timezone).toISOString(),
          before: zonedToUtc(addDays(day, 1), "00:00", timezone).toISOString(),
        });
        const all = [...prior, ...messages].sort((a, b) => a.sentAt.localeCompare(b.sentAt) || a.seq - b.seq);
        digests.set(JSON.stringify([conv.conversationId, day]), {
          companyId, conversationId: conv.conversationId, date: day, audience: conv.audience,
          summary: digestOf(all, notable, timezone), messageCount: all.length, updatedAt: stamp,
        });
      }
      cursors.set(conv.conversationId, fresh[fresh.length - 1].seq);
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
        touched.add(r.id);
      }
    }
    // Never expose a half-written digest or wipe a good snapshot if extraction or a write fails.
    // All awaits are above. Only synchronous SQLite writes happen inside the transaction.
    store.transaction(() => {
      if (rebuild) store.reset(companyId);
      for (const id of touched) store.putRecord(records.get(id)!);
      for (const digest of digests.values()) store.putDigest(digest);
      for (const [conversationId, seq] of cursors) store.setCursor(companyId, conversationId, seq);
    });
    report.recordsTouched = [...touched];
    report.digestsWritten = digests.size;
    if (report.messages || report.factsExpired) {
      this.deps.log?.(`memory ${companyId}: ${report.messages} msgs → +${report.factsAdded} facts, ${report.factsSuperseded} superseded, ${report.factsExpired} expired, ${report.digestsWritten} digests`);
    }
    return report;
  }

  /** Page from oldest to newest through the snapshot taken when this run started. */
  private *pendingBatches(companyId: string, rebuild: boolean) {
    const { transcript, store } = this.deps;
    for (const conv of transcript.conversations(companyId)) {
      let afterSeq = rebuild ? 0 : store.cursor(companyId, conv.conversationId);
      let firstBatch = true;
      while (afterSeq < conv.lastSeq) {
        const fresh = transcript.list(companyId, conv.conversationId, { afterSeq, throughSeq: conv.lastSeq, limit: BATCH_SIZE });
        if (!fresh.length) break;
        yield { conv, fresh, firstBatch, afterSeq };
        afterSeq = fresh[fresh.length - 1].seq;
        firstBatch = false;
      }
    }
  }

  /**
   * Bare retractions and topic-specific corrections without a new structured fact.
   * Availability changes are reconciled separately using the intake parser's day and scope.
   */
  private applyCorrection(
    records: Map<string, MemoryRecord>, m: TranscriptMessage, keys: string[],
    statedOn: string, stamp: string, touched: Set<string>,
  ): number {
    const previous = bareRetraction(m.text) ? this.deps.transcript.previousStatement(m) ?? -1 : undefined;
    const targets = [...records.values()]
      .filter((r) => !r.id.startsWith(MANAGER_PREFERENCE_RECORD_PREFIX))
      .flatMap((r) => r.facts.filter((f) => correctedBy(f, m, keys, statedOn, previous)).map((f) => ({ r, f })));
    for (const [i, { r, f }] of targets.entries()) {
      const correction: MemoryFact = {
        id: `f${m.seq}-c${i}`,
        kind: "correction",
        correctedKind: f.correctedKind ?? f.kind,
        ...(f.validUntil ? { validUntil: f.validUntil } : {}),
        text: `${m.senderName} corrected: ${clip(m.text, 200)}`,
        keys: unique([...f.keys, ...keys]),
        statedOn,
        audience: m.audience,
        status: "current",
        source: sourceOf(m),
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
  const source = { ...sourceOf(m), userId };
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
    if (!duplicate.source.channel) delete duplicate.aliases;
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

function sourceOf(m: TranscriptMessage): MemoryFact["source"] {
  return {
    channel: m.channel, conversationId: m.conversationId, messageId: m.messageId, speaker: m.senderName,
    userId: m.senderUserId, employeeId: m.employeeId, sentAt: m.sentAt, quote: clip(m.text, 220), seq: m.seq,
  };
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

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
const unique = (xs: string[]) => [...new Set(xs)];
const PREFERENCE_TIME_WORDS = new Set<string>([
  ...WEEKDAYS, "weekend", "weekends", "weekday", "weekdays", "daily", "weekly", "monthly", "yearly",
  "morning", "mornings", "afternoon", "afternoons", "evening", "evenings",
]);

/** One day of one conversation, compacted: who talked, how much, and the lines that mattered. */
function digestOf(msgs: TranscriptMessage[], notable: Set<number>, timezone: string): string {
  const people = unique(msgs.map((m) => m.senderName));
  const keep = msgs.filter((m) =>
    notable.has(m.seq) ||
    (m.senderKind === "assistant" && /\b(ticket|task|draft|schedule|#\d+)\b/i.test(m.text)));
  const lines = (keep.length >= 2 ? keep : [msgs[0], ...keep, msgs[msgs.length - 1]]).slice(-10);
  const shown = new Set<number>();
  const body = lines
    .filter((m) => !shown.has(m.seq) && shown.add(m.seq))
    .map((m) => `- ${timeInTimezone(new Date(m.sentAt), timezone)} ${m.senderName}: ${clip(m.text, 160)}`);
  return [`${msgs.length} message(s) from ${people.join(", ")}.`, ...body].join("\n");
}

