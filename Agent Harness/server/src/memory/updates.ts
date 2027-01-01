/** Conservative, deterministic rules for reconciling a new statement with prior facts. */
import { WEEKDAYS } from "../util/dates";
import { isAvailabilityCorrection } from "../scheduling/intake/standing";
import { factSequence, type MemoryFact, type TranscriptMessage } from "./types";

const overlaps = (a: string[], b: string[]) => a.some((k) => b.includes(k));
const weekdays = (keys: string[]) => WEEKDAYS.filter((d) => keys.includes(d));
const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
const resolved = (s: string) => /\b(fixed|repaired|restocked|replaced|working again|back up|sorted|resolved)\b/i.test(s) &&
  !/\b(?:not|never|isn't|wasn't|hasn't been)\s+(?:fixed|repaired|restocked|replaced)\b/i.test(s);

// These say *how* a statement was made, not what it was about. "I prefer X" and
// "I prefer Y" need a shared subject before either can replace the other.
const GENERIC = new Set((
  "prefer prefers rather love like hate dislike enjoy favorite favourite want always please really usually " +
  "now every each starting going forward new after instead again correction scratch ignore changed wrong " +
  "broken leaking leaky fixed repaired restocked replaced empty working back stuck jammed down running ran out"
).split(" "));
function topics(keys: string[]) {
  const words = keys.filter((word) => !GENERIC.has(word) && !WEEKDAYS.some((d) => d === word));
  return words.length > 1 ? words.filter((word) => word !== "machine") : words;
}

function sameScope(old: MemoryFact, next: MemoryFact) {
  return old.audience === next.audience && (next.audience !== "company" ||
    (old.source.channel === next.source.channel && old.source.conversationId === next.source.conversationId));
}

function arrivedLate(old: MemoryFact, next: MemoryFact) {
  if (old.source.sentAt && next.source.sentAt && old.source.sentAt !== next.source.sentAt) {
    return next.source.sentAt < old.source.sentAt;
  }
  return next.statedOn < old.statedOn || (next.statedOn === old.statedOn && factSequence(next) < factSequence(old));
}

function sameTopic(old: MemoryFact, next: MemoryFact, correcting: boolean): boolean {
  if ((old.correctedKind ?? old.kind) !== next.kind) return false;
  if (next.kind === "availability") {
    // A named date, a different week's occurrence and a standing restriction are distinct.
    if (old.validUntil !== next.validUntil || !overlaps(old.keys, next.keys)) return false;
    return !next.text.includes("(not confirmed") || old.text.includes("(not confirmed");
  }
  const earlierDays = weekdays(old.keys), nextDays = weekdays(next.keys);
  if (earlierDays.length && nextDays.length && !overlaps(earlierDays, nextDays)) return false;
  const a = topics(old.keys), b = topics(next.keys);
  const common = a.filter((word) => b.includes(word));
  if (next.kind === "operations") return common.length > 0 && resolved(old.text) !== resolved(next.text);
  if (next.kind === "preference") {
    if (old.validUntil !== next.validUntil) return false;
    if (correcting && [a, b].every((words) => words.length && words.every((w) => /^(morning|afternoon|evening|night|shift)s?$/.test(w)))) return true;
    return common.length >= 2 || (common.length > 0 && (correcting || (a.length === common.length && b.length === common.length)));
  }
  return common.length > 0;
}

/** Reaffirmations update provenance. A delayed contradiction stays in the raw history. */
export function reconcile(facts: MemoryFact[], next: MemoryFact, correcting: boolean, release = false) {
  const candidates = facts.filter((f) => f.status === "current" && factSequence(f) !== factSequence(next) &&
    (!f.validUntil || f.validUntil >= next.statedOn) && sameScope(f, next) &&
    (!release || (next.source.userId && f.source.userId === next.source.userId &&
      f.source.channel === next.source.channel && f.source.conversationId === next.source.conversationId)));
  const prior = candidates.filter((f) => sameTopic(f, next, correcting));
  if (prior.some((f) => arrivedLate(f, next))) return null;
  if (release && prior.length) {
    // "I can work Friday" can be consistent with "only before 2". Keep that limit until
    // the author explicitly states the whole day is now available.
    const timeLimited = prior.some((f) => /\bonly available\b|\bunavailable .*?\d{2}:\d{2}/i.test(f.text));
    if (timeLimited && !/\b(?:all day|any ?time|all hours)\b/i.test(next.text)) return null;
    next.kind = "correction";
    next.correctedKind = "availability";
    next.text = `${next.source.speaker} corrected: ${next.text}`;
  }
  const duplicate = candidates.find((f) => f.kind === next.kind && f.validUntil === next.validUntil &&
    f.source.userId === next.source.userId && norm(f.text) === norm(next.text));
  if (duplicate) {
    if (arrivedLate(duplicate, next)) return null;
    if (!duplicate.source.channel) delete duplicate.aliases;
    duplicate.statedOn = next.statedOn;
    duplicate.source = next.source;
    return { added: 0, superseded: 0 };
  }
  for (const f of prior) supersede(f, next.id);
  facts.push(next);
  return { added: 1, superseded: prior.length };
}

export function supersede(f: MemoryFact, by: string) {
  f.status = "superseded";
  f.supersededBy = by;
}

/** A vague retraction applies only to the author's preceding statement in this exact conversation. */
export function bareRetraction(text: string) {
  return /^\s*(?:(?:actually|along|sorry|please)[\s,:]+)*(?:never ?mind|nvm|scratch that|ignore (?:that|my last(?: message)?|what i said)|disregard (?:that|my last(?: message)?)|i was wrong|i changed my mind)[.! ]*$/i.test(text);
}

export function correctedBy(f: MemoryFact, m: TranscriptMessage, keys: string[], statedOn: string, previous?: number) {
  if (f.status !== "current" || !m.senderUserId || f.source.userId !== m.senderUserId ||
      f.audience !== m.audience || f.source.channel !== m.channel || f.source.conversationId !== m.conversationId ||
      (f.validUntil && f.validUntil < statedOn) || (f.source.sentAt && f.source.sentAt > m.sentAt) ||
      factSequence(f) >= m.seq) return false;
  if (previous !== undefined) return factSequence(f) === previous;
  const kind = f.correctedKind ?? f.kind;
  if (kind === "availability" || isAvailabilityCorrection(m.text)) return false;
  if (/\bi can (?:work|do|make|come in)\b/i.test(m.text)) return false;
  return overlaps(topics(f.keys), topics(keys));
}
