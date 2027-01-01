/**
 * Carries words between people: who is meant, how it reaches them, and what happens to the answer.
 * Used by the understanding layer and by the message_person tool, so both follow the same rules.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { can, rankOf } from "../access/levels";
import type { Actor, Employee, EmployeeDirectory, IdentityService, ServiceContext } from "../contracts";
import type { HarnessActor } from "../harness/types";
import { shortDate } from "./classifyStaffText";
import { telegramUserId } from "./phone";
import type { HeldRelay, PendingRelay, PendingRelayStore, QueuedRelay } from "./pendingRelays";
import type { Outbound } from "./relays";
import type { Decision, Handoff, PersonRequest, RequestStore } from "./requests";
import { fullDaysOff } from "../understanding/grounding";

export interface Person {
  employeeId: string;
  /** First name, or the full name when two people share it. */
  name: string;
  fullName: string;
}

export type RelayReceipt = { kind: "held" | "outbox"; id: number };

export type PersonLookup =
  | { status: "found"; person: Person }
  | { status: "self" }
  | { status: "unknown" }
  | { status: "ambiguous"; names: string[] };

export interface MessengerOptions {
  identities: IdentityService;
  employees: EmployeeDirectory;
  pendingRelays: PendingRelayStore;
  requests: RequestStore;
  /** "pending" holds the message for the recipient's next text; "instant" sends it right away. */
  delivery: "pending" | "instant";
  clock: () => Date;
  timezoneToday: (companyId: string) => Promise<string>;
  /** Puts an approved day off on the roster. Absent when the roster belongs to a remote engine. */
  approveTimeOff?: (companyId: string, employeeId: string, date: string, approvedBy: string) => void;
  revokeTimeOff?: (companyId: string, employeeId: string, date: string) => void;
}

export const firstName = (displayName: string) =>
  displayName.replace(/\s*\(.*\)\s*$/, "").trim().split(/\s+/)[0] || displayName;
const MANAGER_WORD = /^(?:the|my|our|a)?\s*(?:manager|boss|owner|management|supervisor)$/i;
const YES_NO_QUESTION = /^\W*(?:if|whether|can|could|may|is|are|am|do|does|did|will|would|should|has|have)\b/i;

export class PeopleMessenger {
  // Both the interpreter and the tool loop can act on the same request. Share the delivery guard
  // across those async paths, but never between two different texts or companies.
  private readonly turn = new AsyncLocalStorage<{
    delivered: Set<string>;
    enqueue?: (relay: HeldRelay) => number;
    telegramReady?: ReadonlySet<string>;
  }>();

  constructor(private readonly opts: MessengerOptions) {}

  inTurn<T>(run: () => Promise<T>, enqueue?: (relay: HeldRelay) => number, telegramReady?: ReadonlySet<string>): Promise<T> {
    return this.turn.run({ delivered: new Set(), enqueue, telegramReady }, run);
  }

  get requests(): RequestStore { return this.opts.requests; }

  heldRelayStatus(companyId: string, recipientId: string, id: number): "held" | "included" | undefined {
    return this.opts.pendingRelays.status(companyId, recipientId, id);
  }

  private get queued(): boolean { return this.opts.delivery === "instant" && !!this.turn.getStore()?.enqueue; }

  /** Read what is waiting. Acknowledge these exact rows only when committing the reply. */
  collect(actor: HarnessActor): QueuedRelay[] {
    return actor.employeeId ? this.opts.pendingRelays.pending(actor.companyId, actor.employeeId, actor.role === "manager") : [];
  }

  /** Only a question that has been shown can be answered. */
  shown(actor: HarnessActor, relays: QueuedRelay[]): void {
    if (actor.employeeId) this.opts.pendingRelays.acknowledge(actor.companyId, actor.employeeId, relays.map((r) => r.id));
    this.opts.requests.markSeen(actor.companyId, relays.flatMap((r) => (r.kind === "asked" && r.requestId ? [r.requestId] : [])));
  }

