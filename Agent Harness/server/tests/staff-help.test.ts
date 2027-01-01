import { afterEach, describe, expect, it, vi } from "vitest";
import { UNKNOWN_SENDER_REPLY } from "../src/channels/imessageGateway";
import type { Channel } from "../src/channels/outbox";
import { staffHelpTopic } from "../src/channels/staffHelp";
import { config } from "../src/config";
import { MockLLMClient } from "../src/llm/mockLlmClient";
import { Clarifications } from "../src/understanding/clarifications";
import { COMPANIES, FIXED_NOW, svcCtx, testRuntime, USERS, type TestRuntime } from "./helpers";

const ALEX = "+13105550401";
const JAMIE = "+13105550402";
const MAYA = "+13105550403";
let rt: TestRuntime;
afterEach(() => { vi.restoreAllMocks(); rt?.db.close(); });

function fixture(options: {
  channel?: Channel; business?: boolean; pending?: boolean; dedicated?: boolean; businessToken?: boolean;
  denied?: string[];
} = {}) {
  const channel = options.channel ?? "imessage";
  const pending = options.pending ?? channel === "imessage";
  let now = +FIXED_NOW, id = 0;
  const llm = new MockLLMClient([]);
  const interpret = vi.fn(async () => null);
  rt = testRuntime(llm, {
    clock: () => new Date(now), interpreter: { interpret }, memoryAutoConsolidate: false,
    config: {
      staffChannel: options.dedicated ? channel : undefined,
      business: { ...config.business, enabled: options.business ?? false,
        apiToken: options.businessToken ? "fixture-business-token" : undefined,
        companyPolicies: JSON.stringify({ [COMPANIES.crunch]: { deniedTools: options.denied ?? [] } }) },
      imessage: { ...config.imessage, relay: pending ? "pending" : "instant", contactsOnly: channel === "telegram",
        apiKey: options.dedicated ? "fixture-channel-token" : undefined,
        contacts: channel === "telegram" ? "tg:101=crunch-manager,tg:103=crunch-employee" : "" },
    },
  });
  const owner = channel === "telegram" ? "tg:101" : ALEX;
  const staff = channel === "telegram" ? "tg:103" : MAYA;
  const send = (text: string, sender = staff, extra: { group?: boolean; messageId?: string } = {}) =>
    rt.imessage.handle({
      text, sender, channel, messageId: extra.messageId ?? String(++id), chatType: extra.group ? "group" : "dm",
      conversationId: extra.group ? "room" : "private-" + sender,
      ...(channel === "telegram" ? { telegramReady: [] } : {}),
    });
  return { owner, staff, send, llm, interpret, advance: (ms: number) => { now += ms; } };
}

