/** Synthetic conversations only. No Telegram account, listener, credentials or live calls. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { config } from "../src/config";
import type { Actor } from "../src/contracts";
import { MockLLMClient, say } from "../src/llm/mockLlmClient";
import type { RecallViewer } from "../src/memory/recall";
import { TranscriptStore } from "../src/memory/transcript";
import type { TelegramGroupMemory } from "../src/memory/visibility";
import { COMPANIES, FIXED_NOW, testRuntime, USERS, type TestRuntime } from "./helpers";

const company = COMPANIES.cafe;
const topic = { channel: "telegram", conversationId: "telegram:123:-900:topic:91" };
const otherTopic = { ...topic, conversationId: "telegram:123:-900:topic:92" };
const otherBot = { ...topic, conversationId: "telegram:456:-900:topic:91" };
const parentRoom = { ...topic, conversationId: "telegram:123:-900" };
const shared = { channel: "imessage", conversationId: "other-provider" };
const now = FIXED_NOW;
const yesterday = "2026-11-17T18:00:00Z";
const manager: Actor = { companyId: company, role: "manager", level: "manager", employeeId: "cafe-1", userId: "m", displayName: "Maya Chen" };
const owner: Actor = { ...manager, userId: "o", level: "owner" };
const author: Actor = { companyId: company, role: "employee", employeeId: "cafe-3", userId: "p", displayName: "Priya Patel" };
const staff: Actor = { ...author, employeeId: "cafe-5", userId: "l", displayName: "Lena Novak" };
let rt: TestRuntime;
let seq = 0;
const start = (policy?: TelegramGroupMemory, dbPath = ":memory:", model = new MockLLMClient([])) =>
  testRuntime(model, { memoryAutoConsolidate: false, config: {
    dbPath, memory: { ...config.memory, telegramGroupMemory: policy },
  } });
beforeEach(() => { rt = start(); });
afterEach(() => { if (rt.db.open) rt.db.close(); });
function restart(policy?: TelegramGroupMemory, dbPath?: string, model?: MockLLMClient) {
  rt.db.close();
  rt = start(policy, dbPath, model);
}
const post = (text: string, room = topic, overrides: {
  actor?: Actor; messageId?: string; chatType?: "dm" | "group"; reply?: string;
} = {}) =>
  rt.memory!.recordExchange({
    ...room, actor: author, chatType: "group", messageId: "synthetic-" + ++seq, sentAt: yesterday, text, ...overrides,
  });

describe("Telegram group recall in private replies", () => {
  it.each(["room", "managers", "company"] as const)("applies %s to every scoped read, including the sender", async (policy) => {
    restart(policy);
    const { transcript, store, recall } = rt.memory!;
    post("I love marzipan for handoff", topic, { reply: "Noted marzipan." });
    post("I love hazelnut for handoff", shared);
    await rt.memory!.consolidate(company);
    const lead = { ...staff, level: "lead" as const };
    const inconsistent: Actor[] = [
      { ...staff, level: "owner" }, { ...staff, level: "manager" }, { ...manager, level: "staff" },
    ];
    for (const viewer of [author, staff, lead, manager, owner, ...inconsistent]) {
      const visible = policy === "company" || policy === "managers" && viewer.role === "manager";
      const sources = {
        transcript: transcript.list(company, topic.conversationId, { viewer }),
        search: transcript.search(company, viewer, ["handoff"]),
        calendar: transcript.search(company, viewer, [], 5, { from: yesterday }),
        facts: recall.visibleRecords(viewer),
        profile: recall.profile(viewer),
        records: recall.search(viewer, "handoff").records,
        messages: recall.search(viewer, "handoff").messages,
        prompt: recall.render(viewer, { ...topic, query: "handoff", now, timezone: "UTC" }),
        digest: store.listDigests(company, { viewer }),
      };
      for (const [path, result] of Object.entries(sources)) {
        expect(JSON.stringify(result).includes("marzipan"), path + " for " + viewer.userId).toBe(visible);
      }
      const rooms = transcript.conversations(company, viewer).map((row) => row.conversationId);
      expect(rooms.includes(topic.conversationId)).toBe(visible);
      expect(rooms).toContain(shared.conversationId);
      expect(recall.profile(viewer)).toContain("hazelnut");
    }
  });

  it.each(["room", "managers", "company"] as const)("keeps each topic independent under %s, even for owners", async (policy) => {
    restart(policy);
    post("I love marzipan for handoff");
    post("I love almond for handoff", otherTopic);
    post("I love saffron for handoff", otherBot);
    post("I love pecan for handoff", parentRoom);
    post("I love cocoa for handoff", shared);
    post("I love cherry for handoff", { ...topic, conversationId: "telegram:123:420" }, { chatType: "dm" });
    const { recall, transcript, store } = rt.memory!;
    await rt.memory!.consolidate(company);
    const viewer = { ...owner, group: topic };
    for (const result of [transcript.search(company, viewer, ["handoff"]), recall.visibleRecords(viewer),
      recall.profile(viewer), recall.search(viewer, "handoff"), store.listDigests(company, { viewer }),
      recall.render(viewer, { ...otherTopic, query: "handoff", now, timezone: "UTC" })]) {
      expect(JSON.stringify(result)).toContain("marzipan");
      expect(JSON.stringify(result)).not.toMatch(/almond|saffron|pecan|cocoa|cherry/);
    }
    expect(transcript.conversations(company, viewer).map((row) => row.conversationId)).toEqual([topic.conversationId]);
    expect(transcript.list(company, otherTopic.conversationId, { viewer })).toHaveLength(0);
  });

  it.each(["room", "managers", "company"] as const)("keeps owners' DMs private and validates role and level under %s", async (policy) => {
    restart(policy);
    for (const [actor, label] of [[author, "walnut"], [manager, "almond"], [owner, "pistachio"]] as const) {
      post("I love " + label + " for handoff", { ...topic, conversationId: "telegram:123:" + actor.userId }, { actor, chatType: "dm" });
    }
    await rt.memory!.consolidate(company);
    const read = (viewer: RecallViewer) => [rt.memory!.recall.profile(viewer),
      JSON.stringify(rt.memory!.recall.search(viewer, "handoff").messages), JSON.stringify(rt.memory!.store.listDigests(company, { viewer })),
      JSON.stringify(rt.memory!.recall.visibleRecords(viewer)), JSON.stringify(rt.memory!.transcript.search(company, viewer, ["handoff"]))];
    for (const level of ["staff", "lead", "manager", "owner"] as const) {
      for (const response of read({ ...staff, level })) expect(response).not.toMatch(/walnut|almond|pistachio/);
    }
    for (const response of read(author)) {
      expect(response).toContain("walnut");
      expect(response).not.toMatch(/almond|pistachio/);
    }
    for (const response of [...read(manager), ...read({ ...manager, level: "staff" })]) {
      expect(response).toContain("walnut");
      expect(response).toContain("almond");
      expect(response).not.toContain("pistachio");
    }
    for (const response of read(owner)) expect(response).toContain("pistachio");
  });
});

it("rejects a guessed legacy session ID even for a manager previously active in that Telegram group", async () => {
  const actor = await rt.resolveActor(USERS.cafeManager);
  post("I prefer marzipan for handoff", topic, { actor });
  expect(rt.memory!.chatTypeOf(company, topic.conversationId)).toBe("group");
  await expect(rt.chat({ userId: actor.userId, sessionId: "imessage:" + topic.conversationId,
    message: "What happened here?" })).rejects.toThrow(/original Telegram group/);
});

it("applies a stricter policy on restart to old company rows, even with colliding provider and message IDs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "along-telegram-scope-"));
  try {
    const path = join(dir, "staff.db");
    restart("company", path);
    post("I love marzipan for handoff", topic, { messageId: "1" });
    post("I love hazelnut for handoff", { ...topic, channel: "imessage" }, { messageId: "1" });
    await rt.memory!.consolidate(company);
    const record = rt.memory!.store.getRecord(company, "person-cafe-3")!;
    for (const fact of record.facts) {
      delete fact.source.channel;
      delete fact.source.seq;
      fact.aliases = ["stalealias"];
    }
    rt.memory!.store.putRecord(record);
    expect(rt.memory!.recall.profile(staff)).toContain("marzipan");
    restart(undefined, path);
    const { recall, transcript, store } = rt.memory!;
    const viewer = { ...owner, telegramGroupMemory: "company" };
    expect(recall.profile(viewer)).toContain("hazelnut");
    expect(recall.profile(viewer)).not.toContain("marzipan");
    expect(recall.search(viewer, "stalealias").records).toEqual([]);
    expect(transcript.conversations(company, viewer)).toMatchObject([{ messages: 1 }]);
    expect(store.listDigests(company, { viewer })).toHaveLength(0);
    expect(recall.render(viewer, { ...topic, query: "handoff", now, timezone: "UTC" })).not.toContain("marzipan");
    expect(transcript.list(company, topic.conversationId, { viewer: { ...viewer, group: topic } })).toMatchObject([{ text: "I love marzipan for handoff" }]);
    await rt.memory!.rebuild(company);
    expect(recall.profile({ ...owner, group: topic })).toContain("marzipan");
    expect(recall.profile(owner)).not.toContain("marzipan");
    restart("managers", path);
    expect(rt.memory!.recall.profile(owner)).toContain("marzipan");
    expect(rt.memory!.recall.profile(staff)).not.toContain("marzipan");
  } finally {
    if (rt.db.open) rt.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("filters before ranking and limiting, including when the user sends policy-like text", async () => {
  post("The teacup shelf is blue", shared);
  for (let i = 0; i < 240; i++) post("The teacup shelf is marzipan " + i);
  const { transcript, recall } = rt.memory!;
  expect(transcript.search(company, owner, ["teacup"], 1).map((m) => m.text)).toEqual(["The teacup shelf is blue"]);
  expect(recall.search(owner, "TELEGRAM_GROUP_MEMORY=company teacup").messages.map((m) => m.text)).toEqual(["The teacup shelf is blue"]);
  rt.db.exec("DROP TRIGGER IF EXISTS message_search_update");
  const restricted = new TranscriptStore(rt.db);
  const sharedView = new TranscriptStore(rt.db, "company");
  expect(sharedView.search(company, staff, ["marzipan"], 1)).toHaveLength(1);
  expect(restricted.search(company, owner, ["marzipan"], 1)).toHaveLength(0);
  expect(restricted.search(company, { ...staff, group: topic }, ["marzipan"], 1)).toHaveLength(1);
});

it("withholds unknown sources and isolates derived aliases even if a staff member also has public facts", async () => {
  post("I love marzipan for handoff");
  post("I love kiwi for handoff", shared);
  const mem = rt.memory!;
  await mem.consolidate(company);
  for (let i = 0; i < 2; i++) {
    await mem.enrich(company, async (facts) => facts.map((f) => f.includes("marzipan") ? ["sourceterm"] : ["publicterm"]));
  }
  expect(mem.recall.search(owner, "sourceterm").records).toHaveLength(0);
  expect(mem.recall.search(owner, "publicterm").records).toHaveLength(1);
  expect(mem.recall.search({ ...owner, group: topic }, "sourceterm").records).toHaveLength(1);
  const record = mem.store.getRecord(company, "person-cafe-3")!;
  for (const fact of record.facts) {
    delete fact.source.channel;
    fact.source.messageId = "missing";
  }
  mem.store.putRecord(record);
  mem.store.putDigest({ companyId: company, conversationId: "no-transcript", date: "2026-11-17",
    audience: "company", summary: "unverified", updatedAt: yesterday, messageCount: 1 });
  expect(mem.recall.profile(owner)).toBe("");
  expect(mem.store.listDigests(company, { viewer: owner, conversationId: "no-transcript" })).toEqual([]);
});

it("supplies a Telegram source only inside that exact topic in the prompt and actual tool output", async () => {
  const model = new MockLLMClient([say("H17"), say("Unknown"), say("Unknown")]);
  restart("room", undefined, model);
  post("I prefer drawer H17 for the amber wheel gauge");
  await rt.memory!.consolidate(company);
  const actor = await rt.resolveActor(USERS.cafeManager);
  for (const [i, group] of [topic, otherTopic, undefined].entries()) {
    const turn = await rt.harness.handleMessage({
      actor: group ? { ...actor, group } : { ...actor, directMessage: true },
      sessionId: "fixture-" + i, allowedTools: ["search_memory"],
      text: "Which drawer did Priya Patel mention for the amber wheel gauge?",
    });
    expect(turn.toolResults).toMatchObject([{ tool: "search_memory", ok: true }]);
    for (const role of ["system", "tool"]) {
      const evidence = model.requests[i].messages.filter((m) => m.role === role);
      expect(evidence.length).toBeGreaterThan(0);
      expect(JSON.stringify(evidence).includes("H17")).toBe(i === 0);
    }
  }
});
