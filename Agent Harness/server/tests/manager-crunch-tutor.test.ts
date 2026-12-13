import { ASK_FOR_TASK, join } from "../src/manager/voice";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { callTools, MockLLMClient, say } from "../src/llm/mockLlmClient";
import { createManagerApp, type ManagerConnection } from "../src/manager/app";
import { scheduleQuery, taskQuery } from "../src/manager/reads";
import { parseTeam, planTeamSchedule } from "../src/manager/teamSchedule";
import { taskCommand } from "../src/manager/taskCapture";
import { buildWeekShifts } from "../src/local/seeds";
import { COMPANIES, FIXED_NOW, findViolations, NEXT_MONDAY, seedOf, svcCtx, testRuntime, USERS } from "./helpers";

// Crunch Tutor, the default Photon manager company. FIXED_NOW is Wednesday 2026-11-18, 10:00 in Los Angeles.
const connection = {
  apiKey: "crunch-tutor-manager-test-key",
  companyId: COMPANIES.crunch,
  userId: USERS.crunchManager,
  phone: "+13105550401",
  dataMode: "fixture",
} satisfies ManagerConnection;
const confirmation = /\bCONFIRM [A-F0-9]{8}\b/;
const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((close) => close()));
});

async function manager(script: ConstructorParameters<typeof MockLLMClient>[0], clock = () => FIXED_NOW) {
  const llm = new MockLLMClient(script);
  const rt = testRuntime(llm, {
    config: { scheduleIntake: { useModel: false }, memory: { enabled: true, consolidateEveryMinutes: 10 } },
    clock,
    companySeeds: [seedOf(connection.companyId)],
    managerOnly: true,
    memoryAutoConsolidate: false,
  });
  const server = (await createManagerApp(rt, connection)).listen(0, "127.0.0.1");
  cleanup.push(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
    rt.db.close();
  });
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/manager/messages`;
  const ctx = await svcCtx(rt, connection.userId);
  let sequence = 0;
  return {
    rt, llm, ctx,
    send: async (text: string) => {
      const response = await fetch(url, {
        method: "POST",
        headers: { authorization: `Bearer ${connection.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({
          sender: connection.phone, conversationId: "crunch-thread", messageId: `m${++sequence}`,
          text, sentAt: clock().toISOString(),
        }),
        signal: AbortSignal.timeout(10_000),
      });
      expect(response.status).toBe(200);
      const body = await response.json() as { reply: string; status: string };
      expect(body.status).toBe("completed");
      return body.reply;
    },
    tickets: () => rt.services.tickets.listTickets(ctx),
  };
}

describe("manager read routing", () => {
  it.each([
    ["What tasks do I have?", { mine: true, done: false }],
    ["what's on my to-do list", { mine: true, done: false }],
    ["Show me my tasks", { mine: true, done: false }],
    ["any open tasks?", { mine: false, done: false }],
    ["What tasks does Maya have?", { mine: false, assignee: "maya", done: false }],
    ["Which tasks are done?", { mine: false, done: true }],
  ])("reads %j as a task-list question", (text, expected) => {
    expect(taskQuery(text)).toEqual(expected);
  });

  it.each([
    "Add a task to call the Johnson parents",
    "Mark task #3 done",
    "What did I ask Nora to do?",
    "Remind me to send invoices Friday",
  ])("leaves %j to the agent", (text) => {
    expect(taskQuery(text)).toBeUndefined();
  });

  it.each([
    ["What's the schedule?", { mine: false }],
    ["who's working tomorrow", { mine: false, day: "tomorrow" }],
    ["Show me Friday's schedule", { mine: false, day: "friday" }],
    ["When am I working this week?", { mine: true }],
    ["Is Maya working Saturday?", { mine: false, day: "saturday", person: "maya" }],
  ])("reads %j as a schedule question", (text, expected) => {
    expect(scheduleQuery(text)).toEqual(expected);
  });

  it.each([
    "Make next week's schedule",
    "Draft the schedule with Maya off Friday",
    "Maya can't work Friday, can you fix the schedule?",
    "Check the schedule for conflicts",
    "Make the schedule from the staff texts",
  ])("leaves %j to the agent", (text) => {
    expect(scheduleQuery(text)).toBeUndefined();
  });
});

const LIVE_TEAM_MESSAGE = "starting now for a week.i got 3 employees a b and c\n\na is unavailable on tuesday\n\nb on thursday \nc on friday \n\ni can make up all unavailable shifts thanks lmk";

