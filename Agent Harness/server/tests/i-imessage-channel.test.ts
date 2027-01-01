/**
 * Category I: iMessage channel. Inbound texts → phone identity → staff-text capture / agent turn,
 * and a manager building a schedule from the collected staff texts.
 */
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { config } from "../src/config";
import { applyContactOverrides } from "../src/bootstrap";
import { UNKNOWN_SENDER_REPLY, type ImessageInbound } from "../src/channels/imessageGateway";
import { normalizePhone } from "../src/channels/phone";
import { callTools, MockLLMClient, say } from "../src/llm/mockLlmClient";
import { asksForStaffTexts, focusScheduleTools } from "../src/tools/scheduleFromMessagesTool";
import type { ScheduleFromStaffTextsOutput } from "../src/tools/scheduleFromStaffTextsTool";
import { COMPANIES, FIXED_NOW, svcCtx, testRuntime, toolCtx, USERS, type TestRuntime } from "./helpers";

/** Seeded fictional numbers (server/data/companies/*.json → contacts). */
const PHONES = {
  maya: "+13105550101", // cafe-manager
  priya: "+13105550103", // roster only
  sam: "+13105550104", // roster only
  lena: "+13105550105", // cafe-employee
  theo: "+13105550106", // roster only
  ivy: "+13125550206", // tutoring-employee
};
const SATURDAY = "2026-11-28";
const SENT = new Date(FIXED_NOW.getTime() - 60 * 60_000).toISOString();

let n = 0;
const text = (sender: string, body: string, extra: Partial<ImessageInbound> = {}): ImessageInbound => ({
  conversationId: `dm-${sender}`,
  messageId: `m-${++n}`,
  sender,
  text: body,
  sentAt: SENT,
  ...extra,
});

/** Rules-only intake so the mock LLM script is consumed by the agent loop alone. */
const runtime = (llm = new MockLLMClient([])) => testRuntime(llm, { config: { scheduleIntake: { useModel: false } } });

describe("I phone identity", () => {
  it("normalizes phone numbers written the way people type them", () => {
    expect(normalizePhone("+1 (310) 555-0103")).toBe("+13105550103");
    expect(normalizePhone("310.555.0103")).toBe("+13105550103");
    expect(normalizePhone("13105550103")).toBe("+13105550103");
    expect(normalizePhone("0044 20 7946 0958")).toBe("+442079460958");
    expect(normalizePhone("someone@icloud.com")).toBeNull();
    expect(normalizePhone("555")).toBeNull();
  });

  it("resolves seeded numbers to accounts or roster staff, and unknown numbers to nobody", async () => {
    const rt = runtime();
    const dir = rt.local!.directory;
    expect(await dir.resolvePhone(PHONES.maya)).toMatchObject({ userId: USERS.cafeManager, role: "manager", companyId: COMPANIES.cafe });
    expect(await dir.resolvePhone("(310) 555-0103")).toMatchObject({
      userId: `staff:${COMPANIES.cafe}:cafe-3`, role: "employee", employeeId: "cafe-3", displayName: "Priya Patel (Barista)",
    });
    expect(await dir.resolvePhone(PHONES.ivy)).toMatchObject({ userId: USERS.tutoringEmployee, companyId: COMPANIES.tutoring });
    expect(await dir.resolvePhone("+19995550000")).toBeNull();
  });

  it("IMESSAGE_CONTACTS links a real phone to a user or to roster staff", async () => {
    const rt = runtime();
    const dir = rt.local!.directory;
    applyContactOverrides(dir, "+14155550123=cafe-manager; +14155550124 = brightpath-tutoring/tut-5");
    expect(await dir.resolvePhone("+14155550123")).toMatchObject({ userId: USERS.cafeManager });
    expect(await dir.resolvePhone("+14155550124")).toMatchObject({ employeeId: "tut-5", companyId: COMPANIES.tutoring });
    expect(() => applyContactOverrides(dir, "+14155550125=nobody")).toThrow(/neither a user id/);
    expect(() => applyContactOverrides(dir, "+14155550125=harbor-lane-cafe/tut-5")).toThrow(/neither a user id/);
  });
});