  async find(actor: HarnessActor, who: string): Promise<PersonLookup> {
    const roster = await this.opts.employees.listEmployees(contextOf(actor));
    const toPerson = (e: Employee): Person => {
      const shared = roster.filter((o) => firstName(o.name).toLowerCase() === firstName(e.name).toLowerCase()).length > 1;
      return { employeeId: e.id, name: shared ? e.name : firstName(e.name), fullName: e.name };
    };
    if (/^(?:me|myself|self|i)$/i.test(who.trim())) return { status: "self" };
    if (MANAGER_WORD.test(who.trim())) {
      // The nearest person above the sender: a manager before the owner.
      const above = (await this.managers(actor.companyId)).filter((m) => m.employeeId !== actor.employeeId);
      const target = above.map((m) => roster.find((e) => e.id === m.employeeId)).find((e) => e !== undefined);
      if (target) return { status: "found", person: toPerson(target) };
      return actor.role === "manager" ? { status: "self" } : { status: "unknown" };
    }
    const match = await this.opts.employees.resolveEmployee(contextOf(actor), who);
    if (match.status === "matched") {
      return match.employee.id === actor.employeeId ? { status: "self" } : { status: "found", person: toPerson(match.employee) };
    }
    if (match.status === "ambiguous") return { status: "ambiguous", names: match.candidates.map((c) => c.name) };
    if (match.status === "role" && match.employees.length === 1) return { status: "found", person: toPerson(match.employees[0]) };
    if (match.status === "role") return { status: "ambiguous", names: match.employees.map((c) => c.name) };
    return { status: "unknown" };
  }

  async employeeOf(companyId: string, userId: string): Promise<string | undefined> {
    // People known only by their number have no account: their id carries the roster id (localDirectory.resolvePhone).
    const staff = `staff:${companyId}:`;
    if (userId.startsWith(staff)) return userId.slice(staff.length);
    return (await this.opts.identities.list(companyId)).find((a) => a.userId === userId)?.employeeId;
  }

  /** Everyone on the team list, the asker included. */
  async team(actor: HarnessActor): Promise<Person[]> {
    return (await this.opts.employees.listEmployees(contextOf(actor))).map((e) => ({ employeeId: e.id, name: firstName(e.name), fullName: e.name }));
  }

  /** Manager accounts, nearest level first. */
  async managers(companyId: string): Promise<Actor[]> {
    return (await this.opts.identities.list(companyId)).filter((a) => a.role === "manager" && a.employeeId)
      .sort((a, b) => rankOf(a) - rankOf(b));
  }

  /** Readiness comes from the listener on this turn only. The listener checks again at send time. */
  readyHandle(companyId: string, employeeId: string): string | undefined {
    const handle = this.opts.identities.phoneFor?.(companyId, { employeeId });
    const ready = this.turn.getStore()?.telegramReady;
    if (!ready) return handle;
    const id = handle && telegramUserId(handle);
    return id && ready.has(id) ? handle : undefined;
  }

  unavailable(name: string): string {
    return this.turn.getStore()?.telegramReady
      ? `I couldn't DM ${name}. Each teammate needs a linked account and must DM me /start to receive messages.`
      : `I don't have a phone number for ${name}, so I couldn't pass that on.`;
  }

  /** Hands over a message. `reached` is false when the person has no number: nothing is promised then. */
  deliver(companyId: string, relay: HeldRelay): { reached: boolean; outbound?: Outbound; receipt?: RelayReceipt } {
    const phone = this.readyHandle(companyId, relay.toEmployeeId);
    if (!phone) return { reached: false };
    const scope = this.turn.getStore();
    const key = JSON.stringify([companyId, relay.toEmployeeId, relay.kind, relay.requestId, relay.text.trim().replace(/\s+/g, " ")]);
    if (scope?.delivered.has(key)) return { reached: true };
    scope?.delivered.add(key);
    if (this.opts.delivery === "instant") {
      if (scope?.enqueue) {
        const id = scope.enqueue(relay);
        return { reached: true, receipt: { kind: "outbox", id } };
      }
      if (relay.kind === "asked" && relay.requestId) this.opts.requests.markSeen(companyId, [relay.requestId]);
      return { reached: true, outbound: { toPhone: phone, text: renderRelay(relay) } };
    }
    const id = this.opts.pendingRelays.record(companyId, relay);
    return { reached: true, receipt: { kind: "held", id } };
  }

