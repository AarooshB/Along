import { ToolInputError } from "../harness/toolRegistry";
import type { ToolContext } from "../harness/types";
import type { SpreadsheetCell } from "./spreadsheetRead";

/** When a draft asks the assistant to find a balance, require a current sum from the sheet.
 * An operator who supplies a number and asks for simple copy editing doesn't need a workbook. */
export function requestsOutstandingTotal(text: string): boolean {
  const calculate = /\b(?:sum|how much|figure out|calculate|compute|add up|find out|work out|check|look up)\b/i.test(text);
  const supplied = /(?:\$|£|€|\bUSD\s*)\s*\d/i.test(text);
  return /\b(?:draft|write|compose|prepare|e-?mail|send)\b/i.test(text) &&
    /\b(?:outstanding|unpaid|balance due|still (?:owed|due)|owe[sd]? us|past due|overdue)\b/i.test(text) &&
    (calculate || (!supplied && /\b(?:total|balance|amount)\b/i.test(text)) ||
      (/\btotal\b/i.test(text) && (text.match(/\d+(?:\.\d+)?/g)?.length ?? 0) > 1));
}

const addresses = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;

/** A new workbook may be the requested source. Accept only an explicit list of
 * unpaid name/amount pairs followed by an instruction to draft the total. Never
 * infer "unpaid" from the model's choice of workbook title. */
export function inlineInvoices(text: string) {
  const list = /^(?:please\s+)?(?:create|make|build)\s+(?:an?\s+)?(?:(?:csv|xlsx)\s+)?(?:sheet|spreadsheet|workbook) (?:of|for|with) (?:unpaid|outstanding) (?:invoices|balances|payments)\s*:\s*(.+?)(?:,\s*|\s+)(?:(?:and|then|and then)\s+)?(?:draft|write|compose)\s+(?:an?\s+)?e-?mail to ([\w.+-]+@[\w.-]+\.[a-z]{2,}) (?:with|stating|showing) (?:just |only )?(?:the )?(?:grand )?total[.!]?$/iu.exec(text.trim());
  if (!list) return;
  const entries = list[1].split(/\s*,\s*|\s+and\s+/i);
  if (entries.length > 40) return;
  const rows: [string, number][] = [];
  for (const entry of entries) {
    const match = /^([\p{L}][\p{L}'’.-]*(?: [\p{L}][\p{L}'’.-]*){0,2})\s+\$?(\d{1,9}(?:\.\d{1,2})?)$/u.exec(entry);
    if (!match || /\b(?:paid|unpaid|pending|due|partial|overdue|exclude|except|less|minus|tax|discount|total|and|not)\b/i.test(match[1])) return;
    rows.push([match[1], Number(match[2])]);
  }
  const total = rows.reduce((cents, [, amount]) => cents + Math.round(amount * 100), 0) / 100;
  return { rows, total };
}

/** A matching sum alone would allow two incorrect rows to cancel out. */
export function checkInlineInvoices(text: string, input: { columns: string[]; rows: SpreadsheetCell[][] }): number | undefined {
  const list = inlineInvoices(text);
  if (!list) return;
  const invalid = () => new ToolInputError("Copy each unpaid name and amount exactly once into Name and Amount columns. Keep the total out of the rows.");
  const columns = input.columns.map(normalize);
  const name = columns.findIndex((s) => /^(?:name|(?:(?:customer|client|payer|student|account)(?: name)?))$/.test(s));
  const amount = columns.findIndex((s) => /^(?:amount|balance|total|invoice amount|amount due|balance due)$/.test(s));
  const status = columns.findIndex((s) => /^(?:status|payment status|paid\??)$/.test(s));
  if (name < 0 || amount < 0 || columns.length !== (status < 0 ? 2 : 3) || input.rows.length !== list.rows.length) throw invalid();
  const remaining = list.rows.slice();
  for (const row of input.rows) {
    if (status >= 0 && !UNPAID.has(normalize(row[status]))) throw invalid();
    const index = remaining.findIndex(([who, value]) => row[name] === who && row[amount] === value);
    if (index < 0) throw invalid();
    remaining.splice(index, 1);
  }
  return list.total;
}