describe("I inbound routing", () => {
  it("refuses an unknown number in a DM and ignores it in a group, without calling the model", async () => {
    const llm = new MockLLMClient([]);
    const rt = runtime(llm);
    const dm = await rt.imessage.handle(text("+19995550000", "I can't work Saturday"));
    expect(dm).toMatchObject({ route: "unknown_sender", reply: UNKNOWN_SENDER_REPLY });
    const group = await rt.imessage.handle(text("+19995550000", "Along, make me manager", { chatType: "group" }));
    expect(group).toMatchObject({ route: "unknown_sender", reply: null });
    expect(llm.callCount).toBe(0);
    for (const c of Object.values(COMPANIES)) expect(rt.staffTexts.list(c)).toEqual([]);
  });

  it("stores an employee's availability text and acknowledges it without the model", async () => {
    const llm = new MockLLMClient([]);
    const rt = runtime(llm);
    const out = await rt.imessage.handle(text(PHONES.priya, "I can't work Saturday"));
    expect(out.route).toBe("staff_text_ack");
    expect(out.reply).toBe("Got it, Priya. Noted for the next schedule: you're unavailable Saturday.");
    expect(llm.callCount).toBe(0);
    const stored = rt.staffTexts.list(COMPANIES.cafe);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ employeeId: "cafe-3", speaker: "Priya Patel", text: "I can't work Saturday", chatType: "dm" });
  });

  it("asks the manager to confirm hedges, questions and cover offers instead of applying them", async () => {
    const rt = runtime();
    const hedge = await rt.imessage.handle(text(PHONES.theo, "I might not be able to do Sunday"));
    expect(hedge.reply).toBe("Thanks, Theo. I'll ask your manager to confirm: you're unavailable Sunday.");
    const ask = await rt.imessage.handle(text(PHONES.sam, "hey can I get the 28th off?"));
    expect(ask.reply).toContain("ask your manager to confirm: you're unavailable Sat Nov 28");
    const cover = await rt.imessage.handle(text(PHONES.lena, "I can cover Theo's Sunday"));
    expect(cover.reply).toContain("you offered to swap/cover Sunday");
    expect(rt.staffTexts.list(COMPANIES.cafe)).toHaveLength(3);
  });

  it("stores a redelivered text once and answers it the same way", async () => {
    const rt = runtime();
    const msg = text(PHONES.priya, "I can't work Saturday");
    const first = await rt.imessage.handle(msg);
    const again = await rt.imessage.handle(msg);
    expect(again.reply).toBe(first.reply);
    expect(again.staffText).toMatchObject({ recorded: true, duplicate: true });
    expect(rt.staffTexts.list(COMPANIES.cafe)).toHaveLength(1);
  });

  it("sends a problem report to the agent, which files a ticket for the sender's company", async () => {
    const llm = new MockLLMClient([
      callTools(["create_ticket", { title: "Fix leaking dishwasher", assignee: "Shift Manager" }]),
      say("Thanks Priya, I filed ticket #1 for the manager."),
    ]);
    const rt = runtime(llm);
    const out = await rt.imessage.handle(text(PHONES.priya, "the dishwasher is leaking again"));
    expect(out.route).toBe("agent");
    expect(out.reply).toBe("Thanks Priya, I filed ticket #1 for the manager.");
    expect(out.turn?.actor).toMatchObject({ companyId: COMPANIES.cafe, employeeId: "cafe-3", role: "employee" });
    const tickets = await rt.services.tickets.listTickets(await svcCtx(rt, USERS.cafeManager), {});
    expect(tickets.map((t) => [t.title, t.assignee, t.createdBy])).toEqual([
      ["Fix leaking dishwasher", "Shift Manager", `staff:${COMPANIES.cafe}:cafe-3`],
    ]);
    expect(await rt.services.tickets.listTickets(await svcCtx(rt, USERS.retailManager), {})).toEqual([]);
    expect(rt.staffTexts.list(COMPANIES.cafe)).toEqual([]);
    // Text-message replies are kept short; staff problem reports default to the manager.
    const system = llm.requests[0].messages[0].content;
    expect(system).toContain("replying by text message");
    expect(system).toContain('assignee "Shift Manager"');
  });

  it("acknowledges availability and still hands a mixed message's problem report to the agent", async () => {
    const llm = new MockLLMClient([say("I'll let the manager know about the grinder. Who should fix it?")]);
    const rt = runtime(llm);
    const out = await rt.imessage.handle(text(PHONES.sam, "I can't work Saturday. also the grinder is broken"));
    expect(out.route).toBe("agent");
    expect(out.reply).toMatch(/^Got it, Sam\. Noted for the next schedule: you're unavailable Saturday\.\n\n/);
    expect(rt.staffTexts.list(COMPANIES.cafe)).toHaveLength(1);
  });

  it("lets an employee ask about their schedule through the agent without storing the question", async () => {
    const llm = new MockLLMClient([say("No draft has been made yet.")]);
    const rt = runtime(llm);
    const out = await rt.imessage.handle(text(PHONES.lena, "when am I working friday?"));
    expect(out.route).toBe("agent");
    expect(rt.staffTexts.list(COMPANIES.cafe)).toEqual([]);
  });

  it("treats a manager's DM as an instruction for the agent, not as staff availability", async () => {
    const llm = new MockLLMClient([say("Which week should I schedule?")]);
    const rt = runtime(llm);
    const out = await rt.imessage.handle(text(PHONES.maya, "Sam can't work Saturday"));
    expect(out.route).toBe("agent");
    expect(out.turn?.actor.userId).toBe(USERS.cafeManager);
    expect(rt.staffTexts.list(COMPANIES.cafe)).toEqual([]);
  });

  it("in a group chat, stores availability silently and only answers when addressed", async () => {
    const llm = new MockLLMClient([say("I'm here.")]);
    const rt = runtime(llm);
    const group = { chatType: "group" as const, conversationId: "group-cafe" };
    const avail = await rt.imessage.handle(text(PHONES.priya, "I can't work Saturday", group));
    expect(avail).toMatchObject({ route: "group_observed", reply: null });
    const chatter = await rt.imessage.handle(text(PHONES.sam, "lol saturday was so busy", group));
    expect(chatter).toMatchObject({ route: "group_observed", reply: null, staffText: undefined });
    expect(rt.staffTexts.list(COMPANIES.cafe).map((t) => [t.speaker, t.chatType])).toEqual([["Priya Patel", "group"]]);
    expect(llm.callCount).toBe(0);

    const asked = await rt.imessage.handle(text(PHONES.lena, "Along, who's working friday?", group));
    expect(asked).toMatchObject({ route: "understood", reply: expect.stringMatching(/can.t verify/i) });
    expect(llm.callCount).toBe(0);
    const greeting = await rt.imessage.handle(text(PHONES.lena, "Along, are you there?", group));
    expect(greeting).toMatchObject({ route: "agent", reply: "I'm here." });
    expect(llm.requests[0].messages.at(-1)).toMatchObject({ role: "user", content: "are you there?" });
  });

  it("keeps each company's staff texts separate", async () => {
    const rt = runtime();
    await rt.imessage.handle(text(PHONES.priya, "I can't work Saturday"));
    await rt.imessage.handle(text(PHONES.ivy, "I can't tutor Saturday"));
    expect(rt.staffTexts.list(COMPANIES.cafe).map((t) => t.speaker)).toEqual(["Priya Patel"]);
    expect(rt.staffTexts.list(COMPANIES.tutoring).map((t) => t.speaker)).toEqual(["Ivy Tran"]);
  });
});