  /** "Sent" or "they'll get it next time they text": the sender is told which one is true. */
  promise(name: string): string {
    return this.opts.delivery === "instant" ? "" : ` ${name} will see it next time they text me.`;
  }

  async say(actor: HarnessActor, to: Person, text: string): Promise<{ reached: boolean; reply: string; outbound?: Outbound; receipt?: RelayReceipt }> {
    const sent = this.deliver(actor.companyId, { toEmployeeId: to.employeeId, toName: to.name, fromName: firstName(actor.displayName), text, kind: "said" });
    const prefix = this.queued ? "Queued for" : this.opts.delivery === "instant" ? "Sent to" : "Got it, I'll tell";
    return { ...sent, reply: sent.reached ? `${prefix} ${to.name}: "${text}".${this.promise(to.name)}` : this.unavailable(to.name) };
  }

  async ask(actor: HarnessActor, to: Person, text: string, handoff?: Handoff): Promise<{ reached: boolean; reply: string; outbound?: Outbound }> {
    if (!actor.employeeId) return { reached: false, reply: "I can't pass questions along for you yet, because you're not on the team list." };
    if (this.turn.getStore()?.telegramReady && !this.readyHandle(actor.companyId, actor.employeeId)) {
      return { reached: false, reply: "Please DM me /start first so I can send you the answer privately. I haven't asked anyone yet." };
    }
    if (!this.readyHandle(actor.companyId, to.employeeId)) return { reached: false, reply: this.unavailable(to.name) };
    const approver = (await this.managers(actor.companyId)).some((m) => m.employeeId === to.employeeId);
    const dates = approver ? fullDaysOff(text, await this.opts.timezoneToday(actor.companyId)) : [];
    const from = firstName(actor.displayName);
    const { request, duplicate } = this.opts.requests.open(actor.companyId, {
      fromEmployeeId: actor.employeeId, fromName: from, toEmployeeId: to.employeeId, toName: to.name,
      kind: dates.length ? "time_off" : "question", text, dates, ...(handoff ? { handoff } : {}),
    });
    if (duplicate) {
      return { reached: true, reply: `I've already asked ${to.name} that, and there's no answer yet.${request.seenAt ? "" : this.promise(to.name)} I'll tell you as soon as I have one.` };
    }
    const when = dates.length ? ` (${dates.map(shortDate).join(", ")})` : "";
    const sent = this.deliver(actor.companyId, { toEmployeeId: to.employeeId, toName: to.name, fromName: from, text: `${text}${when}`, kind: "asked", requestId: request.id });
    const quoted = `"${text}"${when}`;
    const wait = this.queued ? `I'll ask ${to.name}` : this.opts.delivery === "instant" ? `I asked ${to.name}` : `I'll ask ${to.name} next time they text me`;
    return { ...sent, reply: `${wait}: ${quoted}${/[?!.]"$/.test(quoted) ? "" : "."} ${dates.length ? "It's not approved until they say yes. " : ""}I'll pass on the answer.` };
  }

  /** Questions this person has been shown and not answered. */
  waitingFor(actor: HarnessActor): PersonRequest[] {
    if (!actor.employeeId) return [];
    return this.opts.requests.forPerson(actor.companyId, actor.employeeId)
      .filter((r) => r.toEmployeeId === actor.employeeId && !r.answeredAt && r.seenAt);
  }

  askedBy(actor: HarnessActor): PersonRequest[] {
    if (!actor.employeeId) return [];
    return this.opts.requests.forPerson(actor.companyId, actor.employeeId).filter((r) => r.fromEmployeeId === actor.employeeId);
  }

