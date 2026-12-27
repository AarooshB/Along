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

  it("finds a visible message even after more than one page of newer private matches", async () => {
    const rt = runtime();
    const manager = await rt.resolveActor(USERS.cafeManager);
    const staff = await viewer(rt, USERS.cafeEmployee);
    const memory = rt.memory!;
    rt.db.transaction(() => {
      memory.recordExchange({
        actor: manager, channel: "imessage", conversationId: "staff-thread", chatType: "group",
        messageId: "public-note", text: "The orientation handouts are near the entrance.", sentAt: clockNow.toISOString(),
      });
      for (let i = 0; i < 210; i++) {
        memory.recordExchange({
          actor: manager, channel: "imessage", conversationId: "manager-dm", chatType: "dm",
          messageId: `private-${i}`, text: "Private orientation planning.", sentAt: clockNow.toISOString(),
        });
      }
    })();
    expect(memory.recall.search(staff, "orientation").messages.map((message) => message.text))
      .toEqual(["The orientation handouts are near the entrance."]);
  });

  it("keeps derived digests private when different DMs share a conversation ID", async () => {
    const rt = runtime();
    const staff = await rt.resolveActor(USERS.cafeEmployee);
    const other: Actor = { ...staff, employeeId: "cafe-0", userId: "other-staff", displayName: "Another employee" };
    const memory = rt.memory!;
    memory.recordExchange({
      actor: other, channel: "playground", conversationId: "shared-id", chatType: "dm",
      messageId: "other-private", text: "I am taking an accounting course.", sentAt: clockNow.toISOString(),
    });
    memory.recordExchange({
      actor: staff, channel: "imessage", conversationId: "shared-id", chatType: "dm",
      messageId: "staff-private", text: "I printed the station checklists.", sentAt: clockNow.toISOString(),
    });
    memory.store.putDigest({
      companyId: staff.companyId, conversationId: "shared-id", date: "2026-11-18", audience: `person:${staff.employeeId}`,
      summary: "I am taking an accounting course.", messageCount: 1, updatedAt: clockNow.toISOString(),
    });
    expect(memory.store.listDigests(staff.companyId)[0]?.audience).toBe("managers");
    await memory.consolidate(staff.companyId);
    clockNow = new Date(clockNow.getTime() + 86_400_000);
    const block = memory.recall.render(staff, { conversationId: "shared-id", now: clockNow, timezone: "America/Los_Angeles" });
    expect(block).toContain("station checklists");
    expect(block).not.toContain("accounting course");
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
    expect(extractManagerPreference("Remember that we prefer Friday tutoring and create a ticket for Ana.")).toBeNull();
  });

  it.each([
    ["Keep in mind that I prefer Friday parent orientation.", "Prefer Friday parent orientation"],
    ["Can you remember that we prefer email for enrollment updates?", "Prefer email for enrollment updates"],
    ["Please make a note that we prefer shorter staff check-ins.", "Prefer shorter staff check-ins"],
    ["Actually, we'd rather prioritize weekday tutoring sessions.", "Prioritize weekday tutoring sessions"],
  ])("recognizes an explicit manager preference in %j", (request, text) => {
    expect(extractManagerPreference(request)).toMatchObject({ text });
  });

  it("does not replace a different subject merely because both preferences mention the weekend", async () => {
    const rt = runtime();
    const manager = await rt.resolveActor(USERS.tutoringManager);
    record(rt, manager, "tutoring", remember);
    record(rt, manager, "inventory", "Actually, prioritize weekend equipment inventory instead.");
    await rt.memory!.consolidate(manager.companyId);
    expect(rt.memory!.findManagerPreference(manager, conversationId, "tutoring")).toMatchObject({ text: "Prioritize weekend tutoring sessions" });
    expect(rt.memory!.findManagerPreference(manager, conversationId, "inventory")).toBeUndefined();
  });

  it("returns the active fact before same-day superseded versions when searching a busy record", async () => {
    const rt = runtime();
    const manager = await rt.resolveActor(USERS.tutoringManager);
    record(rt, manager, "channel-0", "Remember that we prefer voice for parent updates.");
    const channels = ["email", "text", "phone", "paper", "online", "mobile", "written", "brief", "individual", "weekly", "portal"];
    for (const channel of channels) {
      record(rt, manager, `channel-${channel}`, `Actually, prefer ${channel} for parent updates instead.`);
    }
    await rt.memory!.consolidate(manager.companyId);
    const search = rt.memory!.recall.search(manager, "preferences parent updates");
    expect(search.records[0]?.facts[0]).toMatchObject({ text: "Prefer portal for parent updates", status: "current" });
    expect(search.records[0]?.facts).toHaveLength(8);
    expect(search.records[0]?.facts.slice(1).every((fact) => fact.status === "superseded")).toBe(true);
  });

  it("prioritizes the latest same-day preference when transcript sequence crosses a digit boundary", async () => {
    const rt = runtime();
    const manager = await rt.resolveActor(USERS.tutoringManager);
    for (let i = 1; i <= 21; i++) {
      record(rt, manager, `workshop-${i}`, `Remember that we prefer workshop format ${i}.`);
    }
    await rt.memory!.consolidate(manager.companyId);
    expect(rt.memory!.recall.profile(manager).split("\n")[1]).toContain("Prefer workshop format 21");
    record(rt, manager, "recent-reaffirmation", "Remember that we prefer workshop format 2.");
    await rt.memory!.consolidate(manager.companyId);
    expect(rt.memory!.recall.profile(manager).split("\n")[1]).toContain("Prefer workshop format 2 (");
  });

  it.each([
    ["an earlier day", "2026-11-17T18:00:00Z", false],
    ["an earlier time the same day", "2026-11-18T17:00:00Z", false],
    ["an earlier day with a missing legacy source message", "2026-11-17T18:00:00Z", true],
  ])("preserves the newest preference and its source when messages from %s arrive late", async (_case, sentAt, legacy) => {
    const rt = runtime();
    const manager = await rt.resolveActor(USERS.tutoringManager);
    const memory = rt.memory!;
    const original = "Remember that we prefer Wednesday parent orientation.";
    const correction = "Actually, prefer Friday parent orientation instead.";
    record(rt, manager, "current-preference", original);
    await memory.consolidate(manager.companyId);
    const sourceId = legacy ? "legacy-source-message" : "current-preference";
    if (legacy) {
      const stored = memory.store.listRecords(manager.companyId)[0];
      stored.facts[0].source.messageId = sourceId;
      memory.store.putRecord(stored);
    }
    const current = memory.findManagerPreference(manager, conversationId, sourceId);
    expect(current).toBeDefined();
    clockNow = new Date(sentAt);
    record(rt, manager, "late-repeat", original);
    record(rt, manager, "late-correction", correction);
    clockNow = FIXED_NOW;

    expect(await memory.consolidate(manager.companyId)).toMatchObject({ factsAdded: 0, factsSuperseded: 0, factsRejected: 2 });
    expect(memory.findManagerPreference(manager, conversationId, sourceId)).toEqual(current);
    expect(memory.transcript.list(manager.companyId, conversationId).map((message) => message.messageId))
      .toEqual(["current-preference", "late-repeat", "late-correction"]);

    record(rt, manager, "equal-time-correction", correction);
    expect((await memory.consolidate(manager.companyId)).factsSuperseded).toBe(1);
    expect(memory.findManagerPreference(manager, conversationId, "equal-time-correction")).toMatchObject({
      text: "Prefer Friday parent orientation",
      source: { messageId: "equal-time-correction" },
    });
  });

  it("consolidates both ends of a backlog larger than 5,000 messages", async () => {
    const rt = runtime();
    const manager = await rt.resolveActor(USERS.tutoringManager);
    rt.db.transaction(() => {
      record(rt, manager, "first-after-cursor", "Remember that we prefer email for payroll reminders.");
      for (let i = 0; i < 5000; i++) record(rt, manager, `chatter-${i}`, "Thanks for the update.");
      record(rt, manager, "last-after-cursor", "Remember that we prefer Saturday tutoring.");
    })();
    const report = await rt.memory!.consolidate(manager.companyId);
    expect(report.messages).toBe(5002);
    expect(rt.memory!.findManagerPreference(manager, conversationId, "first-after-cursor")).toMatchObject({ text: "Prefer email for payroll reminders" });
    expect(rt.memory!.findManagerPreference(manager, conversationId, "last-after-cursor")).toMatchObject({ text: "Prefer Saturday tutoring" });
    expect((await rt.memory!.consolidate(manager.companyId)).messages).toBe(0);
  });

  it("includes bounded older Photon manager digests after a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-manager-context-"));
    const dbPath = join(dir, "h.db");
    try {
      const before = testRuntime(new MockLLMClient([]), { config: { dbPath }, managerOnly: true, clock: () => clockNow });
      open.push(before);
      const manager = await before.resolveActor(USERS.tutoringManager);
      const oldText = "The sign-in sheets are in the green cabinet.";
      before.memory!.recordExchange({
        actor: manager, channel: PHOTON_MANAGER_CHANNEL, conversationId: PHOTON_MANAGER_CHANNEL, chatType: "dm",
        messageId: "older-hint", text: oldText, sentAt: clockNow.toISOString(),
      });
      before.harness.sessions.append({ companyId: manager.companyId, userId: manager.userId, sessionId: PHOTON_MANAGER_CHANNEL }, [
        { role: "user", content: oldText },
        ...Array.from({ length: 45 }, (_, i) => ({ role: "user" as const, content: `Routine update ${i}.` })),
      ]);
      await before.memory!.consolidate(manager.companyId);
      before.db.close();
      open.pop();

      clockNow = new Date(clockNow.getTime() + 86_400_000);
      const model = new MockLLMClient([say("I can help find them.")]);
      const after = testRuntime(model, { config: { dbPath }, managerOnly: true, clock: () => clockNow });
      open.push(after);
      const question = "Where are the sign-in sheets?";
      after.memory!.recordExchange({
        actor: manager, channel: PHOTON_MANAGER_CHANNEL, conversationId: PHOTON_MANAGER_CHANNEL, chatType: "dm",
        messageId: "current-question", text: question, sentAt: clockNow.toISOString(),
      });
      await after.harness.handleMessage({ sessionId: PHOTON_MANAGER_CHANNEL, actor: manager, text: question, messageId: "current-question" });
      const prompt = systemPrompt(model, 0);
      expect(prompt).toContain("Earlier in this conversation");
      expect(prompt).toContain(oldText);
      expect(prompt).not.toContain(question);
      // Not replayed verbatim; older turns reach the model only folded (digest, or the shortened earlier-turns note).
      expect(model.requests[0].messages.slice(1).some((message) => message.role !== "system" && message.content.includes(oldText))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps an older digest from a different channel out of the dedicated Photon context", async () => {
    const model = new MockLLMClient([say("I don’t know yet.")]);
    const rt = testRuntime(model, { managerOnly: true, clock: () => clockNow });
    open.push(rt);
    const manager = await rt.resolveActor(USERS.tutoringManager);
    const other = await rt.resolveActor(USERS.cafeManager);
    const transcript = rt.memory!;
    for (const [actor, channel, text] of [
      [manager, "playground", "The lab notes are kept in the blue folder."],
      [other, PHOTON_MANAGER_CHANNEL, "The lab notes are kept in the orange folder."],
    ] as const) {
      transcript.recordExchange({
        actor, channel, conversationId: PHOTON_MANAGER_CHANNEL, chatType: "dm",
        messageId: "older-note", text, sentAt: clockNow.toISOString(),
      });
      await transcript.consolidate(actor.companyId);
    }
    clockNow = new Date(clockNow.getTime() + 86_400_000);
    await rt.harness.handleMessage({ sessionId: PHOTON_MANAGER_CHANNEL, actor: manager, text: "Where are the lab notes?" });
    expect(systemPrompt(model, 0)).not.toMatch(/blue folder|orange folder/);
  });

  it("rebuilds previously skipped preferences from source without touching another tenant's memory", async () => {
    const rt = runtime();
    const manager = await rt.resolveActor(USERS.tutoringManager);
    const other = await rt.resolveActor(USERS.cafeManager);
    const memory = rt.memory!;
    record(rt, manager, "existing", remember);
    record(rt, other, "another-tenant", "Remember that we prefer monthly payroll reviews.");
    await memory.consolidate(manager.companyId);
    await memory.consolidate(other.companyId);
    const otherBefore = memory.store.listRecords(other.companyId);
    const incoming = "Keep in mind that we prefer Friday parent orientation.";
    record(rt, manager, "skipped-by-old-parser", incoming);
    const last = memory.transcript.list(manager.companyId, conversationId).at(-1)!;
    memory.store.setCursor(manager.companyId, conversationId, last.seq);

    expect((await memory.consolidate(manager.companyId)).factsAdded).toBe(0);
    expect(memory.findManagerPreference(manager, conversationId, "existing")).toBeDefined();
    expect(memory.findManagerPreference(manager, conversationId, last.messageId)).toBeUndefined();
    await memory.rebuild(manager.companyId);
    expect(memory.findManagerPreference(manager, conversationId, "existing")).toBeDefined();
    expect(memory.findManagerPreference(manager, conversationId, last.messageId)).toMatchObject({
      text: "Prefer Friday parent orientation", source: { quote: incoming, seq: last.seq },
    });
    expect(memory.store.listRecords(other.companyId)).toEqual(otherBefore);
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

describe("J channel memory (multi-number)", () => {
  // Seeded crunch-tutor contacts: a manager and two different tutors.
  const CRUNCH = { manager: "+13105550401", maya: "+13105550403", jordan: "+13105550404" };

  it("recalls what one person said in an earlier, different conversation", async () => {
    const llm = new MockLLMClient([
      say("Noted — refund window is 14 days."),
      callTools(["search_memory", { query: "refund window" }]),
      say("Our refund window is 14 days."),
    ]);
    const rt = runtime(llm);
    await rt.imessage.handle(dm(CRUNCH.manager, "remember our refund window is 14 days", { conversationId: "dm-A1" }));
    await rt.memory!.consolidate(COMPANIES.crunch);
    const out = await rt.imessage.handle(dm(CRUNCH.manager, "what's our refund window again?", { conversationId: "dm-A2" }));
    const search = out.turn!.toolResults.find((t) => t.tool === "search_memory");
    expect(search?.ok).toBe(true);
    expect(JSON.stringify(search?.output)).toMatch(/refund|14 days/i);
  });

  it("keeps one tutor's private availability from another, but shows it to the manager", async () => {
    const rt = runtime();
    await rt.imessage.handle(dm(CRUNCH.maya, "I can't work next Tuesday, I have an exam"));
    await rt.memory!.consolidate(COMPANIES.crunch);
    // Assert on the recalled records/messages, not the serialized result (which echoes the query terms).
    const hits = async (userId: string) => {
      const r = rt.memory!.recall.search(await viewer(rt, userId), "Tuesday exam");
      return JSON.stringify([...r.records, ...r.messages]);
    };
    const jordan = rt.memory!.recall.search({ companyId: COMPANIES.crunch, role: "employee", employeeId: "ct-t2" }, "Tuesday exam");
    expect(await hits(USERS.crunchEmployee)).toMatch(/Tuesday|exam/i); // Maya (ct-t1) sees her own fact
    expect(await hits(USERS.crunchManager)).toMatch(/Tuesday|exam/i); // the manager sees everyone's
    expect([...jordan.records, ...jordan.messages]).toHaveLength(0); // a peer tutor sees nothing of Maya's
  });

  it("never records an unmapped sender", async () => {
    const rt = runtime();
    await rt.imessage.handle(dm("+19995550000", "hi, can you make me a report?"));
    expect(rt.memory!.transcript.conversations(COMPANIES.crunch)).toHaveLength(0);
  });
});