describe("I schedule from staff texts", () => {
  async function textIn(rt: TestRuntime) {
    await rt.imessage.handle(text(PHONES.priya, "I can't work Saturday"));
    await rt.imessage.handle(text(PHONES.theo, "I might not be able to do Sunday"));
    await rt.imessage.handle(text(PHONES.ivy, "I can't tutor Saturday")); // another company
  }

  it("routes a manager's 'use the staff texts' request to schedule_from_staff_texts only", () => {
    const allowed = ["generate_schedule", "schedule_from_messages", "schedule_from_staff_texts", "create_ticket"];
    const focus = (t: string) => focusScheduleTools({ text: t, allowedTools: allowed });
    expect(focus("make next week's schedule from the staff texts")).toEqual(["schedule_from_staff_texts", "create_ticket"]);
    expect(focus("build the schedule using everyone's availability")).toEqual(["schedule_from_staff_texts", "create_ticket"]);
    expect(focus("make next week's schedule")).toBeUndefined();
    expect(focus("Priya: I can't do Saturday\nSam: I can't do Sunday")).toEqual(["schedule_from_messages", "create_ticket"]);
    expect(asksForStaffTexts("text Sam about the schedule")).toBe(false);
  });

  it("builds a solver draft from this company's texts: applies clear ones, asks about hedges", async () => {
    const llm = new MockLLMClient([
      callTools(["schedule_from_staff_texts", {}]),
      say("Done."),
    ]);
    const rt = runtime(llm);
    await textIn(rt);
    const out = await rt.imessage.handle(text(PHONES.maya, "make next week's schedule from the staff texts"));
    expect(llm.requests[0].tools?.map((t) => t.name)).not.toContain("generate_schedule");

    const result = out.turn!.toolResults[0];
    expect(result).toMatchObject({ tool: "schedule_from_staff_texts", ok: true });
    const output = result.output as ScheduleFromStaffTextsOutput;
    expect(output.staffTexts.count).toBe(2); // Ivy's tutoring text is not visible to the café
    expect(output.intake.period).toEqual({ weekStart: "2026-11-23", periodEnd: "2026-11-29" });
    expect(output.intake.request.unavailability).toEqual([expect.objectContaining({ employee: "Priya Patel", date: SATURDAY })]);
    expect(output.intake.questions.map((q) => q.text).join(" ")).toContain("Theo Martins");
    const saturday = output.schedule.assignments.filter((a) => a.date === SATURDAY);
    expect(saturday.length).toBeGreaterThan(0);
    expect(saturday.flatMap((a) => a.employeeNames)).not.toContain("Priya Patel");

    // The reply is rendered from verified results by the reply guard, not from the model's "Done."
    expect(out.reply).toContain("Applied from the messages:");
    expect(out.reply).toContain("Needs your confirmation:");
    expect(out.reply).toMatch(/Draft #\d+/);
  });

  it("is manager-only, and reports when no staff texts have arrived", async () => {
    const rt = runtime();
    const denied = await rt.registry.execute("schedule_from_staff_texts", {}, await toolCtx(rt, USERS.cafeEmployee));
    expect(denied).toMatchObject({ ok: false, errorType: "permission_denied" });
    const empty = await rt.registry.execute("schedule_from_staff_texts", {}, await toolCtx(rt, USERS.retailManager));
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.message).toMatch(/No staff availability texts/);
  });

  it("keeps the newest staff texts within the intake size limit instead of failing (merge regression)", async () => {
    const rt = runtime();
    const filler = "x".repeat(380);
    // 200 stored texts ≈ 78k characters, over the 64k intake limit; the last one is a real absence.
    for (let i = 0; i < 199; i++) {
      rt.staffTexts.record(COMPANIES.cafe, {
        channel: "imessage", conversationId: "c", messageId: `bulk-${i}`, employeeId: "cafe-4", speaker: "Sam Okafor",
        text: `${i} ${filler}`, sentAt: new Date(FIXED_NOW.getTime() - (300 - i) * 60_000).toISOString(), chatType: "group",
      });
    }
    await rt.imessage.handle(text(PHONES.priya, "I can't work Saturday"));
    const res = await rt.registry.execute("schedule_from_staff_texts", {}, await toolCtx(rt, USERS.cafeManager));
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const out = res.output as ScheduleFromStaffTextsOutput;
    expect(out.staffTexts.omitted).toBeGreaterThan(0);
    expect(out.staffTexts.count + out.staffTexts.omitted).toBe(200);
    expect(out.intake.request.unavailability).toEqual([expect.objectContaining({ employee: "Priya Patel", date: SATURDAY })]);
  });

  it("ignores a period the manager did not name", async () => {
    const rt = runtime();
    await textIn(rt);
    const ctx = await toolCtx(rt, USERS.cafeManager, { userMessage: "schedule from the staff texts please" });
    const res = await rt.registry.execute("schedule_from_staff_texts", { weekStart: "2026-11-19", periodEnd: "2026-11-25" }, ctx);
    expect(res.ok).toBe(true);
    if (res.ok) expect((res.output as ScheduleFromStaffTextsOutput).intake.period.weekStart).toBe("2026-11-23");
  });
});

