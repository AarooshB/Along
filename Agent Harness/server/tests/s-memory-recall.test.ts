/** S: recall quality and who may recall what. Search cases come from the Instinct teardown's own failures. */
import { afterEach, describe, expect, it } from "vitest";
import { MockLLMClient } from "../src/llm/mockLlmClient";
import type { RecallViewer } from "../src/memory/recall";
import { COMPANIES, FIXED_NOW, testRuntime, type TestRuntime } from "./helpers";

const ALEX = "+13105550401", MAYA = "+13105550403", JORDAN = "+13105550404";
let rt: TestRuntime;
let n = 0;
afterEach(() => rt?.db.close());
const maya = { companyId: COMPANIES.crunch, role: "employee", employeeId: "ct-t1" };
const jordan = { companyId: COMPANIES.crunch, role: "employee", employeeId: "ct-t2" };
const manager = { companyId: COMPANIES.crunch, role: "manager", level: "manager" as const };
const owner = { companyId: COMPANIES.crunch, role: "manager", level: "owner" as const, employeeId: "ct-owner" };

async function said(sender: string, text: string, daysAgo = 0) {
  const actor = (await rt.services.identities.resolvePhone!(sender))!;
  rt.memory!.recordExchange({
    actor, channel: "imessage", conversationId: `dm-${sender}`, chatType: "dm", messageId: `s${++n}`, text,
    sentAt: new Date(FIXED_NOW.getTime() - daysAgo * 86_400_000).toISOString(), reply: null,
  });
}
const start = () => { rt = testRuntime(new MockLLMClient([]), { memoryAutoConsolidate: false }); };
const find = (viewer: RecallViewer, q: string) => {
  const r = rt.memory!.recall.search(viewer, q, { now: FIXED_NOW, timezone: "America/Los_Angeles" });
  return JSON.stringify([r.records, r.messages]);
};

describe("S recall", () => {
  it("finds a fact through a typo", async () => {
    start();
    await said(MAYA, "I love pasta for team lunches");
    await rt.memory!.consolidate(COMPANIES.crunch);
    expect(find(maya, "pazta")).toContain("pasta");
    expect(find(maya, "plumbing")).not.toContain("pasta");
  });

  it("finds a fact by meaning once the background job has added other words for it", async () => {
    start();
    await said(MAYA, "I love pasta for team lunches");
    await rt.memory!.consolidate(COMPANIES.crunch);
    expect(find(maya, "italian noodles")).not.toContain("pasta");
    const asked: string[][] = [];
    await rt.memory!.enrich(COMPANIES.crunch, async (facts) => { asked.push(facts); return facts.map(() => ["italian", "noodles", "food"]); });
    expect(find(maya, "italian noodles")).toContain("pasta");
    await rt.memory!.enrich(COMPANIES.crunch, async (facts) => { asked.push(facts); return facts.map(() => []); });
    expect(asked).toHaveLength(1); // each fact is only looked at once
    // The added words are search keys only: they never show up as something Maya said.
    expect(rt.memory!.recall.render(maya, { now: FIXED_NOW, timezone: "UTC" })).not.toContain("noodles");
  });

  it("puts the specific match above ones that only share a common word", async () => {
    start();
    for (let i = 0; i < 6; i++) await said(MAYA, `The students in group ${i} did fine today`, i + 1);
    await said(MAYA, "The students asked for a chemistry workbook", 9);
    const r = rt.memory!.recall.search(maya, "students chemistry", { now: FIXED_NOW, timezone: "UTC", limit: 3 });
    expect(r.messages[0].text).toContain("chemistry");
  });

  it("uses the time in the question", async () => {
    start();
    await said(MAYA, "the parent meeting went badly", 20);
    await said(MAYA, "the parent meeting went well", 1);
    expect(find(maya, "parent meeting yesterday")).toContain("well");
    expect(find(maya, "parent meeting yesterday")).not.toContain("badly");
  });

  it("brings an old, related text into the turn without being asked to search", async () => {
    start();
    await said(MAYA, "the projector remote is in the blue cabinet", 15);
    for (let i = 0; i < 40; i++) await said(MAYA, `note number ${i}`, 3);
    const opts = { conversationId: `dm-${MAYA}`, now: FIXED_NOW, timezone: "UTC" };
    expect(rt.memory!.recall.render(maya, { ...opts, query: "where's the projector remote" })).toContain("blue cabinet");
    expect(rt.memory!.recall.render(maya, { ...opts, query: "good evening" })).not.toContain("blue cabinet");
    expect(rt.memory!.recall.render(jordan, { ...opts, conversationId: `dm-${JORDAN}`, query: "where's the projector remote" })).not.toContain("blue cabinet");
  });

  it("does not remember a question as a fact", async () => {
    start();
    await said(MAYA, "Ask the manager if I can take Friday off");
    await rt.memory!.consolidate(COMPANIES.crunch);
    expect(rt.memory!.recall.profile(owner)).not.toMatch(/unavailable/i);
  });
});

describe("S who may recall what", () => {
  it("keeps the owner's private chat from managers and staff, and staff chats from each other", async () => {
    start();
    await said(ALEX, "From now on we are closing the downtown location in March");
    await said(MAYA, "I love pasta for team lunches");
    await rt.memory!.consolidate(COMPANIES.crunch);
    expect(find(owner, "downtown location")).toContain("closing");
    expect(find(manager, "downtown location")).not.toContain("closing");
    expect(find(maya, "downtown location")).not.toContain("closing");
    expect(find(jordan, "pasta")).not.toContain("pasta for team");
    expect(find(manager, "pasta")).toContain("pasta for team");
  });

  it("a conversation that turned owner-only is summarized as owner-only", async () => {
    start();
    const actor = (await rt.services.identities.resolvePhone!(ALEX))!;
    const base = { actor, channel: "imessage", conversationId: "dm-x", chatType: "dm" as const, sentAt: FIXED_NOW.toISOString(), reply: null };
    rt.memory!.recordExchange({ ...base, actor: { ...actor, level: "manager" }, messageId: "old", text: "older note" });
    rt.memory!.recordExchange({ ...base, messageId: "new", text: "private note" });
    await rt.memory!.consolidate(COMPANIES.crunch);
    expect(rt.memory!.store.listDigests(COMPANIES.crunch, { conversationId: "dm-x" })[0].audience).toBe("owners");
  });
});
