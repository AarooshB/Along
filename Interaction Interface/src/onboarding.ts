type Hours = { day: string; start: string; end: string };
type Details = { name: string; role: string; skills: string[]; availability: Hours[]; maxHours: number };
const days = ["monday","tuesday","wednesday","thursday","friday","saturday","sunday"];
const title = /^[\p{L}\p{M} &.'’-]{1,50}$/u;
const elevated = /owner|manager|supervisor|director|administrator|admin|lead|boss|founder|ceo|principal/i;

function hours(value: string): Hours[] | undefined {
  const result: Hours[] = [];
  for (const part of value.toLowerCase().split(/\s*;\s*/)) {
    const match = /^([a-z, -]+?)\s+([01]?\d|2[0-3])(?::([0-5]\d))?\s*[-–]\s*([01]?\d|2[0-3])(?::([0-5]\d))?$/.exec(part);
    if (!match) return;
    const start = match[2].padStart(2, "0") + ":" + (match[3] ?? "00");
    const end = match[4].padStart(2, "0") + ":" + (match[5] ?? "00");
    if (start >= end) return;
    const ids: number[] = [];
    const index = (s: string) => days.findIndex(d => s === d || s === d.slice(0, 3));
    for (const token of match[1].trim().split(/[, ]+/)) {
      if (token === "weekdays") { ids.push(0,1,2,3,4); continue; }
      const span = token.split("-").map(index);
      if (span.length > 2 || span.includes(-1) || span[1] < span[0]) return;
      for (let i = span[0]; i <= (span[1] ?? span[0]); i++) ids.push(i);
    }
    for (const id of ids) {
      const day = days[id];
      if (result.some(h => h.day === day && h.start < end && h.end > start)) return;
      result.push({ day, start, end });
    }
  }
  return result.length <= 28 ? result : undefined;
}

type Form = { expires: number; step: number; details: Details; manager: boolean };
type Next = { reply: string } | { details: Details };
/** Private, short-lived drafts only. No employee record exists until submission and approval. */
export class Onboarding {
  private forms = new Map<string, Form>();
  read(id: string, text: string, name: string, manager: boolean, now = Date.now()): Next | undefined {
    const key = text.trim().toLowerCase();
    const current = this.forms.get(id);
    if (key === "/onboard" || key === "/join") {
      for (const [k,v] of this.forms) if (v.expires <= now) this.forms.delete(k);
      if (this.forms.size >= 200 && !current) return { reply: "Please try again later." };
      this.forms.set(id, { expires: now + 900000, step: 0, manager,
        details: { name, role: manager ? "Owner/Manager" : "Employee", skills: [], availability: [], maxHours: 0 } });
      return { reply: "Welcome to Crunch Tutor! What name should teammates use? Send yes for " + name +
        " or type a different name. This replaces your staff profile after confirmation. Send /cancel anytime." };
    }
    if (!current) return;
    if (key === "/cancel" || key === "/stop" || key === "/start" || now >= current.expires) {
      this.forms.delete(id);
      if (key === "/stop" || key === "/start") return;
      return { reply: "No changes saved. Send /onboard to start again." };
    }
    if (key.startsWith("/")) return { reply: "Finish onboarding or send /cancel first." };
    const { details: d } = current;
    switch (current.step) {
      case 0: {
        const choice = (key === "yes" ? d.name : text).normalize("NFKC").trim().replace(/\s+/g, " ");
        if (!title.test(choice) || !/\p{L}/u.test(choice) || elevated.test(choice)) return { reply: "Use your name without a title or emojis." };
        d.name = choice;
        current.step = manager ? 2 : 1;
        if (!manager) return { reply: "What’s your job title? For example, Tutor or Receptionist. Your access level stays employee." };
        return { reply: "You’re the owner. What subjects or skills do you offer? Separate them with commas, or send skip." };
      }
      case 1:
        if (!title.test(text) || !/\p{L}/u.test(text) || elevated.test(text)) return { reply: "Enter a non-management job title, like Tutor or Assistant." };
        d.role = text;
        current.step++;
        return { reply: "What subjects or skills do you offer? For example, Math, English, Test prep. Or send skip." };
      case 2: {
        const skills = key === "skip" ? [] : text.split(",").map(x => x.trim());
        if (skills.length > 10 || skills.some(s => !/^[\p{L}\p{M}\d &+#.'’-]{1,40}$/u.test(s))) return { reply: "Use up to 10 short skills separated by commas, or send skip." };
        d.skills = skills;
        current.step++;
        return { reply: "When can you usually work? Use 24-hour Crunch Tutor local time. Example: Mon-Fri 15:00-19:00; Sat 10:00-14:00. Send skip to stay off shift drafts." };
      }
      case 3: {
        const times = key === "skip" ? [] : hours(text);
        if (!times) return { reply: "Try Mon,Wed 15-19 or Mon-Fri 09:00-17:00. Separate different time ranges with a semicolon." };
        d.availability = times;
        if (times.length) { current.step++; return { reply: "What’s your maximum number of hours per week? Send a whole number from 1 to 168." }; }
        break;
      }
      case 4:
        if (!/^\d{1,3}$/.test(key) || +key < 1 || +key > 168) return { reply: "Please enter 1 to 168 hours." };
        d.maxHours = +key;
        break;
      default:
        if (!["yes","save"].includes(key)) return { reply: "Send save to confirm, /onboard to restart or /cancel to discard." };
        this.forms.delete(id);
        return { details: d };
    }
    current.step = 5;
    const work = d.availability.map(h => h.day.slice(0,3) + " " + h.start + "–" + h.end).join(", ");
    return { reply: [d.name + " · " + d.role, d.skills.join(", "), work ? work + " · max " + d.maxHours + " h/week" : "No shifts",
      "Managers can review staff conversations. Send save to confirm or /cancel to discard."].filter(Boolean).join("\n") };
  }
}