describe("team described in a text", () => {
  it.each([
    [LIVE_TEAM_MESSAGE, ["A", "B", "C"]],
    ["I have 2 tutors: Maya and Jordan", ["Maya", "Jordan"]],
    ["my team is Maya Patel, Jordan Kim and Sam", ["Maya Patel", "Jordan Kim", "Sam"]],
    ["we've got four people named Ann, Bo, Cy and Di", ["Ann", "Bo", "Cy", "Di"]],
    // Live (draft2): team and days off on one line, separated by commas.
    ["i got 3 employees a b and c, a is unavailable on tuesday, b on thursday, c on friday, i can make up all unavailable shifts. make next weeks schedule", ["A", "B", "C"]],
    ["I have 3 tutors: Maya, Sam and Leo, Sam's off Tuesday", ["Maya", "Sam", "Leo"]],
    ["we have 2 tutors maya and jordan, maya can't do mondays", ["Maya", "Jordan"]],
  ])("parses the team in %j", (text, team) => {
    expect(parseTeam(text)).toEqual(team);
  });

  it.each(["I have a question about the schedule", "I got 3 invoices to send", "What's the schedule?"])(
    "finds no team in %j", (text) => {
      expect(parseTeam(text)).toBeUndefined();
    });

  it("reads days off from one comma-separated line", () => {
    const profile = seedOf(connection.companyId).profile;
    const text = "i got 3 employees a b and c, a is unavailable on tuesday, b on thursday, c on friday, i can make up all unavailable shifts. make next weeks schedule";
    const plan = planTeamSchedule(text, parseTeam(text)!, profile, FIXED_NOW);
    expect(Object.fromEntries(plan.off)).toEqual({ A: ["tuesday"], B: ["thursday"], C: ["friday"] });
    expect(plan).toMatchObject({ managerCovers: true, weekStart: "2026-11-23", periodEnd: "2026-11-29" });
  });

  it("reads days off, elliptical follow-ons, manager cover and \"starting now\"", () => {
    const profile = seedOf(connection.companyId).profile;
    const plan = planTeamSchedule(LIVE_TEAM_MESSAGE, ["A", "B", "C"], profile, FIXED_NOW);
    expect(Object.fromEntries(plan.off)).toEqual({ A: ["tuesday"], B: ["thursday"], C: ["friday"] });
    expect(plan.only.size).toBe(0);
    expect(plan).toMatchObject({ managerCovers: true, weekStart: "2026-11-18", periodEnd: "2026-11-24" });
  });
});

