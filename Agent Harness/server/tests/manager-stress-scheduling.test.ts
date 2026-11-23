import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import type { ScheduleRequest } from "../src/contracts";
import { callTools, MockLLMClient, say } from "../src/llm/mockLlmClient";
import { createManagerApp, type ManagerConnection } from "../src/manager/app";
import { COMPANIES, FIXED_NOW, NEXT_MONDAY, svcCtx, testRuntime, USERS } from "./helpers";

const connection = {
  apiKey: "schedule-stress-fixture",
  companyId: COMPANIES.tutoring,
  userId: USERS.tutoringManager,
  phone: "+13125550201",
  dataMode: "fixture",
} satisfies ManagerConnection;

async function withManager(
  modelArgs: ScheduleRequest | ScheduleRequest[],
  test: (fixture: Awaited<ReturnType<typeof managerFixture>>) => Promise<void>,
  clock = () => FIXED_NOW,
  tool: "generate_schedule" | "schedule_from_messages" = "generate_schedule",
) {
  const fixture = await managerFixture(modelArgs, clock, tool);
  try {
    await test(fixture);
  } finally {
    await fixture.close();
  }
}

async function managerFixture(modelArgs: ScheduleRequest | ScheduleRequest[], clock: () => Date, tool: string) {
  const responses = (Array.isArray(modelArgs) ? modelArgs : [modelArgs]).flatMap((args) => [
    callTools([tool, args]), say("I saved the staffing draft."),
  ]);
  const rt = testRuntime(new MockLLMClient(responses), { managerOnly: true, clock, memoryAutoConsolidate: false });
  const ctx = await svcCtx(rt, connection.userId);
  const app = await createManagerApp(rt, connection);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  const drafts = () => rt.services.scheduling.listDrafts(ctx);
  const send = async (messageId: string, text: string) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/manager/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${connection.apiKey}`, "content-type": "application/json" },
      signal: AbortSignal.timeout(8_000),
      body: JSON.stringify({
        conversationId: "scheduling-stress", messageId, text,
        sender: connection.phone, sentAt: clock().toISOString(),
      }),
    });
    expect(response.status).toBe(200);
    return (await response.json()) as { reply: string; replayed: boolean };
  };
  async function confirm(preview: string, messageId = "confirm") {
    const code = /\bCONFIRM [A-F0-9]{8}\b/.exec(preview)?.[0];
    expect(code, preview).toBeDefined();
    return send(messageId, code!);
  }
  async function close() {
    try {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    } finally {
      rt.db.close();
    }
  }
  return { send, confirm, drafts, close, check: (id: number) => rt.services.scheduling.validateDraft(ctx, id) };
}

describe("manager staffing prompt stress", () => {
  it("uses one requested Saturday when the model starts the following week and omits an end", async () => {
    await withManager({ weekStart: "2026-11-28" }, async (f) => {
      const preview = await f.send("request", "Draft the staffing schedule for this Saturday only.");
      expect(preview.reply).toContain("2026-11-21 through 2026-11-21");
      expect(await f.drafts()).toEqual([]);
      const confirmed = await f.confirm(preview.reply);
      const drafts = await f.drafts();
      expect(drafts.map(({ result }) => [result.weekStart, result.periodEnd])).toEqual([["2026-11-21", "2026-11-21"]]);
      expect(confirmed.reply).toContain(`Draft #${drafts[0].id}`);
    });
  });

  it("pins tomorrow in company-local time across midnight and repeated confirmation", async () => {
    let now = new Date("2026-11-23T05:54:00Z");
    await withManager({ weekStart: "2026-11-24", periodEnd: "2026-11-24" }, async (f) => {
      const preview = await f.send("request", "Generate a staffing draft for tomorrow.");
      expect(preview.reply).toContain("2026-11-23 through 2026-11-23");
      now = new Date("2026-11-23T06:02:00Z");
      const first = await f.confirm(preview.reply);
      const replay = await f.confirm(preview.reply);
      expect(replay).toEqual({ ...first, replayed: true });
      expect((await f.drafts()).map(({ result }) => [result.weekStart, result.periodEnd])).toEqual([["2026-11-23", "2026-11-23"]]);
    }, () => now);
  });

  it("grounds the weekday of a named absence even when the model moves it", async () => {
    await withManager({
      weekStart: NEXT_MONDAY, periodEnd: "2026-11-29",
      unavailability: [{ employee: "Sam Lee", weekday: "tuesday" }],
    }, async (f) => {
      const preview = await f.send("request", "Draft next week’s schedule. Sam Lee won't be available on Friday.");
      expect(preview.reply).toContain("2026-11-27");
      const confirmed = await f.confirm(preview.reply);
      expect(confirmed.reply).toContain("Sam Lee unavailable on 2026-11-27");
      expect(confirmed.reply).not.toContain("Sam Lee unavailable on 2026-11-24");
    });
  });

  it("recovers an omitted explicit absence and saves the resulting incomplete draft", async () => {
    await withManager({
      weekStart: "2026-11-21", periodEnd: "2026-11-21",
      unavailability: [{ employee: "Sam Ortiz", weekday: "saturday" }],
    }, async (f) => {
      const preview = await f.send("request",
        "Draft the staffing schedule for this Saturday only. Dana Whitfield and Sam Ortiz can't work that day.");
      expect(preview.reply).toContain("Dana Whitfield");
      const confirmed = await f.confirm(preview.reply);
      const drafts = await f.drafts();
      expect(drafts).toHaveLength(1);
      expect(drafts[0].result.draftStatus).toBe("incomplete");
      const assigned = drafts[0].result.assignments.flatMap((shift) => shift.employeeNames);
      expect(assigned).not.toContain("Dana Whitfield");
      expect(assigned).not.toContain("Sam Ortiz");
      expect(confirmed.reply).toMatch(/incomplete|open|unfilled|missing/i);
      expect((await f.check(drafts[0].id)).validation).toMatchObject({ valid: true, complete: false });
    });
  });

  it("asks for a.m. or p.m. rather than presenting an ambiguous short absence", async () => {
    await withManager({
      weekStart: NEXT_MONDAY, periodEnd: "2026-11-29",
      unavailability: [{ employee: "Sam Ortiz", weekday: "friday", start: "15:00", end: "20:00" }],
    }, async (f) => {
      const preview = await f.send("request", "Draft the schedule next week. Sam Ortiz cannot work Friday from 3 to 8.");
      expect(preview.reply).toMatch(/\ba\.?m\.?\b.*\bp\.?m\.?\b/i);
      expect(preview.reply).not.toMatch(/\bCONFIRM [A-F0-9]{8}\b/);
      expect(await f.drafts()).toEqual([]);
    });
  });

  it("keeps a cross-month range and applies an explicit p.m. cutoff to both Fridays", async () => {
    await withManager({
      weekStart: NEXT_MONDAY, periodEnd: "2026-11-29",
      availabilityLimits: [{ employee: "Nora Haddad", weekday: "tuesday", end: "04:00" }],
    }, async (f) => {
      const preview = await f.send("request",
        "Draft the staffing schedule from Nov. 23 through Dec. 6. Nora Haddad can only work until 4 p.m. on Fridays.");
      expect(preview.reply).toContain("2026-11-23 through 2026-12-06");
      expect(preview.reply).toContain("16:00");
      expect(preview.reply).not.toContain("04:00");
      const confirmed = await f.confirm(preview.reply);
      expect(confirmed.reply).toContain("Nora Haddad can work 00:00–16:00 on 2026-11-27");
      expect(confirmed.reply).toContain("Nora Haddad can work 00:00–16:00 on 2026-12-04");
    });
  });

  it("asks about an unparsed work restriction even when another named absence was recognized", async () => {
    await withManager({ weekStart: NEXT_MONDAY, unavailability: [{ employee: "Nora", weekday: "friday" }] }, async (f) => {
      const preview = await f.send("request",
        "Draft next week's staffing. Nora Haddad is off Friday. Sam Ortiz can't work.");
      expect(preview.reply).toMatch(/(?:availability change|confirm Sam Ortiz|which day)/i);
      expect(preview.reply).not.toContain("Reply CONFIRM ");
      expect(await f.drafts()).toEqual([]);
    });
  });

  it("declines a model-generated absence when the manager only named an employee", async () => {
    await withManager({ weekStart: NEXT_MONDAY, unavailability: [{ employee: "Sam Ortiz", weekday: "friday" }] }, async (f) => {
      const preview = await f.send("request", "Draft next week's staffing. Sam Ortiz said thanks about Friday.");
      expect(preview.reply).toMatch(/availability change/i);
      expect(preview.reply).not.toContain("Reply CONFIRM ");
      expect(await f.drafts()).toEqual([]);
    });
  });

  it("uses an explicit day from the immediate answer to an availability clarification", async () => {
    await withManager([{}, { unavailability: [{ employee: "Sam Ortiz", weekday: "tuesday" }] }], async (f) => {
      const ask = await f.send("request", "Draft a staffing schedule for next week. Sam Ortiz can't work.");
      expect(ask.reply).toMatch(/\?$/);
      expect(ask.reply).not.toContain("Reply CONFIRM ");
      const preview = await f.send("clarification", "Friday.");
      expect(preview.reply).toContain("2026-11-27");
      const confirmed = await f.confirm(preview.reply);
      expect(confirmed.reply).toContain("Sam Ortiz unavailable on 2026-11-27");
    });
  });

  it("uses the default week when no period was stated, even if the model selected a later week", async () => {
    await withManager({ weekStart: "2026-12-07", periodEnd: "2026-12-13" }, async (f) => {
      const preview = await f.send("request", "Please draft the staffing schedule.");
      expect(preview.reply).toContain("2026-11-23 through 2026-11-29");
    });
  });

  it("asks how to handle two disjoint days instead of presenting a partial or continuous draft", async () => {
    await withManager({}, async (f) => {
      const preview = await f.send("request", "Please draft the staffing schedule for Monday and Wednesday only.");
      expect(preview.reply).toMatch(/separate draft/i);
      expect(preview.reply).not.toContain("Reply CONFIRM ");
      expect(await f.drafts()).toEqual([]);
    });
  });

  it("recognizes a two-week request", async () => {
    await withManager({ weekStart: "2026-12-07", periodEnd: "2026-12-13" }, async (f) => {
      const preview = await f.send("request", "Draft the staffing schedule for the next two weeks.");
      expect(preview.reply).toContain("2026-11-23 through 2026-12-06");
    });
  });

  it("asks which occurrence a singular weekday means in a two-week period", async () => {
    await withManager({ weekStart: NEXT_MONDAY, unavailability: [{ employee: "Sam Ortiz", weekday: "friday" }] }, async (f) => {
      const preview = await f.send("request", "Draft the staffing schedule for the next two weeks, Sam Ortiz cannot work Friday.");
      expect(preview.reply).toMatch(/more than one friday/i);
      expect(preview.reply).not.toContain("Reply CONFIRM ");
      expect(await f.drafts()).toEqual([]);
    });
  });

  it("retains the proposal date for undated pasted texts when confirmation crosses local midnight", async () => {
    let now = new Date("2026-11-25T05:56:00Z"); // Tuesday 11:56 p.m. in Chicago.
    await withManager({ weekStart: NEXT_MONDAY, periodEnd: "2026-11-29" }, async (f) => {
      const preview = await f.send("request", [
        "Draft the staffing schedule from November 23 through November 29 using these texts.",
        "Ivy Tran: I cannot work tomorrow.",
        "Sam Lee: I can make Wednesday.",
      ].join("\n"));
      expect(preview.reply).toContain("2026-11-23 through 2026-11-29");
      now = new Date("2026-11-25T06:02:00Z");
      const confirmed = await f.confirm(preview.reply);
      expect(confirmed.reply).toContain("Ivy Tran unavailable 2026-11-25");
      expect(confirmed.reply).not.toContain("Ivy Tran unavailable 2026-11-26");
      const [draft] = await f.drafts();
      expect(draft.result.notes).toContain("Ivy Tran unavailable on 2026-11-25 (all day).");
      expect(draft.result.assignments.filter((shift) => shift.date === "2026-11-25").flatMap((shift) => shift.employeeNames))
        .not.toContain("Ivy Tran");
      expect((await f.check(draft.id)).validation.valid).toBe(true);
    }, () => now, "schedule_from_messages");
  });
});
