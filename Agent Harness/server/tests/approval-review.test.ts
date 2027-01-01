import { afterEach, describe, expect, it } from "vitest";
import type { ImessageInbound } from "../src/channels/imessageGateway";
import { config } from "../src/config";
import { parseToolApprovalCommand } from "../src/harness/approvalCommands";
import { callTools, MockLLMClient, say } from "../src/llm/mockLlmClient";
import { COMPANIES, FIXED_NOW, svcCtx, testRuntime, USERS, type TestRuntime } from "./helpers";

const manager = USERS.crunchManager;
const sender = "+13105550401";
const handoff = "Propose tasks from this message: Maya will review the handout. Jordan will buy tape.";
const another = "Propose tasks from this message: Maya will order paper.";
let rt: TestRuntime | undefined;

afterEach(() => { rt?.db.close(); rt = undefined; });

function setup(llm = new MockLLMClient([]), options: { telegram?: true; approvals?: string[] } = {}) {
  let now = FIXED_NOW;
  const runtime = testRuntime(llm, {
    clock: () => now,
    interpreter: null,
    memoryAutoConsolidate: false,
    config: {
      memory: { ...config.memory, enabled: true },
      ...(options.telegram ? { staffChannel: "telegram" as const } : {}),
      imessage: { ...config.imessage, relay: "instant", ...(options.telegram ? { contacts: "tg:411=crunch-manager,tg:422=crunch-employee" } : {}) },
      business: { ...config.business, enabled: true, apiToken: "fixture", email: "mock", browser: "fixture",
        ...(options.approvals ? { companyPolicies: JSON.stringify({ "crunch-tutor": { requireApproval: options.approvals } }) } : {}) },
    },
  });
  rt = runtime;
  let next = 0;
  const send = (text: string, envelope: Partial<ImessageInbound> = {}) => runtime.imessage.handle({
    conversationId: "desk", messageId: String(++next), sender, text, ...envelope,
  });
  const chat = (message: string, sessionId = "desk", userId: string = manager) => runtime.chat({ userId, sessionId, message });
  const tickets = async () => runtime.services.tickets.listTickets(await svcCtx(runtime, manager));
  const pending = () => runtime.db.prepare("SELECT token_hash, summary FROM tool_approvals ORDER BY rowid").all();
  return { runtime, send, chat, tickets, pending, llm, expire: () => { now = new Date(+now + 15 * 60_000); } };
}

function codeFrom(reply: string | null): string {
  const code = /\bAPPROVE ([a-f\d]{32})\b/i.exec(reply ?? "")?.[1];
  if (!code) throw new Error("Expected a proposal code.");
  return code;
}

