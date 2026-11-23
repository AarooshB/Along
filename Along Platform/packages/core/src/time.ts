import { TZDate, tzOffset } from '@date-fns/tz';
import { format } from 'date-fns';

const toMinutes = (hhmm: string): number => {
  const [h, m] = hhmm.split(':').map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
};

/**
 * If `now` falls inside the tenant's quiet hours, returns the UTC instant they end;
 * otherwise null. Windows may wrap midnight (e.g. 21:00–08:00). Equal start/end = none.
 */
export function quietHoursEnd(
  now: Date,
  timezone: string,
  start: string,
  end: string,
): Date | null {
  const s = toMinutes(start);
  const e = toMinutes(end);
  if (s === e) return null;
  const local = new TZDate(now.getTime(), timezone);
  const m = local.getHours() * 60 + local.getMinutes();
  const inside = s < e ? m >= s && m < e : m >= s || m < e;
  if (!inside) return null;
  // Wrapping window and we're before midnight: quiet hours end tomorrow.
  const dayOffset = s > e && m >= s ? 1 : 0;
  const endLocal = new TZDate(
    local.getFullYear(),
    local.getMonth(),
    local.getDate() + dayOffset,
    Math.floor(e / 60),
    e % 60,
    0,
    timezone,
  );
  return new Date(endLocal.getTime());
}

/**
 * If `now` falls inside quiet hours, the UTC instant the current quiet period started
 * (yesterday evening when it's after midnight); otherwise null.
 */
export function quietHoursStart(
  now: Date,
  timezone: string,
  start: string,
  end: string,
): Date | null {
  if (!quietHoursEnd(now, timezone, start, end)) return null;
  const s = toMinutes(start);
  const local = new TZDate(now.getTime(), timezone);
  const m = local.getHours() * 60 + local.getMinutes();
  const dayOffset = m >= s ? 0 : -1;
  const startLocal = new TZDate(
    local.getFullYear(),
    local.getMonth(),
    local.getDate() + dayOffset,
    Math.floor(s / 60),
    s % 60,
    0,
    timezone,
  );
  return new Date(startLocal.getTime());
}

/** YYYY-MM-DD in the tenant's timezone. */
export function localDate(at: Date, timezone: string): string {
  return format(new TZDate(at.getTime(), timezone), 'yyyy-MM-dd');
}

/** UTC [start, end) of a tenant-local calendar date. */
export function localDayRange(date: string, timezone: string): { from: Date; to: Date } {
  const [y, mo, d] = date.split('-').map(Number);
  const from = new TZDate(y ?? 1970, (mo ?? 1) - 1, d ?? 1, 0, 0, 0, timezone);
  const to = new TZDate(y ?? 1970, (mo ?? 1) - 1, (d ?? 1) + 1, 0, 0, 0, timezone);
  return { from: new Date(from.getTime()), to: new Date(to.getTime()) };
}

/** Minutes east of UTC for the timezone at that instant (for chrono-node). */
export function offsetMinutes(at: Date, timezone: string): number {
  return tzOffset(timezone, at);
}

const time = (d: TZDate) => (d.getMinutes() === 0 ? format(d, 'h a') : format(d, 'h:mm a'));

/** "Fri Nov 27" */
export function formatDay(at: Date, timezone: string): string {
  return format(new TZDate(at.getTime(), timezone), 'EEE MMM d');
}

/** "Fri Nov 27, 3 PM–7 PM" */
export function formatShift(shift: { startsAt: Date; endsAt: Date }, timezone: string): string {
  const s = new TZDate(shift.startsAt.getTime(), timezone);
  const e = new TZDate(shift.endsAt.getTime(), timezone);
  return `${format(s, 'EEE MMM d')}, ${time(s)}–${time(e)}`;
}

/** "3 PM" / "3:30 PM" */
export function formatTime(at: Date, timezone: string): string {
  return time(new TZDate(at.getTime(), timezone));
}

/** "Tue Nov 24" from YYYY-MM-DD */
export function formatLocalDate(date: string, timezone: string): string {
  return formatDay(localDayRange(date, timezone).from, timezone);
}

// ---- Business hours ----

export interface BusinessHours {
  timezone: string;
  /** Local "HH:MM". */
  opensAt: string;
  closesAt: string;
  /** ISO weekdays, 1 = Monday … 7 = Sunday. */
  businessDays: number[];
}

const MINUTE = 60_000;

const isoWeekday = (d: TZDate): number => d.getDay() || 7;

/** The UTC instant of a tenant-local wall-clock time on a tenant-local date (YYYY-MM-DD). */
export function localTimeOn(date: string, hhmm: string, timezone: string): Date {
  const [y, mo, d] = date.split('-').map(Number);
  const mins = toMinutes(hhmm);
  const t = new TZDate(
    y ?? 1970,
    (mo ?? 1) - 1,
    d ?? 1,
    Math.floor(mins / 60),
    mins % 60,
    0,
    timezone,
  );
  return new Date(t.getTime());
}

/** Local YYYY-MM-DD `days` after the given local date. */
export function addLocalDays(date: string, days: number, timezone: string): string {
  const [y, mo, d] = date.split('-').map(Number);
  return format(
    new TZDate(y ?? 1970, (mo ?? 1) - 1, (d ?? 1) + days, 12, 0, 0, timezone),
    'yyyy-MM-dd',
  );
}

export function isBusinessDay(date: string, bh: BusinessHours): boolean {
  const noon = new TZDate(localTimeOn(date, '12:00', bh.timezone).getTime(), bh.timezone);
  return bh.businessDays.includes(isoWeekday(noon));
}

/** Length of one business day in minutes. */
export function businessDayMinutes(bh: BusinessHours): number {
  return Math.max(0, toMinutes(bh.closesAt) - toMinutes(bh.opensAt));
}

/** The first opening instant strictly after `after`. Null if the tenant has no business days. */
export function nextOpening(after: Date, bh: BusinessHours): Date | null {
  let date = localDate(after, bh.timezone);
  for (let i = 0; i < 15; i++) {
    if (isBusinessDay(date, bh)) {
      const open = localTimeOn(date, bh.opensAt, bh.timezone);
      if (open.getTime() > after.getTime()) return open;
    }
    date = addLocalDays(date, 1, bh.timezone);
  }
  return null;
}

/**
 * Adds business minutes: time only counts while the business is open. A start outside
 * opening hours begins counting at the next opening. Falls back to wall-clock minutes if the
 * tenant has no business hours configured.
 */
export function addBusinessMinutes(start: Date, minutes: number, bh: BusinessHours): Date {
  if (bh.businessDays.length === 0 || businessDayMinutes(bh) === 0) {
    return new Date(start.getTime() + minutes * MINUTE);
  }
  let remaining = minutes * MINUTE;
  let cursor = start.getTime();
  let date = localDate(start, bh.timezone);
  for (let i = 0; i < 400; i++) {
    if (isBusinessDay(date, bh)) {
      const open = localTimeOn(date, bh.opensAt, bh.timezone).getTime();
      const close = localTimeOn(date, bh.closesAt, bh.timezone).getTime();
      if (cursor < open) cursor = open;
      if (cursor < close) {
        const available = close - cursor;
        if (remaining <= available) return new Date(cursor + remaining);
        remaining -= available;
      }
    }
    date = addLocalDays(date, 1, bh.timezone);
    cursor = Math.max(cursor, localTimeOn(date, '00:00', bh.timezone).getTime());
  }
  return new Date(cursor + remaining);
}
