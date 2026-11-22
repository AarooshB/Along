import type { CompanyProfile, OperatingHoursEntry, Weekday } from "../contracts";
import { WEEKDAYS } from "../util/dates";

export const NOT_PROVIDED = "NOT PROVIDED";

/**
 * Render a stored profile as compact text for the model, with explicit
 * "NOT PROVIDED" markers so a small model can tell "missing" from "unknown to me".
 */
export function renderProfileForModel(p: CompanyProfile): string {
  const lines: string[] = [];
  lines.push(
    `COMPANY PROFILE (stored onboarding data${p.dataClassification === "fictional_demo" ? "; fictional demo company" : ""})`,
  );
  lines.push(`Business name: ${p.businessName}`);
  lines.push(`Business type: ${p.businessType ?? NOT_PROVIDED}`);
  lines.push(`Description: ${p.description ?? NOT_PROVIDED}`);
  lines.push(`Timezone: ${p.timezone}`);
  lines.push(`Operating hours: ${renderHours(p.operatingHours)}`);
  lines.push(
    `Locations: ${
      p.locations.length
        ? p.locations.map((l) => `${l.name}: ${l.address}${l.phone ? `, phone ${l.phone}` : ""}`).join(" | ")
        : NOT_PROVIDED
    }`,
  );
  if (p.companyPolicies.length) {
    lines.push(`Policies on file (${p.companyPolicies.length}):`);
    for (const pol of p.companyPolicies) lines.push(`- ${pol.title}: ${pol.details}`);
  } else {
    lines.push(`Policies on file: none (${NOT_PROVIDED}).`);
  }
  if (p.relevantBusinessInformation.length) {
    lines.push(`Other business information:`);
    for (const i of p.relevantBusinessInformation) lines.push(`- ${humanize(i.topic)}: ${i.details}`);
  }
  lines.push(
    `END OF PROFILE. Any policy, procedure or fact not listed above has NOT been provided by the business.`,
  );
  return lines.join("\n");
}

export function renderHours(hours: OperatingHoursEntry[], days: Weekday[] = WEEKDAYS): string {
  if (hours.length === 0) return NOT_PROVIDED;
  const byDay = new Map(hours.map((h) => [h.day, h]));
  return days.map((d) => `${cap(d.slice(0, 3))} ${hoursFor(byDay.get(d))}`).join("; ");
}

export function hoursFor(h: OperatingHoursEntry | undefined): string {
  if (!h) return NOT_PROVIDED;
  if (h.open === null || h.close === null) return "closed";
  return `${h.open}-${h.close}`;
}

export function hoursOnDay(p: CompanyProfile, day: Weekday): string {
  return hoursFor(p.operatingHours.find((h) => h.day === day));
}

/** Top-level fields that are missing (useful for onboarding and the dashboard). */
export function missingProfileFields(p: CompanyProfile): string[] {
  const missing: string[] = [];
  if (!p.businessType) missing.push("businessType");
  if (!p.description) missing.push("description");
  if (p.operatingHours.length < 7) missing.push("operatingHours");
  if (!p.locations.length) missing.push("locations");
  if (!p.companyPolicies.length) missing.push("companyPolicies");
  if (!p.relevantBusinessInformation.length) missing.push("relevantBusinessInformation");
  return missing;
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const humanize = (topic: string) => cap(topic.replace(/_/g, " "));
