/**
 * U: what went wrong in a realistic week of texts (2026-12-27, Claude Haiku 5.5). The scripted acts are what
 * the model returned. Clock: Wed 2026-11-18, so "friday" is Fri Nov 20.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { ImessageOutcome } from "../src/channels/imessageGateway";
import { MockLLMClient, say } from "../src/llm/mockLlmClient";
import type { Act, Understanding } from "../src/understanding/types";
import { COMPANIES, testRuntime, toolCtx, type TestRuntime, USERS } from "./helpers";

const ALEX = "+13105550401", MAYA = "+13105550403", JORDAN = "+13105550404";
const act = (a: Partial<Act> & Pick<Act, "intent">): Act => ({ person: "", text: "", answer: "none", task: "", change: "none", due: "", ...a });
let rt: TestRuntime, llm: MockLLMClient, n = 0;
afterEach(() => rt?.db.close());
function start(replies: string[] = []) {
  const queue: Understanding[] = [];
  llm = new MockLLMClient(replies.map((r) => say(r)));
  rt = testRuntime(llm, { config: { scheduleIntake: { useModel: false } } as never, interpreter: { interpret: async () => queue.shift() ?? null } });
  return async (sender: string, text: string, acts: Act[] = [act({ intent: "other" })], topic: Understanding["topic"] = "chat"): Promise<ImessageOutcome> => {
    queue.push({ acts, topic });
    const out = await rt.imessage.handle({ conversationId: `dm-${sender}`, messageId: `u${++n}`, sender, text, chatType: "dm" });
    queue.length = 0;
    return out;
  };
}
type Text = ReturnType<typeof start>;
const ctx = { companyId: COMPANIES.crunch, actor: { userId: "crunch-manager", role: "manager" as const } };
const mayaOff = async () => (await rt.services.employees.listEmployees(ctx)).find((e) => e.id === "ct-t1")!.approvedTimeOff ?? [];
const yes = [act({ intent: "answer_request", person: "Maya Patel", text: "yeah thats fine", answer: "yes" })];
async function askedForFriday(text: Text) {
  await text(MAYA, "hey can i get friday off, my cousin is getting married", [act({ intent: "ask_person", person: "the manager", text: "hey can i get friday off, my cousin is getting married" })]);
  return text(ALEX, "hey");
}

describe("U a manager changes their mind", () => {
  it("shows the question cleanly, as a yes or no", async () => {
    const out = await askedForFriday(start());
    expect(out.reply).toContain('Maya asks: "can i get friday off, my cousin is getting married (Fri Nov 20)" Reply yes or no');
  });

  it("'actually no, I need Maya Friday' takes the day off back and tells Maya once", async () => {
    for (const [words, reading] of [
      ["wait actually no, i need maya friday, we're short", act({ intent: "availability", person: "Maya Patel", due: "friday" })],
      ["scratch that, she cant have friday off", act({ intent: "pass_message", person: "Maya Patel", text: "she can't have friday off", answer: "no" })],
      ["cancel mayas friday off", act({ intent: "change_task", change: "done", task: "friday off" })],
    ] as const) {
      const text = start();
      await askedForFriday(text);
      await text(ALEX, "yeah thats fine", yes);
      expect(await mayaOff()).toHaveLength(1);
      await text(MAYA, "did he say anything", [act({ intent: "check_messages" })]);
      const out = await text(ALEX, words, [reading]);
      expect(out.reply).toMatch(/Fri Nov 20 is no longer marked off.*Maya/);
      expect(await mayaOff()).toHaveLength(0);
      const told = (await text(MAYA, "any news?", [act({ intent: "check_messages" })])).reply!;
      expect(told).toMatch(/^Alex changed the answer.*it's a no now/);
      expect(told).not.toMatch(/said yes|Alex said no/);
      rt.db.close();
    }
    start();
  });

  it("before Maya has seen the yes, she only ever hears the no", async () => {
    const text = start();
    await askedForFriday(text);
    await text(ALEX, "yeah thats fine", yes);
    await text(ALEX, "actually no i need her", [act({ intent: "pass_message", person: "Maya", text: "i need her", answer: "no" })]);
    const told = (await text(MAYA, "hey")).reply!;
    expect(told).toMatch(/Alex said no/);
    expect(told).not.toMatch(/yes/);
  });

  it("a no can become a yes, and books it", async () => {
    const text = start();
    await askedForFriday(text);
    await text(ALEX, "no sorry", [act({ intent: "answer_request", person: "Maya", text: "no sorry", answer: "no" })]);
    await text(ALEX, "actually maya can have friday off", [act({ intent: "pass_message", person: "Maya", text: "maya can have friday off", answer: "yes" })]);
    expect(await mayaOff()).toEqual([{ date: "2026-11-20" }]);
  });

  it("other messages to Maya leave the approval alone", async () => {
    for (const words of ["tell maya no need to bring the keys friday", "actually tell maya to bring the keys", "actually maya can't work friday, she has that wedding", "tell maya i need the grades by friday"]) {
      const text = start(["ok"]);
      await askedForFriday(text);
      await text(ALEX, "yeah thats fine", yes);
      await text(ALEX, words, [act({ intent: "pass_message", person: "Maya", text: words })]);
      expect(await mayaOff(), words).toHaveLength(1);
      rt.db.close();
    }
    start();
  });
});

describe("U passing words on", () => {
  it("leaves out the talk around the message, and a repeat of an old request", async () => {
    const words = "ok np. also im running 15 min late today can you let alex know";
    const late = act({ intent: "pass_message", person: "Alex Morgan", text: "I'm running 15 min late today" });
    for (const acts of [[late], [act({ intent: "ask_person", person: "the manager", text: "can i get friday off, my cousin is getting married" }), late]]) {
      const text = start();
      await askedForFriday(text);
      await text(ALEX, "yeah thats fine", yes);
      const out = await text(MAYA, words, acts);
      expect(out.reply).toMatch(/^Got it, I'll tell Alex: "i['’]?m running 15 min late today"/i);
      rt.db.close();
    }
    start();
  });

  it("does not cut words that belong to the message", async () => {
    const text = start();
    expect((await text(MAYA, "tell alex ok thanks", [act({ intent: "pass_message", person: "Alex", text: "ok thanks" })])).reply).toContain('"ok thanks"');
    expect((await text(MAYA, "let alex know i'm sick but don't tell jordan", [act({ intent: "pass_message", person: "Alex", text: "i'm sick but don't tell jordan" })])).reply).toContain("don't tell jordan");
  });

  it("the assistant knows what it just delivered, so it can't contradict it", async () => {
    const text = start(["No, Alex says you're closed Friday."]);
    await text(ALEX, "tell everyone we're closed friday", [act({ intent: "pass_message", person: "everyone", text: "we're closed friday" })]);
    await text(JORDAN, "are we open friday", undefined, "company");
    expect(JSON.stringify(llm.requests[0].messages)).toContain("we're closed friday");
  });

  it("a detail question about a message goes to the assistant, not the task list", async () => {
    const text = start(["The blue folder."]);
    await text(ALEX, "give jordan a task to print the packets", [act({ intent: "create_task", person: "Jordan", task: "print the packets" })]);
    await text(ALEX, "tell jordan theyre in the blue folder", [act({ intent: "pass_message", person: "Jordan", text: "theyre in the blue folder" })]);
    await text(JORDAN, "hey");
    const out = await text(JORDAN, "which folder was it?", [act({ intent: "check_messages", text: "which folder was it?" })], "tasks");
    expect(out.reply).toBe("The blue folder.");
    expect(JSON.stringify(llm.requests[0].messages)).toContain("blue folder");
  });
});

describe("U availability", () => {
  it("a standing limit is saved even when the reading repeats an old request", async () => {
    const text = start();
    await askedForFriday(text);
    await text(ALEX, "yeah thats fine", yes);
    await text(MAYA, "hey");
    const out = await text(MAYA, "i can only work after 4 on tuesdays from now on", [act({ intent: "ask_person", person: "the manager", text: "can i get friday off, my cousin is getting married" })], "schedule");
    expect(out.reply).not.toContain("said yes");
    expect(out.staffText?.recorded).toBe(true);
  });

  it("managers can see when someone can work and who is off", async () => {
    const text = start();
    await askedForFriday(text);
    await text(ALEX, "yeah thats fine", yes);
    await text(MAYA, "i can only work after 4 on tuesdays from now on", [act({ intent: "availability", person: "me" })], "schedule");
    const when = (await text(ALEX, "when can maya work", undefined, "schedule")).reply!;
    expect(when).toMatch(/Mon.*Fri.*3pm–9pm/s);
    expect(when).toContain("Fri Nov 20");
    expect(when).toContain("after 4 on tuesdays");
    expect((await text(ALEX, "does anyone have friday off?", undefined, "schedule")).reply).toMatch(/Maya/);
    expect((await text(ALEX, "whos off monday", undefined, "schedule")).reply).toMatch(/No one/);
  });

  it("staff can't read someone else's", async () => {
    const text = start(["That's private."]);
    expect((await text(JORDAN, "when can maya work", undefined, "schedule")).route).toBe("agent");
  });
});

describe("U handing a task over", () => {
  const cant = [act({ intent: "change_task", person: "Maya Patel", task: "print the packets", change: "assign" }), act({ intent: "pass_message", person: "Maya Patel", text: "can you take the packets?" })];
  async function given() {
    const text = start();
    await text(ALEX, "give jordan a task to print the packets", [act({ intent: "create_task", person: "Jordan", task: "print the packets" })]);
    await text(JORDAN, "hey");
    const out = await text(JORDAN, "i cant do the packets, can maya take it", cant, "tasks");
    return { text, out };
  }
  const assignee = async () => (await rt.services.tickets.listTickets(ctx))[0].assigneeEmployeeId;

  it("staff: the manager is asked, and a yes moves it", async () => {
    const { text, out } = await given();
    expect(out.reply).toMatch(/ask Alex/);
    expect(out.reply).not.toMatch(/tell Maya/);
    expect((await text(ALEX, "hey")).reply).toContain("Can Maya take #1 print the packets instead of me?");
    expect(await assignee()).toBe("ct-t2");
    const done = await text(ALEX, "sure", [act({ intent: "answer_request", person: "Jordan", text: "sure", answer: "yes" })]);
    expect(done.reply).toContain("is now Maya's");
    expect(await assignee()).toBe("ct-t1");
    expect((await text(MAYA, "hey")).reply).toContain("gave you a task: #1 print the packets");
    expect((await text(JORDAN, "hey")).reply).toContain("Alex said yes");
  });

  it("a no leaves it, and moving it directly settles the question", async () => {
    const first = await given();
    await first.text(ALEX, "hey");
    await first.text(ALEX, "no", [act({ intent: "answer_request", person: "Jordan", text: "no", answer: "no" })]);
    expect(await assignee()).toBe("ct-t2");
    rt.db.close();
    const { text } = await given();
    await text(ALEX, "hey");
    await text(ALEX, "sure give it to her", [act({ intent: "change_task", person: "Maya Patel", change: "assign", text: "give it to her" })], "tasks");
    expect(await assignee()).toBe("ct-t1");
    expect((await text(JORDAN, "hey")).reply).toContain("Alex said yes");
  });
});

describe("U saying it once, and right", () => {
  it("moving a task that a yes already moved is said and sent once", async () => {
    const text = start();
    await text(ALEX, "give jordan a task to print the packets", [act({ intent: "create_task", person: "Jordan", task: "print the packets" })]);
    await text(JORDAN, "hey");
    await text(JORDAN, "can maya take the packets", [act({ intent: "change_task", person: "Maya Patel", task: "print the packets", change: "assign" })], "tasks");
    await text(ALEX, "yo");
    const out = (await text(ALEX, "sure give it to her", [act({ intent: "answer_request", person: "Jordan", text: "sure", answer: "yes" }), act({ intent: "change_task", person: "Maya Patel", change: "assign", task: "print the packets" })], "tasks")).reply!;
    expect(out.match(/is now Maya's/g)).toHaveLength(1);
    expect((await text(MAYA, "hey")).reply!.match(/gave you a task/g)).toHaveLength(1);
  });

  it("'are the packets done' answers about that task", async () => {
    const text = start();
    await text(ALEX, "give jordan a task to print the packets", [act({ intent: "create_task", person: "Jordan", task: "print the packets" })]);
    const ask = [act({ intent: "list_tasks", task: "packets", text: "are the packets done" })];
    expect((await text(ALEX, "are the packets done", ask, "tasks")).reply).toBe("Not yet. Jordan has #1 print the packets.");
    await text(JORDAN, "packets are printed", [act({ intent: "change_task", change: "done", task: "print the packets" })], "tasks");
    expect((await text(ALEX, "are the packets done", ask, "tasks")).reply).toBe("Yes, #1 print the packets is done.\n\nJordan finished #1 print the packets.");
  });

  it("a new question is never answered with an old request", async () => {
    const text = start(["Geometry."]);
    await askedForFriday(text);
    await text(ALEX, "yeah thats fine", yes);
    await text(MAYA, "hey");
    const out = await text(MAYA, "what subject do i like teaching", [act({ intent: "ask_person", person: "the manager", text: "can i get friday off, my cousin is getting married" })]);
    expect(out.reply).toBe("Geometry.");
  });

  it("a manager's message counts as newer than the stored details", async () => {
    const text = start(["Closed."]);
    await text(ALEX, "tell jordan we're closed friday", [act({ intent: "pass_message", person: "Jordan", text: "we're closed friday" })]);
    await text(JORDAN, "are we open friday", undefined, "company");
    expect(JSON.stringify(llm.requests[0].messages)).toMatch(/Alex is a manager.*newer than the stored/);
  });
});

describe("U small readings", () => {
  it("keeps a number that belongs to the name, and finds a new name left out of the reading", async () => {
    const text = start();
    expect((await text(MAYA, "add checkup 3", [act({ intent: "create_task", person: "me", task: "checkup", due: "3" })])).reply).toBe("Added #1 checkup 3.");
    expect((await text(MAYA, "call it email lopez parents instead", [act({ intent: "change_task", person: "me", task: "checkup 3", change: "rename" })])).reply).toContain("#1 email lopez parents");
  });
  it("'maya wanted to set a task' is about a task, not a message for Maya", async () => {
    const words = "maya wanted to set a task shes not able to do it";
    expect((await start()(ALEX, words, [act({ intent: "pass_message", person: "Maya", text: words })])).reply).toMatch(/\?$/);
  });
});

describe("U the second week", () => {
  async function coverAsked() {
    const text = start();
    await text(JORDAN, "yo can someone cover my friday shift, i have a dentist appt", [act({ intent: "ask_person", person: "the manager", text: "can someone cover my friday shift, i have a dentist appt" })]);
    await text(ALEX, "hey");
    return text;
  }

  it("'ask priya if she can' carries the shift and keeps the private reason with the manager", async () => {
    const text = await coverAsked();
    await text(ALEX, "ask priya if she can", [act({ intent: "ask_person", person: "Priya Shah", text: "if she can" })]);
    const seen = (await text("+13105550405", "hey")).reply!;
    expect(seen).toMatch(/Jordan asked.*cover their shift on Friday, Nov 20/i);
    expect(seen).not.toMatch(/dentist|appt/i);
  });

  it("an answer in other words closes the question", async () => {
    const text = await coverAsked();
    await text(ALEX, "great tell jordan priya's got him covered", [act({ intent: "pass_message", person: "Jordan Kim", text: "Priya's got you covered" })]);
    const told = (await text(JORDAN, "any word?", [act({ intent: "check_messages" })])).reply!;
    expect(told).toContain("got");
    expect(told).not.toMatch(/hasn't answered/);
  });

  it("an unrelated message leaves the question open", async () => {
    const text = await coverAsked();
    await text(ALEX, "tell jordan to bring the keys", [act({ intent: "pass_message", person: "Jordan Kim", text: "bring the keys" })]);
    expect((await text(JORDAN, "any word?", [act({ intent: "check_messages" })])).reply).toMatch(/hasn't answered/);
  });

  it("a task for someone is not also sent as a message, and 'tmrw morning' is tomorrow", async () => {
    const text = start();
    const words = "have jamie call the repair guy tmrw morning";
    const out = (await text(ALEX, words, [act({ intent: "pass_message", person: "Jamie Fox", text: "call the repair guy tomorrow morning" }), act({ intent: "create_task", person: "Jamie Fox", task: "call the repair guy", due: "tomorrow morning" })], "tasks")).reply!;
    expect(out).toBe("Added for Jamie: #1 call the repair guy, due Thu Nov 19.");
  });

  it("staff can have a coworker reminded: it goes as a message", async () => {
    const text = start();
    const out = (await text(MAYA, "can u remind jordan to bring the calculators tomorrow", [act({ intent: "create_task", person: "Jordan Kim", task: "bring the calculators", due: "tomorrow" })], "tasks")).reply!;
    expect(out).toMatch(/I'll tell Jordan: "(?:to )?bring the calculators tomorrow"/);
    expect((await text(JORDAN, "hey")).reply).toContain("bring the calculators tomorrow");
    expect((await text(JORDAN, "ok will do, tell her thx", [act({ intent: "pass_message", person: "Maya Patel", text: "thx" })])).reply).toContain('I\'ll tell Maya: "thx"');
  });

  it("'send a message to everyone …:' sends only what follows", async () => {
    const out = await start()(ALEX, "send a message to everyone with a phone: staff meeting monday 4pm", [act({ intent: "pass_message", person: "everyone", text: "staff meeting monday 4pm" })]);
    expect(out.reply).toMatch(/I'll tell everyone: "staff meeting monday 4pm"/);
  });
});

describe("U names and jobs", () => {
  it("a full name for someone the manager called by first name is that person", async () => {
    rt = testRuntime(new MockLLMClient([]));
    const run = async (userMessage: string) => rt.registry.execute("generate_schedule", {
      weekStart: "2026-11-23", unavailability: [{ employee: "Jordan Kim", date: "2026-11-25" }],
    }, await toolCtx(rt, USERS.crunchManager, { userMessage }));
    expect(await run("build next week's schedule. jordan is off wednesday")).toMatchObject({
      ok: true, input: { unavailability: [{ employee: "Jordan" }] },
    });
    expect(await run("jordan kim is off wednesday")).toMatchObject({
      ok: true, input: { unavailability: [{ employee: "Jordan Kim" }] },
    });
    expect(await run("build it, lucas is off wednesday")).toMatchObject({
      ok: false, errorType: "validation_error", message: expect.stringMatching(/confirm who/i),
    });
  });

  it("'have jamie call …' is a job for Jamie, even when read as a message", async () => {
    const words = "have jamie call the repair guy tmrw morning";
    const out = await start()(ALEX, words, [act({ intent: "pass_message", person: "Jamie Fox", text: words })], "tasks");
    expect(out.reply).toBe("Added for Jamie: #1 call the repair guy, due Thu Nov 19.");
  });

  it("drops 'let alex know' after a full stop, and keeps it inside a message", async () => {
    const text = start();
    const words = "called him, hes coming thursday at 10. let alex know";
    expect((await text(MAYA, words, [act({ intent: "pass_message", person: "Alex", text: words })])).reply).toContain('"called him, hes coming thursday at 10"');
    expect((await text(MAYA, "tell alex to let jordan know", [act({ intent: "pass_message", person: "Alex", text: "let jordan know" })])).reply).toContain("let jordan know");
  });
});