  async answer(actor: HarnessActor, request: PersonRequest, decision: Decision, words: string): Promise<{ reply: string; recorded?: boolean; outbound?: Outbound }> {
    const by = firstName(actor.displayName);
    const mayApprove = can(actor, "requests.approve");
    if (request.kind === "time_off" && decision === "other") {
      return { reply: `Just to be sure: is that a yes or a no to ${request.fromName}'s ${request.dates.map(shortDate).join(", ")} off?` };
    }
    if (!this.opts.requests.answer(actor.companyId, request.id, actor.employeeId!, decision, words)) {
      return { reply: `You already answered ${request.fromName} on that one. Tell me what to pass on if it changed.` };
    }
    let booked = "";
    if (request.kind === "time_off" && decision === "yes" && mayApprove && this.opts.approveTimeOff) {
      const today = await this.opts.timezoneToday(actor.companyId);
      const dates = request.dates.filter((d) => d >= today);
      for (const date of dates) this.opts.approveTimeOff(actor.companyId, request.fromEmployeeId, date, actor.userId);
      if (dates.length) booked = ` ${dates.map(shortDate).join(", ")} is marked off, so new schedules will leave ${request.fromName} out that day.`;
    }
    const sent = this.deliver(actor.companyId, {
      toEmployeeId: request.fromEmployeeId, toName: request.fromName, fromName: by, kind: "answered", requestId: request.id, text: describeAnswer(by, decision, request, words),
    });
    const what = decision === "other" ? `"${words}"` : decision;
    const told = !sent.reached ? this.unavailable(request.fromName)
      : this.opts.delivery === "instant" && !this.queued ? `Told ${request.fromName}: ${what}.` : `Got it, I'll tell ${request.fromName} ${what}.${this.promise(request.fromName)}`;
    return { reply: `${told}${booked}`, recorded: true, ...(sent.outbound ? { outbound: sent.outbound } : {}) };
  }

  /** What this person decided in the last few days and could still change. */
  async decidedBy(actor: HarnessActor): Promise<PersonRequest[]> {
    if (!actor.employeeId) return [];
    const today = await this.opts.timezoneToday(actor.companyId);
    const since = new Date(this.opts.clock().getTime() - 7 * 86_400_000).toISOString();
    return this.opts.requests.forPerson(actor.companyId, actor.employeeId).filter((r) => r.toEmployeeId === actor.employeeId && !r.handoff &&
      (r.decision === "yes" || r.decision === "no") && r.answeredAt! >= since && (r.kind === "question" || r.dates.some((d) => d >= today)));
  }

  /** "Actually no": the record, the roster and the person who asked all get the new answer. */
  async revise(actor: HarnessActor, request: PersonRequest, decision: "yes" | "no", words: string): Promise<{ reply: string; outbound?: Outbound }> {
    const by = firstName(actor.displayName);
    if (!this.opts.requests.revise(actor.companyId, request.id, actor.employeeId!, decision, words)) return { reply: `That's already a ${decision}.` };
    let roster = "";
    if (request.kind === "time_off" && can(actor, "requests.approve")) {
      const today = await this.opts.timezoneToday(actor.companyId);
      const dates = request.dates.filter((d) => d >= today);
      const change = decision === "yes" ? this.opts.approveTimeOff : this.opts.revokeTimeOff;
      for (const date of dates) change?.(actor.companyId, request.fromEmployeeId, date, actor.userId);
      if (change && dates.length) roster = `${dates.map(shortDate).join(", ")} is ${decision === "yes" ? "now" : "no longer"} marked off. `;
    }
    // If the first answer was never seen, only the new one is delivered.
    const unseen = this.opts.pendingRelays.withdrawAnswer(actor.companyId, request.id) +
      this.opts.requests.cancelQueuedAnswer(actor.companyId, request.id) > 0;
    const when = request.dates.length ? ` (${request.dates.map(shortDate).join(", ")})` : "";
    const sent = this.deliver(actor.companyId, {
      toEmployeeId: request.fromEmployeeId, toName: request.fromName, fromName: by, kind: "answered", requestId: request.id,
      text: unseen ? describeAnswer(by, decision, request, words) : `${by} changed the answer to "${request.text}"${when}: it's a ${decision} now. Their words: "${words}"`,
    });
    const told = sent.reached ? `${this.opts.delivery === "instant" && !this.queued ? "I told" : "I'll tell"} ${request.fromName} it's a ${decision} now.${this.promise(request.fromName)}` : this.unavailable(request.fromName);
    return { reply: `Changed. ${roster}${told}`, ...(sent.outbound ? { outbound: sent.outbound } : {}) };
  }

