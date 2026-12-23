/**
 * Personal assistants in a group chat (docs/group-bots.md).
 *
 * Everyone in a staff group chat has their own assistant. The assistants share their person's
 * availability freely but commit a person to nothing without that person's YES, and a manager
 * approves every change. All of it runs in code: the assistants exchange typed messages
 * (protocol.ts), each answer comes from stored data (availability.ts), and a renderer writes
 * every line. The only model call is when a person asks their OWN assistant something.
 *
 * One Photon line carries every assistant. Each line in the group starts with whose assistant
 * is speaking ("Maya's assistant: …").
 *
 * Coverage flow, one state machine per request (coverage_requests):
 *   Maya: "can't make Friday, can someone cover?"
 *     → asking: every other member's assistant answers for its person
 *     → awaiting_person: "Priya, can you cover …? YES or NO"   (Priya's YES is required)
 *     → awaiting_manager: "Alex, OK for Priya to cover …? APPROVE or NO"
 *     → applied: an override on the draft swaps Maya for Priya on that shift
 *   with declined_all, rejected, cancelled (Maya withdraws) and expired (shift started) as exits.
 */
import type { Actor, CompanyProfileService, Employee, EmployeeDirectory, IdentityService, ScheduleDraft, SchedulingService, ServiceContext, ShiftAssignment } from "../contracts";
import { classifyStaffText, shortDate, type StaffTextReading } from "../channels/classifyStaffText";
import type { StaffTextStore } from "../channels/staffTexts";
import { normalizePhone } from "../channels/phone";
import type { ScheduleOverrideStore } from "../local/scheduler/overrides";
import type { ExtractedConstraint } from "../scheduling/intake";
import { addDays, dateInTimezone, timeInTimezone, toMinutes, WEEKDAYS, weekdayOf } from "../util/dates";
import { assessCover, type Assessment } from "./availability";
import { botIdOf, firstName, speakerOf, type BotLine, type BotMessage, type CoverageShift } from "./protocol";
import { render, shiftText } from "./renderer";
import { ConflictError, GroupBotStore, OPEN_COVERAGE, type CoverageRequest, type GroupMember, type GroupPrompt } from "./store";

/** At most this many assistant lines in the group for one text. */
export const MAX_LINES_PER_TURN = 6;
/** A coverage request that needs more lines than this is handed to the manager. */
export const MAX_LINES_PER_COVERAGE = 20;
/** How far back a person's staff texts count when their assistant answers for them. */
const STAFF_TEXT_DAYS = 28;

export interface GroupTurnInput {
  actor: Actor;
  conversationId: string;
  messageId: string;
  /** The text with any wake word removed. */
  text: string;
  sentAt: string;
  /** What the staff-text rules read from this text, when it had scheduling content. */
  reading?: StaffTextReading;
  /** Phone handles of the group's participants, when the channel reports them. */
  participants?: string[];
}

export interface GroupCoordinatorOptions {
  store: GroupBotStore;
  overrides: ScheduleOverrideStore;
  employees: EmployeeDirectory;
  scheduling: SchedulingService;
  companyProfile: CompanyProfileService;
  identities: IdentityService;
  staffTexts?: StaffTextStore;
  clock: () => Date;
  defaultTimezone: string;
  /** Runs the normal agent loop as the owner when someone asks their own assistant something. */
  ownerTurn?: (actor: Actor, input: { conversationId: string; messageId: string; text: string }) => Promise<string>;
  log?: (line: string) => void;
}

type Answer = { kind: "yes" } | { kind: "no" } | { kind: "number"; n: number };

