/** Group addressing and high-confidence reads. No model call or write to decide whether to join a conversation. */
import type { CompanyProfile, Ticket } from "../contracts";
import type { HarnessActor } from "../harness/types";
import type { DB } from "../local/db";
import { lookupPolicy, lookupTopic } from "../context/topicLookup";
import { PROBLEM_REPORT, TASK_RESOLVED } from "../tools/ticketTools";
import { shortDate, shortTime } from "./classifyStaffText";
import { datesIn } from "../understanding/grounding";
import { referencesExistingTask, retractedTask } from "../understanding/staffIntent";

type Room = NonNullable<HarnessActor["group"]>;

/** Roles are still checked for each tool. A group reply adds a second, narrower audience boundary. */
// The schedule is rendered from a scoped query below. A model must never receive a whole draft in a group.
const GROUP_READS = ["get_company_profile", "search_memory", "list_tickets", "calculate"];
const LEAD = /^(?:(?:hey|hi|okay|ok|please|pls|also|can you|could you|would you|can u)[,\s]+)*/i;
const REMINDER = /^(?:remind (?:me|us|the (?:group|team|staff)|everyone|everybody)\b|(?:set|create|add|cancel|stop|delete|list|show|move|reschedule|rename)\b.{0,20}\breminders?\b)/i;
const CREATE = /^(?:file|log|open|add|create|make|assign|give)\b.{0,35}\b(?:task|ticket|to-?do)\b/i;
const UPDATE = /^(?:mark|update|close|reopen|finish|complete|assign|reassign|move)\b.{0,40}(?:\b(?:task|ticket)\b|#\s*\d+)/i;
/** A date inside an instruction belongs to its task, not to the person giving it. */
export function taskInstruction(text: string): boolean {
  const request = text.replace(LEAD, "");
  return CREATE.test(request) || UPDATE.test(request);
}
const QUERY = /^(?:which|what|who|when|how|why|is|are|was|were|has|have|did|does|do|can|could|should|anyone)\b/i;
const NEGATED = /\b(?:not|never|isn['’]?t|wasn['’]?t|aren['’]?t|don['’]?t|didn['’]?t|no longer)\s+(?:really\s+|actually\s+|still\s+)?(?:broken|fixed|leak\w*|jammed|done|repaired|restocked|finished|spilled|out of)\b/i;
// These everyday phrases resemble issue reports. Keep the staffing ones available to schedule intake.
const CHATTER = [
  /\b(?:broke up|i(?:['’]?m| am) broke|we(?:['’]?re| are) broke|broke (?:my|his|her|their|your|a|the) (?:heart|leg|arm|bone|record|wrist|ankle|finger|toe|nose|foot|hand))\b/i,
  /\b(?:at (?:my )?home|at (?:my|his|her|their|our) (?:house|apartment|place)|in my (?:kitchen|bathroom|garage)|my landlord)\b/i,
  /\b(?:my|his|her|their) (?:car|bike|phone|ankle|wrist|arm|leg) (?:is |was |has )?(?:broken|broke|leak\w*|not working|fixed)\b/i,
  /\b(?:we|i)(?:['’]?re|['’]?m| am| are)? (?:just )?out of (?:town|here|time|the office|the country|it|ideas)\b/i,
  /\b(?:i(?:['’]?m| am)|(?:we|they)(?:['’]?re| are)|(?:he|she)(?:['’]?s| is)) not working\b/i,
  /\b(?:i|we|he|she|they) (?:won['’]?t|don['’]?t|doesn['’]?t) work\b/i,
  /\b(?:(?:all done|finished) (?:with )?(?:lunch|dinner|my shift|work|class|school)|spill the (?:tea|beans))\b/i,
  /\b(?:if|unless|hope|wish|maybe|might|joke|said|heard)\b.{0,50}\b(?:broken|broke|fixed|done|leaking|working|finished)\b/i,
  /^(?:all done|fixed|broke|not working)[\s!.]*$/i,
];
const READ_TASKS = /^(?:list|show|what(?:['’]?s| are))\s+(?:me\s+)?(?:my|the|our|all|on my|on the)\s+(?:(?:open|group|team|current)\s+)?(?:tasks?|tickets?|list|to-?dos?)\b/i;
const SHIFT_SUBJECT = /^(?:(?:who(?:['’]?s| is)?|am i|do i|when (?:am|do) i|what(?:['’]?s| are) my|is [\p{L}'’-]+)\s+(?:on(?: shift)?|in|scheduled|work(?:s|ing)?|shifts?|schedule))\s+(?:(?:on|for)\s+)?/iu;
const ONE_DAY = /^(?:today|tomorrow|tmrw|tmr|(?:(?:next|this|coming)\s+)?(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?|\d{4}-\d{2}-\d{2})$/i;

export interface GroupShiftQuestion {
  mine?: boolean;
  at?: { time: string; startOnly: boolean };
}

export function groupShiftQuestion(text: string, tagged: boolean): GroupShiftQuestion | undefined {
  const question = text.replace(/[?.!\s]+$/, "");
  if (tagged && /^(?:(?:what(?:['’]?s| is| are)|show(?: me)?|list) my (?:shifts?|schedule)|when (?:do i work|am i (?:on|working|scheduled)))$/i.test(question)) {
    return { mine: true };
  }
  const at = /^who(?: (starts)|(?:['’]?s| is)? (?:working|on(?: shift)?)) at (noon|midnight|(?:1[0-2]|[1-9])(?::[0-5]\d)?\s?[ap]m|(?:[01]\d|2[0-3]):[0-5]\d) (?:on )?(.+)$/i.exec(question);
  if (at && ONE_DAY.test(at[3])) {
    const raw = at[2].toLowerCase();
    const clock = /^(\d+)(?::(\d\d))?\s?([ap])m$/.exec(raw);
    const time = clock ? String(Number(clock[1]) % 12 + (clock[3] === "p" ? 12 : 0)).padStart(2, "0") + ":" + (clock[2] ?? "00")
      : raw === "noon" ? "12:00" : raw === "midnight" ? "00:00" : raw;
    return { at: { time, startOnly: !!at[1] } };
  }
  const day = question.replace(SHIFT_SUBJECT, "");
  return day !== question && ONE_DAY.test(day) ? {} : undefined;
}

/** A broad or ambiguous group query should not elicit a guessed schedule from the model. */
export function asksForSchedule(text: string): boolean {
  const request = text.replace(LEAD, "");
  return /^(?:(?:when|who|what|which|is|are|am|do|does|how|can|show|see|give|list|send|check|make|build|generate|post|share|print|draft)\b.{0,65}\b(?:schedule|roster|shifts?|scheduled|working|on duty|starts|closing|opening|work)\b|(?:my |the |our )?(?:schedule|shifts?|roster)\b)/i.test(request)
    && !/\b(?:polic(?:y|ies)|hours|rules?|remember|said|say|mention|ticket|task|remind|broken|fixed)\b/i.test(request);
}

export class GroupRouting {
  private readonly wake: RegExp;
  private readonly mention: RegExp;
  constructor(name: string) {
    const word = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    this.wake = new RegExp("^(?:(?:hey|hi|ok|okay)[,\\s]+)?@?" + word + "(?=$|[\\s,:;!?.-])(?!\\s+(?:the|with|a|this|that|our)\\b)[\\s,:;!?.-]*", "i");
    this.mention = new RegExp("(?<![\\p{L}\\p{N}_@.])@" + word + "(?![\\p{L}\\p{N}_-]|\\.\\w)", "iu");
  }

  read(raw: string) {
    const tagged = this.wake.test(raw) || this.mention.test(raw);
    const text = tagged ? raw.replace(this.wake, "").replace(this.mention, "").replace(/\s+([?,.!])/g, "$1").trim() || raw : raw;
    const request = text.replace(LEAD, "");
    const declarative = !QUERY.test(text) && !/[?]/.test(text) && !NEGATED.test(text) && !CHATTER.some((re) => re.test(text)) &&
      !/^(?:>|["“]|(?:he|she|they|you) said\b)/i.test(text);
    const explicitTask = taskInstruction(text);
    const existing = referencesExistingTask(request);
    const withdrawn = retractedTask(text) && (explicitTask || PROBLEM_REPORT.test(text) || TASK_RESOLVED.test(text));
    const create = !withdrawn && !existing && (CREATE.test(request) || (declarative && PROBLEM_REPORT.test(text)));
    const update = !withdrawn && (UPDATE.test(request) || (declarative && TASK_RESOLVED.test(text)));
    const addressed = tagged || explicitTask || create || update || REMINDER.test(request) || READ_TASKS.test(request);
    // An untagged issue can file a task, never close unrelated tasks. Read-only questions stay read-only.
    const allowedTools = [
      ...GROUP_READS,
      ...(create ? ["create_ticket"] : []),
      ...(update ? ["update_ticket"] : []),
    ];
    return { tagged, text, addressed, allowedTools, withdrawn };
  }
}

/** Only a whole, recognizable company question qualifies. Avoid joining speculation, quotations or unrelated questions. */
export function profileQuestion(text: string): string | undefined {
  const question = text.replace(/[’]/g, "'").toLowerCase().trim().replace(/[?!.]+$/, "")
    .replace(/^(?:does (?:anyone|anybody|someone) know|any(?:one|body) know|do (?:you|we) know|can (?:anyone|someone|you) tell me)\s+/, "")
    .replace(/^what (?:time|hour) (?:we|the (?:shop|store|office)) (opens?|closes?)\b/, (_all, verb: string) =>
      "what time do we " + verb.replace(/s$/, ""));
  const hours = /^(?:what time (?:do we|does (?:the )?(?:store|shop|office|center)) (?:open|close)|when (?:do we|does (?:the )?(?:store|shop|office|center)) (?:open|close)|(?:are we|is (?:the )?(?:store|shop|office|center)) (?:open|closed)|(?:what(?:'s|s| are| is) |show (?:me )?)?(?:our |the )?(?:(?:business|opening|store|office|operating) )?hours)(?: (?:on |for |this )?(today|tomorrow|tonight|(?:mon|tues?|wed(?:s|nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?|weekends?|weekdays?))?$/.exec(question);
  if (hours) return ("hours " + (hours[1] ?? "").replace("tonight", "today").replace(/^(?:tues|weds|thurs?)$/, day => day.slice(0, 3))).trim();
  if (/^where (?:are we located|is (?:the|our) (?:store|shop|center|office))$/.test(question)) return "address";
  if (/^what(?:'s|s| is) (?:our|the) (?:business|company|shop|store)(?:(?:'s)? name| called)$/.test(question)) return "business name";
  if (/^what (?:services (?:do we|does the shop) (?:offer|provide)|do we (?:offer|provide))$/.test(question)) return "services";
  if (/^(?:how much do we charge|what do we charge|what are our fees)$/.test(question)) return "pricing";
  if (/^(?:what(?:'s|s| is)|can you explain) (?:the|our) (?:[a-z-]+ ){1,4}(?:policy|procedure)$/.test(question)) {
    return question.replace(/^(?:what(?:'s|s| is)|can you explain) (?:the|our) /, "");
  }
  const topic = /^what(?:'s|s| are| is) (?:our|the (?:company'?s|store'?s)) ([a-z][a-z -]{1,62})$/.exec(question)?.[1]
    ?.replace(/ (?:is|are)$/, "");
  if (topic && /^(?:address|location|phone(?: number)?|timezone|prices?|pricing|rates?|services?|(?:[\w-]+ ){0,4}(?:polic(?:y|ies)|procedure|rules?))$/.test(topic)) {
    return topic.replace(/^(?:prices?|rates?)$/, "pricing");
  }
  return /^(?:what )?our ([a-z -]{1,50} policy) is$/.exec(question)?.[1];
}

/** Only an explicit tagged request may start a private coverage exchange from a group.
 * Parse one recipient and one day. No private conversation or medical reason is read or relayed. */
export function groupCoverage(text: string, today: string) {
  const request = text.replace(LEAD, "").replace(/[?.!\s]+$/, "");
  const asked = /^ask\s+([\p{L}'’-]+(?:\s+[\p{L}'’-]+){0,2})\s+(?:if|whether)\s+(?:(?:she|he|they)\s+)?(?:can|could|will|would)\s+(?:please\s+)?(?:cover|take|pick up|work)\s+(.+)$/iu.exec(request);
  if (!asked) return;
  const when = asked[2].replace(/^(?:(?:my|the|a)\s+)?(?:shift\s+)?(?:on |for )?/i, "").replace(/\s+shift$/i, "");
  if (!ONE_DAY.test(when)) return;
  const [date] = datesIn(when, today);
  if (!date || date < today) return;
  return { name: asked[1], question: `Can you cover ${/^my\b/i.test(asked[2]) ? "my" : "the"} shift on ${shortDate(date)}?` };
}

export function asksForPrivateRelay(text: string) {
  return /^(?:ask|tell|text|message|dm|notify|send (?:a )?(?:dm|message)|let [\p{L}'’-]+ know)\b(?!\s+me\b)/iu.test(text.replace(LEAD, ""));
}

export function knownProfileAnswer(profile: CompanyProfile, topic: string, now: Date): string | undefined {
  const facts = /\b(?:polic(?:y|ies)|procedure|rules?)$/i.test(topic)
    ? lookupPolicy(profile, topic)
    : lookupTopic(profile, topic, now).matches;
  if (facts.length !== 1) return;
  const [fact] = facts;
  if (!fact.details || /NOT PROVIDED/i.test(fact.details)) return;
  if (fact.kind !== "hours") return fact.title + ": " + fact.details;
  const hours = fact.details.replace(/\b(\d{2}:\d{2})\b/g, shortTime);
  return "Regular hours (" + profile.timezone + "): " + hours;
}

/** Bind each provider room to one tenant. Only tasks created in this room can appear in its replies. */
export class GroupStore {
  constructor(private readonly db: DB) {}

  admit(companyId: string, room: Room): boolean {
    // Topics and re-joins have separate histories, but the same group stays with one company.
    const id = room.channel === "telegram"
      ? room.conversationId.replace(/:topic:\d+$/, "").replace(/:membership:\d+$/, "")
      : room.conversationId;
    const args = [room.channel, id];
    this.db.prepare("INSERT OR IGNORE INTO channel_groups (channel, conversation_id, company_id) VALUES (?, ?, ?)").run(...args, companyId);
    return !!this.db.prepare("SELECT 1 FROM channel_groups WHERE channel = ? AND conversation_id = ? AND company_id = ?")
      .get(...args, companyId);
  }

  share(company: string, room: Room, ticketId: number): void {
    this.db.prepare("INSERT OR IGNORE INTO group_tickets (company_id, channel, conversation_id, ticket_id) VALUES (?, ?, ?, ?)")
      .run(company, room.channel, room.conversationId, ticketId);
  }

  contains(actor: HarnessActor, ticket: Ticket): boolean {
    if (!actor.group || ticket.companyId !== actor.companyId) return false;
    return !!this.db.prepare("SELECT 1 FROM group_tickets WHERE company_id = ? AND channel = ? AND conversation_id = ? AND ticket_id = ?")
      .get(actor.companyId, actor.group.channel, actor.group.conversationId, ticket.id);
  }
}
