export type ReminderLookup =
  | { kind: "list"; page: number }
  | { kind: "latest" }
  | { kind: "id"; id: number }
  | { kind: "topic"; topic: string; explicit: boolean }
  | { kind: "time"; id?: number }
  | { kind: "other" | "relay" };

const POLITE = /^(?:please[, ]+|(?:can|could|would) you\s+)*/i;
const OWN = /^(?:(?:show|list|check|see)(?: me)? |tell me |(?:what|which)(?: are|'re)? |do i have (?:any )?|(?:got )?any )?(?:my |the )?(?:all )?(?:open |active |upcoming |scheduled |pending )?reminders(?: do i have| for me| are coming up)?$/i;
const TOPIC = /^(?:what(?:['’]s| was| is) (?:(?:that|the|my) )?(?:thing|reminder) about|(?:show|find|check)(?: me)? (?:my |the )?reminder (?:about|for)|(?:when|what time) (?:will|do|did) you remind me about|when (?:is|was) (?:my |the )?reminder about|what (?:did i ask you to remind me|was i meant to remember) about) (.{1,100})$/i;
const OTHER = /^(?:(?:what(?: are| were)|which are|show(?: me)?|list|check) )?(?:[\p{L}][\p{L} .’'-]{0,70}['’]s (?:open |upcoming )?reminders?|(?:open |upcoming )?reminders? for (?!me\b|myself\b)[\p{L}][\p{L} .’'-]{0,70})$/iu;

/** Exact private reminder questions. Ambiguous short follow-ups require a recent reminder in this DM. */
export function reminderLookup(raw: string, previous?: number): ReminderLookup | undefined {
  const text = raw.trim().replace(POLITE, "").replace(/[?.!]+$/, "").trim();
  if (/^remind (?:him|her|them) about (?:it|that|this|that reminder|this reminder)(?: too)?$/i.test(text)) return { kind: "relay" };
  if (OTHER.test(text) || /^(?:what (?:open )?reminders does [\p{L}][\p{L} .’'-]{0,70} have|(?:show|list|check) (?:everyone['’]s|our team['’]s) reminders)$/iu.test(text)) return { kind: "other" };
  if (/^(?:(?:what(?:['’]s| was| is)|show(?: me)?|check) )?(?:my |the )?(?:last|latest|most recent) (?:active )?reminder$/i.test(text)) return { kind: "latest" };
  const numbered = /^(?:(?:show|open|check|read)(?: me)? |what(?:['’]s| is| was) )?(?:my |the )?reminder\s*#?\s*(\d+)$/i.exec(text);
  if (numbered) return { kind: "id", id: Number(numbered[1]) };
  const scheduledTime = /^(?:when (?:do|will|did) you remind me|(?:when|what time) (?:is|was) (?:my |the )?reminder(?:\s+#?\s*(\d+))?(?: scheduled)?(?: for)?)$/i.exec(text);
  if (scheduledTime) return { kind: "time", id: scheduledTime[1] ? Number(scheduledTime[1]) : previous };
  if (previous && /^(?:what time (?:is|was) (?:that|it) for|when (?:is|was) (?:that|it)(?: for)?)$/i.test(text)) return { kind: "time", id: previous };
  const topic = TOPIC.exec(text);
  if (topic) return { kind: "topic", topic: topic[1].replace(/^["“']|["”']$/g, ""),
    explicit: !/\bthing about\b/i.test(text.slice(0, -topic[1].length)) };
  const page = /\s+page (\d{1,3})$/i.exec(text);
  if (OWN.test(page ? text.slice(0, page.index) : text)) return { kind: "list", page: Math.max(1, Number(page?.[1] ?? 1)) };
}

export function reminderTopicWords(text: string): string[] {
  return text.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase().split(/[^\p{L}\p{N}]+/u)
    .filter(word => word.length >= 2 && !/^(?:the|an|of|for|to|my|about)$/.test(word));
}