/** A whole-book sum is evidence only for a whole-book question. Defer a subset, date,
 * ambiguous source or list of individual balances rather than using the company's total. */
export function totalWorkbook<T extends { name: string; id: string }>(text: string, books: readonly T[]): T | undefined {
  if (!requestsOutstandingTotal(text)) return;
  return singlePaymentBook(text, books, balanceWords);
}

/** The question asks who owes money, not merely for an aggregate for an email.
 * Don't guess a workbook for a particular name, period or other subset. */
export function unpaidListWorkbook<T extends { name: string; id: string }>(text: string, books: () => readonly T[]): T | undefined {
  if (!/\b(?:who (?:still )?(?:owes|hasn['’]?t paid|has not paid|is unpaid)|(?:unpaid|outstanding) (?:balances?|invoices?|payments?|customers?|clients?|students?))\b/i.test(text) ||
      !/\b(?:who|which|list|report|find|show)\b/i.test(text) || /[@:$£€]|\b(?:e-?mail|draft|send|total|sum|how much)\b/i.test(text)) return;
  return singlePaymentBook(text, books(), listWords);
}

function singlePaymentBook<T extends { name: string; id: string }>(text: string, books: readonly T[], allowed: Set<string>): T | undefined {
  const paymentBooks = books.filter(({ name }) => /\b(?:payments?|invoices?|balances?|receivables?|billing)\b/i.test(name));
  const named = paymentBooks.filter(({ name }) => text.toLowerCase().includes(name.toLowerCase()));
  const candidates = named.length ? named : paymentBooks;
  if (candidates.length !== 1) return;
  const [book] = candidates;
  const words = text.toLowerCase().replace("’", "'").replace(book.name.toLowerCase(), "").replace(addresses, "")
    .replace(/\be-mail\b/g, "email").replace(/[?,.!]/g, " ").trim().split(/\s+/);
  if (words.some((w) => !allowed.has(w))) return;
  return book;
}

const balanceWords = new Set((
  "a an about across add all amount amounts and are as balance balances billing business by calculate can check " +
  "company compose compute could current currently do draft due email finance figure find from full grand hello " +
  "hey hi how i in invoice invoices is it just know let look me much of on one only our out outstanding " +
  "owed owing paid payment payments please prepare receivables records remaining review send sheet " +
  "spreadsheet still sum team tell that the then this to total totals unpaid up us we what with workbook would write you"
).split(" "));

const listWords = new Set([...balanceWords, ...(
  "at client clients create customer customers file has hasn't hasnt list make markdown money names not " +
  "owes pdf put report save short show student students together which who"
).split(" ")]);

const PAID = new Set(["true", "1", "yes", "y", "paid", "settled"]);
const UNPAID = new Set(["false", "0", "no", "n", "unpaid", "overdue", "outstanding", "past due", "not paid"]);
const normalize = (s: SpreadsheetCell | undefined) => String(s ?? "").trim().toLowerCase();
const uncertain = () => new ToolInputError("I couldn't verify one total from the payment sheet. Check the amount and paid status of each row before drafting.");

/** Check the entire source independently of the model's column names and filters. Only binary
 * paid/unpaid records with exact cents are supported. Pending, partial or blank rows need review. */
export function outstandingBalance(headers: string[], rows: SpreadsheetCell[][]) {
  const index = (pattern: RegExp) => {
    const candidates = headers.flatMap((header, i) => pattern.test(header.trim()) ? [i] : []);
    if (candidates.length !== 1) throw uncertain();
    return candidates[0];
  };
  const amount = index(/^(?:(?:invoice|payment) )?(?:amount|total|balance|amount due|balance due|tuition)(?: \((?:usd|\$)\))?$/i);
  const status = index(/^(?:paid\??|is paid|payment status|status|settled)$/i);
  if (!rows.length) throw uncertain();
  let cents = 0;
  const unpaid: number[] = [];
  for (const [i, row] of rows.entries()) {
    const state = normalize(row[status]);
    if (PAID.has(state)) continue;
    const value = row[amount];
    if (!UNPAID.has(state) || typeof value !== "number" || value < 0 || !Number.isFinite(value)) throw uncertain();
    const price = Math.round(value * 100);
    if (Math.abs(price - value * 100) > 1e-6 || !Number.isSafeInteger(cents + price)) throw uncertain();
    cents += price;
    unpaid.push(i);
  }
  return { column: headers[amount], total: cents / 100, unpaid, amount };
}

/** Project just the account label and amount. Keep unrelated customer details and paid rows out of context. */
export function unpaidCustomers(headers: string[], rows: SpreadsheetCell[][]) {
  const { amount, unpaid, total } = outstandingBalance(headers, rows);
  const names = headers.flatMap((name, i) =>
    /^(?:(?:student|customer|client|account|payer|member)(?: name)?|name)$/i.test(name.trim()) ? [i] : []);
  if (names.length !== 1) throw new ToolInputError("Choose a payment sheet with one customer name column.");
  const [name] = names;
  const columns = [headers[name], headers[amount]];
  return { columns, total, matches: unpaid.length, rows: unpaid.map((i) => {
    const who = rows[i][name];
    if (typeof who !== "string" || !who.trim()) throw new ToolInputError("A customer name is missing in the payment sheet.");
    return { row: i + 2, values: [who, rows[i][amount]] };
  }) };
}

/** Never save a guessed amount, even as a placeholder. No other tool may authorize a total. */
export function assertOutstandingDraft(ctx: ToolContext, subject: string, body: string) {
  if (!requestsOutstandingTotal(ctx.conversation?.userMessage ?? "")) return;
  const totals = [...new Set(ctx.verifiedOutstandingTotals ?? [])];
  if (totals.length !== 1) throw new ToolInputError("Read and sum the unpaid amounts with sheet_query before drafting. If the source is unclear, ask which payment sheet to use.");
  const expected = totals[0];
  const numbers = (s: string) => [...s.matchAll(/(?<![\w.])(?:[+−-]\s*)?(?:(?:USD\s*|[$€£])\s*)?-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?!\w)/gi)];
  const value = (s: string) => Number(s.replace(/USD|[$,\s]/gi, ""));
  const figures = numbers(subject + "\n" + body);
  const inline = inlineInvoices(ctx.conversation?.userMessage ?? "");
  if (inline?.rows.some(([who]) => (subject + " " + body).toLowerCase().split(/[^\p{L}.'’-]+/u).includes(who.split(" ")[0].toLowerCase()))) {
    throw new ToolInputError("The user asked for the total only. Omit all customer names and individual balances.");
  }
  if (!numbers(body).some(([word]) => value(word) === expected) || figures.some(([word]) => value(word) !== expected)) {
    throw new ToolInputError("The draft must quote the verified outstanding balance of " + expected.toFixed(2) + ". No draft has been saved.");
  }
}

export function assertBillingRecipient(ctx: ToolContext, input: { to?: string[]; replyTo?: string; attachments?: string[] }) {
  const text = ctx.conversation?.userMessage ?? "";
  if (!requestsOutstandingTotal(text)) return;
  const provided = new Set(text.toLowerCase().match(addresses));
  if (input.replyTo || input.attachments?.length || !input.to?.length || input.to.length !== provided.size ||
      input.to.some((to) => !provided.has(to.toLowerCase()))) {
    throw new ToolInputError("Include the exact billing address in the request. Draft only the total and leave out attachments.");
  }
}