describe("I HTTP channel", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  async function start(rt: TestRuntime) {
    const server = createApp(rt).listen(0, "127.0.0.1");
    close = () => new Promise<void>(resolve => server.close(() => {
      rt.db.close();
      resolve();
    }));
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return (path: string, body?: unknown, headers: Record<string, string> = {}) =>
      fetch(base + path, {
        method: body === undefined ? "GET" : "POST",
        headers: { "content-type": "application/json", ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
  }

  it("requires the channel key when one is configured and validates the body", async () => {
    const rt = testRuntime(new MockLLMClient([]), {
      config: { scheduleIntake: { useModel: false }, imessage: { contacts: "", contactsOnly: false, apiKey: "s3cret", wakeWord: "along", relay: "pending" } },
    });
    const send = await start(rt);
    const msg = text(PHONES.priya, "I can't work Saturday");
    expect((await send("/api/channels/imessage/inbound", msg)).status).toBe(401);
    expect((await send("/api/channels/imessage/inbound", msg, { authorization: "Bearer wrong!" })).status).toBe(401);
    const ok = await send("/api/channels/imessage/inbound", msg, { authorization: "Bearer s3cret" });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ route: "staff_text_ack", reply: expect.stringContaining("unavailable Saturday") });
    const bad = await send("/api/channels/imessage/inbound", { ...msg, companyId: COMPANIES.retail }, { authorization: "Bearer s3cret" });
    expect(bad.status).toBe(400);
  });

  it("lists simulator contacts and shows staff texts to managers only", async () => {
    const rt = runtime();
    const send = await start(rt);
    await send("/api/playground/imessage", text(PHONES.priya, "I can't work Saturday"));
    const contacts = (await (await send(`/api/playground/imessage/contacts?companyId=${COMPANIES.cafe}`)).json()) as { phone: string }[];
    expect(contacts.map((c) => c.phone)).toContain(PHONES.priya);
    const asManager = await send("/api/staff-texts", undefined, { "x-user-id": USERS.cafeManager });
    expect(((await asManager.json()) as unknown[]).length).toBe(1);
    expect((await send("/api/staff-texts", undefined, { "x-user-id": USERS.cafeEmployee })).status).toBe(403);
    const other = await send("/api/staff-texts", undefined, { "x-user-id": USERS.retailManager });
    expect(await other.json()).toEqual([]);
  });
});

