/** Multi-session regressions for the deterministic memory service. All identities and messages are fictional. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Actor } from "../src/contracts";
import { MockLLMClient } from "../src/llm/mockLlmClient";
import { PHOTON_MANAGER_CHANNEL } from "../src/memory";
import { timeIn } from "../src/memory/match";
import { TranscriptStore } from "../src/memory/transcript";
import { migrateTranscriptSearch } from "../src/memory/transcriptSearch";
import { formatMemoryForModel } from "../src/tools/searchMemoryTool";
import { FIXED_NOW, testRuntime, USERS, type TestRuntime } from "./helpers";

let rt: TestRuntime;
let manager: Actor, lena: Actor, priya: Actor;
let seq = 0;
const group = { channel: "imessage", conversationId: "team" };
const timezone = "America/Los_Angeles";
const now = FIXED_NOW;
const yesterday = "2026-11-17T19:00:00Z";

beforeEach(async () => {
  rt = testRuntime(new MockLLMClient([]), { memoryAutoConsolidate: false });
  manager = await rt.resolveActor(USERS.cafeManager);
  lena = await rt.resolveActor(USERS.cafeEmployee);
  priya = (await rt.services.identities.resolvePhone!("+13105550103"))!;
});
afterEach(() => rt.db.close());

function say(actor: Actor, text: string, overrides: {
  sentAt?: string; conversationId?: string; channel?: string; chatType?: "dm" | "group"; messageId?: string; reply?: string;
} = {}) {
  rt.memory!.recordExchange({
    actor, channel: group.channel, chatType: "dm", conversationId: actor.userId, messageId: `note-${++seq}`,
    sentAt: yesterday, text, ...overrides,
  });
}
const inGroup = (actor: Actor, text: string, overrides = {}) => say(actor, text, { ...group, chatType: "group", ...overrides });
const run = () => rt.memory!.consolidate(lena.companyId);
const current = (record = `person-${lena.employeeId}`) => rt.memory!.store.getRecord(lena.companyId, record)?.facts.filter((f) => f.status === "current") ?? [];
const hits = (query: string) => rt.memory!.recall.search(lena, query, { now, timezone });

describe("An answer to a group belongs to everyone in that group", () => {
  it("resolves a historical group despite a newer DM, and refuses ambiguous provider collisions", () => {
    const lookup = () => rt.memory!.groupOf(lena.companyId, group.conversationId);
    expect(lookup()).toBeUndefined();
    inGroup(lena, "The team order is here");
    say(priya, "An unrelated private conversation", { channel: "whatsapp", conversationId: group.conversationId });
    expect(lookup()).toEqual(group);
    inGroup(manager, "Another group", { channel: "telegram" });
    expect(lookup()).toBeNull();
    expect(rt.memory!.chatTypeOf(lena.companyId, group.conversationId)).toBe("group");
  });

  it("restricts profile, search, recent history, digests and automatic recall to this exact group, even for the owner", async () => {
    const owner = { ...manager, level: "owner" as const };
    inGroup(lena, "I love cinnamon for inventory day");
    inGroup(priya, "I love nutmeg for inventory day", { conversationId: "other" });
    inGroup(manager, "I like vanilla for inventory day", { channel: "whatsapp" });
    say(owner, "I prefer saffron for inventory day", { conversationId: group.conversationId });
    say(priya, "I prefer ginger for inventory day");
    await run();
    const mem = rt.memory!;
    const viewer = { ...owner, group };
    const privateTerms = /nutmeg|vanilla|saffron|ginger/i;
    for (const data of [
      mem.recall.profile(viewer), mem.recall.search(viewer, "inventory day"),
      mem.recall.render(viewer, { ...group, query: "inventory day", now, timezone }),
      mem.transcript.list(lena.companyId, group.conversationId, { viewer }),
    ]) {
      expect(JSON.stringify(data)).toContain("cinnamon");
      expect(JSON.stringify(data)).not.toMatch(privateTerms);
    }
    // In a direct message, the product's existing company-visible group policy still applies.
    expect(JSON.stringify(mem.recall.search(owner, "inventory day"))).toMatch(/saffron/);
    expect(JSON.stringify(mem.recall.search(lena, "inventory day"))).toMatch(/nutmeg/);
  });

  it("does not allow a new status in another group to erase a current fact here", async () => {
    inGroup(lena, "the espresso machine is broken");
    await run();
    inGroup(priya, "fixed the espresso machine", { conversationId: "kiosk" });
    await run();
    const profile = rt.memory!.recall.profile({ ...manager, group });
    expect(profile).toContain("broken");
    expect(profile).not.toContain("fixed");
  });

  it("isolates model-generated aliases by audience and group and hides links to private records", async () => {
    say(priya, "I like cocoa");
    inGroup(lena, "I love peppermint");
    inGroup(priya, "The toaster is broken");
    inGroup(manager, "The blender is broken", { conversationId: "kiosk" });
    await run();
    const batches: string[][] = [];
    for (let i = 0; i < 5; i++) {
      await rt.memory!.enrich(lena.companyId, async (facts) => {
        batches.push(facts);
        return facts.map(() => ["coffee"]);
      });
    }
    expect(batches.length).toBeGreaterThanOrEqual(3);
    const search = rt.memory!.recall.search({ ...lena, group }, "toaster");
    expect(JSON.stringify(search)).not.toContain(`person-${priya.employeeId}`);
    expect(JSON.stringify(search)).not.toMatch(/blender|cocoa/);
  });

  it("recomputes links from visible evidence and ignores aliases from legacy mixed batches", async () => {
    inGroup(priya, "I love muffins");
    inGroup(lena, "The espresso machine is broken");
    say(priya, "The hidden printer is broken");
    await run();
    const mem = rt.memory!;
    const person = `person-${priya.employeeId}`;
    const links = (viewer: Actor) => mem.recall.visibleRecords(viewer).find((r) => r.id === "operations")?.links;
    expect(links(lena)).not.toContain(person);
    expect(links(manager)).toContain(person);
    expect(hits("espresso").records[0].links).not.toContain(person);
    const legacy = mem.store.getRecord(lena.companyId, person)!;
    delete legacy.facts[0].source.channel;
    legacy.facts[0].aliases = ["privatecode"];
    mem.store.putRecord(legacy);
    expect(hits("privatecode")).toMatchObject({ messages: [], records: [] });
    expect(JSON.stringify(mem.recall.visibleRecords(lena))).not.toMatch(/privatecode|hidden printer/);
    expect(mem.recall.profile({ ...manager, group })).not.toMatch(/privatecode|hidden printer|muffins/);
  });

  it("keeps manager texts and assistant quotations out of groups with colliding raw IDs", async () => {
    const managerPhone = { channel: PHOTON_MANAGER_CHANNEL, conversationId: group.conversationId };
    say(manager, "Remember we prefer juniper investment plans", { ...managerPhone, reply: "Got it, juniper." });
    say(manager, "I prefer linden contracts", { conversationId: group.conversationId, reply: "Noted, linden." });
    inGroup(priya, "The team uses birch supplies");
    await run();
    const mem = rt.memory!;
    const viewer = { ...manager, group };
    expect(mem.recall.render(viewer, { now, timezone, query: "juniper linden birch" })).toContain("birch");
    const search = mem.recall.search(viewer, "juniper linden birch");
    expect(JSON.stringify([
      mem.recall.render(viewer, { now, timezone, query: "juniper linden birch" }),
      mem.recall.visibleRecords(viewer), search.records, search.messages,
      mem.store.listDigests(manager.companyId, { viewer }),
    ])).not.toMatch(/juniper|linden/i);
  });
});

describe("Retrieval across busy conversations", () => {
  it("finds the older, specific text despite hundreds of newer partial matches", async () => {
    say(lena, "The pastry invoice is in the cobalt folder", { conversationId: "old-inbox" });
    for (let i = 0; i < 400; i++) say(lena, `Routine pastry check ${i}`, { sentAt: now.toISOString() });
    expect(hits("pastry invoice").messages[0].text).toContain("cobalt");
    expect(hits("pastry yesterday").messages[0]?.text).toContain("cobalt");
    const prompt = rt.memory!.recall.render(lena, { conversationId: lena.userId, query: "where's the pastry invoice", now, timezone });
    expect(prompt).toContain("cobalt");
  });

  it("recognizes the speaker, a transposition, accents and the tail of a long note", () => {
    say(lena, "The projector lives in Café Sol");
    say(lena, "miscellaneous logistics ".repeat(40) + "The titanium badge is in drawer nine.");
    expect(hits("Lena").messages.length).toBe(2);
    expect(hits("projectro").messages[0]?.text).toContain("projector");
    expect(hits("cafe").messages[0]?.text).toContain("Café Sol");
    expect(hits("titanium badge").messages[0]?.text).toContain("drawer nine");
  });

  it("returns no records for unrelated substrings or numbered lookalikes", () => {
    say(lena, "Bought a carpet, invoice 12345");
    expect(hits("car").messages).toEqual([]);
    expect(hits("invoice 123").messages.map((m) => m.text)).not.toContain("Bought a carpet, invoice 12345");
    expect(hits("123").messages).toEqual([]);
  });

  it("keeps single-digit numbers distinct when recalling old tasks and room numbers", () => {
    say(lena, "Ticket #7 is for room 3");
    say(lena, "Ticket #70 is for room 4");
    say(lena, "Ticket #8 is for room 30");
    expect(hits("ticket #7").messages.map(m => m.text)).toEqual(["Ticket #7 is for room 3"]);
    expect(hits("room 3").messages.map(m => m.text)).toEqual(["Ticket #7 is for room 3"]);
    expect(hits("ticket #1").messages).toHaveLength(0);
  });

  it("applies required numbers before the candidate limit even when other words are more selective", () => {
    say(lena, "Invoice 42 is in the blue binder");
    for (let i = 0; i < 250; i++) say(lena, "Invoice adjustment");
    for (let i = 0; i < 500; i++) say(priya, "42");
    expect(hits("invoice adjustment 42").messages.map(m => m.text)).toEqual(["Invoice 42 is in the blue binder"]);
    expect(hits("invoice 42").messages.map(m => m.text)).toEqual(["Invoice 42 is in the blue binder"]);
  });

  it("handles raw user text with grammar-like words and very large dates safely", () => {
    say(lena, "The constructor fixed the damaged espresso cart");
    expect(() => hits('constructor NEAR "OR" + * - /')).not.toThrow();
    expect(() => hits("espresso 999999999999 days ago")).not.toThrow();
    expect(() => hits("espresso from 9999-12-31")).not.toThrow();
    expect(() => hits("espresso from 0000-01-01")).not.toThrow();
    expect(() => rt.memory!.recall.render(lena, { query: Array.from({ length: 1100 }, (_, i) => `item${i}`).join(" "), now, timezone })).not.toThrow();
  });

  it("skips exact messages already in the DM session without dropping messages sent outside it", () => {
    say(lena, "Please move the lesson", { reply: "Done!" });
    rt.memory!.recordSent({ actor: lena, channel: "imessage", conversationId: lena.userId, messageId: "reminder", text: "Meet Ari in room 8" });
    const prompt = rt.memory!.recall.render(lena, {
      conversationId: lena.userId, now, timezone, recentInHistory: new Set(["Please move the lesson", "Done!"]),
    });
    expect(prompt).toContain("Meet Ari in room 8");
    expect(prompt).not.toMatch(/move the lesson|Done!/);
  });
});

describe("Calendar and updates", () => {
  it.each([
    ["2026-11-18", "2026-10-01", "2026-10-31"],
    ["2024-03-03", "2024-02-01", "2024-02-29"],
    ["2027-01-31", "2026-12-01", "2026-12-31"],
  ])("resolves last month as one calendar month from %s", (today, from, to) => {
    expect(timeIn("roster last month", today)).toMatchObject({ from, to });
  });

  it("filters by the company's day, including the DST clock change, before ranking", () => {
    for (const [stamp, name] of [
      ["2026-11-01T06:59:59Z", "early"], ["2026-11-01T07:00:00Z", "start"],
      ["2026-11-02T07:59:59Z", "end"], ["2026-11-02T08:00:00Z", "late"],
    ]) say(lena, `Roster ${name}`, { sentAt: stamp });
    const options = { now: new Date("2026-11-02T19:00Z"), timezone };
    const day = rt.memory!.recall.search(lena, "roster yesterday", options);
    expect(day.messages.map((m) => m.text)).toEqual(["Roster end", "Roster start"]);
    expect(rt.memory!.recall.search(lena, "yesterday", options).messages).toEqual(day.messages);
  });

  it("keeps unrelated preferences and ignores corrections that name a different topic", async () => {
    say(lena, "I prefer bus travel");
    say(lena, "I prefer vegetarian lunches");
    say(lena, "Actually the payroll forms went to Denise");
    await run();
    expect(current().map((f) => f.text)).toEqual(["I prefer bus travel", "I prefer vegetarian lunches"]);
  });

  it("doesn't retract another speaker's statement or a different group's fact", async () => {
    inGroup(lena, "I love croissants");
    await run();
    inGroup({ ...priya, displayName: lena.displayName }, "Never mind");
    inGroup(lena, "Scratch that", { conversationId: "kiosk" });
    await run();
    expect(current().map((f) => f.text)).toEqual(["I love croissants"]);
  });

  it("keeps a new occurrence of the same absence and expires its dated correction", async () => {
    say(lena, "I can't work Saturday", { sentAt: "2026-11-11T18:00:00Z" });
    say(lena, "I can't work Saturday");
    await run();
    expect(current().map((f) => f.validUntil)).toEqual(["2026-11-21"]);
    say(lena, "Actually I can work Saturday after all", { sentAt: now.toISOString() });
    await run();
    expect(current()[0]).toMatchObject({ kind: "correction", validUntil: "2026-11-21" });
    const nextWeek = new Date("2026-11-23T18:00:00Z");
    expect(rt.memory!.recall.render(lena, { now: nextWeek, timezone })).not.toContain("Saturday after all");
    expect(rt.memory!.recall.search(lena, "Saturday", { now: nextWeek, timezone }).records[0].facts[0].status).toBe("expired");
  });

  it("won't let a delayed text (or a rebuild) replace a newer resolution", async () => {
    inGroup(lena, "fixed the espresso machine", { sentAt: now.toISOString() });
    await run();
    inGroup(priya, "the espresso machine is broken", { sentAt: "2026-11-18T15:00:00Z" });
    await run();
    expect(current("operations").map((f) => f.text)).toEqual([expect.stringContaining("fixed")]);
    await rt.memory!.rebuild(lena.companyId);
    expect(current("operations").map((f) => f.text)).toEqual([expect.stringContaining("fixed")]);
  });
});

describe("Durability and bounded context", () => {
  it("backfills old transcripts and updates the index on edits and deletes", () => {
    rt.db.exec(`
      DROP TRIGGER IF EXISTS message_search_insert; DROP TRIGGER IF EXISTS message_search_delete;
      DROP TRIGGER IF EXISTS message_search_update; DROP TABLE IF EXISTS message_search;
    `);
    say(lena, "The task chart is behind the cyan door");
    for (let i = 0; i < 10; i++) say(priya, "The other cyan chart is private");
    const find = (q: string) => new TranscriptStore(rt.db).search(lena.companyId, lena, [q], 1).map((m) => m.text);
    expect(find("cyan")).toEqual(["The task chart is behind the cyan door"]); // fallback
    rt.db.transaction(() => migrateTranscriptSearch(rt.db))();
    expect(find("cyan")).toEqual(["The task chart is behind the cyan door"]);
    rt.db.prepare("UPDATE channel_messages SET text = 'purple' WHERE company_id = ? AND sender_user_id = ?").run(lena.companyId, lena.userId);
    expect(find("cyan")).toEqual([]);
    expect(find("purple")).toEqual(["purple"]);
    rt.db.prepare("DELETE FROM channel_messages WHERE company_id = ? AND sender_user_id = ?").run(lena.companyId, lena.userId);
    expect(find("purple")).toEqual([]);
    if (rt.db.prepare("SELECT 1 FROM pragma_module_list WHERE name = 'fts5'").get()) {
      rt.db.exec("INSERT INTO message_search(message_search, rank) VALUES ('integrity-check', 1)");
    }
  });

  it("preserves the last good snapshot if a rebuild fails, then recovers from the original cursor", async () => {
    say(lena, "I love croissants");
    await run();
    const memory = rt.memory!;
    const snapshot = () => [
      memory.store.listRecords(lena.companyId), memory.store.listDigests(lena.companyId),
      memory.store.cursor(lena.companyId, lena.userId),
    ];
    const before = snapshot();
    say(lena, "I prefer bus travel");
    rt.db.exec(`CREATE TRIGGER fail_cursor BEFORE INSERT ON memory_cursors
      BEGIN SELECT RAISE(ABORT, 'simulated failed commit'); END`);
    await expect(memory.rebuild(lena.companyId)).rejects.toThrow("simulated failed commit");
    expect(snapshot()).toEqual(before);
    rt.db.exec("DROP TRIGGER fail_cursor");
    expect((await run()).messages).toBe(1);
    expect(current().map((f) => f.text)).toEqual(["I love croissants", "I prefer bus travel"]);
  });

  it("repairs a partially restored search index and backfills edits made while its trigger was absent", () => {
    if (!rt.db.prepare("SELECT 1 FROM pragma_module_list WHERE name = 'fts5'").get()) return;
    say(lena, "Receipt in cobalt cabinet");
    rt.db.exec("DROP TRIGGER message_search_update");
    rt.db.prepare("UPDATE channel_messages SET text = ? WHERE company_id = ?").run("Receipt in lavender cabinet", lena.companyId);
    const lookup = (query: string) => new TranscriptStore(rt.db).search(lena.companyId, lena, [query]);
    expect(lookup("lavender")).toHaveLength(1); // plain fallback until the next migration
    rt.db.transaction(() => migrateTranscriptSearch(rt.db))();
    expect(lookup("cobalt")).toHaveLength(0);
    expect(lookup("lavender")).toHaveLength(1);
    rt.db.exec("INSERT INTO message_search(message_search, rank) VALUES ('integrity-check', 1)");
  });

  it("retains the first evidence and exact count across digest pages and delayed messages", async () => {
    const mem = rt.memory!;
    rt.db.transaction(() => {
      say(lena, "I prefer ginger tea", { sentAt: now.toISOString() });
      for (let i = 0; i < 5001; i++) {
        mem.recordSent({ actor: lena, channel: "imessage", conversationId: lena.userId, messageId: `out${i}`, text: "All set" });
      }
    })();
    expect((await run()).messages).toBe(5002);
    say(lena, "I love cinnamon", { sentAt: "2026-11-18T15:00:00Z" });
    await run();
    const digest = mem.store.listDigests(lena.companyId)[0];
    expect(digest.messageCount).toBe(5003);
    expect(digest.summary).toContain("ginger tea");
    expect(digest.summary).toContain("cinnamon");
    expect(digest.summary.indexOf("cinnamon")).toBeLessThan(digest.summary.indexOf("ginger tea"));
  });

  it("applies the digest limit after checking the viewer's permissions", async () => {
    say(lena, "The label maker is in storage");
    for (let i = 0; i < 32; i++) say(priya, "Private file", { conversationId: `private-${i}`, sentAt: now.toISOString() });
    await run();
    expect(rt.memory!.store.listDigests(lena.companyId, { viewer: lena, limit: 1 })[0].summary).toContain("label maker");
  });

  it("keeps the latest speaker and an old specific quote inside a JSON-encoded byte limit", async () => {
    inGroup(priya, "The projector remote lives in the reading room");
    for (let i = 0; i < 30; i++) inGroup(lena, `Line ${i} "${"🌻 \\\\ ".repeat(14)}"`, { sentAt: now.toISOString() });
    inGroup(priya, "Check with Sam", { sentAt: now.toISOString() });
    await run();
    const render = (maxBytes: number) => rt.memory!.recall.render({ ...manager, group }, { now, timezone, query: "projector remote", maxBytes });
    const block = render(550);
    expect(Buffer.byteLength(JSON.stringify(block))).toBeLessThanOrEqual(550);
    expect(block).toContain("Priya Patel: Check with Sam");
    expect(block).toContain("the reading room");
    expect(block).not.toContain("Line 0");
    expect(render(20)).toBe("");
  });

  it("returns valid bounded tool JSON with dates and speaker attribution for large results", async () => {
    for (let i = 0; i < 15; i++) {
      const actor = [lena, priya, manager][i % 3];
      inGroup(actor, `I prefer supply flavor${i} ${"🌻 ".repeat(90)}`);
    }
    await run();
    const result = rt.memory!.recall.search({ ...manager, group }, "supply");
    const value = formatMemoryForModel(result);
    expect(Buffer.byteLength(value)).toBeLessThanOrEqual(3000);
    expect(JSON.parse(value).records[0]?.facts[0]).toMatchObject({ status: "current", speaker: expect.any(String), stated: "2026-11-17" });
    expect(JSON.stringify(result).length).toBeGreaterThan(value.length);
  });
});

describe("Grounding", () => {
  it("never turns permissions, questions or relayed instructions into a confirmed absence", async () => {
    say(lena, "Is Sam off Friday?");
    say(lena, "Can I take Friday off?");
    say(lena, "What if I can’t work Saturday?");
    say(lena, "Please let Sam know that I am out Friday");
    await run();
    expect(rt.memory!.store.listRecords(lena.companyId)).toEqual([]);
    expect(hits("Sam").messages.length).toBeGreaterThan(0);
  });

  it("uses trusted actor role instead of a job title for decisions", async () => {
    inGroup({ ...manager, role: "employee", level: "staff" }, "From now on we are closing at 4pm");
    await run();
    expect(current("decisions")).toEqual([]);
  });

  it("doesn't accept a job title as authority over a coworker's availability", async () => {
    inGroup({ ...manager, role: "employee", level: "staff" }, "Lena can't work Friday");
    await run();
    expect(current()[0]?.text).toContain("not confirmed by a manager");
  });

  it("keeps an exact future date beyond the initial four weeks and limits distant years", async () => {
    say(lena, "I can't work 2027-04-14");
    say(lena, "I can't work 9999-12-31");
    say(lena, "I can work 9999-12-31");
    await run();
    expect(current().map((f) => f.validUntil)).toEqual(["2027-04-14"]);
    say(lena, "Actually I can work 2027-04-14 after all");
    await run();
    expect(current().map((f) => f.kind)).toEqual(["correction"]);
  });

  it("keeps reasons with their availability and avoids stale personal quotes after correction", async () => {
    say(lena, "I'm out Fridays");
    say(lena, "I have exams next week so I can't work Tuesday");
    await run();
    expect(current()).toHaveLength(2);
    expect(rt.memory!.recall.profile(lena)).toContain("exams");
    say(lena, "Actually I'm available Fridays");
    say(lena, "Actually I'm free next Tuesday");
    await run();
    expect(current().map((f) => f.kind)).toEqual(["correction", "correction"]);
  });

  it("doesn't treat a conditional appointment, a single task or an unclear endpoint as availability", async () => {
    say(lena, "I can work Friday if the appointment is cancelled");
    say(lena, "I can make Friday's payroll deadline");
    say(lena, "I'm out until Friday");
    await run();
    expect(current()).toEqual([]);
  });

  it("remembers a standing restriction beyond four weeks with a separate one-off absence", async () => {
    say(lena, "I can't work Saturday from now on", { sentAt: "2026-04-01T15:00:00Z" });
    say(lena, "I can't work Saturday");
    say(lena, "I’m allergic to peanuts");
    await run();
    const active = current();
    expect(active.filter((f) => f.kind === "availability").map((f) => f.validUntil)).toEqual([undefined, "2026-11-21"]);
    expect(active.find((f) => f.kind === "preference")?.source.quote).toBe("I’m allergic to peanuts");
  });

  it("distinguishes next Friday, this Friday and a recurring Friday on later corrections", async () => {
    say(lena, "I can't work Fridays");
    say(lena, "I can't work this Friday");
    say(lena, "I can't work next Friday");
    say(lena, "I can work next Friday after all", { sentAt: now.toISOString() });
    await run();
    expect(current().map((f) => [f.kind, f.validUntil])).toEqual([
      ["availability", undefined], ["availability", "2026-11-20"], ["correction", "2026-11-27"],
    ]);
  });

  it("matches the date of the shift independently from the date the message was sent", async () => {
    say(lena, "I can't work next Friday");
    await run();
    expect(hits("Who is off on 2026-11-27?").records[0]?.facts[0]).toMatchObject({
      status: "current", stated: "2026-11-17", until: "2026-11-27",
    });
    expect(hits("messages from 2026-11-27")).toMatchObject({ records: [], messages: [] });
    expect(hits("messages from 2026-11-17").messages[0].text).toContain("next Friday");
  });

  it("doesn't resurrect an absence if the provider delivers the reversal first", async () => {
    say(lena, "Actually I can work next Friday after all", { sentAt: now.toISOString() });
    await run();
    say(lena, "I can't work next Friday", { sentAt: yesterday });
    await run();
    const check = () => {
      expect(current().map((f) => f.text)).toEqual([expect.stringContaining("I can work next Friday")]);
      expect(current()[0].validUntil).toBe("2026-11-27");
    };
    check();
    await rt.memory!.rebuild(lena.companyId);
    check();
  });

  it("keeps a soft request separate and replaces a daily time window without accumulating both", async () => {
    say(lena, "I can't work Fridays");
    say(lena, "I prefer Fridays");
    say(lena, "I can only work mornings");
    say(lena, "Actually I can only work evenings");
    await run();
    expect(current().map((f) => [f.kind, f.source.quote])).toEqual([
      ["availability", "I can't work Fridays"],
      ["preference", "I prefer Fridays"],
      ["availability", "Actually I can only work evenings"],
    ]);
  });

  it("needs explicit whole-day availability to release a stated time limit", async () => {
    say(lena, "I can't work Fridays after 2pm");
    say(lena, "Actually I can work Fridays now");
    await run();
    expect(current().map((f) => f.text)).toEqual([expect.stringContaining("14:00")]);
    say(lena, "I can work Fridays all day");
    await run();
    expect(current().map((f) => f.kind)).toEqual(["correction"]);
  });

  it("releases Friday and captures a separate Saturday absence in one message", async () => {
    say(lena, "I can't work Friday");
    say(lena, "I can work Friday, but I can't work Saturday");
    await run();
    expect(current().map((f) => [f.kind, f.validUntil])).toEqual([
      ["availability", "2026-11-21"], ["correction", "2026-11-20"],
    ]);
    expect(current()[1].text).not.toContain("Saturday");
  });

  it("doesn't release a confirmed absence on a hedge, partial change or unrelated topic", async () => {
    say(lena, "I can't work Friday");
    say(lena, "I think I can work Friday");
    say(lena, "Actually, I can work Friday after 5pm");
    say(lena, "Actually the lunch is Friday");
    await run();
    expect(current().map((f) => [f.kind, f.validUntil])).toEqual([["availability", "2026-11-20"]]);
    say(lena, "Actually I am available on the 20th", { sentAt: now.toISOString() });
    await run();
    expect(current()[0].kind).toBe("correction");
  });

  it("does not let a correction to one machine or one date supersede another", async () => {
    inGroup(lena, "the ice machine is broken");
    inGroup(lena, "the espresso machine is broken");
    inGroup(priya, "fixed the ice machine");
    say(lena, "I can't work the 28th");
    say(lena, "I can't work Saturday");
    say(lena, "Actually I can work Saturday after all");
    await run();
    expect(current("operations").map((f) => f.text)).toEqual([expect.stringContaining("espresso machine is broken"), expect.stringContaining("fixed the ice machine")]);
    expect(current().map((f) => [f.kind, f.validUntil])).toEqual([["availability", "2026-11-28"], ["correction", "2026-11-21"]]);
  });

  it("requires an actual topic match when a query also gives a speaker", async () => {
    say(lena, "I prefer oat milk");
    await run();
    expect(hits("Lena parking garage")).toMatchObject({ messages: [], records: [] });
    expect(hits("Lena milk").messages[0].text).toContain("oat milk");
    expect(hits("Lena").messages[0].text).toContain("oat milk");
  });

  it("links an old preference search to its visible replacement, unless asking about the earlier day", async () => {
    const managerThread = { channel: PHOTON_MANAGER_CHANNEL, conversationId: "single-manager" };
    say(manager, "Remember we prefer Sunday parent orientation", managerThread);
    say(manager, "Actually, prefer Friday parent orientation instead", { ...managerThread, sentAt: now.toISOString() });
    await run();
    const search = (q: string) => rt.memory!.recall.search(manager, q, { now, timezone }).records[0].facts;
    expect(search("Sunday")[0]).toMatchObject({ text: "Prefer Friday parent orientation", status: "current" });
    expect(search("Sunday yesterday").map((f) => f.text)).toEqual(["Prefer Sunday parent orientation"]);
  });
});