describe("pending approvals in a private review", () => {
  it("shows the exact same list for read-only questions, inspection requests and pending-status queries", async () => {
    const { send, tickets, pending, llm } = setup();
    expect((await send("Are there any pending approvals?")).reply).toMatch(/nothing waiting/i);
    await send(handoff);
    const review = await send("Could I check my open approvals?");
    expect(review.reply).toMatch(/1\. Maya Patel[\s\S]*2\. Jordan/);
    for (const question of [
      "Do I have any approvals still waiting?",
      "What's waiting for me to approve?",
      "Which proposals still need my approval?",
      "Has anything been sent for approval?",
      "What actions are still pending?",
    ]) {
      expect((await send(question)).reply, question).toBe(review.reply);
    }
    expect(pending()).toHaveLength(2);
    expect(await tickets()).toHaveLength(0);
    expect(llm.callCount).toBe(0);
  });

  it("leaves approval advice and other domains outside the list grammar without broadening decisions", () => {
    for (const text of [
      "Is there anything on my calendar to confirm?",
      "Which items have already been approved?",
      "Are there any unresolved reminders?",
      "Show Taylor’s approvals",
      "Which things need my approval?",
      "What is our approval policy?",
      "Could you approve item 2 if the manager agrees?",
    ]) {
      expect(["list", "approve", "cancel", "cancel_remaining"], text).not.toContain(parseToolApprovalCommand(text)?.action);
    }
    expect(parseToolApprovalCommand("Do you have any pending actions?")).toEqual({ action: "list", implicit: true });
    expect(parseToolApprovalCommand("Approve item 2")).toEqual({ action: "approve", number: 2 });
  });

  it("keeps deterministic playground approval lists out of both kinds of conversation memory", async () => {
    const { runtime, chat, llm } = setup(new MockLLMClient([say("Two tickets are still open.")]));
    await chat("Propose tasks from this message: Maya will deliver the private lantern.");
    const listing = await chat("What is still pending?");
    expect(listing.approvalReview).toBe(true);
    expect(listing.reply).toContain("private lantern");

    const other = await chat("What is still pending?", "other-desk");
    expect(other.approvalReview).toBeUndefined();
    expect(other.reply).toBe("Two tickets are still open.");
    expect(llm.callCount).toBe(1);

    expect(runtime.harness.sessions.get({ companyId: COMPANIES.crunch, userId: manager, sessionId: "desk" })).toEqual([]);
    expect(runtime.memory!.transcript.list(COMPANIES.crunch, "playground:desk")).toEqual([]);
    expect(JSON.stringify(runtime.memory!.transcript.list(COMPANIES.crunch, "playground:other-desk")))
      .toContain("Two tickets are still open.");
  });

  it("selects the exact reviewed task and preserves numbers across re-listing and payment-free cancellation", async () => {
    const { send, tickets, pending, llm, runtime } = setup();
    const preview = await send(handoff);
    const code = codeFrom(preview.reply);
    expect(pending()).toHaveLength(2);
    expect(await tickets()).toHaveLength(0);
    expect((await send("Approve the second one.")).reply).toMatch(/isn’t pending in a review/);
    const review = await send("Show my pending approvals");
    expect(review.reply).toMatch(/1\. Maya Patel — review the handout\.[\s\S]*2\. Jordan .* — buy tape\./);
    expect(review.reply).not.toContain(code);
    expect(JSON.stringify(runtime.db.prepare("SELECT entries FROM tool_approval_reviews").all())).not.toContain(code);

    const decision = { messageId: "approve-jordan" };
    const approved = await send("Approve the second one.", decision);
    expect(approved.reply).toMatch(/Item 2.*Jordan .* — buy tape\.[\s\S]*Saved ticket #1/);
    expect((await send("Approve the second one.", decision)).reply).toBe(approved.reply);
    expect((await send("What's still pending?")).reply).toMatch(/1\. Maya.*approve item 1/is);
    expect((await send("Approve the second one")).reply).toMatch(/isn’t pending/);
    expect((await send("Cancel all remaining proposals")).reply).toMatch(/Canceled 1 reviewed proposal[\s\S]*1\. Maya Patel/);
    expect(pending()).toHaveLength(0);
    expect(await tickets()).toMatchObject([{ title: "buy tape.", assigneeEmployeeId: "ct-t2" }]);
    expect(llm.callCount).toBe(0);
  });

  it("only cancels the reviewed set and never reuses a decided or expired number", async () => {
    const { send, pending, tickets, expire } = setup();
    await send(handoff);
    await send("List pending approvals");
    const canceled = await send("Cancel the first one");
    expect(canceled.reply).toMatch(/Canceled item 1.*Maya Patel/is);
    await send(another);
    expect((await send("Approve item 3")).reply).toMatch(/isn’t pending/);
    expect((await send("Cancel all remaining proposals")).reply).toMatch(/2\. Jordan .*buy tape/);
    expect(pending()).toHaveLength(1);
    expect((await send("Show my pending approvals")).reply).toMatch(/3\. Maya Patel.*order paper/is);
    expect((await send("Approve the first one")).reply).toMatch(/isn’t pending/);
    expire();
    expect((await send("Approve item 3")).reply).toMatch(/isn’t pending/);
    await send(handoff);
    expect((await send("Show my pending approvals")).reply).toMatch(/4\. Maya Patel[\s\S]*5\. Jordan/);
    expect((await send("Approve item 3")).reply).toMatch(/isn’t pending/);
    expect(await tickets()).toHaveLength(0);
    expect(pending()).toHaveLength(2);
  });

  it("keeps one actor's review inside the same channel, private conversation and Telegram topic", async () => {
    const { send, pending, tickets } = setup(new MockLLMClient([]), { telegram: true });
    const privateTopic = { channel: "telegram" as const, sender: "tg:411", conversationId: "telegram:123:411:topic:7" };
    const code = codeFrom((await send(another, privateTopic)).reply);
    expect((await send("Show my pending approvals", privateTopic)).reply).toMatch(/1\. Maya Patel/);
    const otherTopic = { ...privateTopic, conversationId: "telegram:123:411:topic:8" };
    expect((await send("Show my pending approvals", otherTopic)).reply).toMatch(/nothing waiting/);
    expect((await send("Approve item 1", otherTopic)).reply).toMatch(/isn’t pending/);
    expect((await send("Show my pending approvals", { ...privateTopic, sender: "tg:422" })).reply).toMatch(/Only a manager/);
    expect((await send(`APPROVE ${code}`, otherTopic)).reply).toMatch(/no pending action/);
    expect(pending()).toHaveLength(1);
    expect(await tickets()).toHaveLength(0);
    expect((await send("Approve item 1", privateTopic)).reply).toMatch(/Maya Patel.*order paper[\s\S]*Saved ticket/);
  });

  it("checks the current channel even if two providers use the same private conversation ID", async () => {
    const { send, pending } = setup();
    const code = codeFrom((await send(another)).reply);
    await send("Show pending approvals");
    const otherChannel = { channel: "whatsapp" as const };
    expect((await send("List pending approvals", otherChannel)).reply).toMatch(/nothing waiting/);
    expect((await send(`APPROVE ${code}`, otherChannel)).reply).toMatch(/no pending action/);
    expect((await send("Approve item 1", otherChannel)).reply).toMatch(/isn’t pending/);
    expect((await send("Along, approve item 1", { chatType: "group" })).reply).toMatch(/privately/);
    expect(pending()).toHaveLength(1);
  });

  it.each(["DENY", "REJECT"])("%s an explicit code closes the proposal without executing it", async verb => {
    const { chat, tickets, pending, llm } = setup();
    const preview = await chat(another);
    const code = codeFrom(preview.reply);
    const id = preview.fileReview?.proposals?.items[0].proposalId;
    expect(id).toMatch(/^[a-f\d]{64}$/);
    const refused = await chat(`${verb} ${code}`);
    expect(refused.approvalDecision).toEqual({ state: "cancelled", proposalIds: [id] });
    expect(JSON.stringify(refused)).not.toContain(code);
    expect(refused.reply).toMatch(/canceled.*Maya Patel/is);
    expect(pending()).toHaveLength(0);
    expect(await tickets()).toHaveLength(0);
    expect(llm.callCount).toBe(0);
  });

  it("returns exact opaque receipts for scoped, replayed, and bulk playground decisions", async () => {
    const { chat, runtime, tickets, pending } = setup();
    const preview = await chat(handoff);
    const [first, second] = preview.fileReview!.proposals!.items;
    expect(first.proposalId).toMatch(/^[a-f\d]{64}$/);
    expect(second.proposalId).toMatch(/^[a-f\d]{64}$/);
    expect(first.proposalId).not.toBe(second.proposalId);
    for (const proposal of [first, second]) {
      expect(pending()).not.toContainEqual(expect.objectContaining({ token_hash: proposal.proposalId }));
      expect(JSON.stringify(pending())).not.toContain(proposal.token);
    }

    await chat("Show my pending approvals");
    const request = { userId: manager, sessionId: "desk", message: "Approve the second one", messageId: "approve-2" };
    const approved = await runtime.chat(request);
    expect(approved.approvalDecision).toEqual({ state: "completed", number: 2, proposalIds: [second.proposalId] });
    const replayed = await runtime.chat(request);
    expect(replayed.replayed).toBe(true);
    expect(replayed.approvalDecision).toEqual(approved.approvalDecision);
    expect(await tickets()).toHaveLength(1);

    const wrongActor = await chat(`DENY ${first.token}`, "desk", USERS.crunchEmployee);
    const wrongSession = await chat(`REJECT ${first.token}`, "other-desk");
    for (const receipt of [wrongActor, wrongSession]) {
      expect(receipt.approvalDecision).toEqual({ state: "missing", proposalIds: [] });
    }

    // A new duplicate-looking item is outside the previously reviewed set.
    const extra = (await chat("Propose tasks from this message: Maya will review the handout."))
      .fileReview!.proposals!.items[0];
    expect(extra.summary).toBe(first.summary);
    expect(extra.proposalId).not.toBe(first.proposalId);
    const cancelled = await chat("Cancel all remaining proposals");
    expect(cancelled.approvalDecision).toEqual({ state: "cancelled", proposalIds: [first.proposalId] });
    expect(pending()).toHaveLength(1);

    const bare = await chat("Reject it");
    expect(bare.approvalDecision).toEqual({ state: "cancelled", proposalIds: [extra.proposalId] });
    expect(pending()).toHaveLength(0);
    expect(await tickets()).toHaveLength(1);
  });

  it("blocks malformed decisions and keeps explicit reminder commands out of the approval queue", async () => {
    const { send, tickets, pending, llm, runtime } = setup();
    await send(another);
    await send("Show pending approvals");
    for (const text of ["APPROVE 00000000000000", "APPROVE invalid-code", "Approve item 9", "Approve both", "Yes to both", "Do not approve item 1", "Approve item 1 and item 2"]) {
      expect((await send(text)).reply).toMatch(/show my pending approvals/i);
    }
    expect((await send("remind me in 2 hours to call the supplier")).reply).toContain("call the supplier");
    expect((await send("cancel it")).reply).toMatch(/Cancelled: .*call the supplier/);
    expect((await send("my reminders")).reply).toMatch(/no reminders scheduled/);
    await send("my work inbox every weekday at 8am");
    expect((await send("change that to 9:45am")).reply).toMatch(/9:45am/);
    expect((await send("CANCEL ALL REMINDERS")).reply).toMatch(/Cancelled: .*my work inbox/);
    const deliveries = runtime.db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE status = 'scheduled'").get();
    expect(deliveries).toEqual({ n: 0 });
    expect(pending()).toHaveLength(1);
    expect(await tickets()).toHaveLength(0);
    expect(llm.callCount).toBe(0);
  });

  it("keeps approval codes out of later model messages after proposing a policy-gated relay", async () => {
    const model = new MockLLMClient([
      callTools(["message_person", { to: "Maya", message: "Open at 7" }]), say("Done"), say("Hello"),
    ]);
    const { send, runtime } = setup(model, { approvals: ["message_person"] });
    const code = codeFrom((await send("Tell Maya to open at 7")).reply);
    const actor = await runtime.resolveActor(manager);
    const key = { companyId: actor.companyId, userId: actor.userId, sessionId: "imessage:desk" };
    expect(JSON.stringify(runtime.harness.sessions.get(key))).not.toContain(code);
    expect(JSON.stringify(runtime.memory!.transcript.list(actor.companyId, "desk"))).not.toContain(code);
    await send("Hello there");
    expect(model.callCount).toBeGreaterThan(2);
    expect(JSON.stringify(model.requests)).not.toContain(code);
  });
});
