// Timezone helpers (no deps). Wall-clock <-> absolute ISO in an IANA zone.
export const TENANT_TZ = "America/Los_Angeles";

function offsetMinutes(instantMs: number, tz: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    timeZoneName: "longOffset",
  }).formatToParts(new Date(instantMs));
  const name = parts.find((p) => p.type === "timeZoneName")?.value ?? "GMT";
  const m = /GMT([+-])(\d{2}):?(\d{2})?/.exec(name);
  if (!m) return 0;
  const sign = m[1] === "-" ? -1 : 1;
  return sign * (Number(m[2]) * 60 + Number(m[3] ?? "0"));
}

function fmtOffset(min: number): string {
  const sign = min < 0 ? "-" : "+";
  const a = Math.abs(min);
  return `${sign}${String(Math.floor(a / 60)).padStart(2, "0")}:${String(a % 60).padStart(2, "0")}`;
}

/** "2026-11-23" + "09:30" -> "2026-11-23T09:30:00-08:00" in tz. */
export function zonedIso(date: string, time: string, tz: string = TENANT_TZ): string {
  const [y, mo, d] = date.split("-").map(Number);
  const [h, mi] = time.split(":").map(Number);
  const wallAsUtc = Date.UTC(y ?? 0, (mo ?? 1) - 1, d ?? 1, h ?? 0, mi ?? 0);
  let off = offsetMinutes(wallAsUtc, tz);
  off = offsetMinutes(wallAsUtc - off * 60_000, tz);
  return `${date}T${time}:00${fmtOffset(off)}`;
}

export function addDays(date: string, n: number): string {
  const [y, mo, d] = date.split("-").map(Number);
  const t = new Date(Date.UTC(y ?? 0, (mo ?? 1) - 1, (d ?? 1) + n));
  return t.toISOString().slice(0, 10);
}

const WD = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
export type WeekdayName = (typeof WD)[number];

export function weekdayOf(date: string): WeekdayName {
  const [y, mo, d] = date.split("-").map(Number);
  return WD[new Date(Date.UTC(y ?? 0, (mo ?? 1) - 1, d ?? 1)).getUTCDay()] ?? "sun";
}

export function weekdayLong(date: string): string {
  const [y, mo, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y ?? 0, (mo ?? 1) - 1, d ?? 1)).toLocaleDateString("en-US", {
    weekday: "long",
    timeZone: "UTC",
  });
}

/** Local date part of an ISO datetime string (assumes it was written in tenant offset). */
export function localDateOf(iso: string): string {
  return iso.slice(0, 10);
}
