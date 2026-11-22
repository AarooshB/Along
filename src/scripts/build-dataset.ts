// One-off generator for data/messages.jsonl. Dates/times are computed from each
// row's reference_datetime so timezone/DST math is never done by hand.
//
// Refuses to overwrite an existing dataset (it may contain your reviews) unless --force.
import { existsSync, mkdirSync } from "node:fs";
import { saveDataset, DATASET_PATH, type DatasetRow } from "../dataset.js";
import { EMPTY_ENTITIES, type Entities, type Intent, type Weekday, type AvailabilityWindow } from "../schema.js";
import { addDays, weekdayOf, zonedIso } from "../time.js";

const REFS = {
  A: ["2026-11-23", "06:45"], // Mon, early morning
  B: ["2026-11-25", "14:30"], // Wed, day before Thanksgiving
  C: ["2026-12-04", "21:10"], // Fri night
  D: ["2026-12-12", "09:05"], // Sat morning
  E: ["2026-12-17", "07:50"], // Thu morning
  F: ["2027-01-05", "11:20"], // Tue
  G: ["2027-01-17", "19:40"], // Sun evening (tomorrow is MLK day)
  H: ["2027-02-10", "16:00"], // Wed afternoon
  I: ["2027-03-10", "08:30"], // Wed; DST starts Sun 2027-03-14
  J: ["2027-03-26", "22:15"], // Fri late night
} as const;
type RefKey = keyof typeof REFS;