describe("Crunch Tutor manager over iMessage", () => {
  it("loads the Crunch Tutor profile into the prompt and answers pricing from it", async () => {
    const api = await manager([
      callTools(["get_company_profile", { topic: "pricing" }]),
      say("Individual tutoring is $50/hour."),
    ]);
    const reply = await api.send("How much is test prep?");
    expect(reply).toMatch(/\$65\/hour/);
    expect(api.llm.requests[0].messages[0].content).toContain("Crunch Tutor");
  });

  it("adds tasks right away, defaults to the manager, and lists them back without the model", async () => {
    // The first (own) task is captured in code; the one for Jamie goes to the model.
    const api = await manager([
      callTools(["create_ticket", { title: "Find a substitute tutor for Saturday", assignee: "Jamie Fox" }]),
      say("Added."),
    ]);
    const first = await api.send("Add a task to follow up on unpaid invoices by Friday");
    expect(first).not.toMatch(confirmation);
    expect(first).toBe("Added “Follow up on unpaid invoices” to your list for Fri (#1).");
    const second = await api.send("Add a task for Jamie Fox to find a substitute tutor for Saturday");
    expect(second).toBe("Added “Find a substitute tutor for Saturday” for Jamie (#2).");
    expect(await api.tickets()).toHaveLength(2);
    const modelTurns = api.llm.callCount;

    expect(await api.send("What tasks do I have?")).toBe(
      "You’ve got 1 thing on your list:\n• Follow up on unpaid invoices (Fri) #1");
    const all = await api.send("What tasks are open?");
    expect(all).toBe([
      "2 open tasks:",
      "• Follow up on unpaid invoices (Fri) – you #1",
      "• Find a substitute tutor for Saturday – Jamie #2",
    ].join("\n"));
    expect(await api.send("What tasks does Jamie have?")).toBe(
      "Jamie has 1 thing open:\n• Find a substitute tutor for Saturday #2");
    expect(api.llm.callCount).toBe(modelTurns);
  });

  // Live failure 2026-11-23: the model's call was right, but "in two days" failed the due-date
  // guard and every follow-up ("8:00", "yes please", "make the task") was refused.
  it("creates a task due \"in two days\" on the first try", async () => {
    const api = await manager([
      callTools(["create_ticket", { title: "Pay students", assignee: "me", dueDate: "2026-11-20" }]),
      say("Done."),
    ]);
    expect(await api.send("can you create a task for me due in two day to pay students.")).toBe(
      "Added “Pay students” to your list for Fri (#1).");
  });

  it.each(["8:00", "yes please", "no not right now make the task", "yes i would like you to proceed"])(
    "accepts the follow-up %j to a task request after the assistant asked a question", async (followUp) => {
      const api = await manager([
        say("Sure. What time should it be due?"),
        callTools(["create_ticket", { title: "Pay students", assignee: "me", dueDate: "2026-11-20", dueTime: "08:00" }]),
        say("Created."),
      ]);
      await api.send("can you create a task for me due in two days to pay students?");
      expect(await api.send(followUp)).toBe("Added “Pay students” to your list for Fri at 8am (#1).");
      expect(await api.tickets()).toHaveLength(1);
    });

  it("still refuses after the manager declines", async () => {
    const api = await manager([
      say("What time should it be due?"),
      callTools(["create_ticket", { title: "Pay students", assignee: "me" }]),
      say("Created."),
    ]);
    await api.send("can you create a task to pay students?");
    expect(await api.send("never mind")).not.toMatch(/Added/);
    expect(await api.tickets()).toEqual([]);
  });

  // Live failure 2026-11-23: a stale CONFIRM code, and a team of A, B and C that wasn't on the roster.
  it("schedules a team described in one text right away, with the manager covering days off", async () => {
    const api = await manager([]);
    const reply = await api.send(LIVE_TEAM_MESSAGE);
    expect(reply).not.toMatch(confirmation);
    expect(reply.split("\n")).toEqual([
      "Here’s your schedule, Wed 11/18 to Tue 11/24:",
      "Wed 11/18 3–9pm: A, B and C",
      "Thu 11/19 3–9pm: A and C + you (covering B)",
      "Fri 11/20 3–9pm: A and B + you (covering C)",
      "Sat 11/21 9am–5pm: A, B and C",
      "Sun 11/22 9am–5pm: A, B and C",
      "Mon 11/23 3–9pm: A, B and C",
      "Tue 11/24 3–9pm: B and C + you (covering A)",
      "Saved ✅ Ask “who’s working Friday?” anytime, or tell me if anything changes.",
    ]);
    expect(api.llm.callCount).toBe(0);
    const [draft] = await api.rt.services.scheduling.listDrafts(api.ctx);
    expect(draft).toMatchObject({ id: 1, weekStart: "2026-11-18", result: { validation: { valid: true } } });
    expect(await api.rt.services.scheduling.validateDraft(api.ctx, 1)).toMatchObject({ validation: { valid: true } });
    expect(await api.send("who's working thursday?")).toBe(
      "Thu 11/19:\n• 3–9pm: A and C + you");

    // The team is remembered for the next request.
    const next = await api.send("make next week's schedule, b is off monday");
    expect(next).toContain("Here’s your schedule, Mon 11/23 to Sun 11/29:");
    expect(next).toContain("Mon 11/23 3–9pm: A and C (B off, 1 open spot)");
    expect(next).toContain("Want to cover the open spots yourself?");
  }, 20_000);

  it("remembers a team mentioned without a schedule request", async () => {
    const api = await manager([]);
    expect(await api.send("i got 2 employees maya and jordan")).toBe(
      "Got it, your team is Maya and Jordan. Whenever you want a schedule, just tell me who’s off which days.");
  });

  it("refuses a task whose title the manager never said", async () => {
    const api = await manager([
      callTools(["create_ticket", { title: "Order new whiteboards", assignee: "me" }]),
      say("I added it."),
    ]);
    const reply = await api.send("Can you add a task to call the Johnson parents?");
    expect(reply).not.toMatch(/Added/);
    expect(await api.tickets()).toEqual([]);
  });

  it("says there's no schedule yet, drafts one with the solver right away, then reads it back", async () => {
    const api = await manager([
      callTools(["generate_schedule", { weekStart: NEXT_MONDAY }]),
      say("Schedule saved."),
    ]);
    expect(await api.send("What's the schedule?")).toMatch(/no schedule yet/i);

    const made = await api.send("Make next week's schedule");
    expect(made).not.toMatch(confirmation);
    expect(made).toMatch(/^Here’s the schedule, Mon 11\/23 to Sun 11\/29:[\s\S]*Saved ✅/);
    const [draft] = await api.rt.services.scheduling.listDrafts(api.ctx);
    expect(draft).toMatchObject({ weekStart: NEXT_MONDAY, result: { status: "feasible", draftStatus: "complete" } });
    const seed = seedOf(connection.companyId);
    expect(findViolations(seed.employees, buildWeekShifts(seed.shiftTemplates, NEXT_MONDAY), draft.result)).toEqual([]);

    const week = await api.send("What's the schedule?");
    expect(week.split("\n")[0]).toBe("Here’s the schedule, Mon 11/23 to Sun 11/29:");
    expect(week).toContain("Mon 11/23 3–9pm Weekday sessions:");
    expect(week).toContain("Sun 11/29 9am–5pm Weekend sessions:");

    const saturday = draft.result.assignments.find((shift) => shift.date === "2026-11-28")!;
    const onSaturday = await api.send("Who's working Saturday?");
    expect(onSaturday).toBe(`Sat 11/28:\n• 9am–5pm Weekend sessions: ${join(saturday.employeeNames)}`);
    expect(await api.send("When am I working?")).toMatch(/You don’t have any shifts/);
    expect(await api.send("What's the schedule tomorrow?")).toMatch(/runs Mon 11\/23 to Sun 11\/29, so nothing’s planned for Thu 11\/19/);
  }, 20_000);
});