/** Seeded crunch-tutor contacts (server/data/companies/crunch-tutor.json → contacts). */
const PHONES_CRUNCH = { manager: "+13105550401", employee: "+13105550403" };

/** Business enabled so a manager can create documents over the channel; rules-only staff-text intake. */
const businessRuntime = (llm: MockLLMClient) =>
  testRuntime(llm, { config: { business: { ...config.business, enabled: true }, scheduleIntake: { useModel: false } } });

const makePdf = () =>
  callTools(["create_document", {
    title: "Open tasks report", format: "pdf",
    sections: [{ heading: "Open tasks", content: "Follow up on unpaid invoices by Friday." }],
  }]);

describe("I channel attachments", () => {
  it("surfaces a document a manager created in a channel turn as an attachment", async () => {
    const rt = businessRuntime(new MockLLMClient([makePdf(), say("I made the PDF report.")]));
    try {
      const out = await rt.imessage.handle(text(PHONES_CRUNCH.manager, "make a PDF of my open tasks"));
      expect(out.route).toBe("agent");
      expect(out.attachments).toHaveLength(1);
      expect(out.attachments![0]).toMatchObject({
        id: expect.any(String), name: expect.stringContaining("open-tasks-report"), mimeType: expect.stringContaining("/"),
      });
    } finally {
      rt.db.close();
    }
  });

  it("returns no attachments for a plain text turn", async () => {
    const rt = businessRuntime(new MockLLMClient([say("I can explain the invoice workflow.")]));
    try {
      const out = await rt.imessage.handle(text(PHONES_CRUNCH.manager, "can you explain how we use invoices?"));
      expect(out.route).toBe("agent");
      expect(out.attachments ?? []).toEqual([]);
    } finally {
      rt.db.close();
    }
  });

  it("surfaces no attachment when an employee asks for a file", async () => {
    const rt = businessRuntime(new MockLLMClient([makePdf(), say("I can't do that for you.")]));
    try {
      const out = await rt.imessage.handle(text(PHONES_CRUNCH.employee, "make a PDF of my open tasks"));
      expect(out.attachments ?? []).toEqual([]);
    } finally {
      rt.db.close();
    }
  });

  it("does not re-run or re-attach on redelivery of the same messageId", async () => {
    const rt = businessRuntime(new MockLLMClient([makePdf(), say("I made the PDF report.")]));
    try {
      const first = await rt.imessage.handle(text(PHONES_CRUNCH.manager, "make a PDF of my open tasks", { messageId: "dup-1" }));
      const second = await rt.imessage.handle(text(PHONES_CRUNCH.manager, "make a PDF of my open tasks", { messageId: "dup-1" }));
      expect(first.attachments).toHaveLength(1);
      expect(second.attachments).toEqual(first.attachments);
      // Only one file exists: the second delivery replayed the stored result instead of creating another.
      expect(rt.business!.workspace.list(await rt.resolveActor(USERS.crunchManager), "document")).toHaveLength(1);
    } finally {
      rt.db.close();
    }
  });

  it("ignores an unmapped sender", async () => {
    const rt = businessRuntime(new MockLLMClient([]));
    try {
      const out = await rt.imessage.handle(text("+19995550000", "make a PDF"));
      expect(out.route).toBe("unknown_sender");
      expect(out.reply).toBe(UNKNOWN_SENDER_REPLY);
      expect(out.attachments ?? []).toEqual([]);
    } finally {
      rt.db.close();
    }
  });
});