describe("Staff usage help", () => {
  it("gives linked staff concrete examples without reading records or spending model calls", async () => {
    const { send, llm, interpret } = fixture();
    const readRoster = vi.spyOn(rt.services.employees, "listEmployees");
    const readProfile = vi.spyOn(rt.services.companyProfile, "getCompanyProfile");
    const readTasks = vi.spyOn(rt.services.tickets, "listTickets");
    const readMemory = vi.spyOn(rt.memory!.transcript, "list");
    for (const [prompt, example] of [
      ["Help", "my work inbox"], ["What can you do?", "when do I work?"], ["What can I ask you about?", "what are our hours?"],
      ["What can you help with?", "what can I automate?"], ["What can you automate for me?", "every weekday at 9am"],
      ["Help with reminders.", "my reminders"], ["How do I see my next shift?", "am I working Friday?"],
      ["How can you help me follow up with my team?", "any replies?"],
    ]) {
      const reply = await send(prompt);
      expect(reply.route, prompt).toBe("understood");
      expect(reply.reply, prompt).toContain(example);
      expect(reply.reply, prompt).not.toMatch(/\b(?:files|spreadsheet|payments?|approvals?)\b/i);
      expect(reply.outbound).toBeUndefined();
    }
    expect(readRoster).not.toHaveBeenCalled();
    expect(readProfile).not.toHaveBeenCalled();
    expect(readTasks).not.toHaveBeenCalled();
    expect(readMemory).not.toHaveBeenCalled();
    expect(interpret).not.toHaveBeenCalled();
    expect(llm.callCount).toBe(0);
    expect(rt.db.prepare("SELECT id FROM tickets UNION ALL SELECT id FROM outbox").all()).toEqual([]);
  });

  it("gives a working daily briefing example and explains Photon’s reply-only timing", async () => {
    const { send, llm } = fixture();
    const help = await send("How do I set up a daily briefing?");
    expect(help.reply).toContain("reply-only iMessage");
    expect(help.reply).toContain("next DM");
    expect(help.reply).toContain("company time zone");
    const command = /“(send me a daily briefing[^”]+)”/.exec(help.reply ?? "")?.[1];
    expect(command).toBe("send me a daily briefing at 8:15am");
    expect(rt.db.prepare("SELECT id FROM outbox").all()).toEqual([]);
    const scheduled = await send(command!);
    expect(scheduled.reply).toMatch(/Private check for “my tasks” every day at 8:15am/);
    expect((await send("my reminders")).reply).toMatch(/8:15am/i);
    expect(llm.callCount).toBe(0);
  });

  it("does not surface or consume a due private reminder while answering help", async () => {
    const { send, advance } = fixture();
    await send("remind me in 15 minutes to check the private safe");
    advance(15 * 60_000 + 500);
    const queue = () => rt.db.prepare("SELECT id, status, text FROM outbox").all();
    const due = queue();
    expect(due).toHaveLength(1);
    const help = await send("Help with reminders", MAYA, { messageId: "help-retry" });
    expect(help.reply).not.toContain("private safe");
    expect(await send("Help with reminders", MAYA, { messageId: "help-retry" })).toEqual(help);
    expect(queue()).toEqual(due);
    expect((await send("my reminders")).reply).toContain("private safe");
  });

  it("ends a previous confirmation or reminder focus without reading private draft contents", async () => {
    const { send } = fixture();
    const clarifications = new Clarifications(rt.db);
    const actor = await rt.resolveActor(USERS.crunchEmployee);
    const thread = { actor, channel: "imessage", conversationId: "private-" + MAYA };
    const other = { ...thread, conversationId: "other" };
    const draft = { next: { kind: "relay_confirm" as const, recipientId: "ct-t2", body: "Private draft" } };
    clarifications.finish(thread, draft, +FIXED_NOW);
    clarifications.finish(other, draft, +FIXED_NOW);
    await send("remind me tomorrow at 9am to review the document");
    await send("reminder #1");
    clarifications.finish(thread, draft, +FIXED_NOW);
    const read = vi.spyOn(Clarifications.prototype, "get");
    const answer = await send("Help");
    expect(answer.reply).not.toContain("Private draft");
    expect(read).not.toHaveBeenCalled();
    expect(rt.db.prepare("SELECT conversation_id FROM channel_clarifications").all()).toEqual([{ conversation_id: "other" }]);
    expect(rt.db.prepare("SELECT reminder_id FROM reminder_focus").all()).toEqual([]);
    expect((await send("yes")).outbound ?? []).toEqual([]);
    expect(rt.db.prepare("SELECT id FROM pending_relays").all()).toEqual([]);
    expect(rt.db.prepare("SELECT status FROM outbox").all()).toEqual([{ status: "scheduled" }]);
  });

  it("keeps workspace examples for managers with access and avoids suggesting iMessage uploads", async () => {
    const { send, owner, llm } = fixture({ business: true, businessToken: true });
    expect((await send("Help", JAMIE)).reply).toContain("give Maya a task");
    expect((await send("Help", JAMIE)).reply).not.toContain("files");
    expect((await send("Help", owner)).reply).toContain("build next week’s schedule from the staff texts");
    expect((await send("What can I do with files?", owner)).reply).toMatch(/already in the business workspace.*Read page 1 of estimate\.pdf/s);
    expect((await send("How can you help with receipts and bills?", owner)).reply)
      .toMatch(/Read page 1 of invoice\.pdf.*remind me tomorrow at 9am.*reply-only iMessage/s);
    expect((await send("What can I automate?", owner)).reply).toContain("check for new files every day at 11am");
    expect((await send("What can I do with files?")).reply).toBe("Ask your manager to handle that business request.");
    expect((await send("How can you help with receipts and bills?")).reply).toBe("Ask your manager to handle that business request.");
    expect(llm.callCount).toBe(0);
  });

  it("leaves out examples the operator disabled, even for managers", async () => {
    const { send, owner, llm } = fixture({
      business: true, businessToken: true,
      denied: ["file_read", "file_list", "get_schedule", "schedule_from_staff_texts", "get_company_profile", "list_tickets"],
    });
    const general = await send("What can you do?", owner);
    expect(general.reply).not.toMatch(/workspace|files|my day|saved shifts|schedule drafts|our hours/i);
    const automation = await send("What can I automate?", owner);
    expect(automation.reply).not.toMatch(/briefing|task #7|my alerts|files/i);
    expect((await send("What can I do with files?", owner)).reply).toMatch(/permission to read the company workspace/);
    expect((await send("How do I see my next shift?", owner)).reply).toMatch(/manager to share the schedule/);
    expect(llm.callCount).toBe(0);
  });

  it("explains approval steps without reviewing or changing anyone's list", async () => {
    const { send, owner, llm } = fixture({ business: true });
    const review = vi.spyOn(rt.registry, "reviewApprovals");
    const help = await send("Which things need my approval?", owner);
    expect(help.reply).toMatch(/show my pending approvals.*approve item 1/s);
    expect(help.reply).toMatch(/Tasks proposed from a document wait for review/);
    expect((await send("What kinds of actions require approval?")).reply).toMatch(/Managers review proposals/);
    expect(review).not.toHaveBeenCalled();
    expect(staffHelpTopic("Are there any pending approvals?")).toBeUndefined();
    expect(staffHelpTopic("What needs my approval?")).toBeUndefined();
    expect(llm.callCount).toBe(0);
  });

  it("explains Telegram opt-in and offers document uploads only on an authorized, configured Telegram channel", async () => {
    const { send, owner, staff, llm } = fixture({ channel: "telegram", dedicated: true, business: true, businessToken: true });
    expect((await send("Help")).reply).toMatch(/DM \/start.*\/stop.*manager controls staff roster access/);
    expect((await send("What can I do with files?", owner)).reply).toMatch(/Send a supported document or photo up to 5 MiB/);
    expect((await send("What can I do with files?", staff)).reply).not.toMatch(/send .*photo|workspace/);
    expect((await send("How can you help with receipts and bills?", owner)).reply).toMatch(/supported receipt or invoice.*total on page 1/);
    expect((await send("What can I do with files?", "tg:999")).reply).toBe(UNKNOWN_SENDER_REPLY);
    expect((await send("/stop", staff)).reply).toMatch(/Proactive DMs are off/);
    expect((await send("/help", staff)).reply).toMatch(/my day.*\/stop/);
    expect((await send("Along, /help", staff, { group: true })).reply).toMatch(/Tag me.*DM me for private requests/);
    expect((await send("Help", staff, { group: true })).reply).toBeNull();
    expect(llm.callCount).toBe(0);
  });

  it.each([
    { channel: "telegram" as const, dedicated: false, businessToken: true },
    { channel: "telegram" as const, dedicated: true, businessToken: false },
    { channel: "telegram" as const, dedicated: true, businessToken: true, denied: ["upload_file"] },
  ])("does not offer uploads with missing configuration or permissions %o", async (options) => {
    const { send, owner } = fixture({ ...options, business: true });
    expect((await send("What can I do with files?", owner)).reply).toContain("already in the business workspace");
  });

  it("gives WhatsApp timing examples only where reminders are supported", async () => {
    const { send, llm } = fixture({ channel: "whatsapp" });
    const automation = await send("What can I automate?");
    expect(automation.reply).toContain("remind me every weekday at 9am");
    expect(automation.reply).not.toMatch(/\/start|\/stop|reply-only/);
    expect(llm.callCount).toBe(0);
  });

  it.each([
    ["imessage", /wait for your next DM/],
    ["telegram", /DM \/start.*\/stop/],
    ["whatsapp", /arrive in this private chat/],
  ] as const)("explains how to receive messages on %s without opening the inbox", async (channel, delivery) => {
    const { send, owner, llm, interpret } = fixture({ channel });
    const reply = await send("How can I get messages from my coworkers?", owner);
    expect(reply.reply).toMatch(delivery);
    expect(reply.reply).toMatch(/next messages.*any replies.*my work inbox/s);
    expect(reply.reply).not.toMatch(/message_person|ask Maya/);
    expect(reply.outbound).toBeUndefined();
    expect(interpret).not.toHaveBeenCalled();
    expect(llm.callCount).toBe(0);
    expect(rt.db.prepare("SELECT id FROM outbox UNION ALL SELECT id FROM pending_relays").all()).toEqual([]);
  });

  it("recognizes other standalone receiving-help questions", () => {
    for (const text of ["How do I receive messages from my team?", "How can my teammates send me a message here?", "How do I check my messages?"]) {
      expect(staffHelpTopic(text), text).toBe("receive_messages");
    }
  });

  it("leaves quoted help, mixed requests and actual work commands to their own handlers", () => {
    for (const text of [
      "Remind me tomorrow at 9am to help with invoices", "“Help with reminders”", "Help with reminders\nMark #7 done",
      "How can you help with receipts and bills and send them to Maya?", "Help me pay invoice #18", "When do I work?",
      "What can you do about a broken shelf?", "List files", "Which tasks are you watching for me?",
      "Approve the briefing", "What needs my approval?",
      "Get my coworkers' messages", "Any replies?", "My work inbox", "Next messages", "Did Maya get my message?",
      "How do I get messages from my coworkers and tell Maya I’m off?", "How can I get Maya’s message about Friday?",
    ]) expect(staffHelpTopic(text), text).toBeUndefined();
  });
});

describe("Natural task watch lists", () => {
  it("reads the caller’s alerts without exposing task details or handling group or ambiguous text", async () => {
    const { send, owner, llm } = fixture({ pending: false });
    const { ticket } = await rt.services.tickets.createTicket(await svcCtx(rt, USERS.crunchManager),
      { title: "Private note on client", assignee: "Maya Patel", assigneeEmployeeId: "ct-t1" });
    expect((await send("Let me know when task #" + ticket.id + " is done")).reply).toContain("Alert 1");
    const list = await send("my alerts");
    expect(list.reply).toContain("Alert 1 · Task #" + ticket.id);
    for (const question of ["What am I watching?", "Which tasks are you watching for me?"]) {
      expect(await send(question)).toMatchObject({ route: "briefing", reply: list.reply });
      expect((await send(question, owner)).reply).toBe("You have no active task alerts.");
      expect((await send(question, MAYA, { group: true })).reply).toBeNull();
    }
    expect(list.reply).not.toContain(ticket.title);
    expect(rt.db.prepare("SELECT id FROM task_alerts").all()).toEqual([{ id: 1 }]);
    expect(llm.callCount).toBe(0);
  });
});
