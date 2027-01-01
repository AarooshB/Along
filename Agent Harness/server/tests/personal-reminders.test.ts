import { afterEach, describe, expect, it, vi } from "vitest";
import { config } from "../src/config";
import { MockLLMClient } from "../src/llm/mockLlmClient";
import { FIXED_NOW, testRuntime, USERS } from "./helpers";

const alex = "+13105550401", maya = "+13105550403", jordan = "+13105550404";
let rt: ReturnType<typeof testRuntime> | undefined;
afterEach(() => { rt?.db.close(); });

function setup() {
  let now = FIXED_NOW, id = 0;
  const llm = new MockLLMClient([]);
  const fixture = rt = testRuntime(llm, { clock: () => now, config: { imessage: { ...config.imessage, relay: "pending" } } });
  const send = (text: string, sender = maya, opts: { group?: boolean; thread?: string } = {}) => fixture.imessage.handle({
    sender, text, conversationId: opts.thread ?? (opts.group ? "room" : `dm-${sender}`),
    messageId: String(++id), chatType: opts.group ? "group" : "dm",
  }, { queueRelays: true });
  const state = () => ["outbox", "pending_relays", "tickets"].map(table => fixture.db.prepare(`SELECT * FROM ${table} ORDER BY id`).all());
  return { fixture, llm, send, state, at: (iso: string) => { now = new Date(iso); } };
}

describe("Private reminder lookup and follow-ups", () => {
  it("reads an edited reminder, holds its time through follow-ups, and clears active recall after cancelling", async () => {
    const { fixture, send, state, llm } = setup();
    expect((await send("Remind me to email the Chen family tomorrow at 9am")).reply).toMatch(/Thu Nov 19 at 9am/);
    expect((await send("Actually move that to Friday")).reply).toMatch(/Fri Nov 20 at 9am/);
    const before = state();
    expect((await send("What's that thing about Chen?")).reply).toMatch(/Reminder 1.*Fri Nov 20 at 9am.*Chen family/);
    expect((await send("Check my open reminders")).reply).toMatch(/Coming up:[\s\S]*Fri Nov 20 at 9am.*Chen family/);
    expect((await send("When do you remind me?")).reply).toBe("Reminder 1 is scheduled for Fri Nov 20 at 9am.");
    expect((await send("What time was that for?")).reply).toBe("Reminder 1 is scheduled for Fri Nov 20 at 9am.");
    expect(state()).toEqual(before);
    expect((await send("Cancel that reminder")).reply).toMatch(/^Cancelled:/);
    expect((await send("What was my last reminder?")).reply).toBe("You have no reminders scheduled.");
    expect((await send("What was the reminder about Chen?")).reply).not.toContain("Chen");
    expect((await send("reminder #1")).reply).not.toContain("Chen");
    expect((await send("Can you remind him about that?")).reply).toBe("Send their name and what you'd like me to remind them about.");
    expect(fixture.db.prepare("SELECT count(*) n FROM reminder_focus").get()).toEqual({ n: 0 });
    expect(fixture.db.prepare("SELECT count(*) n FROM pending_relays").get()).toEqual({ n: 0 });
    expect(fixture.memory!.transcript.list("crunch-tutor", `dm-${maya}`)).toEqual([]);
    expect(JSON.stringify(fixture.db.prepare("SELECT * FROM conversation_messages").all())).not.toContain("Chen");
    expect(llm.callCount).toBe(0);
  });

  it("finds a stored topic in a DM without recent focus and asks which reminder when two match", async () => {
    const { send, state, llm } = setup();
    await send("Remind me to email the López family tomorrow at 9am");
    await send("my day");
    expect((await send("What was the thing about Lopez?")).reply).toMatch(/Thu Nov 19 at 9am.*López family/);
    await send("Remind me to call Lopez tomorrow at 1pm");
    const before = state();
    expect((await send("What was the thing about Lopez?")).reply).toMatch(/matches 2 reminders/);
    expect((await send("When do you remind me?")).reply).toMatch(/Which reminder/);
    expect((await send("What time is reminder #2 for?")).reply).toMatch(/Thu Nov 19 at 1pm/);
    expect((await send("What was my last reminder?")).reply).toMatch(/Reminder 2.*call Lopez/);
    expect(state()).toEqual(before);
    expect(llm.callCount).toBe(0);
  });

  it("keeps each lookup with its recipient even when a manager asks or the same subject is in a group", async () => {
    const { send, state, llm } = setup();
    await send("Remind me to call Lopez tomorrow at 10am", jordan);
    await send("Remind Jordan to review private supplies tomorrow at 3pm", maya);
    await send("Remind me to file receipts tomorrow at 4pm", maya);
    const before = state();
    for (const sender of [maya, alex]) {
      expect((await send("What are Jordan's reminders?", sender)).reply).toBe("Reminders are private. Text “my reminders” to see yours.");
      expect((await send("Check reminders for Jordan", sender)).reply).not.toMatch(/Lopez|supplies|receipts/);
      expect((await send("What was the reminder about Lopez?", sender)).reply).toBe("I couldn't find an active reminder about that.");
      expect((await send("Show reminder 1", sender)).reply).not.toContain("Lopez");
    }
    expect((await send("Check my open reminders", maya)).reply).toContain("file receipts");
    expect((await send("Check my open reminders", maya)).reply).not.toContain("private supplies");
    expect((await send("Check my open reminders", jordan)).reply).toContain("private supplies");
    const group = await send("@Along what was the reminder about Lopez?", jordan, { group: true });
    expect(group.reply).toBe("DM me to check a private reminder.");
    expect(state()).toEqual(before);
    expect(llm.callCount).toBe(0);
  });

  it("rechecks the staff link after resolving the company clock", async () => {
    const { fixture, send, llm } = setup();
    await send("Remind me to call a private supplier tomorrow at 9am");
    const profiles = fixture.services.companyProfile;
    const real = profiles.getCompanyProfile.bind(profiles);
    const profile = vi.spyOn(profiles, "getCompanyProfile").mockImplementationOnce(async ctx => {
      const result = await real(ctx);
      fixture.local!.directory.addContact({ companyId: "crunch-tutor", phone: maya, userId: USERS.crunchManager });
      return result;
    });
    try {
      expect((await send("Check my open reminders")).reply).toBe("Private reminders need your linked staff account.");
      expect(llm.callCount).toBe(0);
    } finally {
      profile.mockRestore();
    }
  });

  it("limits list replies and keeps numbered access to later reminders", async () => {
    const { send, state, llm } = setup();
    for (let i = 1; i <= 10; i++) await send(`Remind me at 4pm to check bin ${i}`);
    const before = state();
    const first = (await send("my reminders")).reply!;
    expect(first).toMatch(/1\..*check bin 1[\s\S]*8\..*check bin 8/);
    expect(first).not.toContain("check bin 9");
    expect(first).toContain("my reminders page 2");
    expect((await send("my reminders page 2")).reply).toMatch(/9\..*check bin 9[\s\S]*10\..*check bin 10/);
    expect((await send("my reminders page 3")).reply).toBe("There are no reminders on that page.");
    expect((await send("my reminder #10")).reply).toContain("check bin 10");
    expect(state()).toEqual(before);
    expect(llm.callCount).toBe(0);
  });
});
