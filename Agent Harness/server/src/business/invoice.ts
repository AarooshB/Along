import { dateInTimezone, exactInstant, isValidTimezone } from "../util/dates";
import { resolveRelativeDate } from "../utility/dateTime";

const FIELD = /\b(?:(?<amount>(?:grand |invoice )?total(?: amount)?(?: due)?|amount due|(?:outstanding )?balance(?: due)?)|(?:payment )?due(?: date| by| on)?|date due)\b/gi;
const CURRENCY = "(?:USD|CAD|AUD|EUR|GBP|JPY|INR|[$€£¥₹])";
const NUMBER = /(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{2})?/.source;
const AMOUNT = new RegExp("^(" + CURRENCY + " ?" + NUMBER + "|" + NUMBER + " ?" + CURRENCY + ")$", "i");
const PREFIX = new RegExp("\\b(?:invoice|" + CURRENCY + ") $", "i");
const UNCERTAIN = /\b(?:paid|settled|payment (?:received|completed?|processed)|credited|refunded|waived|void(?:ed)?|cancell?ed|draft|estimate|sample|template|credit note|no (?:payment|balance) due)\b/i;
const REVIEW = "Please check the original invoice. I haven’t set a reminder or made a payment.";
type Evidence = { location: string; excerpt: string };
type InvoiceFacts = { amount: string; amountAt: string; date: string; dateAt: string; today: string };

// Require the printed year and reject dates with two plausible month/day orders.
function explicitDate(value: string, today: string) {
  const numeric = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(value);
  if (numeric) {
    const [, a, b, year] = numeric;
    if (+a <= 12 && +b <= 12 && +a !== +b) return;
    if (+a > 12) value = b + "/" + a + "/" + year;
  } else if (!/^\d{4}-\d{1,2}-\d{1,2}$|^[a-z. ,\d]+\b\d{4}$/i.test(value)) return;
  const result = resolveRelativeDate(value, today);
  return result?.explanation === "exact date" ? result.date : undefined;
}

function invoiceFacts(parts: Evidence[], now: Date, timeZone: string): InvoiceFacts | string | undefined {
  const text = parts.map(p => p.excerpt).join("\n");
  if (!/\binvoice\b/i.test(text) || !/(?:^[ \t]*invoice\b|\binvoice\b[ \t]*(?:$|#|:|total\b|no\b|number\b|id\b)|\b(?:amount due|due date)\b)/im.test(text)) return;
  const ids = new Set([...text.matchAll(/\binvoice[ \t]*(?:#|(?:no\b\.?|number|id)[ \t]*[:#]?|(?=\d))[ \t]*([\w-]+)/gi)].map(m => m[1]));
  if (ids.size > 1 || UNCERTAIN.test(text)) return "I couldn’t verify one outstanding invoice. " + REVIEW;
  if (!Number.isFinite(+now) || !isValidTimezone(timeZone)) return REVIEW;
  const today = dateInTimezone(now, timeZone);
  const amounts = new Map<string, string>(), dates = new Map<string, string>();
  for (const [i, part] of parts.entries()) {
    const source = /^(?:(?:page|slide|lines?|paragraphs?) \d+(?:[–-]\d+)?|image \(ocr\))$/i.test(part.location)
      ? part.location : "excerpt " + (i + 1);
    const excerpt = part.excerpt.replace(/[^\S\n]+/g, " ");
    const fields = [...excerpt.matchAll(FIELD)];
    for (const [j, field] of fields.entries()) {
      // A labor total or delivery due date isn't the invoice total or payment deadline.
      const prefix = excerpt.slice(0, field.index);
      if (/^total/i.test(field[0]) && /\b(?:sub|tax|item|discount|shipping|line) $/i.test(prefix)) continue;
      if (!/^invoice total/i.test(field[0]) && /\b[a-z]+ $/i.test(prefix) && !PREFIX.test(prefix)) return REVIEW;
      // Read only the labeled value, stopping before another field even in a flattened PDF row.
      const value = excerpt.slice(field.index + field[0].length, fields[j + 1]?.index)
        .replace(/^\s*[:=]?\s*/, "").split("\n", 1)[0].trim().replace(/[.,;|·•]$/, "").trim();
      if (field.groups?.amount) {
        if (/^balance$/i.test(field[0]) || !AMOUNT.test(value) || !/[1-9]/.test(value)) {
          return "I couldn’t verify a positive invoice amount. " + REVIEW;
        }
        amounts.set(value, source);
      } else {
        const date = explicitDate(value, today);
        if (!date) return "I couldn’t verify the invoice due date. " + REVIEW;
        dates.set(date, source);
      }
    }
  }
  if (amounts.size !== 1 || dates.size !== 1) return "I couldn’t verify one invoice amount and due date. " + REVIEW;
  const [[amount, amountAt]] = amounts, [[date, dateAt]] = dates;
  return { amount, amountAt, date, dateAt, today };
}

export function invoiceFieldAnswer(parts: Evidence[], now: Date, timeZone: string, field: "due" | "amount") {
  const facts = invoiceFacts(parts, now, timeZone);
  if (!facts || typeof facts === "string") return;
  return field === "due" ? { text: `Due ${facts.date}.`, location: facts.dateAt } :
    { text: `Invoice amount ${facts.amount}.`, location: facts.amountAt };
}

/** File evidence can suggest one review. Only the sender can submit a reminder in their own DM. */
export function invoiceSuggestion(parts: Evidence[], now: Date, timeZone: string): string | undefined {
  const facts = invoiceFacts(parts, now, timeZone);
  if (!facts || typeof facts === "string") return facts;
  const { amount, amountAt, date, dateAt, today } = facts;
  const details = "Invoice amount " + amount + " (" + amountAt + ")\nDue " + date + " (" + dateAt + ")\n";
  if (date <= today) return details + (date === today ? "That’s today. " : "That date has passed. ") + REVIEW;
  if (exactInstant(date, "09:00", timeZone) === undefined) return details + REVIEW;
  return details + REVIEW + "\nSend this line in a DM to confirm a private review reminder (" + timeZone + ").\n" +
    "remind me on " + date + " at 9am to review the " + amount + " invoice";
}