const HEDGE = /\b(?:but|only|unless|maybe|might|if)\b/i;
const YES = /^(?:y|yes|yeah|yea|yep|yup|sure|ok|okay|k|absolutely|definitely|of course|i can(?: do (?:it|that))?|i can (?:take|cover) (?:it|that)|i'?ll (?:take|do|cover) (?:it|that)|count me in)\b[\s!.👍]*(?:(?:i can|happy to|no problem|sounds good)[\s!.]*)?$/i;
const APPROVE = /^(?:approve[ds]?|approved|go ahead|sounds good|that'?s fine|fine by me|do it|👍)\b[\s!.👍]*$/i;
const NO = /^(?:n|no|nope|nah|no sorry|sorry,? no|sorry,? (?:i )?can'?t|i can'?t|can'?t|not this time|pass|i'?ll pass|reject(?:ed)?|deny|denied|don'?t)\b[\s!.]*(?:sorry[\s!.]*)?$/i;
const NUMBER = /^\s*#?(\d{1,2})[.)!]?\s*$/;

export function parseAnswer(text: string): Answer | undefined {
  const t = text.trim().replace(/[“”"]/g, "");
  const number = NUMBER.exec(t);
  if (number) return { kind: "number", n: Number(number[1]) };
  if (t.length > 40) return undefined;
  if (NO.test(t)) return { kind: "no" };
  if (HEDGE.test(t)) return undefined;
  if (YES.test(t) || APPROVE.test(t)) return { kind: "yes" };
  return undefined;
}

/** "can someone cover", "anyone able to take my shift", "need a cover". */
export const COVER_ASK =
  /\b(?:can|could|would|will)\s+(?:someone|anyone|somebody|any ?one)\b|\b(?:cover|take|pick up|swap|trade)\s+(?:(?:for|with)\s+)?(?:me|my)\b|\bneeds?\s+(?:a\s+|someone\s+to\s+)?cover|\bcover(?:age)?\s+(?:for me|needed)\b|\banyone\s+(?:able|free|around|available)\b/i;
const WITHDRAW =
  /\b(?:never ?mind|nvm|i can make it(?: after all)?|i(?:'ll| will) (?:work|do|keep) (?:it|my shift)|cancel (?:that|my request|the request)|scratch that|forget it)\b/i;
const TOGGLE = /^(?:please\s+)?(?:turn|switch)\s+(off|on)\s+(?:(my)|([a-z]+)['’]s)\s+(?:assistant|bot)\b/i;
const ADDRESSED = /^@?([a-z]+)['’]s\s+(?:assistant|bot)\b[\s,:;!.-]*(.*)$/is;
const DAY_WORD = /\b(today|tonight|tomorrow|mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:r|rs|rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)\b/i;

export class GroupCoordinator {
  private readonly store: GroupBotStore;

  constructor(private readonly opts: GroupCoordinatorOptions) {
    this.store = opts.store;
  }

  /**
   * Handle one group text from a known sender. Returns the assistants' lines, or undefined when
   * nothing here concerns them (the normal group handling then runs).
   */
  async handle(input: GroupTurnInput): Promise<BotLine[] | undefined> {
    const { actor, conversationId, messageId } = input;
    const companyId = actor.companyId;
    const replayed = this.store.replay(companyId, conversationId, messageId);
    if (replayed) return replayed;

    this.store.upsertMember(companyId, conversationId, actor);
    await this.addParticipants(actor, conversationId, input.participants);

    const turn = await this.turnContext(actor);
    const expired = this.expirePrompts(companyId, conversationId, turn.nowLocal);
    let result: { lines: BotLine[]; coverageId?: number } | undefined;
    try {
      result = await this.toggle(input, turn)
        ?? await this.answerPrompt(input, turn, expired)
        ?? await this.withdraw(input, turn)
        ?? await this.requestCoverage(input, turn)
        ?? await this.addressedQuestion(input, turn);
    } catch (err) {
      if (!(err instanceof ConflictError)) throw err;
      this.log(`group ${conversationId}: ${err.message}`);
      return undefined;
    }
    if (!result?.lines.length) return undefined;
    const lines = result.lines.slice(0, MAX_LINES_PER_TURN);
    this.store.db.transaction(() => {
      this.store.logLines(companyId, conversationId, messageId, result!.coverageId, lines);
      this.store.saveTurn(companyId, conversationId, messageId, lines);
    })();
    return lines;
  }

  // ── context ──

  private async turnContext(actor: Actor) {
    const ctx = serviceContext(actor);
    const profile = await this.opts.companyProfile.getCompanyProfile(ctx).catch(() => null);
    const timezone = profile?.timezone ?? this.opts.defaultTimezone;
    const now = this.opts.clock();
    const today = dateInTimezone(now, timezone);
    return { ctx, timezone, now, today, nowLocal: `${today}T${timeInTimezone(now, timezone)}` };
  }

  private async addParticipants(actor: Actor, conversationId: string, handles: string[] | undefined) {
    if (!handles?.length || !this.opts.identities.resolvePhone) return;
    for (const handle of handles.slice(0, 32)) {
      const phone = normalizePhone(handle);
      if (!phone) continue;
      const person = await this.opts.identities.resolvePhone(phone);
      // Another company's number in the same chat is never added to this company's group.
      if (person && person.companyId === actor.companyId) this.store.upsertMember(actor.companyId, conversationId, person);
    }
  }

  /** Lapsed prompts close lazily, on the next text in the group. */
  private expirePrompts(companyId: string, conversationId: string, nowLocal: string): GroupPrompt[] {
    const lapsed = this.store.openPrompts(companyId, conversationId).filter((p) => p.expiresLocal <= nowLocal);
    for (const p of lapsed) {
      this.store.closePrompt(companyId, p.id, "expired");
      const coverage = p.coverageId !== undefined ? this.store.coverage(companyId, p.coverageId) : undefined;
      if (coverage && OPEN_COVERAGE.includes(coverage.status)) {
        try {
          this.store.updateCoverage(companyId, coverage, { status: "expired" });
        } catch (err) {
          if (!(err instanceof ConflictError)) throw err;
        }
      }
    }
    return lapsed;
  }

  // ── lines ──

  private line(companyId: string, owner: { employeeId?: string; userId?: string; displayName: string } | undefined, message: BotMessage): BotLine {
    const speaker = owner ? speakerOf(owner.displayName) : "Along";
    return {
      botId: botIdOf(companyId, owner?.employeeId ?? owner?.userId),
      ...(owner?.employeeId ? { ownerEmployeeId: owner.employeeId } : {}),
      speaker,
      message,
      text: `${speaker}: ${render(message)}`,
    };
  }

  private person(employee: Pick<Employee, "id" | "name">) {
    return { employeeId: employee.id, name: employee.name };
  }

  // ── "turn off Jordan's assistant" ──

  private async toggle(input: GroupTurnInput, turn: TurnCtx) {
    const m = TOGGLE.exec(input.text.trim());
    if (!m) return undefined;
    const { actor, conversationId } = input;
    const enabled = m[1].toLowerCase() === "on";
    const members = this.store.members(actor.companyId, conversationId);
    const target = m[2] ? members.find((x) => x.userId === actor.userId) : findMember(members, m[3]);
    if (!target) return undefined;
    // People switch their own assistant; a manager can switch anyone's.
    if (target.userId !== actor.userId && actor.role !== "manager") return undefined;
    this.store.setBotEnabled(actor.companyId, conversationId, target.userId, enabled);
    void turn;
    return { lines: [this.line(actor.companyId, target, { kind: "bot_toggled", person: { employeeId: target.employeeId ?? target.userId, name: target.displayName }, enabled })] };
  }

  // ── YES / NO / APPROVE / numbers ──

  private async answerPrompt(input: GroupTurnInput, turn: TurnCtx, expired: GroupPrompt[]) {
    const answer = parseAnswer(input.text);
    if (!answer) return undefined;
    const { actor, conversationId } = input;
    const companyId = actor.companyId;
    const prompts = this.store.promptsFor(companyId, conversationId, actor);

    if (answer.kind === "number") {
      const choose = [...prompts].reverse().find((p) => p.kind === "choose_prompt" || p.kind === "choose_shift");
      if (!choose) return undefined;
      if (choose.kind === "choose_shift") {
        const shifts = (choose.options.shifts ?? []) as CoverageShift[];
        const shift = shifts[answer.n - 1];
        if (!shift) return undefined;
        this.store.closePrompt(companyId, choose.id, "answered");
        return this.startCoverage(input, turn, shift, String(choose.options.sourceMessageId ?? input.messageId));
      }
      const ids = (choose.options.promptIds ?? []) as number[];
      const picked = ids[answer.n - 1] !== undefined ? this.store.prompt(companyId, ids[answer.n - 1]) : undefined;
      if (!picked || picked.status !== "open") return undefined;
      this.store.closePrompt(companyId, choose.id, "answered");
      return this.resolve(input, turn, picked, choose.options.answer === "yes");
    }

    const open = prompts.filter((p) => p.kind === "confirm" || p.kind === "approve");
    if (!open.length) {
      const mine = expired.filter((p) => p.userId === actor.userId || (p.userId === null && actor.role === "manager"));
      const coverage = mine[0]?.coverageId !== undefined ? this.store.coverage(companyId, mine[0].coverageId!) : undefined;
      if (!coverage) return undefined;
      const requester = await this.employee(actor, coverage.requesterEmployeeId);
      return {
        coverageId: coverage.id,
        lines: [this.line(companyId, actor, { kind: "expired", subject: `covering ${shiftText(coverage.shift)} for ${firstName(requester?.name ?? "them")}` })],
      };
    }
    if (open.length === 1) return this.resolve(input, turn, open[0], answer.kind === "yes");

    // Several things are waiting on this person: ask which one, by number.
    for (const p of prompts) if (p.kind === "choose_prompt") this.store.closePrompt(companyId, p.id, "cancelled");
    const options: string[] = [];
    for (const p of open.slice(0, 9)) {
      const coverage = p.coverageId !== undefined ? this.store.coverage(companyId, p.coverageId) : undefined;
      if (!coverage) continue;
      const requester = await this.employee(actor, coverage.requesterEmployeeId);
      const candidate = coverage.candidateEmployeeId ? await this.employee(actor, coverage.candidateEmployeeId) : undefined;
      options.push(p.kind === "approve"
        ? `${firstName(candidate?.name ?? "Someone")} covering ${firstName(requester?.name ?? "")}'s ${shiftText(coverage.shift)}`
        : `cover ${firstName(requester?.name ?? "")}'s ${shiftText(coverage.shift)}`);
    }
    if (options.length < 2) return undefined;
    this.store.openPrompt(companyId, {
      conversationId, userId: actor.userId, kind: "choose_prompt", expiresLocal: `${turn.today}T23:59`,
      options: { promptIds: open.slice(0, options.length).map((p) => p.id), answer: answer.kind },
    });
    return { lines: [this.line(companyId, actor, { kind: "choose_prompt", options })] };
  }

  private async resolve(input: GroupTurnInput, turn: TurnCtx, prompt: GroupPrompt, yes: boolean) {
    const { actor, conversationId } = input;
    const companyId = actor.companyId;
    const coverage = prompt.coverageId !== undefined ? this.store.coverage(companyId, prompt.coverageId) : undefined;
    if (!coverage) {
      this.store.closePrompt(companyId, prompt.id, "cancelled");
      return undefined;
    }
    const roster = await this.opts.employees.listEmployees(turn.ctx);
    const requester = roster.find((e) => e.id === coverage.requesterEmployeeId);
    const candidate = coverage.candidateEmployeeId ? roster.find((e) => e.id === coverage.candidateEmployeeId) : undefined;
    if (!requester || !candidate) return undefined;
    const members = this.store.members(companyId, conversationId);
    const requesterOwner = { employeeId: requester.id, displayName: requester.name };
    const candidateOwner = { employeeId: candidate.id, displayName: candidate.name };

    if (prompt.kind === "confirm") {
      if (coverage.status !== "awaiting_person" || actor.employeeId !== candidate.id) return undefined;
      if (yes) {
        const manager = await this.manager(actor, members);
        const lines = [
          this.line(companyId, candidateOwner, { kind: "person_confirmed", candidate: this.person(candidate), requester: this.person(requester), shift: coverage.shift }),
          this.line(companyId, requesterOwner, {
            kind: "approval_request", manager: manager ? { employeeId: manager.employeeId ?? manager.userId, name: manager.displayName } : null,
            candidate: this.person(candidate), requester: this.person(requester), shift: coverage.shift,
          }),
        ];
        this.store.db.transaction(() => {
          this.store.updateCoverage(companyId, coverage, { status: "awaiting_manager", addBotMessages: lines.length });
          this.store.closePrompt(companyId, prompt.id, "answered");
          this.store.openPrompt(companyId, {
            conversationId, coverageId: coverage.id, userId: null, kind: "approve", expiresLocal: shiftStart(coverage.shift),
          });
        })();
        return { coverageId: coverage.id, lines };
      }
      // Declined: ask the next person in line, or hand it to the manager.
      const declined = this.line(companyId, candidateOwner, { kind: "person_declined", candidate: this.person(candidate) });
      return this.askNext(input, turn, coverage, roster, members, [declined], prompt);
    }

    // Manager approval.
    if (coverage.status !== "awaiting_manager" || actor.role !== "manager") return undefined;
    const managerOwner = { employeeId: actor.employeeId, userId: actor.userId, displayName: actor.displayName };
    if (yes) {
      const line = this.line(companyId, managerOwner, { kind: "approved", candidate: this.person(candidate), requester: this.person(requester), shift: coverage.shift });
      this.store.db.transaction(() => {
        this.store.updateCoverage(companyId, coverage, { status: "applied", addBotMessages: 1 });
        this.store.closeCoveragePrompts(companyId, coverage.id, "answered");
        this.opts.overrides.add(companyId, {
          coverageId: coverage.id, draftId: coverage.shift.draftId, shiftId: coverage.shift.shiftId,
          fromEmployeeId: requester.id, toEmployeeId: candidate.id,
        });
      })();
      return { coverageId: coverage.id, lines: [line] };
    }
    const line = this.line(companyId, managerOwner, { kind: "rejected", requester: this.person(requester), shift: coverage.shift });
    this.store.db.transaction(() => {
      this.store.updateCoverage(companyId, coverage, { status: "rejected", addBotMessages: 1 });
      this.store.closeCoveragePrompts(companyId, coverage.id, "answered");
    })();
    return { coverageId: coverage.id, lines: [line] };
  }

  private async askNext(
    input: GroupTurnInput, turn: TurnCtx, coverage: CoverageRequest, roster: Employee[], members: GroupMember[],
    lead: BotLine[], answered?: GroupPrompt,
  ) {
    const companyId = input.actor.companyId;
    const requester = roster.find((e) => e.id === coverage.requesterEmployeeId)!;
    const requesterOwner = { employeeId: requester.id, displayName: requester.name };
    const remaining = [...coverage.candidates];
    let next: { employee: Employee; member: GroupMember } | undefined;
    while (remaining.length && !next) {
      const id = remaining.shift()!;
      const member = members.find((m) => m.employeeId === id && m.botEnabled);
      const employee = roster.find((e) => e.id === id);
      if (member && employee) next = { employee, member };
    }
    const overBudget = coverage.botMessageCount + lead.length + 1 > MAX_LINES_PER_COVERAGE;
    if (next && !overBudget) {
      const ask = this.line(companyId, requesterOwner, { kind: "confirm_request", candidate: this.person(next.employee), requester: this.person(requester), shift: coverage.shift });
      const lines = [...lead, ask];
      this.store.db.transaction(() => {
        this.store.updateCoverage(companyId, coverage, {
          status: "awaiting_person", candidateEmployeeId: next!.employee.id, candidates: remaining, addBotMessages: lines.length,
        });
        if (answered) this.store.closePrompt(companyId, answered.id, "answered");
        this.store.openPrompt(companyId, {
          conversationId: coverage.conversationId, coverageId: coverage.id, userId: next!.member.userId, kind: "confirm",
          expiresLocal: shiftStart(coverage.shift),
        });
      })();
      return { coverageId: coverage.id, lines };
    }
    const manager = await this.manager(input.actor, members);
    const none = this.line(companyId, requesterOwner, {
      kind: "no_cover", requester: this.person(requester), shift: coverage.shift,
      manager: manager ? { employeeId: manager.employeeId ?? manager.userId, name: manager.displayName } : null,
    });
    const lines = [...lead, none];
    this.store.db.transaction(() => {
      this.store.updateCoverage(companyId, coverage, { status: "declined_all", candidateEmployeeId: null, candidates: [], addBotMessages: lines.length });
      this.store.closeCoveragePrompts(companyId, coverage.id, "cancelled");
    })();
    void turn;
    return { coverageId: coverage.id, lines };
  }

  // ── "never mind, I can make it" ──

  private async withdraw(input: GroupTurnInput, turn: TurnCtx) {
    if (!WITHDRAW.test(input.text)) return undefined;
    const { actor, conversationId } = input;
    const companyId = actor.companyId;
    // Also after nobody could cover: the manager was told it needs them, so tell them it doesn't.
    const open = this.store.coverages(companyId, conversationId, [...OPEN_COVERAGE, "declined_all"])
      .filter((c) => c.requesterUserId === actor.userId && c.shift.date >= turn.today);
    const coverage = open.at(-1);
    if (!coverage) return undefined;
    const requester = await this.employee(actor, coverage.requesterEmployeeId);
    if (!requester) return undefined;
    const line = this.line(companyId, { employeeId: requester.id, displayName: requester.name },
      { kind: "withdrawn", requester: this.person(requester), shift: coverage.shift });
    this.store.db.transaction(() => {
      this.store.updateCoverage(companyId, coverage, { status: "cancelled", candidateEmployeeId: null, addBotMessages: 1 });
      this.store.closeCoveragePrompts(companyId, coverage.id, "cancelled");
    })();
    return { coverageId: coverage.id, lines: [line] };
  }

  // ── "can't make Friday, can someone cover?" ──

  private async requestCoverage(input: GroupTurnInput, turn: TurnCtx) {
    const { actor } = input;
    if (!actor.employeeId || !COVER_ASK.test(input.text)) return undefined;
    const day = this.requestedDay(input, turn);
    if (!day) return undefined;
    const companyId = actor.companyId;
    const roster = await this.opts.employees.listEmployees(turn.ctx);
    const me = roster.find((e) => e.id === actor.employeeId);
    if (!me) return undefined;
    const owner = { employeeId: me.id, displayName: me.name };
    const draft = await this.opts.scheduling.getDraft(turn.ctx).catch(() => null);
    if (!draft) return { lines: [this.line(companyId, owner, { kind: "no_schedule" })] };

    const mine = draft.result.assignments
      .filter((a) => a.employeeIds.includes(me.id) && a.date >= turn.today)
      .filter((a) => day.date ? a.date === day.date : weekdayOf(a.date) === day.weekday)
      .filter((a) => !day.start || !day.end || (toMinutes(a.start) < toMinutes(day.end) && toMinutes(day.start) < toMinutes(a.end)))
      .sort((a, b) => a.date.localeCompare(b.date) || a.start.localeCompare(b.start));
    if (!mine.length) {
      const when = day.date ? `on ${shortDate(day.date)}` : `on ${cap(day.weekday!)}`;
      return { lines: [this.line(companyId, owner, { kind: "no_shift", requester: this.person(me), day: when })] };
    }
    const onDate = mine.filter((a) => a.date === mine[0].date);
    if (onDate.length > 1) {
      const shifts = onDate.slice(0, 9).map((a) => toShift(draft, a));
      this.store.openPrompt(companyId, {
        conversationId: input.conversationId, userId: actor.userId, kind: "choose_shift", expiresLocal: `${turn.today}T23:59`,
        options: { shifts, sourceMessageId: input.messageId },
      });
      return { lines: [this.line(companyId, owner, { kind: "choose_shift", shifts })] };
    }
    return this.startCoverage(input, turn, toShift(draft, onDate[0]), input.messageId);
  }

  /** The day the person asked cover for: the rules' reading of their text first, then a plain day word. */
  private requestedDay(input: GroupTurnInput, turn: TurnCtx): { date?: string; weekday?: string; start?: string; end?: string } | undefined {
    const own = (c: ExtractedConstraint) => c.employeeId === input.actor.employeeId && (c.date || c.weekday) &&
      (c.kind === "unavailable" || c.kind === "swap_or_cover");
    const c = input.reading?.constraints.find((x) => own(x) && x.kind === "unavailable") ?? input.reading?.constraints.find(own);
    if (c) return { ...(c.date ? { date: c.date } : { weekday: c.weekday }), ...(c.start ? { start: c.start } : {}), ...(c.end ? { end: c.end } : {}) };
    const word = DAY_WORD.exec(input.text)?.[1]?.toLowerCase();
    if (!word) return undefined;
    if (word === "today" || word === "tonight") return { date: turn.today };
    if (word === "tomorrow") return { date: addDays(turn.today, 1) };
    const weekday = WEEKDAYS.find((d) => d.startsWith(word.slice(0, 3)));
    return weekday ? { weekday } : undefined;
  }

  private async startCoverage(input: GroupTurnInput, turn: TurnCtx, shift: CoverageShift, sourceMessageId: string) {
    const { actor, conversationId } = input;
    const companyId = actor.companyId;
    const roster = await this.opts.employees.listEmployees(turn.ctx);
    const me = roster.find((e) => e.id === actor.employeeId)!;
    const owner = { employeeId: me.id, displayName: me.name };
    const existing = this.store.coverages(companyId, conversationId, OPEN_COVERAGE)
      .find((c) => c.requesterEmployeeId === me.id && c.shift.shiftId === shift.shiftId && c.shift.draftId === shift.draftId);
    if (existing) return { coverageId: existing.id, lines: [this.line(companyId, owner, { kind: "already_asking", requester: this.person(me), shift })] };

    const draft = await this.opts.scheduling.getDraft(turn.ctx, shift.draftId);
    const assignment = draft?.result.assignments.find((a) => a.shiftId === shift.shiftId);
    if (!draft || !assignment) return { lines: [this.line(companyId, owner, { kind: "no_schedule" })] };

    // Every other member's assistant answers for its person.
    const members = this.store.members(companyId, conversationId)
      .filter((m) => m.botEnabled && m.employeeId && m.employeeId !== me.id);
    const answers: { employee: Employee; member: GroupMember; result: Assessment; hours: number }[] = [];
    for (const member of members) {
      const employee = roster.find((e) => e.id === member.employeeId);
      // People who are never scheduled (an owner with no hours) don't weigh in on coverage.
      if (!employee || employee.maxHours <= 0 || !employee.availability.length) continue;
      const constraints = await this.constraintsOf(actor, member, employee, roster, turn);
      const result = await assessCover({ employee, shift: assignment, replacing: me.id, draft, roster, constraints });
      answers.push({ employee, member, result, hours: draft.result.hoursByEmployee.find((h) => h.employeeId === employee.id)?.hours ?? 0 });
    }
    const rank = { yes: 0, maybe: 1, no: 2 } as const;
    answers.sort((a, b) => rank[a.result.answer] - rank[b.result.answer] || a.hours - b.hours || a.employee.name.localeCompare(b.employee.name));
    const candidates = answers.filter((a) => a.result.answer !== "no").map((a) => a.employee.id);

    const lines: BotLine[] = [this.line(companyId, owner, { kind: "coverage_request", requester: this.person(me), shift })];
    const shown = answers.length > 4 ? answers.slice(0, 3) : answers;
    for (const a of shown) {
      lines.push(this.line(companyId, { employeeId: a.employee.id, displayName: a.employee.name },
        { kind: "availability_answer", person: this.person(a.employee), answer: a.result.answer, reason: a.result.reason }));
    }
    const hidden = answers.length - shown.length;
    if (hidden > 0) lines.push(this.line(companyId, owner, { kind: "others_unavailable", count: hidden }));

    const coverage = this.store.createCoverage(companyId, {
      conversationId, sourceMessageId, requesterUserId: actor.userId, requesterEmployeeId: me.id, shift,
      status: "asking", candidates,
    });
    const allMembers = this.store.members(companyId, conversationId);
    return this.askNext(input, turn, coverage, roster, allMembers, lines);
  }

  /** A member's own scheduling constraints, read from their recent staff texts by the same rules. */
  private async constraintsOf(asker: Actor, member: GroupMember, employee: Employee, roster: Employee[], turn: TurnCtx): Promise<ExtractedConstraint[]> {
    if (!this.opts.staffTexts) return [];
    const from = new Date(turn.now.getTime() - STAFF_TEXT_DAYS * 86_400_000).toISOString();
    const texts = this.opts.staffTexts.list(asker.companyId, { from, to: new Date(turn.now.getTime() + 1).toISOString() })
      .filter((t) => t.employeeId === employee.id);
    const author: Actor = {
      userId: member.userId, companyId: asker.companyId, role: member.role === "manager" ? "manager" : "employee",
      displayName: member.displayName, employeeId: employee.id,
    };
    const out: ExtractedConstraint[] = [];
    for (const t of texts) {
      const reading = await classifyStaffText({
        text: t.text, sentAt: t.sentAt, actor: author, speaker: employee, roster, timezone: turn.timezone, now: new Date(t.sentAt),
      });
      out.push(...reading.constraints.filter((c) => c.employeeId === employee.id));
    }
    return out;
  }

  // ── "Jordan's assistant, is Jordan free Friday?" ──

  private async addressedQuestion(input: GroupTurnInput, turn: TurnCtx) {
    const m = ADDRESSED.exec(input.text.trim());
    if (!m) return undefined;
    const { actor, conversationId } = input;
    const companyId = actor.companyId;
    const members = this.store.members(companyId, conversationId);
    const target = findMember(members, m[1]);
    if (!target?.employeeId || !target.botEnabled) return undefined;
    const roster = await this.opts.employees.listEmployees(turn.ctx);
    const employee = roster.find((e) => e.id === target.employeeId);
    if (!employee) return undefined;
    const owner = { employeeId: employee.id, displayName: employee.name };
    const question = m[2].trim();

    // Your own assistant can do anything you can (same tools, same permissions).
    if (target.userId === actor.userId && this.opts.ownerTurn && question) {
      const reply = (await this.opts.ownerTurn(actor, { conversationId, messageId: input.messageId, text: question })).trim();
      if (!reply) return undefined;
      return { lines: [this.line(companyId, owner, { kind: "owner_reply", text: reply.slice(0, 1500) })] };
    }

    // Anyone else gets only what the assistant shares in public: free or not, on a day.
    const word = DAY_WORD.exec(question)?.[1]?.toLowerCase();
    if (!word) return { lines: [this.line(companyId, owner, { kind: "ask_day", person: this.person(employee) })] };
    const date = word === "today" || word === "tonight" ? turn.today : word === "tomorrow" ? addDays(turn.today, 1) : nextDate(turn.today, word);
    const draft = await this.opts.scheduling.getDraft(turn.ctx).catch(() => null);
    const status = await this.dayStatus(actor, target, employee, roster, date, draft, turn);
    return { lines: [this.line(companyId, owner, { kind: "day_status", person: this.person(employee), day: shortDate(date), ...status })] };
  }

  private async dayStatus(asker: Actor, member: GroupMember, e: Employee, roster: Employee[], date: string, draft: ScheduleDraft | null, turn: TurnCtx):
    Promise<{ status: "working" | "free" | "not_available" | "maybe"; hours?: string }> {
    const range = (s: string, t: string) => `${timeLabel(s)}–${timeLabel(t)}`;
    const shifts = draft?.result.assignments.filter((a) => a.date === date && a.employeeIds.includes(e.id)) ?? [];
    if (shifts.length) return { status: "working", hours: shifts.map((s) => range(s.start, s.end)).join(" and ") };
    const day = weekdayOf(date);
    if (e.approvedTimeOff?.some((t) => t.date === date)) return { status: "not_available" };
    const windows = e.availability.filter((w) => w.day === day);
    if (!windows.length) return { status: "not_available" };
    const said = (await this.constraintsOf(asker, member, e, roster, turn))
      .filter((c) => c.kind === "unavailable" && (c.date ? c.date === date : c.weekday === day));
    if (said.some((c) => c.status === "apply")) return { status: "not_available" };
    if (said.length) return { status: "maybe" };
    return { status: "free", hours: windows.map((w) => range(w.start, w.end)).join(" and ") };
  }

  // ── helpers ──

  private async employee(actor: Actor, id: string): Promise<Employee | undefined> {
    return (await this.opts.employees.listEmployees(serviceContext(actor))).find((e) => e.id === id);
  }

  /** The manager to ask: one who is in this group, else the company's first manager account. */
  private async manager(actor: Actor, members: GroupMember[]): Promise<{ userId: string; employeeId?: string; displayName: string } | undefined> {
    const inGroup = members.find((m) => m.role === "manager");
    if (inGroup) return inGroup;
    const all = await this.opts.identities.list(actor.companyId).catch(() => []);
    return all.find((a) => a.companyId === actor.companyId && a.role === "manager");
  }

  private log(line: string) {
    this.opts.log?.(line);
  }
}

type TurnCtx = Awaited<ReturnType<GroupCoordinator["turnContext"]>>;

function serviceContext(actor: Actor): ServiceContext {
  return { companyId: actor.companyId, actor: { userId: actor.userId, role: actor.role, employeeId: actor.employeeId } };
}

function findMember(members: GroupMember[], name: string | undefined): GroupMember | undefined {
  if (!name) return undefined;
  const n = name.toLowerCase();
  return members.find((m) => firstName(m.displayName).toLowerCase() === n);
}

function toShift(draft: ScheduleDraft, a: ShiftAssignment): CoverageShift {
  return { draftId: draft.id, shiftId: a.shiftId, date: a.date, start: a.start, end: a.end, ...(a.label ? { label: a.label } : {}) };
}

/** A confirmation or approval stops counting once the shift has started. */
const shiftStart = (s: CoverageShift) => `${s.date}T${s.start}`;

function nextDate(today: string, word: string): string {
  const weekday = WEEKDAYS.find((d) => d.startsWith(word.slice(0, 3)))!;
  let d = today;
  while (weekdayOf(d) !== weekday) d = addDays(d, 1);
  return d;
}

function timeLabel(t: string): string {
  const [h, m] = t.split(":").map(Number);
  const suffix = h >= 12 && h < 24 ? "pm" : "am";
  const hour = h % 12 === 0 ? 12 : h % 12;
  return `${hour}${m ? `:${String(m).padStart(2, "0")}` : ""}${suffix}`;
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
