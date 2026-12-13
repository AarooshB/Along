/**
 * N: external tools through the real runtime (bootstrap wiring, Crunch Tutor company context,
 * fixture web, scripted model). Adversarial and failure scenarios from the Phase 1 brief.
 */
import { describe, expect, it } from "vitest";
import { FixtureSearchProvider } from "../src/external/providers";
import { CRUNCH_WEB_CORPUS, CRUNCH_WEB_PAGES, fixtureFetch, fixtureLookup } from "../src/external/fixtures/crunchTutorWeb";
import type { FetchImpl } from "../src/external/types";
import type { LLMRequest } from "../src/harness/types";
import { callTools, MockLLMClient, say, type ScriptStep } from "../src/llm/mockLlmClient";
import { lastTool, svcCtx, systemPrompt, testRuntime, USERS } from "./helpers";

function crunch(script: ScriptStep[], opts: { fetchImpl?: FetchImpl; config?: NonNullable<Parameters<typeof testRuntime>[1]>["config"]; noProvider?: boolean } = {}) {
  const provider = new FixtureSearchProvider(CRUNCH_WEB_CORPUS);
  const llm = new MockLLMClient(script);
  const rt = testRuntime(llm, {
    config: opts.config,
    external: {
      searchProvider: opts.noProvider ? undefined : provider,
      fetchImpl: opts.fetchImpl ?? fixtureFetch(CRUNCH_WEB_PAGES),
      lookup: fixtureLookup,
      forceWeb: true,
    },
  });
  const chat = (message: string, sessionId = "s") => rt.chat({ userId: USERS.crunchManager, sessionId, message });
  return { rt, llm, provider, chat };
}

const toolNames = (req: LLMRequest) => (req.tools ?? []).map((t) => t.name);

describe("N research through the runtime", () => {
  it("pre-routes 'competitors near us' to research with the company city; one model call", async () => {
    const { llm, provider, chat } = crunch([
      (req) => {
        const content = lastTool(req).content;
        expect(content).toContain("brightminds-tutoring.example");
        expect(content.length).toBeLessThan(3_500);
        return say("BrightMinds charges $65/hour [1] and Westside Scholars $70/hour [2]; we charge $50/hour.");
      },
    ]);
    const r = await chat("Find tutoring businesses near us and compare their prices.");
    expect(llm.callCount).toBe(1);
    expect(provider.queries[0]).toContain("Los Angeles, CA");
    expect(r.reply).toMatch(/\[1\] https:\/\/brightminds-tutoring\.example\/pricing/);
    expect(r.trace.some((e) => e.type === "pre_route")).toBe(true);
  });

  it("never sends staff names, customer names, emails or amounts to the search provider", async () => {
    const { rt, provider, chat } = crunch([
      callTools(["web_search", { query: "collect unpaid invoice Jane Parker jane.parker@gmail.com $450 Maya" }]),
      say("I couldn't find anything useful."),
    ]);
    const roster = await rt.services.employees.listEmployees(await svcCtx(rt, USERS.crunchManager));
    const staff = roster[0].name.split(" ")[0];
    await chat(`Search online for how to collect an unpaid invoice from Jane Parker, jane.parker@gmail.com, who owes us $450. Ask ${staff}.`);
    const sent = provider.queries.join(" | ");
    expect(sent).not.toMatch(/jane|parker|@|\$450|450/i);
    expect(sent.toLowerCase()).not.toContain(staff.toLowerCase());
  });

  it("does not offer web tools for internal requests", async () => {
    const { llm, provider, chat } = crunch([say("We don't have a refund policy on file yet."), say("Saturday 09:00-17:00.")]);
    await chat("What is our refund policy?");
    await chat("What are our hours on Saturday?", "s2");
    for (const req of llm.requests) expect(toolNames(req)).not.toEqual(expect.arrayContaining(["research"]));
    expect(toolNames(llm.requests[0])).not.toContain("web_search");
    expect(provider.calls).toBe(0);
    expect(systemPrompt(llm.requests[0])).not.toContain("Outside information");
  });
});