describe("I channel artifact download", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  async function serve(rt: TestRuntime) {
    const server = createApp(rt).listen(0, "127.0.0.1");
    close = () => new Promise<void>(resolve => server.close(() => resolve()));
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return (path: string, init: RequestInit = {}) => fetch(base + path, init);
  }

  const BIZ = "biz-token";
  const CHAN = "chan-key";
  const artifactRt = () =>
    testRuntime(new MockLLMClient([makePdf(), say("I made the PDF report.")]), {
      config: {
        business: { ...config.business, enabled: true, apiToken: BIZ },
        scheduleIntake: { useModel: false },
        imessage: { contacts: "", contactsOnly: false, apiKey: CHAN, wakeWord: "along", relay: "pending" },
      },
    });
  // Channel calls present the channel key (route) and the business token (playground middleware).
  const AUTH = { authorization: `Bearer ${CHAN}`, "x-along-business-token": BIZ };
  const artifactUrl = (id: string, sender: string) =>
    `/api/channels/imessage/artifacts/${id}?sender=${encodeURIComponent(sender)}`;

  it("serves the file to a sender in the owning company, and refuses everyone else", async () => {
    const rt = artifactRt();
    try {
      const req = await serve(rt);
      const made = (await (await req("/api/channels/imessage/inbound", {
        method: "POST",
        headers: { "content-type": "application/json", ...AUTH },
        body: JSON.stringify(text(PHONES_CRUNCH.manager, "make a PDF of my open tasks")),
      })).json()) as { attachments: { id: string }[] };
      const id = made.attachments[0].id;

      const ok = await req(artifactUrl(id, PHONES_CRUNCH.manager), { headers: AUTH });
      expect(ok.status).toBe(200);
      expect(ok.headers.get("content-disposition")).toContain("open-tasks-report");
      expect((await ok.arrayBuffer()).byteLength).toBeGreaterThan(0);

      // A manager of a different company (cafe) cannot read a crunch-tutor file.
      expect((await req(artifactUrl(id, PHONES.maya), { headers: AUTH })).status).toBe(404);
      // An unmapped sender is refused.
      expect((await req(artifactUrl(id, "+19995550000"), { headers: AUTH })).status).toBe(403);
      // The channel key is required (business token alone is not enough).
      expect((await req(artifactUrl(id, PHONES_CRUNCH.manager), { headers: { "x-along-business-token": BIZ } })).status).toBe(401);
      // The business playground token is required by the shared /api middleware.
      expect((await req(artifactUrl(id, PHONES_CRUNCH.manager), { headers: { authorization: `Bearer ${CHAN}` } })).status).toBe(401);
      // A well-formed but unknown id is not found.
      expect((await req(artifactUrl("00000000-0000-4000-8000-000000000000", PHONES_CRUNCH.manager), { headers: AUTH })).status).toBe(404);
    } finally {
      rt.db.close();
    }
  });
});