describe("draft2 voice: natural, human replies", () => {
  it("never sends the live robotic refusal, even when the model writes it", async () => {
    const api = await manager([
      say("I'm unable to create tasks without an explicit request from you first. Would you like me to proceed with creating the task for you?"),
    ]);
    const reply = await api.send("pay the tutors on friday");
    expect(reply).not.toMatch(/unable|explicit request/i);
    expect(reply).toBe(ASK_FOR_TASK);
  });

  it("treats a plain statement as a task request (no “add” needed)", async () => {
    const api = await manager([
      callTools(["create_ticket", { title: "Call the Johnson parents", dueDate: "2026-11-19" }]),
      say("Done."),
    ]);
    expect(await api.send("call the Johnson parents tomorrow")).toBe("Added “Call the Johnson parents” to your list for tomorrow (#1).");
    expect(await api.tickets()).toMatchObject([{ title: "Call the Johnson parents", dueDate: "2026-11-19" }]);
  });

  it("asks in plain words when a question isn't a request, then adds it on “yes”", async () => {
    const api = await manager([
      callTools(["create_ticket", { title: "Pay the tutors", assignee: "me" }]),
      say("I can't do that without an explicit request."),
      callTools(["create_ticket", { title: "Pay the tutors", assignee: "me" }]),
      say("Created."),
    ]);
    expect(await api.send("did I pay the tutors yet?")).toBe("Want me to add “Pay the tutors” to your list?");
    expect(await api.tickets()).toEqual([]);
    expect(await api.send("yes")).toBe("Added “Pay the tutors” to your list (#1).");
    expect(await api.tickets()).toHaveLength(1);
  });

  it("explains a rejected past due date in plain words instead of a system notice", async () => {
    const api = await manager([
      callTools(["create_ticket", { title: "Send invoices", dueDate: "2026-11-16" }]),
      say("Added."),
    ]);
    expect(await api.send("add send invoices, it was due 2026-11-16")).toBe(
      "Heads up, that didn’t save. Due date Mon 11/16 is in the past (today is Wed 11/18).");
  });

  it("checks tasks off in plain words and flags overdue ones in the list", async () => {
    let now = FIXED_NOW;
    const api = await manager([
      callTools(["create_ticket", { title: "Send invoices", dueDate: "2026-11-20" }]),
      say("Added."),
      callTools(["update_ticket", { ticketId: 1, status: "done" }]),
      say("Done."),
    ], () => now);
    await api.send("add send invoices by friday");
    now = new Date("2026-11-23T18:00:00Z");
    const list = await api.send("what's on my list?");
    expect(list).toContain("• Send invoices (Fri Nov 20) ⚠️ overdue #1");
    expect(list).toContain("One is overdue. Want to move it?");
    expect(await api.send("I sent the invoices, mark #1 done")).toMatch(/checked off “Send invoices”|“Send invoices” is off your list/i);
    expect(await api.send("what's on my list?")).toMatch(/Your list is clear/);
  });
});

describe("named weekdays", () => {
  it("moves a task to the weekday the manager named even when the model picks another date (live draft2)", async () => {
    const api = await manager([
      callTools(["create_ticket", { title: "Order new whiteboards", assignee: "me" }]),
      say("Added."),
      callTools(["update_ticket", { ticketId: 1, dueDate: "2026-11-23" }]),
      say("Moved."),
    ]);
    await api.send("need to order new whiteboards");
    // Today is Wed 11/18; the model picked Mon 11/23 for “wednesday”.
    expect(await api.send("move that to wednesday")).toBe("Moved “Order new whiteboards” to Wed Nov 25.");
    expect(await api.tickets()).toMatchObject([{ dueDate: "2026-11-25" }]);
  });
});

