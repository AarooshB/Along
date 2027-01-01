import type { BusinessIntegrations } from "../business";
import { shortDate, shortTime } from "../channels/classifyStaffText";
import type { Actor, EmployeeDirectory } from "../contracts";
import { neutralizeInstructions } from "../external/injection";
import { sanitizeQuery } from "../external/privacy";
import type { ToolRegistry } from "../harness/toolRegistry";
import { dateInTimezone, timeInTimezone } from "../util/dates";

export type SourceCheck = { kind: "uploads" } | { kind: "mentions"; query: string };

const REQUEST = /^(?:check(?: for)?|look for|show(?: me)?|list|monitor|track) (?:any )?/i;
const FILES = /^(?:new|recent) (?:workspace )?(?:files|uploads|documents)\b(?: in (?:the )?workspace\b)?/i;
const MENTIONS = /^(?:new |recent )?(?:public |online |web )?mentions?\b/i;
// A schedule must be consumed by the reminder parser, never sent to search as part of a name.
const DAY = /\b(?:today|tomorrow|tonight|tmrw?|next|weekdays?|(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?)\b/i;
const TIMING = /\b(?:at|around|later|every|each|daily|weekly|monthly|hourly|morning|afternoon|evening|noon|midnight|(?:min(?:ute)?|hr|hour|day|week|month)s?|\d{1,2}\s*[ap]\.?m)\b/i;
const OTHER_REQUEST = /\b(?:me|my|our|staff|employee|client|customer|student|private|send|post|email|call|tell|share|ask|then|delete|create|cancel|actually|instead|ignore|never|not|don['’]?t)\b/i;
const SESSION = "imessage:personal-check";
const NAME_HELP = "Send just the public name, like “check public mentions of Acme Bikes”. Leave out private details and staff names.";

function subject(what: string) {
  const text = what.trim().replace(/[ \t]+/g, " ").replace(/[.!?]+$/, "");
  return REQUEST.test(text) ? text.replace(REQUEST, "") : "";
}

const plain = (s: string) => neutralizeInstructions(s).text.replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, 110);
const words = (s: string) => " " + s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim() + " ";

// Display links only. Never resolve a hostname or visit a search result.
function publicLink(raw: string) {
  let url: URL;
  try { url = new URL(raw); } catch { return; }
  if (!/^https?:$/.test(url.protocol) || url.port || url.username || url.password || url.href.length > 450) return;
  if (!url.hostname.includes(".") || /\.(?:localhost|local|internal|home\.arpa|\d+)?$/.test(url.hostname)) return;
  return url;
}

/** A source check is a read for the requester alone. No file bodies, web fetches or model turns. */
export class SourceChecks {
  constructor(private readonly opts: {
    registry: ToolRegistry; clock: () => Date; employees: EmployeeDirectory; business?: BusinessIntegrations;
  }) {}

  matches(what: string) {
    const text = subject(what);
    return FILES.test(text) || MENTIONS.test(text);
  }

  private permitted(actor: Actor, name: "web_search" | "file_list") {
    const { registry } = this.opts;
    if ("group" in actor && actor.group) return false;
    return (name !== "file_list" || (actor.role === "manager" && !!this.opts.business)) &&
      registry.isAvailable(name) && registry.allowsWithoutApproval(name, actor, SESSION);
  }

  // Do not schedule a different search if the web tool would redact part of the name.
  private async publicName(actor: Actor, query: string) {
    if (!/^[\p{L}\p{N}][\p{L}\p{M}\p{N} &.'’-]{1,79}$/u.test(query) || !/\p{L}/u.test(query) ||
        query.split(" ").length > 7 || /\d{5}|\.\w{2,}\b|\w\w\. /.test(query) ||
        DAY.test(query) || TIMING.test(query) || OTHER_REQUEST.test(query) || sanitizeQuery(query).redactions.length) return false;
    const roster = await this.opts.employees.listEmployees({ companyId: actor.companyId, actor, signal: AbortSignal.timeout(3000) });
    const sensitiveTerms = roster.flatMap(e => [e.name, ...e.name.split(/\s+/).filter(part => part.length >= 3)]);
    return sanitizeQuery(query, { sensitiveTerms }).query === query;
  }

  async resolve(actor: Actor, what: string): Promise<SourceCheck | { reply: string }> {
    const text = subject(what);
    if (FILES.test(text)) {
      if (text.replace(FILES, "")) return { reply: "I can check only uploads to this company’s workspace. Try “check for new files”." };
      return this.permitted(actor, "file_list") ? { kind: "uploads" }
        : { reply: "Workspace upload checks need a manager with permission to list files." };
    }
    if (!MENTIONS.test(text)) return { reply: NAME_HELP };
    if (!this.permitted(actor, "web_search")) return { reply: "Public web search is unavailable for this account." };
    const query = /^ (?:of|for|about) (.+)$/i.exec(text.replace(MENTIONS, ""))?.[1] ?? "";
    if (!await this.publicName(actor, query)) return { reply: NAME_HELP };
    return { kind: "mentions", query };
  }

  /** Recheck permissions on every occurrence. Undefined retires an unauthorized check. */
  async render(actor: Actor, check: SourceCheck, timezone: string, since?: Date): Promise<string | undefined> {
    const now = this.opts.clock();
    if (check.kind === "uploads") {
      if (!this.permitted(actor, "file_list")) return;
      const after = since ?? new Date(+now - 86_400_000);
      const files = this.opts.business!.workspace.list(actor, "upload").filter(f => {
        const at = Date.parse(f.createdAt);
        return at > +after && at <= +now;
      });
      const period = since ? "since " + shortDate(dateInTimezone(after, timezone)) + " at " + shortTime(timeInTimezone(after, timezone))
        : "in the last 24 hours";
      if (!files.length) return "No new workspace uploads " + period + ".";
      return [files.length + " workspace " + (files.length === 1 ? "upload " : "uploads ") + period,
        ...files.slice(0, 5).map(f => "• " + plain(f.name)), ...(files.length > 5 ? ["Showing the newest five."] : [])].join("\n");
    }
    if (check.kind !== "mentions" || !this.permitted(actor, "web_search") ||
        typeof check.query !== "string" || !await this.publicName(actor, check.query)) return;
    const result = await this.opts.registry.execute("web_search", { query: check.query }, {
      actor, now, sessionId: SESSION, allowedTools: ["web_search"], source: "direct", signal: AbortSignal.timeout(4000),
    });
    if (!result.ok) {
      if (result.errorType === "permission_denied" || result.errorType === "validation_error") return;
      throw new Error("Public search is temporarily unavailable.");
    }
    const data = result.output as { query: string; results: { title: string; snippet: string; url: string }[] };
    if (data.query !== check.query) return;
    const hits: string[] = [], needle = words(check.query);
    for (const hit of data.results) {
      if (![hit.title, hit.snippet].some(s => words(s).includes(needle))) continue;
      const url = publicLink(hit.url);
      if (!url) continue;
      hits.push("• " + (plain(hit.title) || url.hostname) + "\n" + url.href);
      if (hits.length === 3) break;
    }
    return hits.length ? ["Public search results for “" + check.query + "”", ...hits].join("\n")
      : "No matching public mentions of “" + check.query + "” in the top search results.";
  }
}
