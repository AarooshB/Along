/** Typed assistant messages → one short line of text each. Code writes every word. */
import { shortDate, shortTime } from "../channels/classifyStaffText";
import { botMessageSchema, firstName, type BotMessage, type CoverageShift, type PublicReason } from "./protocol";

export const shiftText = (s: CoverageShift) => `${shortDate(s.date)}, ${shortTime(s.start)}–${shortTime(s.end)}`;

const REASON: Record<PublicReason, string> = {
  free: "is free then and can cover it",
  unsure: "might be free then, but would need to check",
  already_working: "is already working then",
  not_available: "isn't available then",
  over_hours: "would go over their hours for the week",
  not_qualified: "can't fill the skills that shift needs",
};

export function render(raw: BotMessage): string {
  const m = botMessageSchema.parse(raw);
  const f = (p: { name: string }) => firstName(p.name);
  switch (m.kind) {
    case "coverage_request":
      return `${f(m.requester)} can't make ${shiftText(m.shift)}${m.shift.label ? ` (${m.shift.label})` : ""}. Checking who can cover.`;
    case "availability_answer":
      return `${f(m.person)} ${REASON[m.reason]}.`;
    case "others_unavailable":
      return `${m.count} ${m.count === 1 ? "other person can't" : "others can't"} take it.`;
    case "confirm_request":
      return `${f(m.candidate)}, can you cover ${shiftText(m.shift)} for ${f(m.requester)}? Reply YES or NO.`;
    case "person_confirmed":
      return `${f(m.candidate)} can cover ${shiftText(m.shift)} for ${f(m.requester)}.`;
    case "person_declined":
      return `${f(m.candidate)} can't take it.`;
    case "approval_request":
      return `${m.manager ? `${f(m.manager)}, OK` : "Manager, OK"} for ${f(m.candidate)} to cover ${f(m.requester)}'s ${shiftText(m.shift)}? Reply APPROVE or NO.`;
    case "approved":
      return `Approved. ${f(m.candidate)} now has ${shiftText(m.shift)}, and ${f(m.requester)} is off.`;
    case "rejected":
      return `Not approved. ${f(m.requester)}, you're still on ${shiftText(m.shift)}. Talk to your manager if that's a problem.`;
    case "no_cover":
      return `Nobody here can cover ${shiftText(m.shift)} for ${f(m.requester)}. ${m.manager ? `${f(m.manager)}, this one needs you.` : "The manager will need to sort this one out."}`;
    case "withdrawn":
      return `OK, ${f(m.requester)} is keeping ${shiftText(m.shift)}. Request withdrawn.`;
    case "no_shift":
      return `I don't see ${f(m.requester)} on the schedule ${m.day}, so there's nothing to cover.`;
    case "no_schedule":
      return "There's no schedule yet, so there's no shift to cover. The manager can text me “make next week's schedule”.";
    case "choose_shift":
      return ["Which shift? Reply with the number.", ...m.shifts.map((s, i) => `${i + 1}) ${shiftText(s)}${s.label ? ` ${s.label}` : ""}`)].join("\n");
    case "choose_prompt":
      return ["Which one? Reply with the number.", ...m.options.map((o, i) => `${i + 1}) ${o}`)].join("\n");
    case "expired":
      return `That request expired: ${m.subject}.`;
    case "bot_toggled":
      return m.enabled ? `I'm back on for ${f(m.person)}.` : `OK, I'll stay quiet for ${f(m.person)} in this chat.`;
    case "already_asking":
      return `Still looking for someone to cover ${f(m.requester)}'s ${shiftText(m.shift)}.`;
    case "ask_day":
      return `I only share when ${f(m.person)} is free. Ask about a day, like “${f(m.person)}'s assistant, is ${f(m.person)} free Friday?”`;
    case "owner_reply":
      return m.text;
    case "day_status":
      switch (m.status) {
        case "working": return `${f(m.person)} works ${m.day}${m.hours ? ` ${m.hours}` : ""}.`;
        case "free": return `${f(m.person)} isn't scheduled ${m.day} and is usually available${m.hours ? ` ${m.hours}` : ""}.`;
        case "not_available": return `${f(m.person)} isn't available ${m.day}.`;
        case "maybe": return `${f(m.person)} might be free ${m.day}, but would need to check.`;
      }
  }
}
