import type { CompanyProfile } from "../contracts";
import { addDays, dateInTimezone, WEEKDAYS, weekdayOf } from "../util/dates";
import { renderHours } from "./profileText";

/**
 * Deterministic "is this fact on file?" lookup used by get_company_profile({ topic }).
 * Turns "what's our refund policy?" into a structured found / not_provided
 * answer so a small model doesn't have to infer absence (it tends to
 * substitute related policies instead).
 */
export interface TopicMatch {
  kind: "policy" | "info" | "hours" | "location" | "field";
  title: string;
  details: string;
}

export interface TopicLookup {
  topic: string;
  status: "found" | "not_provided";
  matches: TopicMatch[];
}

const STOP = new Set([
  "policy", "policies", "rule", "rules", "info", "information", "company", "procedure", "procedures",
  "our", "your", "the", "what", "whats", "when", "how", "for", "about", "and", "have", "does", "are", "can", "you",
]);

const SYNONYMS: Record<string, string[]> = {
  refun: ["retur"],
  retur: ["refun"],
};

const TIME_OFF_ALIASES = new Set(["pto", "leave", "vacat", "holid"]);
const OPEN_CLOSE_TERMS = new Set(["open", "opening", "close", "closed", "closing"]);
const HOUR_TERMS = new Set([
  "hour", "time", "operating", "business", "store", "office", "weekday", "weekend",
  "morning", "afternoon", "evening", ...OPEN_CLOSE_TERMS, ...WEEKDAYS,
]);
const RELATIVE_DAYS = [["yesterday", -1], ["today", 0], ["tomorrow", 1]] as const;
const LOCATION_TERMS = new Set(["where", "location", "located", "address", "phone", "telephone", "number"]);

const singular = (w: string) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);
const stem = (w: string) => w.slice(0, 5);
const words = (s: string) =>
  s
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length >= 3 && !STOP.has(w))
    .map(singular);

export function lookupTopic(p: CompanyProfile, topic: string, now?: Date): TopicLookup {
  const terms = words(topic);
  const hourTerms = terms.map((term) => WEEKDAYS.find((day) => day.slice(0, 3) === term) ?? term);
  const matches = lookupHours(p, hourTerms, now) ?? lookupField(p, terms) ?? lookupNamedFacts(p, terms);
  return { topic, status: matches.length ? "found" : "not_provided", matches };
}

function lookupField(p: CompanyProfile, terms: string[]): TopicMatch[] | undefined {
  const topic = terms.join(" ");
  const field = [
    { aliases: ["name", "business name"], title: "Business name", details: p.businessName },
    { aliases: ["type", "business type"], title: "Business type", details: p.businessType },
    { aliases: ["description", "business description"], title: "Description", details: p.description },
    { aliases: ["timezone", "time zone"], title: "Timezone", details: p.timezone },
  ].find(({ aliases }) => aliases.includes(topic));

  if (!field) return undefined;
  return field.details ? [{ kind: "field", title: field.title, details: field.details }] : [];
}

/** Use only a named policy when volunteering an answer. "Phone policy" doesn't ask for our phone number. */
export function lookupPolicy(p: CompanyProfile, topic: string): TopicMatch[] {
  return lookupNamedFacts(p, words(topic)).filter((fact) => fact.kind === "policy");
}

function lookupNamedFacts(p: CompanyProfile, terms: string[]): TopicMatch[] {
  if (!terms.length) return [];
  const query = terms.map(stem);
  const hasTerm = (stored: Set<string>, term: string) => stored.has(term) ||
    SYNONYMS[term]?.some((alias) => stored.has(alias));
  const hits = (text: string) => {
    const stored = new Set(words(text).map(stem));
    return query.every((term) => hasTerm(stored, term)) ||
      (query.length === 1 && TIME_OFF_ALIASES.has(query[0]) && stored.has("time") && stored.has("off"));
  };
  const matches: TopicMatch[] = [];

  for (const pol of p.companyPolicies) {
    const label = `${pol.topic} ${pol.title}`;
    const labelTerms = new Set(words(label).map(stem));
    const policyTerms = new Set([...labelTerms, ...words(pol.details).map(stem)]);
    // A qualifier can come from the policy details when the lookup names a subject
    // in its label. A cancellation deadline can be described there as a time threshold.
    const hasCancellationDeadline = labelTerms.has("cance") &&
      /\b(?:less than|at least|within)\s+\d+\s+(?:hours?|days?|minutes?)\b/i.test(pol.details);
    const matchedDetails = query.some((term) => hasTerm(labelTerms, term)) &&
      query.every((term) => hasTerm(policyTerms, term) || (term === "late" && hasCancellationDeadline));
    if (hits(label) || matchedDetails) matches.push({ kind: "policy", title: pol.title, details: pol.details });
  }
  for (const i of p.relevantBusinessInformation) {
    if (hits(i.topic)) matches.push({ kind: "info", title: i.topic.replace(/_/g, " "), details: i.details });
  }
  if (terms.every((term) => LOCATION_TERMS.has(term)) && terms.some((term) => term !== "number")) {
    const phoneOnly = terms.includes("phone") || terms.includes("telephone");
    for (const l of p.locations) {
      if (phoneOnly && !l.phone) continue;
      matches.push({ kind: "location", title: l.name, details: `${l.address}${l.phone ? `, phone ${l.phone}` : ""}` });
    }
  }
  return matches;
}

/** Undefined means the topic is about another fact. An empty array means hours are unknown. */
function lookupHours(p: CompanyProfile, terms: string[], now?: Date): TopicMatch[] | undefined {
  const weekdays = terms.includes("weekday");
  const weekends = terms.includes("weekend");
  const days = new Set(WEEKDAYS.filter((day, index) => terms.includes(day) || (index < 5 ? weekdays : weekends)));
  const relative = RELATIVE_DAYS.filter(([term]) => terms.includes(term));
  const mentionsOpening = terms.some((term) => OPEN_CLOSE_TERMS.has(term));
  const asksHours = days.size > 0 || terms.includes("hour") ||
    (mentionsOpening && (relative.length > 0 || terms.includes("time")));
  if (!asksHours || !terms.every((term) => HOUR_TERMS.has(term) || relative.some(([word]) => term === word))) {
    return undefined;
  }
  if (relative.length) {
    if (!now) return [];
    const today = dateInTimezone(now, p.timezone);
    for (const [, offset] of relative) days.add(weekdayOf(addDays(today, offset)));
  }
  const requested = days.size ? WEEKDAYS.filter((day) => days.has(day)) : WEEKDAYS;
  if (!p.operatingHours.some((h) => requested.includes(h.day))) return [];
  return [{ kind: "hours", title: "Operating hours", details: renderHours(p.operatingHours, requested) }];
}

export { hoursFor } from "./profileText";