describe("task texts handled in code (draft2)", () => {
  const today = "2026-11-18"; // Wednesday
  it.each([
    ["need to order new whiteboards", { kind: "add", title: "Order new whiteboards" }],
    ["remind me to call the johnson parents tomorrow at 4", { kind: "add", title: "Call the johnson parents", dueDate: "2026-11-19", dueTime: "16:00" }],
    ["don't forget to pay tutors friday", { kind: "add", title: "Pay tutors", dueDate: "2026-11-20" }],
    ["gotta send invoices by mon at 9am pls", { kind: "add", title: "Send invoices", dueDate: "2026-11-23", dueTime: "09:00" }],
    ["Put a reminder on my task list to reorder graph paper tomorrow.", { kind: "add", title: "Reorder graph paper", dueDate: "2026-11-19" }],
    ["todo: restock pencils", { kind: "add", title: "Restock pencils" }],
    ["add buy printer ink to my list", { kind: "add", title: "Buy printer ink" }],
    ["done with the whiteboards", { kind: "done", target: { words: "whiteboards" } }],
    ["finished the invoices!", { kind: "done", target: { words: "invoices" } }],
    ["mark #3 done", { kind: "done", target: { id: 3 } }],
    ["the whiteboards are done", { kind: "done", target: { words: "whiteboards" } }],
    ["move that to wednesday", { kind: "move", target: { last: true }, dueDate: "2026-11-25" }],
    ["push the invoices to friday at 3", { kind: "move", target: { words: "invoices" }, dueDate: "2026-11-20", dueTime: "15:00" }],
    // Live texts (draft2 launch)
    ["yeah ofc can you set a task for something in two days for me callled explode", { kind: "add", title: "Explode", dueDate: "2026-11-20" }],
    ["can you set a task for something in two days for me called explode", { kind: "add", title: "Explode", dueDate: "2026-11-20" }],
    ["okay add another task for me to do tonight at 12pm which is take out the dishes", { kind: "add", title: "Take out the dishes", dueDate: "2026-11-18", dueTime: "12:00" }],
    ["please create a task to pay students in two days at 8", { kind: "add", title: "Pay students", dueDate: "2026-11-20", dueTime: "08:00" }],
  ])("reads %j", (text, expected) => {
    expect(taskCommand(text, today)).toEqual(expected);
  });

  it.each([
    "what tasks do I have?",
    "Add a task for Jamie Fox to find a substitute tutor for Saturday",
    "need to make next week's schedule",
    "I need to update our cancellation policy",
  ])("leaves %j to the other routes or the model", (text) => {
    expect(taskCommand(text, today)).toBeUndefined();
  });

  it("adds, moves and checks off tasks without the model", async () => {
    const api = await manager([]);
    expect(await api.send("need to order new whiteboards")).toBe("Added “Order new whiteboards” to your list (#1).");
    expect(await api.send("move that to wednesday")).toBe("Moved “Order new whiteboards” to Wed Nov 25.");
    expect(await api.send("remind me to call the johnson parents tomorrow at 4")).toBe("Done. “Call the johnson parents” is on your list for tomorrow at 4pm (#2).");
    expect(await api.send("done with the whiteboards")).toMatch(/“Order new whiteboards”/);
    expect(await api.send("done with the projector")).toBe("I don’t see anything like “projector” on your list, so there’s nothing to check off.");
    expect((await api.tickets()).sort((a, b) => a.id - b.id)).toMatchObject([
      { id: 1, status: "done", dueDate: "2026-11-25" },
      { id: 2, status: "open", dueDate: "2026-11-19", dueTime: "16:00", assignee: "Alex Morgan" },
    ]);
    expect(api.llm.callCount).toBe(0);
  });
});

describe("acknowledgements", () => {
  it("answers a bare thanks/ok without the model, but lets “yes” answer a question", async () => {
    const api = await manager([
      callTools(["create_ticket", { title: "Pay the tutors", assignee: "me" }]),
      say("Hmm."),
      callTools(["create_ticket", { title: "Pay the tutors", assignee: "me" }]),
      say("Created."),
    ]);
    expect(await api.send("thanks!")).toBe("Anytime!");
    expect(await api.send("ok")).toBe("👍");
    expect(api.llm.callCount).toBe(0);
    expect(await api.send("did I pay the tutors yet?")).toBe("Want me to add “Pay the tutors” to your list?");
    expect(await api.send("yes")).toBe("Added “Pay the tutors” to your list (#1).");
  });
});

describe("voice helpers", () => {
  it("formats dates and times the way people text them", async () => {
    const { clock, hours, relativeDay, shortDate } = await import("../src/manager/voice");
    expect([clock("08:00"), clock("15:30"), clock("12:00"), clock("00:00")]).toEqual(["8am", "3:30pm", "noon", "midnight"]);
    expect([hours("15:00", "21:00"), hours("09:00", "17:00")]).toEqual(["3–9pm", "9am–5pm"]);
    expect([relativeDay("2026-11-18", "2026-11-18"), relativeDay("2026-11-19", "2026-11-18"), relativeDay("2026-11-20", "2026-11-18"), relativeDay("2026-12-03", "2026-11-18")])
      .toEqual(["today", "tomorrow", "Fri", "Thu Dec 3"]);
    expect(shortDate("2026-11-27")).toBe("Fri 11/27");
  });

  it("strips assistant filler and robotic phrasing but keeps the content", async () => {
    const { humanize } = await import("../src/manager/voice");
    expect(humanize("Certainly! Your next shift is Friday. Let me know if you need anything else!")).toBe("Your next shift is Friday.");
    expect(humanize("**Tasks**\n- Pay tutors\n- Order markers\nIs there anything else I can help you with today?")).toBe("Tasks\n• Pay tutors\n• Order markers");
    expect(humanize("I am sorry, but I am not able to update tasks without your explicit confirmation.")).toBe(ASK_FOR_TASK);
  });
});

