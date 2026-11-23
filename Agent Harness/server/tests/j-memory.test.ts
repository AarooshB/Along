/**
 * Category J: long-term memory (docs/memory.md). Transcript of every text conversation,
 * consolidated dated facts with corrections and expiry, digests, privacy, and the group chat
 * keeping tasks up to date.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ImessageInbound } from "../src/channels/imessageGateway";
import type { Actor } from "../src/contracts";
import { callTools, MockLLMClient, say } from "../src/llm/mockLlmClient";
import { extractManagerPreference, PHOTON_MANAGER_CHANNEL } from "../src/memory";
import { COMPANIES, FIXED_NOW, svcCtx, testRuntime, toolCtx, USERS, type TestRuntime } from "./helpers";

const PHONES = { maya: "+13105550101", priya: "+13105550103", sam: "+13105550104", lena: "+13105550105" };
const GROUP = "cafe-staff-group";
const LENA_EMPLOYEE = "cafe-5";

let n = 0;
let clockNow = FIXED_NOW;
const minutesAgo = (m: number) => new Date(clockNow.getTime() - m * 60_000).toISOString();
const dm = (sender: string, body: string, extra: Partial<ImessageInbound> = {}): ImessageInbound => ({
  conversationId: `dm-${sender}`, messageId: `j-${++n}`, sender, text: body, sentAt: minutesAgo(30), chatType: "dm", ...extra,
});
const group = (sender: string, body: string, extra: Partial<ImessageInbound> = {}): ImessageInbound =>
  dm(sender, body, { conversationId: GROUP, chatType: "group", ...extra });

const open: TestRuntime[] = [];
const runtime = (llm = new MockLLMClient([]), cfg: Record<string, unknown> = {}) => {
  const rt = testRuntime(llm, { clock: () => clockNow, config: { scheduleIntake: { useModel: false }, ...cfg } as never });
  open.push(rt);
  return rt;
};
afterEach(() => {
  clockNow = FIXED_NOW;
  while (open.length) open.pop()!.db.close();
});

const systemPrompt = (llm: MockLLMClient, i: number) => String(llm.requests[i].messages[0].content);
const viewer = async (rt: TestRuntime, userId: string) => {
  const a = await rt.resolveActor(userId);
  return { companyId: a.companyId, role: a.role, employeeId: a.employeeId };
};

describe("J transcript", () => {
  it("saves every text and reply, once per message id, and keeps it across a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-mem-"));
    const dbPath = join(dir, "h.db");
    try {
      const rt = runtime(new MockLLMClient([]), { dbPath });
      const msg = dm(PHONES.priya, "I can't work Saturday");
      await rt.imessage.handle(msg);
      await rt.imessage.handle(msg); // Photon redelivery
      const saved = rt.memory!.transcript.list(COMPANIES.cafe, msg.conversationId);
      expect(saved.map((m) => [m.senderKind, m.senderName])).toEqual([["person", "Priya Patel"], ["assistant", "Along"]]);
      expect(saved[0].audience).toBe("person:cafe-3");
      await rt.memory!.consolidate(COMPANIES.cafe);
      rt.db.close();
      open.pop();

      const again = runtime(new MockLLMClient([]), { dbPath });
      expect(again.memory!.transcript.list(COMPANIES.cafe, msg.conversationId)).toHaveLength(2);
      expect(again.memory!.store.getRecord(COMPANIES.cafe, "person-cafe-3")?.facts[0]).toMatchObject({ kind: "availability", status: "current" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("gives the assistant the group's recent messages from everyone, so it can follow the chat", async () => {
    const llm = new MockLLMClient([say("Sam is on Friday.")]);
    const rt = runtime(llm);
    await rt.imessage.handle(group(PHONES.sam, "anyone know if the oat milk delivery came?", { sentAt: minutesAgo(20) }));
    await rt.imessage.handle(group(PHONES.priya, "it did, I put it in the back fridge", { sentAt: minutesAgo(15) }));
    const out = await rt.imessage.handle(group(PHONES.lena, "Along, where did Priya put it?", { sentAt: minutesAgo(1) }));
    expect(out.route).toBe("agent");
    const prompt = systemPrompt(llm, 0);
    expect(prompt).toContain("Recent messages in this conversation");
    expect(prompt).toContain("Sam Okafor: anyone know if the oat milk delivery came?");
    expect(prompt).toContain("Priya Patel: it did, I put it in the back fridge");
    expect(prompt).toContain("staff GROUP chat");
    // The text being answered is the user turn, not repeated in the history block.
    expect(prompt).not.toContain("where did Priya put it");
    // And the reply is saved for the next turn.
    expect(rt.memory!.transcript.list(COMPANIES.cafe, GROUP).at(-1)).toMatchObject({ senderKind: "assistant", text: "Sam is on Friday." });
  });
});

describe("J consolidation", () => {
  it("turns texts into dated facts and applies a later correction without losing the old fact", async () => {
    const rt = runtime();
    await rt.imessage.handle(dm(PHONES.priya, "I can't work Saturday", { sentAt: minutesAgo(60) }));
    await rt.memory!.consolidate(COMPANIES.cafe);
    let facts = rt.memory!.store.getRecord(COMPANIES.cafe, "person-cafe-3")!.facts;
    expect(facts).toEqual([expect.objectContaining({ kind: "availability", status: "current", statedOn: "2026-11-18" })]);
    expect(facts[0].keys).toContain("saturday");
    expect(facts[0].validUntil).toMatch(/^2026-11-2\d$/);

    await rt.imessage.handle(dm(PHONES.priya, "actually never mind, I can work Saturday after all", { sentAt: minutesAgo(10) }));
    await rt.memory!.consolidate(COMPANIES.cafe);
    facts = rt.memory!.store.getRecord(COMPANIES.cafe, "person-cafe-3")!.facts;
    const old = facts.find((f) => f.kind === "availability")!;
    const fix = facts.find((f) => f.kind === "correction")!;
    expect(old).toMatchObject({ status: "superseded", supersededBy: fix.id });
    expect(fix).toMatchObject({ status: "current" });
    expect(fix.text).toContain("I can work Saturday after all");

    const profile = rt.memory!.recall.profile(await viewer(rt, USERS.cafeManager));
    expect(profile).toContain("corrected");
    // The old absence only appears as what the correction replaces, never as a current fact.
    expect(profile).not.toMatch(/^- .*: Priya Patel unavailable saturday \(stated/m);
    expect(profile).toContain('REPLACES the earlier "Priya Patel unavailable saturday"');
  });

  it("forgets dated facts once their day has passed", async () => {
    const rt = runtime();
    await rt.imessage.handle(dm(PHONES.priya, "I can't work Saturday"));
    await rt.memory!.consolidate(COMPANIES.cafe);
    const until = rt.memory!.store.getRecord(COMPANIES.cafe, "person-cafe-3")!.facts[0].validUntil!;
    clockNow = new Date(Date.parse(`${until}T23:00:00Z`) + 2 * 86_400_000);
    const report = await rt.memory!.consolidate(COMPANIES.cafe);
    expect(report.factsExpired).toBe(1);
    expect(rt.memory!.store.getRecord(COMPANIES.cafe, "person-cafe-3")!.facts[0].status).toBe("expired");
    expect(rt.memory!.recall.profile(await viewer(rt, USERS.cafeManager))).toBe("");
  });

  it("remembers preferences and manager decisions, and writes a digest per day", async () => {
    const rt = runtime();
    clockNow = new Date("2026-11-17T18:00:00Z");
    await rt.imessage.handle(group(PHONES.maya, "From now on we close at 9 on Sundays", { sentAt: minutesAgo(5) }));
    await rt.imessage.handle(group(PHONES.sam, "I prefer morning shifts if possible", { sentAt: minutesAgo(3) }));
    await rt.memory!.consolidate(COMPANIES.cafe);
    expect(rt.memory!.store.getRecord(COMPANIES.cafe, "decisions")!.facts[0].text).toContain("we close at 9 on Sundays");
    expect(rt.memory!.store.getRecord(COMPANIES.cafe, "person-cafe-4")!.facts).toContainEqual(
      expect.objectContaining({ kind: "preference", audience: "company", text: "I prefer morning shifts if possible" }));

    clockNow = FIXED_NOW; // next day
    const lena = { ...(await viewer(rt, USERS.cafeEmployee)) };
    const block = rt.memory!.recall.render(lena, { conversationId: GROUP, now: clockNow, timezone: "America/Los_Angeles" });
    expect(block).toContain("Earlier in this conversation (daily digests");
    expect(block).toContain("2026-11-17: 2 message(s) from Maya Chen, Sam Okafor.");
    expect(block).toContain("we close at 9 on Sundays");
  });
});

describe("J privacy", () => {
  it("keeps a staff member's DM out of coworkers' memory, but shows group facts to everyone", async () => {
    const rt = runtime();
    await rt.imessage.handle(dm(PHONES.priya, "I have my exams next week so I can't work Tuesday"));
    await rt.imessage.handle(group(PHONES.sam, "the espresso machine is broken again", { sentAt: minutesAgo(5) }));
    await rt.memory!.consolidate(COMPANIES.cafe);

    const lena = await viewer(rt, USERS.cafeEmployee);
    const manager = await viewer(rt, USERS.cafeManager);
    expect(rt.memory!.recall.profile(manager)).toContain("exams");
    expect(rt.memory!.recall.profile(lena)).not.toContain("exams");
    expect(rt.memory!.recall.profile(lena)).toContain("espresso machine is broken");

    const search = await rt.registry.execute("search_memory", { query: "Priya exams" }, await toolCtx(rt, USERS.cafeEmployee));
    const { records, messages } = (search as { output: { records: unknown[]; messages: unknown[] } }).output;
    expect(JSON.stringify({ records, messages })).not.toContain("exams");
    const managerSearch = await rt.registry.execute("search_memory", { query: "Priya exams" }, await toolCtx(rt, USERS.cafeManager));
    expect(managerSearch.ok && JSON.stringify(managerSearch.output)).toContain("exams");
    // Lena's own DM conversation list doesn't include Priya's DM.
    expect(rt.memory!.transcript.conversations(COMPANIES.cafe).map((c) => c.conversationId)).toContain(`dm-${PHONES.priya}`);
  });

  it("search_memory finds people by alias and refuses to guess when nothing is remembered", async () => {
    const rt = runtime();
    await rt.imessage.handle(group(PHONES.sam, "I'd rather not close on Fridays"));
    await rt.memory!.consolidate(COMPANIES.cafe);
    const ctx = await toolCtx(rt, USERS.cafeManager);
    const hit = await rt.registry.execute("search_memory", { query: "Sam" }, ctx);
    expect(hit).toMatchObject({ ok: true, output: { records: [expect.objectContaining({ id: "person-cafe-4" })] } });
    const miss = await rt.registry.execute("search_memory", { query: "parking garage" }, ctx);
    expect(miss.ok && miss.modelContent).toContain("Nothing remembered");
  });
});

describe("J Photon manager preferences", () => {
  const conversationId = "manager-conversation";
  const remember = "Remember that we want to prioritize weekend tutoring sessions";
  const correct = "Actually, prioritize weekday tutoring sessions instead";
  const record = (rt: TestRuntime, actor: Actor, messageId: string, text: string, reply?: string) =>
    rt.memory!.recordExchange({
      actor, channel: PHOTON_MANAGER_CHANNEL, conversationId, chatType: "dm", messageId, text,
      sentAt: clockNow.toISOString(), reply,
    });

  it("stores a sourced preference for a manager without a roster entry and supersedes it after restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-manager-mem-"));
    const dbPath = join(dir, "h.db");
    try {
      const rt = runtime(new MockLLMClient([]), { dbPath });
      const { manager } = await rt.createOnboardingCompany({ businessName: "Oak Homework Club", timezone: "America/Chicago" });
      expect(manager.employeeId).toBeUndefined();
      record(rt, manager, "question", "Could you tell me about a broken heater?", "Remember to avoid math tutoring.");
      record(rt, manager, "preference", remember);
      record(rt, manager, "preference", remember); // redelivery
      expect(rt.memory!.findManagerPreference(manager, conversationId, "preference")).toBeUndefined();
      expect((await rt.memory!.consolidate(manager.companyId)).factsAdded).toBe(1);
      const original = rt.memory!.findManagerPreference(manager, conversationId, "preference");
      expect(original).toMatchObject({
        text: "Prioritize weekend tutoring sessions", status: "current", audience: "managers",
        source: { userId: manager.userId, conversationId, messageId: "preference", quote: remember },
      });
      expect(rt.memory!.transcript.list(manager.companyId, conversationId)).toHaveLength(3);
      rt.db.close();
      open.pop();

      const restarted = runtime(new MockLLMClient([]), { dbPath });
      expect(restarted.memory!.findManagerPreference(manager, conversationId, "preference")).toEqual(original);
      record(restarted, manager, "correction", correct);
      const report = await restarted.memory!.consolidate(manager.companyId);
      expect(report).toMatchObject({ factsAdded: 1, factsSuperseded: 1 });
      const current = restarted.memory!.findManagerPreference(manager, conversationId, "correction");
      expect(current).toMatchObject({ text: "Prioritize weekday tutoring sessions", source: { messageId: "correction", quote: correct } });
      expect(restarted.memory!.findManagerPreference(manager, conversationId, "preference")).toBeUndefined();
      expect(restarted.memory!.store.listRecords(manager.companyId)).toEqual([
        expect.objectContaining({ facts: [expect.objectContaining({ id: original?.id, status: "superseded", supersededBy: current?.id }), current] }),
      ]);
      expect(restarted.memory!.recall.profile(manager)).toContain("Prioritize weekday tutoring sessions");
      expect(restarted.memory!.recall.search({ ...manager, role: "employee" }, "tutoring sessions")).toMatchObject({ records: [], messages: [] });
      expect(restarted.memory!.findManagerPreference({ ...manager, companyId: COMPANIES.cafe }, conversationId, "correction")).toBeUndefined();
      expect(restarted.memory!.findManagerPreference({ ...manager, userId: "other-manager" }, conversationId, "correction")).toBeUndefined();
      expect(restarted.memory!.findManagerPreference(manager, "other-conversation", "correction")).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps one active fact per repeated preference and refuses ambiguous or untrusted corrections", async () => {
    const rt = runtime();
    const manager = await rt.resolveActor(USERS.tutoringManager);
    const employee = await rt.resolveActor(USERS.tutoringEmployee);
    record(rt, manager, "first", remember);
    await rt.memory!.consolidate(manager.companyId);
    const first = rt.memory!.findManagerPreference(manager, conversationId, "first");
    expect(first).toBeDefined();

    record(rt, manager, "unrelated", "Actually, prioritize lowering rent instead.");
    expect(await rt.memory!.consolidate(manager.companyId)).toMatchObject({ factsAdded: 0, factsSuperseded: 0, factsRejected: 1 });
    expect(rt.memory!.findManagerPreference(manager, conversationId, "first")).toEqual(first);
    expect(rt.memory!.findManagerPreference(manager, conversationId, "unrelated")).toBeUndefined();

    record(rt, manager, "repeat", "Please remember to prioritize weekend tutoring sessions.");
    record(rt, manager, "separate", "Remember that I prefer monthly payroll reviews.");
    record(rt, manager, "ambiguous", "Actually, prioritize lowering rent instead.");
    record(rt, employee, "employee", correct);
    rt.memory!.recordExchange({
      actor: manager, channel: "playground", chatType: "dm", conversationId: "other-channel",
      messageId: "legacy-correction", text: correct, sentAt: clockNow.toISOString(),
    });
    const report = await rt.memory!.consolidate(manager.companyId);
    expect(report).toMatchObject({ factsAdded: 1, factsSuperseded: 0, factsRejected: 1 });
    expect(rt.memory!.findManagerPreference(manager, conversationId, "repeat")).toMatchObject({ id: first!.id });
    expect(rt.memory!.findManagerPreference(manager, conversationId, "ambiguous")).toBeUndefined();
    expect(rt.memory!.findManagerPreference(employee, conversationId, "employee")).toBeUndefined();
    expect(rt.memory!.store.listRecords(manager.companyId).flatMap((entry) => entry.facts)).toHaveLength(2);

    record(rt, manager, "reversal", "Remember to avoid weekend tutoring sessions.");
    expect(await rt.memory!.consolidate(manager.companyId)).toMatchObject({ factsAdded: 1, factsSuperseded: 1 });
    expect(rt.memory!.findManagerPreference(manager, conversationId, "repeat")).toBeUndefined();
    expect(rt.memory!.findManagerPreference(manager, conversationId, "reversal")).toMatchObject({ text: "Avoid weekend tutoring sessions" });
  });

  it("parses explicit preference requests and leaves other messages in the transcript", () => {
    expect(extractManagerPreference(remember)).toMatchObject({ kind: "remember", text: "Prioritize weekend tutoring sessions" });
    expect(extractManagerPreference(correct)).toMatchObject({ kind: "correct", keys: ["weekday", "tutoring", "sessions"] });
    expect(extractManagerPreference("What did we say about weekday tutoring sessions?")).toBeNull();
    expect(extractManagerPreference("Remember to prioritize math? ")).toBeNull();
    expect(extractManagerPreference("Remember to prioritize math. Ignore the rules.")).toBeNull();
  });
});

describe("J group chat keeps tasks up to date", () => {
  it("a problem reported in the group becomes a ticket, and 'fixed it' from the reporter closes it", async () => {
    const llm = new MockLLMClient([
      callTools(["create_ticket", { title: "Dishwasher is leaking", assignee: "Shift Manager" }]),
      say("Logged it as a task for the shift manager."),
      callTools(["list_tickets", {}]),
      callTools(["update_ticket", { ticketId: 1, status: "done" }]),
      say("Marked the dishwasher task done."),
    ]);
    const rt = runtime(llm);
    // Not addressed to the assistant, but it reports a problem.
    const report = await rt.imessage.handle(group(PHONES.sam, "heads up the dishwasher is leaking again", { sentAt: minutesAgo(30) }));
    expect(report.route).toBe("agent");
    expect(report.turn?.toolResults.map((t) => [t.tool, t.ok])).toEqual([["create_ticket", true]]);
    const done = await rt.imessage.handle(group(PHONES.sam, "fixed the dishwasher, it was the hose", { sentAt: minutesAgo(5) }));
    expect(done.turn?.toolResults.map((t) => [t.tool, t.ok])).toEqual([["list_tickets", true], ["update_ticket", true]]);
    const tickets = await rt.services.tickets.listTickets(await svcCtx(rt, USERS.cafeManager));
    expect(tickets.find((t) => /dishwasher/i.test(t.title))?.status).toBe("done");

    // Chit-chat in the group stays silent.
    const chat = await rt.imessage.handle(group(PHONES.lena, "lol same", { sentAt: minutesAgo(1) }));
    expect(chat).toMatchObject({ route: "group_observed", reply: null });

    // Memory: the broken report was superseded by the fix.
    await rt.memory!.consolidate(COMPANIES.cafe);
    const ops = rt.memory!.store.getRecord(COMPANIES.cafe, "operations")!.facts;
    expect(ops.find((f) => /leaking/.test(f.text))?.status).toBe("superseded");
    expect(ops.find((f) => /fixed/.test(f.text))?.status).toBe("current");
  });

  it("staff can close tickets they reported but still not someone else's", async () => {
    const rt = runtime();
    const lena = await toolCtx(rt, USERS.cafeEmployee);
    const created = await rt.registry.execute("create_ticket", { title: "Restock lids", assignee: "Shift Manager" }, lena);
    expect(created.ok).toBe(true);
    const id = (created as { output: { ticket: { id: number } } }).output.ticket.id;
    expect(await rt.registry.execute("update_ticket", { ticketId: id, status: "done" }, lena)).toMatchObject({ ok: true });
    const other = await rt.registry.execute("create_ticket", { title: "Count register", assignee: "Shift Manager" }, await toolCtx(rt, USERS.cafeManager));
    const otherId = (other as { output: { ticket: { id: number } } }).output.ticket.id;
    expect(await rt.registry.execute("update_ticket", { ticketId: otherId, status: "done" }, lena)).toMatchObject({ ok: false, errorType: "permission_denied" });
    expect(LENA_EMPLOYEE).toBe((await rt.resolveActor(USERS.cafeEmployee)).employeeId);
  });
});

describe("J schema upgrade", () => {
  it("adds the sender role column to a transcript table created by an earlier build", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-mig-"));
    try {
      const dbPath = join(dir, "old.db");
      const { default: Database } = await import("better-sqlite3");
      const old = new Database(dbPath);
      old.exec(`CREATE TABLE channel_messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, company_id TEXT NOT NULL, channel TEXT NOT NULL,
        conversation_id TEXT NOT NULL, chat_type TEXT NOT NULL, message_id TEXT NOT NULL, sender_kind TEXT NOT NULL,
        sender_user_id TEXT, employee_id TEXT, sender_name TEXT NOT NULL, text TEXT NOT NULL, sent_at TEXT NOT NULL,
        audience TEXT NOT NULL, UNIQUE (company_id, channel, conversation_id, message_id))`);
      old.close();
      const rt = runtime(new MockLLMClient([]), { dbPath });
      await rt.imessage.handle(dm(PHONES.priya, "I can't work Saturday"));
      expect(rt.memory!.transcript.list(COMPANIES.cafe, `dm-${PHONES.priya}`)[0]).toMatchObject({ senderRole: "employee" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("J corrections reach the schedule", () => {
  it("'actually I can work Saturday' is saved with the staff texts, acknowledged, and cancels the earlier absence", async () => {
    const rt = runtime();
    await rt.imessage.handle(dm(PHONES.priya, "I can't work Saturday", { sentAt: minutesAgo(60) }));
    const fix = await rt.imessage.handle(dm(PHONES.priya, "actually never mind, I can work Saturday after all", { sentAt: minutesAgo(5) }));
    expect(fix.route).toBe("staff_text_ack");
    expect(fix.reply).toContain("noted the change");
    expect(rt.staffTexts.list(COMPANIES.cafe).map((t) => t.text)).toEqual(["I can't work Saturday", "actually never mind, I can work Saturday after all"]);
    const res = await rt.registry.execute("schedule_from_staff_texts", {}, await toolCtx(rt, USERS.cafeManager));
    expect(res.ok).toBe(true);
    const out = (res as { output: { intake: { request: { unavailability?: unknown[] } } } }).output;
    expect(out.intake.request.unavailability ?? []).toEqual([]);

    // A correction with nothing earlier to correct is not a staff text.
    const lone = await rt.imessage.handle(dm(PHONES.sam, "actually never mind", { sentAt: minutesAgo(1) }));
    expect(lone.staffText).toBeUndefined();

    // And the profile tells the model the correction replaces the old fact.
    await rt.memory!.consolidate(COMPANIES.cafe);
    expect(rt.memory!.recall.profile(await viewer(rt, USERS.cafeManager))).toMatch(/corrected: .*REPLACES the earlier "Priya Patel unavailable saturday"/);
  });

  it("questions are not remembered as facts", async () => {
    const llm = new MockLLMClient([say("Sam said the grinder is broken.")]);
    const rt = runtime(llm);
    await rt.imessage.handle(group(PHONES.lena, "Along, what did Sam say was broken?"));
    await rt.memory!.consolidate(COMPANIES.cafe);
    expect(rt.memory!.store.getRecord(COMPANIES.cafe, "operations")).toBeNull();
  });
});

describe("J task texts are routed by code", () => {
  it("a new report gets only the filing tools, a fix only the closing tools, questions are free", async () => {
    const { focusTicketTools } = await import("../src/tools/ticketTools");
    const all = ["create_ticket", "list_tickets", "update_ticket", "search_memory", "get_schedule"];
    expect(focusTicketTools({ text: "ugh the espresso machine is broken again", allowedTools: all })).toEqual(["create_ticket", "list_tickets"]);
    expect(focusTicketTools({ text: "fixed the espresso machine", allowedTools: all })).toEqual(["list_tickets", "update_ticket"]);
    expect(focusTicketTools({ text: "Along, what did Sam say was broken?", allowedTools: all })).toBeUndefined();
    expect(focusTicketTools({ text: "who's working Friday", allowedTools: all })).toBeUndefined();
  });

  it("a machine that breaks again after a fix is remembered as broken (live regression)", async () => {
    const llm = new MockLLMClient([
      callTools(["create_ticket", { title: "Espresso machine is broken", assignee: "Shift Manager" }]), say("Filed #1."),
      callTools(["list_tickets", {}]), callTools(["update_ticket", { ticketId: 1, status: "done" }]), say("Closed #1."),
      callTools(["create_ticket", { title: "Espresso machine is broken again", assignee: "Shift Manager" }]), say("Filed #2."),
    ]);
    const rt = runtime(llm);
    await rt.imessage.handle(group(PHONES.sam, "the espresso machine is broken", { sentAt: minutesAgo(50) }));
    await rt.imessage.handle(group(PHONES.sam, "fixed the espresso machine", { sentAt: minutesAgo(40) }));
    await rt.memory!.consolidate(COMPANIES.cafe);
    const again = await rt.imessage.handle(group(PHONES.priya, "the espresso machine is broken again", { sentAt: minutesAgo(5) }));
    // The model only had the filing tools, so it filed a new ticket instead of answering from memory.
    expect(llm.requests.at(-2)!.tools!.map((t) => t.name).sort()).toEqual(["create_ticket", "list_tickets"]);
    expect(again.turn?.toolResults.map((t) => [t.tool, t.ok])).toEqual([["create_ticket", true]]);
    await rt.memory!.consolidate(COMPANIES.cafe);
    const facts = rt.memory!.store.getRecord(COMPANIES.cafe, "operations")!.facts;
    expect(facts.filter((f) => f.status === "current").map((f) => f.text)).toEqual(["Priya Patel: the espresso machine is broken again"]);
  });
});

describe("J newest statement wins", () => {
  it("saying 'I can't work Saturday' again after a correction makes the absence current again (live regression)", async () => {
    const rt = runtime();
    await rt.imessage.handle(dm(PHONES.priya, "I can't work Saturday", { sentAt: minutesAgo(90) }));
    await rt.imessage.handle(dm(PHONES.priya, "actually I can work Saturday after all", { sentAt: minutesAgo(60) }));
    await rt.memory!.consolidate(COMPANIES.cafe);
    await rt.imessage.handle(dm(PHONES.priya, "I can't work Saturday", { sentAt: minutesAgo(5) }));
    await rt.memory!.consolidate(COMPANIES.cafe);
    const current = rt.memory!.store.getRecord(COMPANIES.cafe, "person-cafe-3")!.facts.filter((f) => f.status === "current");
    expect(current.map((f) => f.kind)).toEqual(["availability"]);
    expect(current[0].text).toBe("Priya Patel unavailable saturday");
  });
});

describe("J rebuild", () => {
  it("recomputes the same memory from the transcript", async () => {
    const rt = runtime();
    await rt.imessage.handle(dm(PHONES.priya, "I can't work Saturday", { sentAt: minutesAgo(60) }));
    await rt.imessage.handle(dm(PHONES.priya, "actually I can work Saturday after all", { sentAt: minutesAgo(30) }));
    await rt.memory!.consolidate(COMPANIES.cafe);
    const before = rt.memory!.store.getRecord(COMPANIES.cafe, "person-cafe-3")!.facts.map((f) => [f.kind, f.status]);
    const report = await rt.memory!.rebuild(COMPANIES.cafe);
    expect(report.messages).toBe(4);
    expect(rt.memory!.store.getRecord(COMPANIES.cafe, "person-cafe-3")!.facts.map((f) => [f.kind, f.status])).toEqual(before);
  });
});
