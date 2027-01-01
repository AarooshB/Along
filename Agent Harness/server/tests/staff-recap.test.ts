import { afterEach, describe, expect, it } from "vitest";
import { config } from "../src/config";
import { recapPeriod } from "../src/channels/recap";
import { MockLLMClient } from "../src/llm/mockLlmClient";
import { FIXED_NOW, testRuntime, toolCtx, USERS, type TestRuntime } from "./helpers";

let rt: TestRuntime;
const manager = "+13105550401";
const employee = "+13105550403";
afterEach(() => rt?.db.close());

function scenario(restricted = false) {
  const llm = new MockLLMClient([]);
  let now = FIXED_NOW, seq = 0;
  rt = testRuntime(llm, { clock: () => now, config: { business: { ...config.business, enabled: true,
    companyPolicies: JSON.stringify(restricted ? { "crunch-tutor": {
      deniedTools: ["list_tickets"], requireApproval: ["get_schedule"],
    } } : {}),
  } } });
  const send = async (text: string, sender = manager, group = false) =>
    (await rt.imessage.handle({ messageId: String(++seq), text, sender,
      chatType: group ? "group" : "dm", conversationId: group ? "room" : sender })).reply;
  const create = async (title: string, assignee: string, userId: string = USERS.crunchManager) => {
    const result = await rt.registry.execute("create_ticket", { title, assignee }, await toolCtx(rt, userId));
    if (!result.ok) throw new Error(result.message);
  };
  return { send, create, llm, at: (iso: string) => { now = new Date(iso); } };
}

describe("Daily and weekly recaps in a staff DM", () => {
  it("uses saved tasks, the latest draft and pending count, never a private reason or a customer name", async () => {
    const { send, create, llm } = scenario();
    await create("Call repair shop", "Alex");
    await create("Review supplier invoices", "Maya");
    const draft = await rt.registry.execute("generate_schedule", { weekStart: "2026-11-23" }, await toolCtx(rt, USERS.crunchManager));
    if (!draft.ok) throw new Error(draft.message);
    await send("book Nina Patel for a haircut tomorrow at 3pm for 45 minutes", employee);
    const recap = await send("summarize what happened this week");
    expect(recap).toMatch(/Mon Nov 16 through Wed Nov 18.*#2 Review supplier invoices.*#1 Call repair shop.*draft #1.*booking request needs review/is);
    expect(recap).not.toMatch(/Nina|haircut|3pm/);
    const own = await send("daily recap", employee);
    expect(own).toContain("Review supplier invoices");
    expect(own).not.toMatch(/Call repair shop|booking request|Nina|haircut|3pm/);
    expect(await send("@Along weekly summary", manager, true)).toMatch(/DM me/);
    expect(await send("weekly summary", manager, true)).toBeNull();
    expect(llm.callCount).toBe(0);
  });

  it("uses local midnight and Monday, and excludes other companies", async () => {
    const { send, create, at } = scenario();
    await create("Old week", "Alex");
    at("2026-11-23T07:59:00Z");
    await create("Sunday close", "Alex");
    at("2026-11-23T08:00:00Z");
    await create("Monday open", "Alex");
    await create("Other company", "Maya Chen", USERS.cafeManager);
    expect(await send("weekly recap")).toMatch(/Mon Nov 23.*Monday open/s);
    expect(await send("recap this week")).not.toMatch(/Other company|Sunday close|Old week/);
    at("2026-11-24T08:00:00Z");
    expect(await send("what happened today?")).not.toContain("Monday open");
    expect(await send("what happened this week?")).toContain("Monday open");
  });

  it("respects denied tools and never asks the model to reconstruct hidden work", async () => {
    const { send, create, llm } = scenario(true);
    await create("Restricted record", "Alex");
    const reply = await send("Can you give me a weekly recap?");
    expect(reply).toContain("no updates I could verify");
    expect(reply).not.toMatch(/Restricted|draft|ticket|task/i);
    expect(llm.callCount).toBe(0);
  });

  it.each(["summarize my private messages today", "draft a summary for today and send it",
    "remind me to do a weekly recap", "I finished the daily summary", "what happened last week?"])(
    "leaves other requests to normal routing (%s)", (text) => expect(recapPeriod(text)).toBeUndefined(),
  );
});