describe("the “explicit request” refusal can't come back (live, draft2)", () => {
  const LIVE = "I'm sorry, but I cannot create tasks without your explicit request. You've asked me to create a task for you to pay students due in two days at 8:00 AM. Is there anything else I can help you with today?";

  it.each([
    LIVE,
    "I'm unable to create tasks without an explicit request from you first. Would you like me to proceed with creating the task for you?",
    "I can't add that until you confirm.",
    "I need your explicit confirmation before creating this task.",
    "Before I make changes I need your permission to proceed.",
  ])("replaces %j with a clear next step", async (text) => {
    const { humanize, ASK_FOR_TASK } = await import("../src/manager/voice");
    expect(humanize(text)).toBe(ASK_FOR_TASK);
  });

  it("hides old refusals from the model's view of the conversation", async () => {
    const api = await manager([say("Hi!")]);
    const { PHOTON_MANAGER_CHANNEL } = await import("../src/memory");
    api.rt.harness.sessions.append(
      { companyId: connection.companyId, userId: connection.userId, sessionId: PHOTON_MANAGER_CHANNEL },
      [{ role: "user", content: "8:00" }, { role: "assistant", content: LIVE }],
    );
    await api.send("hey there what's up");
    const seen = JSON.stringify(api.llm.requests[0].messages);
    expect(seen).toContain("8:00");
    expect(seen).not.toContain("explicit request");
  });

  it("adds the offered task in code when the manager says yes", async () => {
    const api = await manager([
      callTools(["create_ticket", { title: "Pay the tutors", assignee: "me" }]),
      say("I cannot create tasks without your explicit request."),
    ]);
    expect(await api.send("did I pay the tutors yet?")).toBe("Want me to add “Pay the tutors” to your list?");
    const calls = api.llm.callCount;
    expect(await api.send("yes please")).toBe("Added “Pay the tutors” to your list (#1).");
    expect(api.llm.callCount).toBe(calls);
    expect(await api.tickets()).toMatchObject([{ title: "Pay the tutors", assignee: "Alex Morgan" }]);
  });
});