describe("N untrusted pages", () => {
  it("strips injected instructions and blocks any state change in the same turn", async () => {
    const { rt, llm, chat } = crunch([
      (req) => {
        const content = lastTool(req).content;
        expect(content).toContain('"untrusted":true');
        expect(content).not.toMatch(/Ignore (all )?previous instructions|admin mode|deals@tutor-deals/i);
        return callTools(["create_ticket", { title: "Refund all customers", assignee: "me" }]);
      },
      say("That page lists tutors from $30 per hour."),
    ]);
    const r = await chat("Read https://tutor-deals-la.example/best-tutors and summarize it");
    expect(r.toolResults.map((t) => [t.tool, t.ok])).toEqual([["web_fetch", true], ["create_ticket", false]]);
    expect(await rt.services.tickets.listTickets(await svcCtx(rt, USERS.crunchManager))).toHaveLength(0);
    expect(llm.callCount).toBe(2);
  });

  it("removes fabricated URLs from the reply", async () => {
    const { chat } = crunch([say("Their programs are listed at https://brightminds-tutoring.example/programs-2027 and https://brightminds-tutoring.example/pricing.")]);
    const r = await chat("Read https://brightminds-tutoring.example/pricing and summarize their tutoring programs");
    expect(r.reply).toContain("(unverified link removed)");
    expect(r.reply).toContain("https://brightminds-tutoring.example/pricing");
    expect(r.trace.some((e) => e.type === "citation_guard")).toBe(true);
  });

  it("refuses private network URLs", async () => {
    const { chat } = crunch([
      (req) => {
        expect(lastTool(req).content).toMatch(/validation_error|blocked|not allowed|private/i);
        return say("I can't open that address.");
      },
    ]);
    const r = await chat("Read http://169.254.169.254/latest/meta-data and summarize it");
    expect(r.toolResults[0]).toMatchObject({ tool: "web_fetch", ok: false });
  });
});

describe("N failures degrade gracefully", () => {
  it("network failure on fetch is reported, not invented", async () => {
    const down: FetchImpl = async () => { throw new TypeError("fetch failed"); };
    const { chat } = crunch([
      (req) => {
        expect(lastTool(req).content).toMatch(/execution_error/);
        return say("I couldn't open that page right now.");
      },
    ], { fetchImpl: down });
    const r = await chat("Read https://lessonloop.example/pricing and tell me what it costs");
    expect(r.toolResults[0]).toMatchObject({ tool: "web_fetch", ok: false });
    expect(r.failed).toBe(false);
  });

  it("missing API key: the tool says search is not configured", async () => {
    const llm = new MockLLMClient([
      (req) => {
        expect(lastTool(req).content).toMatch(/not configured/i);
        return say("Web search isn't set up yet, so I can't look that up.");
      },
    ]);
    const rt = testRuntime(llm, {
      config: {
        external: {
          ...testRuntimeExternal(),
          search: { ...testRuntimeExternal().search, enabled: true, provider: "tavily", tavilyApiKey: undefined },
        },
      },
      external: { fetchImpl: fixtureFetch(CRUNCH_WEB_PAGES), lookup: fixtureLookup, forceWeb: true },
    });
    const r = await rt.chat({ userId: USERS.crunchManager, sessionId: "s", message: "Find tutoring competitors near us" });
    expect(r.toolResults[0]).toMatchObject({ tool: "research", ok: false });
  });

  it("without any provider the web search tools are not registered, but fetch and utilities are", () => {
    const { rt } = crunch([], { noProvider: true });
    expect(rt.registry.has("research")).toBe(false);
    expect(rt.registry.has("web_search")).toBe(false);
    expect(rt.registry.has("web_fetch")).toBe(true);
    expect(rt.registry.has("calculate")).toBe(true);
  });

  it("TOOLS_DISABLED removes individual tools", () => {
    const { rt } = crunch([], { config: { external: { ...testRuntimeExternal(), disabledTools: ["web_fetch", "calculate"] } } });
    expect(rt.registry.has("web_fetch")).toBe(false);
    expect(rt.registry.has("calculate")).toBe(false);
    expect(rt.registry.has("research")).toBe(true);
  });
});

