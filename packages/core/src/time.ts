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