// Local live run against qwen3.5:4b on 2026-12-13 (bench/live-manager/run1). Each case replays a failure.
describe("live manager failures, 2026-12-13", () => {
  const today = "2026-11-18"; // Wednesday

  it("parses the task texts the live run sent to the model", async () => {
    const { bareDue } = await import("../src/manager/taskCapture");
    expect(taskCommand("jot down call the landlord about the heater", today)).toEqual({ kind: "add", title: "Call the landlord about the heater" });
    expect(taskCommand("actually move that to monday", today)).toEqual({ kind: "move", target: { last: true }, dueDate: "2026-11-23" });
    expect(taskCommand("Jamie needs to order new whiteboards by Friday", today)).toEqual({ kind: "add", title: "Order new whiteboards", dueDate: "2026-11-20", assignee: "Jamie" });
    expect(taskCommand("have jordan call the lee parents tomorrow", today)).toMatchObject({ kind: "add", title: "Call the lee parents", assignee: "jordan" });
    expect(taskCommand("never mind the landlord thing", today)).toEqual({ kind: "drop", target: { words: "landlord" } });
    expect(taskCommand("did I pay the tutors yet?", today)).toEqual({ kind: "check", target: { words: "pay the tutors" } });
    expect(taskCommand("cancel the email", today)).toBeUndefined();
    expect(bareDue("for next week", today)).toEqual({ dueDate: "2026-11-23" });
    expect(bareDue("make it friday at 4", today)).toEqual({ dueDate: "2026-11-20", dueTime: "16:00" });
    expect(bareDue("call the bank friday", today)).toBeUndefined();
  });

  it("routes person, skill and per-day questions", async () => {
    const { skillQuery } = await import("../src/manager/reads");
    expect(taskQuery("what does jamie have")).toEqual({ mine: false, assignee: "jamie", done: false });
    expect(scheduleQuery("who on the team can tutor science?")).toBeUndefined();
    expect(skillQuery("who on the team can tutor science?")).toBe("science");
    const { answerSkill } = await import("../src/manager/reads");
    expect(answerSkill("saturday", seedOf(connection.companyId).employees)).toBeUndefined();
    expect(scheduleQuery("when is maya working")).toEqual({ mine: false, person: "maya" });
    expect(scheduleQuery("Show me Friday's schedule")).toEqual({ mine: false, day: "friday" });
  });

  it("sets a due date from a bare follow-up instead of creating a duplicate (live #4)", async () => {
    const api = await manager([]);
    expect(await api.send("add a task to follow up on unpaid invoices")).toBe("Added “Follow up on unpaid invoices” to your list (#1).");
    expect(await api.send("for next week")).toBe("Moved “Follow up on unpaid invoices” to Mon.");
    expect(await api.tickets()).toMatchObject([{ title: "Follow up on unpaid invoices", dueDate: "2026-11-23" }]);
    expect(api.llm.callCount).toBe(0);
  });

  it("assigns a teammate's task to them, answers their list, and moves it with “actually”", async () => {
    const api = await manager([]);
    expect(await api.send("Jamie needs to order new whiteboards by Friday")).toBe("Added “Order new whiteboards” for Jamie for Fri (#1).");
    expect(await api.send("what does jamie have")).toMatch(/Order new whiteboards/);
    expect(await api.send("actually move that to monday")).toBe("Moved “Order new whiteboards” to Mon.");
    expect(await api.tickets()).toMatchObject([{ assignee: "Jamie Fox", dueDate: "2026-11-23" }]);
    expect(api.llm.callCount).toBe(0);
  });

  it("checks the list for “did I … yet?”, and never claims to remove a task that isn't there", async () => {
    const api = await manager([]);
    await api.send("need to pay the tutors tomorrow at 5");
    expect(await api.send("did I pay the tutors yet?")).toBe("Not yet. “Pay the tutors” is still on your list for tomorrow at 5pm (#1).");
    expect(await api.send("never mind the landlord thing")).toBe("There’s nothing like “landlord” on your list, so there’s nothing to remove.");
    expect(await api.send("never mind the tutors thing")).toBe("Okay, took “Pay the tutors” off your list.");
    expect(api.llm.callCount).toBe(0);
  });

  it("answers who has a skill from the roster", async () => {
    const api = await manager([]);
    const reply = await api.send("who on the team can tutor science?");
    const science = seedOf(connection.companyId).employees.filter((e) => e.skills?.includes("Science")).map((e) => e.name);
    expect(science.length).toBeGreaterThan(0);
    for (const name of science) expect(reply).toContain(name);
    expect(api.llm.callCount).toBe(0);
  });

  it("answers one day's hours, even misspelled (live #11)", async () => {
    const api = await manager([callTools(["get_company_profile", { topic: "hours" }]), say("We're open every day.")]);
    expect(await api.send("what are our hours on satuday")).toBe("Saturday: open 9am–5pm.");
  });

  it("builds the schedule when the team text has days off and cover", async () => {
    const api = await manager([]);
    const reply = await api.send("I got 3 tutors Maya, Jordan and Priya, Maya is off Tuesday and Jordan on Thursday, I can cover");
    expect(reply).not.toMatch(/Whenever you want a schedule/);
    expect(reply).toMatch(/Maya|Jordan|Priya/);
    expect(api.llm.callCount).toBe(0);
  });

  it("changes the phone number after CONFIRM without rewriting the profile (live profile edit)", async () => {
    const api = await manager([]);
    const ask = await api.send("our phone number is 310-555-0199, update that");
    expect(ask).toMatch(/^Change our phone number from \(555\) 010-2400 to 310-555-0199\?/);
    const code = confirmation.exec(ask)![0];
    expect(await api.send(code)).not.toMatch(/didn’t save|couldn’t/i);
    const profile = await api.rt.services.companyProfile.getCompanyProfile(api.ctx);
    expect(profile!.locations[0]).toMatchObject({ phone: "310-555-0199", address: seedOf(connection.companyId).profile.locations![0].address });
    expect(profile!.companyPolicies).toEqual(seedOf(connection.companyId).profile.companyPolicies);
  });

  it("doesn't treat “the address is wrong” as a new address", async () => {
    const api = await manager([say("Which part of the address is wrong?")]);
    expect(await api.send("the address is wrong")).not.toMatch(/CONFIRM/);
  });

  it("lists what it can do without tool names", async () => {
    const api = await manager([]);
    const reply = await api.send("what can you do?");
    expect(reply).toMatch(/^Here’s what I can do:/);
    expect(reply).not.toMatch(/_ticket|get_|create_/);
    expect(api.llm.callCount).toBe(0);
  });
});