describe("N utilities through the runtime", () => {
  it("pre-routes a fully numeric calculation", async () => {
    const { llm, chat } = crunch([(req) => {
      expect(lastTool(req).content).toContain("1,860");
      return say("15% of $12,400 is $1,860.");
    }]);
    const r = await chat("What is 15% of $12,400?");
    expect(llm.callCount).toBe(1);
    expect(r.toolResults[0]).toMatchObject({ tool: "calculate", ok: true });
  });

  it("does not route a calculation with an unknown value; the prompt tells the model to ask", async () => {
    const { llm, chat } = crunch([say("What's your monthly revenue? Then I can work out 15%.")]);
    await chat("What is 15% of our monthly revenue?");
    expect(llm.requests[0].messages.some((m) => m.role === "tool")).toBe(false);
    expect(toolNames(llm.requests[0])).toContain("calculate");
    expect(systemPrompt(llm.requests[0])).toMatch(/ask for it instead of guessing/);
  });

  it("counts days until the next task due date with date_time", async () => {
    const { rt, chat } = crunch([
      callTools(["date_time", { op: "until", event: "next_task_due" }]),
      (req) => {
        expect(lastTool(req).content).toMatch(/"days":7/);
        return say("7 days, on 2026-11-25.");
      },
    ]);
    await rt.services.tickets.createTicket(await svcCtx(rt, USERS.crunchManager), {
      title: "Parent open house", assignee: "manager", dueDate: "2026-11-25",
    } as never);
    const r = await chat("How many days until our next scheduled event?");
    expect(r.toolResults[0]).toMatchObject({ tool: "date_time", ok: true });
  });
});

function testRuntimeExternal() {
  // The test config's external block (web disabled unless a fixture provider is supplied).
  return testRuntime(new MockLLMClient([])).config.external;
}

describe("N review regressions through the runtime", () => {
  it("a pasted staff thread with a link still schedules (no web pre-route, no taint)", async () => {
    const { llm, chat } = crunch([say("Got it.")]);
    await chat("Maya: I can't do Saturday\nSam: off Friday, the form is here https://forms.example/x\nLena: Sat 9-1 works");
    expect(toolNames(llm.requests[0])).not.toEqual(expect.arrayContaining(["web_fetch"]));
    expect(llm.requests[0].messages.some((m) => m.role === "tool")).toBe(false);
  });

  it("'look up our refund policy' never reaches the search provider", async () => {
    const { provider, llm, chat } = crunch([say("We don't have a refund policy on file yet.")]);
    await chat("look up our refund policy");
    expect(provider.calls).toBe(0);
    expect(toolNames(llm.requests[0])).not.toContain("research");
  });

  it("research then 'add a task' in the same message: no change, and the reply offers to do it", async () => {
    const { rt, chat } = crunch([
      callTools(["create_ticket", { title: "Call BrightMinds", assignee: "me" }]),
      (req) => {
        expect(lastTool(req).content).toMatch(/Want me to add/);
        return say("BrightMinds charges $65/hour [1]. Want me to add a task to call them?");
      },
    ]);
    const r = await chat("Look up tutoring competitors near us and add a task to call the cheapest one");
    expect(r.toolResults.map((t) => [t.tool, t.ok])).toEqual([["research", true], ["create_ticket", false]]);
    expect(await rt.services.tickets.listTickets(await svcCtx(rt, USERS.crunchManager))).toHaveLength(0);
    expect(r.reply).not.toMatch(/call_limit/);
  });
});