const WD_ORDER: Weekday[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const ALL7: Weekday[] = [...WD_ORDER];
const WEEKDAYS5: Weekday[] = ["mon", "tue", "wed", "thu", "fri"];

interface Ctx {
  today: string;
  tmrw: string;
  plus(n: number): string;
  /** Nearest occurrence strictly after today. */
  wd(w: Weekday): string;
  /** That weekday in the following Mon-Sun week. */
  nw(w: Weekday): string;
  at(date: string, time: string): string;
  range(a: string, b: string): string[];
  /** Next Nth of month on or after today. */
  nth(n: number): string;
  /** Next month/day on or after today. */
  md(m: number, d: number): string;
  weekend(): string[];
  nextWeekend(): string[];
  thisWeek(): string[];
  nextWeek(): string[];
}

function ctx(key: RefKey): Ctx {
  const today = REFS[key][0];
  const idx = WD_ORDER.indexOf(weekdayOf(today) as Weekday); // 0 = mon
  const mondayThis = addDays(today, -idx);
  const mondayNext = addDays(mondayThis, 7);
  const c: Ctx = {
    today,
    tmrw: addDays(today, 1),
    plus: (n) => addDays(today, n),
    wd: (w) => {
      for (let i = 1; i <= 7; i++) if (weekdayOf(addDays(today, i)) === w) return addDays(today, i);
      throw new Error("unreachable");
    },
    nw: (w) => addDays(mondayNext, WD_ORDER.indexOf(w)),
    at: (d, t) => zonedIso(d, t),
    range: (a, b) => {
      const out: string[] = [];
      for (let d = a; d <= b; d = addDays(d, 1)) out.push(d);
      return out;
    },
    nth: (n) => {
      for (let i = 0; i < 62; i++) {
        const d = addDays(today, i);
        if (Number(d.slice(8, 10)) === n) return d;
      }
      throw new Error("unreachable");
    },
    md: (m, dd) => {
      for (let i = 0; i < 370; i++) {
        const d = addDays(today, i);
        if (Number(d.slice(5, 7)) === m && Number(d.slice(8, 10)) === dd) return d;
      }
      throw new Error("unreachable");
    },
    weekend: () => {
      const w = weekdayOf(today);
      if (w === "sat") return [today, addDays(today, 1)];
      if (w === "sun") return [today];
      return [c.wd("sat"), c.wd("sun")];
    },
    nextWeekend: () => [c.nw("sat"), c.nw("sun")],
    thisWeek: () => c.range(mondayThis, addDays(mondayThis, 6)),
    nextWeek: () => c.range(mondayNext, addDays(mondayNext, 6)),
  };
  return c;
}

const av = (
  days: Weekday[],
  start: string | null = null,
  end: string | null = null,
  available = true,
): AvailabilityWindow => ({ days, start, end, available });

type Spec = [
  ref: RefKey,
  text: string,
  intent: Intent,
  ents: (c: Ctx) => Partial<Entities>,
  notes?: string,
  role?: "employee" | "owner",
];
const none = (): Partial<Entities> => ({});
const O = "owner" as const;
const H = "[hard] ";

const specs: Spec[] = [
  // ---------- call_out ----------
  ["A", "hey i cant make it in today, been throwing up all night", "call_out", (c) => ({ dates: [c.today] })],
  ["A", "cant come in sick", "call_out", (c) => ({ dates: [c.today] }), "no date stated; defaults to today"],
  ["E", "my car broke down on the 5, not gonna make it in today sorry", "call_out", (c) => ({ dates: [c.today] })],
  ["E", "kid has a fever, can't come in tmrw 😩", "call_out", (c) => ({ dates: [c.tmrw] })],
  ["F", "Hi, I woke up with a migraine and won't be able to work my shift today. Sorry for the short notice.", "call_out", (c) => ({ dates: [c.today] })],
  ["D", "no puedo ir hoy, estoy enferma", "call_out", (c) => ({ dates: [c.today] }), "Spanish"],
  ["G", "cant do my open tmrw, family emergency", "call_out", (c) => ({ dates: [c.tmrw], shift_ref: "open" })],
  ["H", "im so sorry but i have covid 🤒 cant come in", "call_out", (c) => ({ dates: [c.today] })],
  ["B", "my grandma passed this morning i wont be in tomorrow", "call_out", (c) => ({ dates: [c.tmrw] })],
  ["I", "sick af cant make it", "call_out", (c) => ({ dates: [c.today] }), "slang"],
  ["A", "Not gonna make it to my shift today, my babysitter bailed", "call_out", (c) => ({ dates: [c.today] })],
  ["J", "hey cant work tmrw morning got food poisoning", "call_out", (c) => ({ dates: [c.tmrw], shift_ref: "morning" })],
  ["C", "can't come in tomorrow, Jess said she'd cover for me", "call_out", (c) => ({ dates: [c.tmrw], coworker: "Jess" })],
  ["E", "estoy malo no voy a poder ir mañana", "call_out", (c) => ({ dates: [c.tmrw] }), "Spanish"],
  ["F", "me siento mal, can't come in today lo siento", "call_out", (c) => ({ dates: [c.today] }), "Spanglish"],
  ["A", "Maria called out sick today, can someone cover?", "call_out", (c) => ({ dates: [c.today], coworker: "Maria" }), H + "owner relaying another employee's call-out; 'can someone cover' could read as question", O],
  ["G", "my flight got cancelled im stuck in denver, wont make it monday", "call_out", (c) => ({ dates: [c.wd("mon")] }), "monday is tomorrow"],
  ["D", "cant make my shift. flat tire", "call_out", (c) => ({ dates: [c.today] })],
  ["H", "need to call out tonight, my dog is at the emergency vet", "call_out", (c) => ({ dates: [c.today] })],
  ["I", "cant make it in", "call_out", (c) => ({ dates: [c.today] }), "no reason given"],
  ["B", "sick 🤢🤢 not coming", "call_out", (c) => ({ dates: [c.today] }), "emoji"],
  ["E", "I don't think I can make it tomorrow", "call_out", (c) => ({ dates: [c.tmrw] }), "hedged, but reads as a call-out"],
  ["F", "might not make it today, waiting on test results", "call_out", (c) => ({ dates: [c.today] }), "hedged possible call-out"],
  ["J", "throwing up, cant do tmrw", "call_out", (c) => ({ dates: [c.tmrw] })],
  ["A", "cant come in im in the ER", "call_out", (c) => ({ dates: [c.today] })],
  ["G", "out sick tmrw and prob tues too", "call_out", (c) => ({ dates: [c.tmrw, c.plus(2)] }), "second day is hedged"],
  ["H", "need to leave at 6 tonight, my kid's sick", "call_out", (c) => ({ dates: [c.today], start: c.at(c.today, "18:00") }), H + "leaving mid-shift, unplanned = partial call-out; start = when they leave"],
  ["E", "can someone take my close tonight? not feeling great", "call_out", (c) => ({ dates: [c.today], shift_ref: "close" })],
  ["A", "i think im coming down with something, might not make it tmrw. will let u know in the morning", "call_out", (c) => ({ dates: [c.tmrw] }), "tentative call-out"],

  // ---------- time_off ----------
  ["A", "can i get next friday off", "time_off", (c) => ({ dates: [c.wd("fri")] }), H + "'next friday' = nearest upcoming Fri per prompt convention; humans split on this"],
  ["A", "can I have the 14th off? doctors appt", "time_off", (c) => ({ dates: [c.nth(14)] })],
  ["B", "Can I request Dec 20-23 off for a family trip?", "time_off", (c) => ({ dates: c.range(c.md(12, 20), c.md(12, 23)) })],
  ["C", "need this weekend off for my cousins wedding", "time_off", (c) => ({ dates: c.weekend() }), "short notice but planned"],
  ["D", "can i take next weekend off", "time_off", (c) => ({ dates: c.nextWeekend() }), "sent on a Saturday"],
  ["E", "I'd like to request off December 31st and January 1st please", "time_off", (c) => ({ dates: [c.md(12, 31), c.md(1, 1)] }), "crosses year boundary"],
  ["F", "can i get feb 14 off 🥰", "time_off", (c) => ({ dates: [c.md(2, 14)] })],
  ["G", "need off thursday next week, dentist", "time_off", (c) => ({ dates: [c.nw("thu")] })],
  ["H", "can i have tues off", "time_off", (c) => ({ dates: [c.wd("tue")] })],
  ["A", "give sam thursday off", "time_off", (c) => ({ dates: [c.wd("thu")], coworker: "Sam" }), "owner command; Thursday is Thanksgiving", O],
  ["F", "Approve Jake's request for the 22nd", "time_off", (c) => ({ dates: [c.nth(22)], coworker: "Jake" }), "owner approving", O],
  ["I", "pido el viernes libre porfa", "time_off", (c) => ({ dates: [c.wd("fri")] }), "Spanish"],
  ["J", "can i get off early tmrw like at 3? got a thing", "time_off", (c) => ({ dates: [c.tmrw], start: c.at(c.tmrw, "15:00") }), "leaving early = partial time off; start = when they leave"],
  ["C", "i need the whole week of christmas off", "time_off", (c) => ({ dates: c.range(c.md(12, 21), c.md(12, 27)) }), H + "'week of christmas' assumed Mon-Sun containing Dec 25"],
  ["E", "can i get sat and sun off", "time_off", (c) => ({ dates: [c.wd("sat"), c.wd("sun")] })],
  ["F", "need jan 30 off for my sons bday party", "time_off", (c) => ({ dates: [c.md(1, 30)] })],
  ["D", "Could I take off from the 28th through the 2nd? Visiting family", "time_off", (c) => ({ dates: c.range(c.nth(28), c.md(1, 2)) }), "range crosses year"],
  ["G", "I need next week off", "time_off", (c) => ({ dates: c.nextWeek() }), H + "sent on Sunday; 'next week' = week starting tomorrow per convention"],
  ["H", "can i get off the 3rd", "time_off", (c) => ({ dates: [c.nth(3)] }), "next 3rd is in March"],
  ["B", "Lupe is off Saturday, mark it", "time_off", (c) => ({ dates: [c.wd("sat")], coworker: "Lupe" }), "owner command", O],
  ["I", "Hey can I get Sunday off? Need to drive my mom to the airport at 9", "time_off", (c) => ({ dates: [c.wd("sun")] }), H + "9am is the airport, not the shift; no start time"],
  ["I", "can i leave at 2 on sunday", "time_off", (c) => ({ dates: [c.wd("sun")], start: c.at(c.wd("sun"), "14:00") }), H + "DST starts that Sunday; offset must be -07:00"],
  ["J", "can i get april 2nd off", "time_off", (c) => ({ dates: [c.md(4, 2)] })],
  ["A", "thanksgiving off pls 🦃", "time_off", (c) => ({ dates: [c.md(11, 26)] }), "holiday name"],
  ["C", "puedo tomar el 24 y 25 libres?", "time_off", (c) => ({ dates: [c.nth(24), c.nth(25)] }), "Spanish"],
  ["E", "need off next fri", "time_off", (c) => ({ dates: [c.wd("fri")] }), H + "sent Thursday; 'next fri' = tomorrow per convention, many people mean Dec 25"],
  ["F", "requesting PTO 1/11-1/13", "time_off", (c) => ({ dates: c.range(c.md(1, 11), c.md(1, 13)) })],
  ["A", "hey so i have court on the 2nd, need off", "time_off", (c) => ({ dates: [c.nth(2)] })],
  ["B", "wont make it in on black friday, sorry 😬", "time_off", (c) => ({ dates: [c.wd("fri")] }), H + "2 days out with no reason: time_off per rule, could be read as call_out"],
  ["I", "cant make it sunday", "time_off", (c) => ({ dates: [c.wd("sun")] }), H + "4 days out, no reason: time_off per rule"],
  ["H", "Cancel Kim's time off for the 20th", "time_off", (c) => ({ dates: [c.nth(20)], coworker: "Kim" }), "owner revoking time off; still time_off", O],

  // ---------- late ----------
  ["A", "running 10 late", "late", (c) => ({ dates: [c.today], minutes_late: 10 })],
  ["A", "gonna be like 15 min late sorry traffic", "late", (c) => ({ dates: [c.today], minutes_late: 15 })],
  ["E", "omw be there in 20", "late", (c) => ({ dates: [c.today], start: c.at(c.today, "08:10") }), H + "'in 20' is arrival time (ref+20m), not minutes late"],
  ["B", "stuck in traffic, eta 3:15", "late", (c) => ({ dates: [c.today], start: c.at(c.today, "15:15") })],
  ["C", "running late!!", "late", (c) => ({ dates: [c.today] })],
  ["F", "llego tarde como 10 min", "late", (c) => ({ dates: [c.today], minutes_late: 10 }), "Spanish"],
  ["G", "gonna be a lil late tmrw, have to drop my kid at school, there by 9:30", "late", (c) => ({ dates: [c.tmrw], start: c.at(c.tmrw, "09:30") })],
  ["H", "bus is late, 30 min behind", "late", (c) => ({ dates: [c.today], minutes_late: 30 })],
  ["I", "half hour late sorry", "late", (c) => ({ dates: [c.today], minutes_late: 30 })],
  ["D", "running behind be there asap", "late", (c) => ({ dates: [c.today] })],
  ["J", "sorry running 5 late", "late", (c) => ({ dates: [c.today], minutes_late: 5 })],
  ["A", "Hey! Running about an hour late, car won't start. Will update", "late", (c) => ({ dates: [c.today], minutes_late: 60 })],
  ["E", "gonna be 10-15 late", "late", (c) => ({ dates: [c.today], minutes_late: 15 }), H + "range; label uses upper bound"],
  ["F", "late 💀 5 min", "late", (c) => ({ dates: [c.today], minutes_late: 5 })],
  ["G", "running late to my 8am tmrw, prob 8:20", "late", (c) => ({ dates: [c.tmrw], start: c.at(c.tmrw, "08:20") }), "arrival time given; minutes_late not computed"],
  ["C", "Tell Marco he's late again, shift started at 9", "late", (c) => ({ dates: [c.today], coworker: "Marco" }), H + "owner complaint about someone else's lateness", O],
  ["H", "ya voy, 10 minutos tarde", "late", (c) => ({ dates: [c.today], minutes_late: 10 }), "Spanish"],
  ["B", "theres an accident on the freeway gonna be late", "late", (c) => ({ dates: [c.today] })],
  ["D", "sry overslept!! there in 15", "late", (c) => ({ dates: [c.today], start: c.at(c.today, "09:20") }), "'in 15' = arrival time"],
  ["I", "runnin late srry", "late", (c) => ({ dates: [c.today] }), "typos"],
  ["A", "be there by 7:15 sorry", "late", (c) => ({ dates: [c.today], start: c.at(c.today, "07:15") })],
  ["J", "Running 20 late tomorrow, my train schedule changed", "late", (c) => ({ dates: [c.tmrw], minutes_late: 20 })],
  ["B", "can i come in late on monday, like 11? i have a dentist appt", "late", (c) => ({ dates: [c.wd("mon")], start: c.at(c.wd("mon"), "11:00") }), H + "planned late arrival; labeled late per convention, could be time_off"],

  // ---------- availability ----------
  ["A", "i can only work mornings now bc of school", "availability", () => ({ availability: [av(ALL7, null, "12:00")] })],
  ["B", "I can't work tuesdays anymore", "availability", () => ({ availability: [av(["tue"], null, null, false)] })],
  ["C", "free weekends after January", "availability", () => ({ availability: [av(["sat", "sun"])] }), "'after January' start date not representable in schema"],
  ["D", "I can do mon wed fri 9-5", "availability", () => ({ availability: [av(["mon", "wed", "fri"], "09:00", "17:00")] })],
  ["E", "yeah i can come in today", "availability", (c) => ({ dates: [c.today] }), "reply to a cover request"],
  ["F", "i can pick up shifts this weekend if anyone needs", "availability", (c) => ({ dates: c.weekend() })],
  ["G", "I can cover Jess's shift tuesday", "availability", (c) => ({ dates: [c.wd("tue")], coworker: "Jess" })],
  ["H", "i can if i leave by 7", "availability", (c) => ({ dates: [c.today], end: c.at(c.today, "19:00") }), H + "conditional yes, no context; date assumed today"],
  ["I", "after spring break im available any day after 3pm", "availability", () => ({ availability: [av(ALL7, "15:00", null)] }), H + "start date ('after spring break') unresolvable"],
  ["J", "can't do closes on weekdays anymore, my new class is at night", "availability", () => ({ shift_ref: "close", availability: [av(WEEKDAYS5, "17:00", null, false)] }), "'closes' mapped to evening window"],
  ["A", "I can work any day except sunday", "availability", () => ({ availability: [av(["sun"], null, null, false)] }), "equivalently mon-sat available"],
  ["B", "puedo trabajar los sabados", "availability", () => ({ availability: [av(["sat"])] }), "Spanish"],
  ["C", "sure i can come in at 10 tmrw", "availability", (c) => ({ dates: [c.tmrw], start: c.at(c.tmrw, "10:00") })],
  ["D", "I'm free all day today if you need someone", "availability", (c) => ({ dates: [c.today] })],
  ["E", "new availability: tues/thurs 4-10pm, sat all day", "availability", () => ({ availability: [av(["tue", "thu"], "16:00", "22:00"), av(["sat"])] })],
  ["F", "i can work doubles on saturdays", "availability", () => ({ shift_ref: "double", availability: [av(["sat"])] })],
  ["G", "Sam can only work evenings from now on", "availability", () => ({ coworker: "Sam", availability: [av(ALL7, "17:00", null)] }), "owner updating employee availability", O],
  ["H", "yes i can do it", "availability", () => ({}), H + "reply with no context; assumed yes to a cover request"],
  ["I", "no puedo los lunes por la escuela", "availability", () => ({ availability: [av(["mon"], null, null, false)] }), "Spanish"],
  ["J", "Count me in for Sunday 👍", "availability", (c) => ({ dates: [c.wd("sun")] })],
  ["A", "I'm available weekdays 8-2 starting next month", "availability", () => ({ availability: [av(WEEKDAYS5, "08:00", "14:00")] }), "start date not captured per convention"],
  ["B", "i can swap with tony on friday if thats ok", "availability", (c) => ({ dates: [c.wd("fri")], coworker: "Tony" }), "swap offer"],
  ["C", "nah i cant", "availability", () => ({}), H + "decline with no context; could be unknown"],
  ["E", "is it ok if i swap with priya on sat? would she need to text you", "availability", (c) => ({ dates: [c.wd("sat")], coworker: "Priya" }), H + "swap request phrased as a question"],

  // ---------- question ----------
  ["A", "what time do i work tmrw", "question", (c) => ({ dates: [c.tmrw] })],
  ["B", "are we open on thanksgiving?", "question", (c) => ({ dates: [c.md(11, 26)] })],
  ["C", "whos closing saturday", "question", (c) => ({ dates: [c.wd("sat")], shift_ref: "close" })],
  ["D", "when do i get paid", "question", none],
  ["E", "did my time off for the 31st get approved?", "question", (c) => ({ dates: [c.nth(31)] }), "mentions time off but is a status question"],
  ["F", "can u send me the schedule for next week", "question", (c) => ({ dates: c.nextWeek() })],
  ["G", "a que hora entro mañana?", "question", (c) => ({ dates: [c.tmrw] }), "Spanish"],
  ["H", "how many hours do i have this week", "question", (c) => ({ dates: c.thisWeek() })],
  ["I", "is the time change this weekend gonna mess up the schedule?", "question", (c) => ({ dates: c.weekend() })],
  ["J", "where do i find my pay stubs", "question", none],
  ["A", "who's working thursday?", "question", (c) => ({ dates: [c.wd("thu")] }), "owner", O],
  ["D", "How many people are on the schedule tomorrow", "question", (c) => ({ dates: [c.tmrw] }), "owner", O],
  ["B", "do i work friday?", "question", (c) => ({ dates: [c.wd("fri")] })],
  ["C", "whats the dress code for the holiday party", "question", none],
  ["F", "who do i talk to about my w2", "question", none],
  ["G", "is tmrw a holiday? (MLK day)", "question", (c) => ({ dates: [c.tmrw] })],
  ["H", "what's the wifi password lol", "question", none],
  ["I", "does anyone have availability to cover sunday?", "question", (c) => ({ dates: [c.wd("sun")] }), "owner broadcast", O],
  ["J", "hey whats my schedule look like next week", "question", (c) => ({ dates: c.nextWeek() })],
  ["J", "my shift tmrw is at 8 right?", "question", (c) => ({ dates: [c.tmrw], start: c.at(c.tmrw, "08:00") })],

  // ---------- unknown ----------
  ["A", "ok", "unknown", none],
  ["B", "thanks!!", "unknown", none],
  ["C", "lol", "unknown", none],
  ["D", "👍", "unknown", none, "emoji only"],
  ["E", "maybe", "unknown", none, H + "ambiguous reply without context"],
  ["F", "who is this", "unknown", none],
  ["G", "did you see the game last night 🏈", "unknown", none, "off-topic"],
  ["H", "Congrats! You've won a $500 gift card, click here: bit.ly/xx", "unknown", none, "spam"],
  ["I", "?", "unknown", none],
  ["J", "wrong number sorry", "unknown", none],
  ["A", "hola", "unknown", none, "Spanish greeting"],
  ["B", "stop", "unknown", none, H + "could be SMS opt-out; not a scheduling intent"],
  ["C", "can you pick up milk on your way home", "unknown", none, "meant for someone else"],
  ["D", "Great job everyone this week 🎉", "unknown", none, "owner broadcast", O],
  ["E", "idk yet ill let u know", "unknown", none, "non-committal reply"],
  ["F", "sounds good", "unknown", none],
  ["J", "Put Devon on Saturday opening", "unknown", (c) => ({ dates: [c.wd("sat")], coworker: "Devon", shift_ref: "open" }), H + "owner shift assignment fits no intent; consider adding one", O],

  // ---------- multi-intent ----------
  ["A", "running late, also can I get next friday off", "late", (c) => ({ dates: [c.today, c.wd("fri")], secondary_intents: ["time_off"] }), H + "multi-intent"],
  ["E", "gonna be 20 late and whats my schedule next week", "late", (c) => ({ dates: [c.today, ...c.nextWeek()], minutes_late: 20, secondary_intents: ["question"] }), "multi-intent"],
  ["F", "sick today, and i need off the 15th for a dr appt", "call_out", (c) => ({ dates: [c.today, c.nth(15)], secondary_intents: ["time_off"] }), "multi-intent"],
  ["C", "cant come tmrw but i can work sunday instead", "call_out", (c) => ({ dates: [c.tmrw, c.wd("sun")], secondary_intents: ["availability"] }), "multi-intent"],
  ["B", "can i get dec 24 off? and do we get paid for thanksgiving", "time_off", (c) => ({ dates: [c.md(12, 24), c.md(11, 26)], secondary_intents: ["question"] }), "multi-intent"],
  ["H", "llego tarde 15 min, y puedo tener el viernes libre?", "late", (c) => ({ dates: [c.today, c.wd("fri")], minutes_late: 15, secondary_intents: ["time_off"] }), "multi-intent, Spanish"],
  ["G", "Give Ana Monday off and ask Luis if he can cover", "time_off", (c) => ({ dates: [c.wd("mon")], coworker: "Ana" }), H + "two people named; schema holds one coworker, label uses Ana", O],
  ["D", "i can only do mornings starting in jan, also when is the holiday party", "availability", () => ({ availability: [av(ALL7, null, "12:00")], secondary_intents: ["question"] }), "multi-intent"],
];

function build(): DatasetRow[] {
  return specs.map(([ref, text, intent, ents, notes = "", role = "employee"], i) => {
    const c = ctx(ref);
    const e = { ...EMPTY_ENTITIES, ...ents(c) };
    e.dates = [...new Set(e.dates)].sort();
    return {
      id: `m${String(i + 1).padStart(3, "0")}`,
      text,
      sender_role: role,
      reference_datetime: zonedIso(REFS[ref][0], REFS[ref][1]),
      expected_intent: intent,
      expected_entities: e,
      notes,
      label_status: "unreviewed",
    };
  });
}

const force = process.argv.includes("--force");
if (existsSync(DATASET_PATH) && !force) {
  console.error(`${DATASET_PATH} exists (may contain reviews). Pass --force to overwrite.`);
  process.exit(1);
}
mkdirSync("data", { recursive: true });
const rows = build();
saveDataset(rows);
const hard = rows.filter((r) => r.notes.startsWith("[hard]")).length;
const byIntent: Record<string, number> = {};
for (const r of rows) byIntent[r.expected_intent] = (byIntent[r.expected_intent] ?? 0) + 1;
console.log(`wrote ${rows.length} rows (${hard} hard, ${((hard / rows.length) * 100).toFixed(0)}%)`, byIntent);