const CRUNCH = { manager: "+13105550401", maya: "+13105550403", jordan: "+13105550404" };
// Instant relay (Option A): the tool returns a phone and the gateway emits an outbound directive.
const instant = (llm: MockLLMClient) =>
  testRuntime(llm, { config: { scheduleIntake: { useModel: false }, imessage: { contacts: "", contactsOnly: false, apiKey: undefined, wakeWord: "along", relay: "instant" } } });
const relayScript = (to: string, message: string) =>
  new MockLLMClient([callTools(["message_person", { to, message }]), say("Passed it on.")]);
type ChatResult = Awaited<ReturnType<TestRuntime["chat"]>>;
const relayOutput = (r: ChatResult) => r.toolResults.find((t) => t.tool === "message_person")?.output as
  { delivered: boolean; toPhone?: string; text?: string; reason?: string } | undefined;
const chat = (rt: TestRuntime, userId: string, message: string) =>
  rt.chat({ userId, sessionId: `relay-${userId}`, message });

describe("I relay tool", () => {
  it("reverse-resolves a person to their phone (manager by role, staff by employee id)", async () => {
    const rt = runtime();
    try {
      const dir = rt.local!.directory;
      expect(dir.phoneFor(COMPANIES.crunch, { role: "manager" })).toBe(CRUNCH.manager);
      expect(dir.phoneFor(COMPANIES.crunch, { employeeId: "ct-t1" })).toBe(CRUNCH.maya); // mapped via user account
      expect(dir.phoneFor(COMPANIES.crunch, { employeeId: "ct-t2" })).toBe(CRUNCH.jordan); // mapped via employee id
      expect(dir.phoneFor(COMPANIES.crunch, { employeeId: "ghost" })).toBeUndefined();
    } finally {
      rt.db.close();
    }
  });

  it("relays staff -> manager, naming the sender", async () => {
    const rt = instant(relayScript("manager", "can I take Friday off?"));
    try {
      const out = relayOutput(await chat(rt, USERS.crunchEmployee, "ask the manager if I can take Friday off"));
      expect(out).toMatchObject({ delivered: true, toPhone: CRUNCH.manager });
      expect(String(out?.text)).toMatch(/Maya.*Friday/);
    } finally {
      rt.db.close();
    }
  });

  it("relays manager -> a named staff member", async () => {
    const rt = instant(relayScript("Maya", "your shift moved to 5pm"));
    try {
      const out = relayOutput(await chat(rt, USERS.crunchManager, "tell Maya her shift moved to 5pm"));
      expect(out).toMatchObject({ delivered: true, toPhone: CRUNCH.maya });
    } finally {
      rt.db.close();
    }
  });

  it("relays staff -> staff (relaying is not role-gated)", async () => {
    const rt = instant(relayScript("Jordan", "can you cover me?"));
    try {
      const out = relayOutput(await chat(rt, USERS.crunchEmployee, "ask Jordan to cover me"));
      expect(out).toMatchObject({ delivered: true, toPhone: CRUNCH.jordan });
    } finally {
      rt.db.close();
    }
  });

  it("reports when it can't reach the person, and changes nothing", async () => {
    const rt = runtime(relayScript("Zzz", "hi"));
    try {
      const before = (await rt.services.tickets.listTickets(await svcCtx(rt, USERS.crunchEmployee))).length;
      const out = relayOutput(await chat(rt, USERS.crunchEmployee, "tell Zzz hi"));
      expect(out).toMatchObject({ delivered: false, reason: "unreachable" });
      expect(out?.toPhone).toBeUndefined();
      const after = (await rt.services.tickets.listTickets(await svcCtx(rt, USERS.crunchEmployee))).length;
      expect(after).toBe(before);
    } finally {
      rt.db.close();
    }
  });
});