  /** Where this person's questions stand, optionally with one other person. */
  status(actor: HarnessActor, withPerson?: Person, settled = true, skip: number[] = [], days = 7): string[] {
    const since = new Date(this.opts.clock().getTime() - days * 86_400_000).toISOString();
    const about = (id: string) => !withPerson || withPerson.employeeId === id;
    const mine = this.askedBy(actor).filter((r) => !skip.includes(r.id) && about(r.toEmployeeId) && (!r.answeredAt || r.answeredAt >= since));
    const open = mine.filter((r) => !r.answeredAt);
    // The latest answers only: "so yes or no?" is about the last thing asked.
    const answered = mine.filter((r) => r.answeredAt).slice(open.length ? -1 : -2);
    const waiting = this.waitingFor(actor).filter((r) => about(r.fromEmployeeId));
    // "what did jordan ask me?" after it was answered.
    const theirs = settled && withPerson && actor.employeeId ? this.opts.requests.forPerson(actor.companyId, actor.employeeId)
      .filter((r) => r.toEmployeeId === actor.employeeId && r.fromEmployeeId === withPerson.employeeId && r.answeredAt && r.answeredAt >= since).slice(-1) : [];
    return [
      ...theirs.map((r) => `${r.fromName} asked "${r.text}". You ${r.decision === "yes" || r.decision === "no" ? `said ${r.decision}` : `answered "${r.answer ?? ""}"`}.`),
      ...waitingQuestions(waiting),
      ...answered.map((r) => describeAnswer(r.toName, r.decision ?? "other", r, r.answer ?? "")),
      ...open.slice(-5).map((r) => `${r.toName} hasn't answered "${r.text}" yet${r.seenAt || this.opts.delivery === "instant" ? "" : " (they haven't texted me since you asked)"}.`),
      ...(open.length > 5 ? [`${open.length - 5} more of your questions are unanswered.`] : []),
    ];
  }
}

export function waitingQuestions(waiting: PersonRequest[]): string[] {
  const lines = waiting.slice(-5).map(r => `${r.fromName} is waiting for your answer: "${r.text}"`);
  if (waiting.length > 5) lines.push(`${waiting.length - 5} more questions are waiting for you. Ask about a specific teammate to narrow the list.`);
  return lines;
}

export function describeAnswer(by: string, decision: Decision, request: Pick<PersonRequest, "text" | "dates">, words: string): string {
  const when = request.dates.length ? ` (${request.dates.map(shortDate).join(", ")})` : "";
  if (decision === "other") return `${by} answered "${request.text}"${when}: "${words}"`;
  // A bare "yess" adds nothing; "no sorry, we're short that day" does.
  const more = words.trim().split(/\s+/).length > 2 ? ` Their words: "${words}"` : "";
  return `${by} said ${decision} to "${request.text}"${when}.${more}`;
}

export function renderRelay(r: PendingRelay): string {
  if (r.kind === "answered" || r.kind === "manager_review") return r.text;
  if (r.kind === "said") return `${r.fromName} says: "${r.text}"`;
  return `${r.fromName} asks: "${r.text}" ${YES_NO_QUESTION.test(r.text) || /\bCan you\?$/.test(r.text) ? "Reply yes or no" : "Text me your answer"} and I'll tell ${r.fromName}.`;
}


export function contextOf(actor: HarnessActor): ServiceContext {
  return {
    companyId: actor.companyId,
    actor: { userId: actor.userId, role: actor.role as Actor["role"], ...(actor.employeeId ? { employeeId: actor.employeeId } : {}), ...(actor.level ? { level: actor.level } : {}) },
  };
}
