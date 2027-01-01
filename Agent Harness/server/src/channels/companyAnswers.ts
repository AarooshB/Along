/** Company facts for staff DMs, grounded in the saved profile and roster. */
import type { CompanyProfile, Employee } from "../contracts";
import { lookupPolicy } from "../context/topicLookup";
import { businessHoursStatus, resolveRelativeDate } from "../utility/dateTime";
import { dateInTimezone, weekdayOf } from "../util/dates";
import { shortTime } from "./classifyStaffText";
import { readText } from "./factContext";
import { knownProfileAnswer, profileQuestion } from "./groups";

type Service = "individual" | "group" | "test prep";
type HoursQuestion = { kind: "hours"; event: "open" | "close" | "regular" | "now"; day?: string; topic: string };
type CompanyQuestion =
  | HoursQuestion
  | { kind: "pricing"; service?: Service }
  | { kind: "profile"; topic: string }
  | { kind: "skill"; skill: string }
  | { kind: "teamSkills" }
  | { kind: "ownSkills" };

const DAY = /^(?:(?:on|for|this) )?(today|tomorrow|tonight|weekends?|weekdays?|mon(?:day)?|tues?(?:day)?|wed(?:s|nesday)?|thu(?:rs?)?(?:day)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)(?: (?:morning|afternoon|evening))?$/;
const PRICE_TOPIC = /^(?:(?:session|lesson|class|tutoring) )?(?:pricing|prices?|rates?|fees?|tuition)$/;
const serviceLabels: [Service, RegExp][] = [
  ["individual", /^(?:individual|private|one[- ](?:on|to)[- ]one|1[: -]1)(?: (?:sessions?|lessons?|classes?|tutoring))?(?=\s*:|\s+(?:is|costs?|rates?|pricing|fees?)\b|$)/],
  ["group", /^(?:small )?group(?: (?:sessions?|lessons?|classes?|tutoring))?(?=\s*:|\s+(?:is|costs?|rates?|pricing|fees?)\b|$)/],
  ["test prep", /^(?:test prep(?:aration)?(?: *\(sat\/act\))?|(?:sat(?: and act|\/act)?|act)(?: (?:tutoring|prep(?:aration)?))?)(?=\s*:|\s+(?:is|costs?|rates?|pricing|fees?)\b|$)/],
];

function serviceFromText(value: string): Service | undefined {
  const raw = value.replace(/^(?:an? |the |our )/, "")
    .replace(/ (?:rates?|prices?|pricing|costs?|fees?)(?: per (?:student|person|hour|session))?$/, "");
  return serviceLabels.find(([, re]) => re.exec(raw)?.[0] === raw)?.[0];
}

function hoursQuestion(request: string): HoursQuestion | undefined {
  const text = request.replace(/^check /, "");
  if (/^(?:are we|is (?:the )?(?:center|store|shop|office)) (?:open|closed)(?: (?:right )?now)?$/.test(text)) {
    return { kind: "hours", event: "now", topic: "hours" };
  }
  const topic = profileQuestion(text);
  if (topic?.startsWith("hours")) {
    const day = topic.slice("hours".length).trim() || undefined;
    const event = /^(?:what time|when)\b.*\bclose\b/.test(text) ? "close"
      : /^(?:what time|when)\b.*\bopen\b/.test(text) ? "open" : "regular";
    return { kind: "hours", event, day, topic };
  }
  if (/^(?:which|what) days? (?:are we|is (?:the )?(?:store|shop|office|center)) open$/.test(text)) {
    return { kind: "hours", event: "regular", topic: "hours" };
  }
  const exact = /^(?:check )?(?:what time|when) (?:do we|does (?:the )?(?:store|shop|office|center)) (open|close)(?: (.+))?$/.exec(text);
  if (exact && (!exact[2] || DAY.test(exact[2]))) {
    let day = exact[2] ? DAY.exec(exact[2])?.[1] : undefined;
    if (day === "tonight") day = "today";
    return { kind: "hours", event: exact[1] === "open" ? "open" : "close", day, topic: day ? "hours " + day : "hours" };
  }
}

const SKILL_LABEL = /^[\p{L}][\p{L}\p{N} .&/+’-]{0,38}$/u;
const DATE_OR_SHIFT = /\b(?:today|tomorrow|tonight|tmr|morning|afternoon|evening|weekends?|weekdays?|now|free|available|shifts?|mon(?:day)?|tues?(?:day)?|wed(?:nesday)?|thu(?:rs?)?(?:day)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?|this week|next week|and|or|for|on)\b/;
const reportedSkill = (value: string) => SKILL_LABEL.test(value) && !DATE_OR_SHIFT.test(value) ? value : undefined;