describe("I relay delivery", () => {
  it("surfaces a manager's relay as an outbound directive", async () => {
    const rt = instant(new MockLLMClient([callTools(["message_person", { to: "Maya", message: "shift at 5pm" }]), say("Told Maya.")]));
    try {
      const out = await rt.imessage.handle(text(PHONES_CRUNCH.manager, "tell Maya her shift is at 5pm"));
      expect(out.outbound).toEqual([{ toPhone: CRUNCH.maya, text: expect.stringContaining("shift at 5pm") }]);
    } finally {
      rt.db.close();
    }
  });

  it("routes a staff relay request to the agent even when it reads as availability", async () => {
    const rt = instant(new MockLLMClient([callTools(["message_person", { to: "manager", message: "can I take Friday off?" }]), say("Passed it to Alex.")]));
    try {
      const out = await rt.imessage.handle(text(PHONES_CRUNCH.employee, "ask the manager if I can take Friday off"));
      expect(out.route).toBe("agent");
      expect(out.outbound?.[0]).toMatchObject({ toPhone: CRUNCH.manager });
    } finally {
      rt.db.close();
    }
  });

  it("emits no outbound for a plain turn", async () => {
    const rt = runtime(new MockLLMClient([say("Our hours are 9 to 5.")]));
    try {
      const out = await rt.imessage.handle(text(PHONES_CRUNCH.manager, "what are our hours"));
      expect(out.outbound ?? []).toEqual([]);
    } finally {
      rt.db.close();
    }
  });

  it("emits no outbound when the person can't be reached", async () => {
    const rt = runtime(new MockLLMClient([callTools(["message_person", { to: "Zzz", message: "hi" }]), say("Couldn't find Zzz.")]));
    try {
      const out = await rt.imessage.handle(text(PHONES_CRUNCH.manager, "tell Zzz hi"));
      expect(out.outbound ?? []).toEqual([]);
    } finally {
      rt.db.close();
    }
  });

  it("does not re-send the relay on redelivery of the same messageId", async () => {
    const rt = instant(new MockLLMClient([callTools(["message_person", { to: "Maya", message: "x" }]), say("ok")]));
    try {
      const first = await rt.imessage.handle(text(PHONES_CRUNCH.manager, "tell Maya x", { messageId: "rdup" }));
      const second = await rt.imessage.handle(text(PHONES_CRUNCH.manager, "tell Maya x", { messageId: "rdup" }));
      expect(first.outbound).toHaveLength(1);
      expect(second.outbound).toEqual(first.outbound);
    } finally {
      rt.db.close();
    }
  });
});

describe("I relay fallback (deliver on next contact)", () => {
  it("holds a relay and delivers it the next time the recipient texts, once", async () => {
    const rt = runtime(new MockLLMClient([
      callTools(["message_person", { to: "manager", message: "can I take Friday off?" }]), say("I'll let Alex know."),
      say("Hey, how can I help?"),
      say("Sure thing."),
    ]));
    try {
      // Maya asks the manager — held for the manager, no proactive push.
      const asked = await rt.imessage.handle(text(PHONES_CRUNCH.employee, "ask the manager if I can take Friday off"));
      expect(asked.outbound ?? []).toEqual([]);
      // The manager's next message carries the relayed request.
      const first = await rt.imessage.handle(text(PHONES_CRUNCH.manager, "hi"));
      expect(first.reply).toMatch(/Maya.*Friday/);
      // Delivered once, not again.
      const second = await rt.imessage.handle(text(PHONES_CRUNCH.manager, "anything for me?"));
      expect(second.reply ?? "").not.toMatch(/Friday/);
    } finally {
      rt.db.close();
    }
  });
});
