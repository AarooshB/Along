/**
 * Phone numbers as the text-message channel sees them. iMessage handles arrive as E.164
 * ("+14155550123") but people type "(415) 555-0123", so everything is normalized first.
 * Email-style iMessage handles are not phone numbers and return null.
 */
const E164 = /^\+[1-9]\d{6,14}$/;

export function normalizePhone(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("@")) return null;
  let digits = trimmed.replace(/[\s().\-]/g, "");
  if (digits.startsWith("00")) digits = `+${digits.slice(2)}`;
  if (!digits.startsWith("+")) {
    if (!/^\d+$/.test(digits)) return null;
    // North American numbers are commonly written without the country code.
    if (digits.length === 10) digits = `+1${digits}`;
    else if (digits.length === 11 && digits.startsWith("1")) digits = `+${digits}`;
    else return null;
  }
  return E164.test(digits) ? digits : null;
}

/** "+13105550101" → "…0101": enough to recognise a number in logs without printing it. */
export function maskPhone(phone: string): string {
  return phone.length > 4 ? `…${phone.slice(-4)}` : "…";
}