function readCompany(text: string, previous?: CompanyQuestion): CompanyQuestion | undefined {
  if (!text) return;
  const unwrapped = text.replace(/^(?:(?:do you know|can you tell me|do we know|does anyone know|anyone know) )/, "");
  const hours = hoursQuestion(unwrapped);
  if (hours) return hours;

  const price = /^(?:how much (?:is|are|does|do (?:we|you) charge for)|what (?:do we|we|do you) charge for|what(?:'s| is) (?:the |our )?(?:rate|price|cost) (?:for|of)) (.+?)(?: cost)?$/.exec(unwrapped)
    ?? /^what(?:'s| is) (.+ (?:rates?|pricing|prices?|costs?|fees?)(?: per (?:student|person|hour|session))?)$/.exec(unwrapped);
  const service = price && serviceFromText(price[1]);
  if (service) return { kind: "pricing", service };
  if (/^(?:what if (?:someone|a (?:parent|student|customer|tutor)) cancels(?: (?:an? |their |the )?(?:session|lesson|class))?|how much notice (?:do (?:we|i|parents|students|customers) need )?to cancel (?:an? |the )?(?:session|lesson|class))$/.test(unwrapped)) {
    return { kind: "profile", topic: "cancellation policy" };
  }
  if (/^what do (?:you|we) teach$/.test(unwrapped)) return { kind: "profile", topic: "services" };

  const skill = /^(?:who(?:'s| is)?(?: on (?:the|our) team)? (?:can (?:teach|tutor|cover)|teaches|tutors) |(?:show|list) (?:me )?(?:(?:your |our |the )?list of |our |the )?|do we have (?:any )?)(.+)$/.exec(unwrapped);
  if (skill) {
    const candidate = skill[1].replace(/ (?:tutors?|teachers?)$/, "");
    const hasSubject = /^who\b/.test(unwrapped) || candidate !== skill[1];
    if (hasSubject && reportedSkill(candidate)) return { kind: "skill", skill: candidate };
  }
  if (/^(?:(?:summari[sz]e|show|list) (?:our|the) (?:team|staff)(?:'s)? skills|what skills (?:does (?:our|the) team have|are on (?:our|the) team))$/.test(unwrapped)) {
    return { kind: "teamSkills" };
  }
  if (/^(?:(?:show(?: me)?|list) my skills|what skills (?:do i have|are listed for me)|what are my (?:listed )?skills)$/.test(unwrapped)) {
    return { kind: "ownSkills" };
  }

  const topic = profileQuestion(unwrapped);
  if (topic === "pricing") return { kind: "pricing" };
  if (topic) return { kind: "profile", topic };

  const follow = /^(?:and(?: (?:what|how) about)?|(?:what|how) about|actually)[:,]? (.+)$/.exec(text);
  if (!follow || !previous) return;
  if (previous.kind === "hours") {
    const day = DAY.exec(follow[1])?.[1];
    if (day) return { ...previous, event: previous.event === "now" ? "regular" : previous.event, day, topic: "hours " + day };
  } else if (previous.kind === "pricing") {
    const service = serviceFromText(follow[1]);
    if (service) return { kind: "pricing", service };
  } else if (previous.kind === "skill" && reportedSkill(follow[1]) && !/^actually\b/.test(text)) {
    return { kind: "skill", skill: follow[1] };
  }
}

export function companyQuestion(text: string, earlier: string[] = []): CompanyQuestion | undefined {
  let previous: CompanyQuestion | undefined;
  for (const item of earlier) previous = readCompany(readText(item), previous);
  return readCompany(readText(text), previous);
}

const skillName = (label: string) => label.trim().toLowerCase().replace(/\s+/g, " ");
const sameSkill = (label: string): string => {
  const raw = skillName(label);
  if (/^(?:math|maths|mathematics)$/.test(raw)) return "math";
  return serviceFromText(raw) === "test prep" ? "test prep" : raw;
};

export function answerRosterQuestion(query: Extract<CompanyQuestion, { kind: "skill" | "teamSkills" | "ownSkills" }>,
  roster: Employee[], employeeId?: string): string {
  if (query.kind === "ownSkills") {
    const me = roster.find(e => e.id === employeeId);
    if (!me) return "I couldn’t find your linked roster entry.";
    const skills = me.skills ?? [];
    return skills.length ? "Your listed skills · " + skills.join(", ") : "Your roster entry has no recorded skills.";
  }
  if (query.kind === "teamSkills") {
    const rows = roster.filter(e => e.skills?.length);
    if (!rows.length) return "No team skills are recorded on the roster.";
    const shown = rows.slice(0, 20);
    return ["Team skills on the roster", ...shown.map(e => '• ' + e.name + ' · ' + e.skills!.join(", ")),
      ...(rows.length > shown.length ? [String(rows.length - shown.length) + " more people have skills listed."] : []),
    ].join("\n");
  }
  const wanted = sameSkill(query.skill);
  const people = roster.filter(e => e.skills?.some(s => sameSkill(s) === wanted));
  if (!people.length) return "I couldn’t find anyone with “" + query.skill + "” listed on the roster.";
  const names = people.slice(0, 20).map(e => e.name);
  return "Listed for " + wanted + " · " + names.join(", ")
    + (people.length > names.length ? " · " + String(people.length - names.length) + " more" : "");
}

function answerRates(profile: CompanyProfile, service?: Service): string {
  const facts = [
    ...profile.companyPolicies.filter(p => PRICE_TOPIC.test(skillName(p.topic).replace(/_/g, " "))
      || PRICE_TOPIC.test(skillName(p.title))).map(p => p.details),
    ...profile.relevantBusinessInformation.filter(i => PRICE_TOPIC.test(skillName(i.topic).replace(/_/g, " "))).map(i => i.details),
  ].filter(s => s.trim() && !/^\s*not provided\b/i.test(s));
  const distinct = [...new Set(facts)];
  if (!distinct.length) return "There are no rates in the saved company profile.";
  if (!service || distinct.length > 1) return "Rates on file\n" + distinct.join("\n");
  // Quote a single self-contained rate. Extra conditions, unclassified lines or conflicting entries need the full policy.
  const parts = distinct[0].trim().split(/(?<=\.)\s+|;\s+|\n+/);
  const classified = parts.map(part => ({
    part,
    service: serviceLabels.find(([, re]) => re.test(part.toLowerCase().trim()))?.[0],
  }));
  if (classified.every(entry => entry.service)) {
    const matches = classified.filter(entry => entry.service === service);
    if (matches.length === 1) return matches[0].part.replace(/[.;]?$/, ".");
  }
  return "Rates on file\n" + distinct[0];
}

function answerHours(profile: CompanyProfile, question: HoursQuestion, now: Date): string {
  if (question.event === "now") {
    const status = businessHoursStatus(profile, now);
    if (!status.open && !status.hoursProvided) return "Today’s hours are missing from the company profile.";
    if (status.open) return "Regular hours show we’re open now and close at " + shortTime(status.closesAt!) + ".";
    return "We’re outside our regular hours right now."
      + (status.nextOpen ? " The next regular opening is " + weekdayOf(status.nextOpen.date) + " at " + shortTime(status.nextOpen.time) + "." : "");
  }
  const today = dateInTimezone(now, profile.timezone);
  const day = question.day?.replace(/^tonight$/, "today").replace(/^(?:weds|tues|thurs?)$/, s => s.slice(0, 3));
  if (day && !/^week(?:day|end)s?$/.test(day)) {
    const date = resolveRelativeDate(day, today)?.date;
    const weekday = date ? weekdayOf(date) : undefined;
    const hours = profile.operatingHours.find(h => h.day === weekday);
    const label = weekday ? weekday[0].toUpperCase() + weekday.slice(1) : day;
    if (!hours) return "There are no regular hours on file for " + label + ".";
    if (!hours.open || !hours.close) return "Regular hours show we’re closed on " + label + ".";
    if (question.event === "open" || question.event === "close") {
      const nextDay = question.event === "close" && hours.close <= hours.open;
      const time = question.event === "open" ? hours.open : hours.close;
      return label + "’s regular " + (question.event === "open" ? "opening" : "closing")
        + " time is " + shortTime(time) + (nextDay ? " the following day" : "") + " (" + profile.timezone + ").";
    }
  }
  return knownProfileAnswer(profile, question.topic, now) ?? "There are no regular business hours on file for that period.";
}

export function answerCompanyQuestion(
  query: Exclude<CompanyQuestion, { kind: "skill" | "teamSkills" | "ownSkills" }>, profile: CompanyProfile | null, now: Date,
): string | undefined {
  if (!profile) return;
  if (query.kind === "hours") return answerHours(profile, query, now);
  if (query.kind === "pricing") return answerRates(profile, query.service);
  if (/\b(?:policy|policies|procedure|rules?)$/.test(query.topic)) {
    const facts = lookupPolicy(profile, query.topic);
    if (!facts.length) return;
    return facts.map(fact => fact.title + "\n" + fact.details).join("\n\n");
  }
  return knownProfileAnswer(profile, query.topic, now);
}