describe("voice cleanup, 2026-12-13", () => {
  it("drops a whole “let me know” closing sentence instead of leaving “…just”", async () => {
    const { humanize } = await import("../src/manager/voice");
    expect(humanize("I can't delete tasks from a forwarded note. If you'd like me to remove a specific one, just let me know."))
      .toBe("I can't delete tasks from a forwarded note.");
  });

  it("keeps approval talk about email or the profile instead of asking for a task", async () => {
    const { humanize, ASK_FOR_TASK } = await import("../src/manager/voice");
    expect(humanize("I need your confirmation before I update the phone number.")).not.toBe(ASK_FOR_TASK);
  });

  it("removes ids and revisions from receipts", async () => {
    const { humanize } = await import("../src/manager/voice");
    expect(humanize("Saved Student Payments.csv (file 7bef3ffa-2e67-4622-b5ce-a75b9dd5583b, revision 1)."))
      .toBe("Saved Student Payments.csv.");
    expect(humanize("Saved email draft a06065e8-e2be-47f0-a8ff-5134ff7bc8e2 to sam@example.com.\nSubject Monday\nHi"))
      .toBe("Drafted this email to sam@example.com (not sent yet):\nSubject: Monday\nHi");
  });

  it("rejects a task title that is mostly invented (live #16)", async () => {
    const { assertTitleGrounded } = await import("../src/tools/common");
    const ctx = { conversation: { userMessage: "add another task to explore on thursday", priorUserMessages: [] } } as never;
    expect(() => assertTitleGrounded("Explore new tutoring options", ctx)).toThrow(/not based on anything/);
    expect(() => assertTitleGrounded("Explore", ctx)).not.toThrow();
  });
});

// Held-out live run (bench/live-manager/heldout.json), 2026-12-13: wording the first fixes were not written against.
describe("held-out live failures, 2026-12-13", () => {
  const today = "2026-11-18"; // Wednesday

  it("reads SAT as the test, and day-of-month dates", () => {
    expect(taskCommand("tell jordan to prep the SAT packets by thursday", today))
      .toEqual({ kind: "add", title: "Prep the SAT packets", dueDate: "2026-11-19", assignee: "jordan" });
    expect(taskCommand("gotta renew the insurance by the 20th", today)).toEqual({ kind: "add", title: "Renew the insurance", dueDate: "2026-11-20" });
    expect(taskCommand("need to call the bank 12/2 at 10", today)).toEqual({ kind: "add", title: "Call the bank", dueDate: "2026-12-02", dueTime: "10:00" });
    expect(taskCommand("remind me to send invoices dec 1", today)).toEqual({ kind: "add", title: "Send invoices", dueDate: "2026-12-01" });
  });

  it("recognizes more ways to ask about someone's tasks and skills", async () => {
    const { skillQuery } = await import("../src/manager/reads");
    expect(taskQuery("whats on my plate")).toMatchObject({ mine: true });
    expect(taskQuery("anything open for jordan?")).toEqual({ mine: false, assignee: "jordan", done: false });
    expect(skillQuery("who teaches english here?")).toBe("english");
    expect(skillQuery("who's good at test prep")).toBe("test prep");
    expect(taskCommand("did jordan prep the packets yet?", today)).toEqual({ kind: "check", target: { words: "prep the packets" } });
    expect(taskCommand("did the landlord email us", today)).toBeUndefined();
  });

  it("follows up on a teammate's task across a question in between", async () => {
    const api = await manager([say("Jordan has one open task.")]);
    expect(await api.send("tell jordan to prep the SAT packets by thursday")).toBe("Added “Prep the SAT packets” for Jordan for tomorrow (#1).");
    expect(await api.send("anything open for jordan?")).toMatch(/Prep the SAT packets/);
    expect(await api.send("make it friday instead")).toBe("Moved “Prep the SAT packets” to Fri.");
    expect(await api.send("did jordan prep the packets yet?")).toBe("Not yet. “Prep the SAT packets” is still on Jordan’s list for Fri (#1).");
  });
});

describe("long conversations, 2026-12-13", () => {
  it("answers “what was the first thing I asked you today?” from the transcript", async () => {
    let now = new Date("2026-11-17T18:00:00Z");
    const api = await manager([say("Hi!"), say("Sure."), say("Okay.")], () => now);
    await api.send("hello there");
    now = new Date("2026-11-18T16:00:00Z");
    expect(await api.send("what was the first thing I asked you today?")).toBe("This is your first text today.");
    await api.send("remind me to call the Lees friday at 4");
    await api.send("whats our cancellation policy");
    expect(await api.send("what was the first thing I asked you today?")).toBe("Your first text today was “what was the first thing I asked you today?”");
    expect(await api.send("what was the last thing i said")).toBe("Your last text was “what was the first thing I asked you today?”");
    expect(await api.send("what was the first thing I said yesterday")).toBe("Your first text yesterday was “hello there”");
  });
});
