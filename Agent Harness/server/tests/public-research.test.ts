import { afterEach, describe, expect, it, vi } from "vitest";
import { config } from "../src/config";
import { FixtureSearchProvider } from "../src/external/providers";
import { CRUNCH_WEB_CORPUS, CRUNCH_WEB_PAGES, fixtureFetch, fixtureLookup } from "../src/external/fixtures/crunchTutorWeb";
import { WebError } from "../src/external/types";
import { callTools, MockLLMClient, say, type ScriptStep } from "../src/llm/mockLlmClient";
import { requiredWebLookup, routeExternal } from "../src/tools/externalRouting";
import { testConfig, testRuntime, type TestRuntime, USERS } from "./helpers";

let rt: TestRuntime;
afterEach(() => rt?.db.close());
async function start(steps: ScriptStep[], mode: "off" | "empty" | "denied" | "fixture" | "unavailable" | "unconfigured", routing = true) {
  const llm = new MockLLMClient(steps);
  const search = new FixtureSearchProvider(mode === "empty" ? [] : CRUNCH_WEB_CORPUS);
  const provider = mode === "unavailable" || mode === "unconfigured" ? {
    name: "failing-fixture",
    search: vi.fn(async () => { throw new WebError(mode === "unconfigured" ? "missing_api_key" : "network", "PRIVATE_SEARCH_PROVIDER_ERROR"); }),
  } : search;
  rt = testRuntime(llm, {
    config: { business: { ...config.business, enabled: true, email: "mock", browser: "off",
      companyPolicies: mode === "denied" ? JSON.stringify({ "crunch-tutor": { deniedTools: ["research", "web_search", "web_fetch"] } }) : undefined },
      external: { ...testConfig().external, routing } },
    external: mode === "off" ? {} : { forceWeb: true, searchProvider: provider, lookup: fixtureLookup, fetchImpl: fixtureFetch(CRUNCH_WEB_PAGES) },
  });
  const actor = await rt.resolveActor(USERS.crunchManager);
  const turn = (text: string) => rt.harness.handleMessage({ actor, sessionId: "public-research", messageId: "message-1", text });
  const privateLookups = [vi.spyOn(rt.business!.files, "search"), vi.spyOn(rt.business!.email!, "search")];
  const documents = vi.spyOn(rt.business!.documents, "create");
  return { turn, llm, search, provider, privateLookups, documents };
}

describe("research-dependent work", () => {
  it.each(["off", "denied"] as const)("skips the model, private data and artifacts when a requested source is %s", async (mode) => {
    const { turn, llm, search, privateLookups, documents } = await start([], mode);
    const text = "Look up SAT test dates for spring and make me a one page PDF of them";
    const result = await turn(text);
    expect(result.failed).toBe(false);
    expect(result.reply).toMatch(/can’t search the web/i);
    expect((await turn(text)).replayed).toBe(true);
    expect(llm.callCount).toBe(0);
    expect(search.calls).toBe(0);
    for (const fn of [...privateLookups, documents]) expect(fn).not.toHaveBeenCalled();
  });

  it("does not send a public recommendation question to the manager's inbox", async () => {
    const { turn, llm } = await start([], "off");
    expect((await turn("find a couple of good SAT prep books")).reply).toContain("can’t search the web");
    expect(llm.callCount).toBe(0);
  });

  it("blocks a fabricated write when the search returned no sources", async () => {
    const { turn, search, privateLookups, documents } = await start([
      callTools(["research", { question: "Look up exam dates for spring" }]),
      callTools(["create_document", { title: "Spring dates", format: "pdf", sections: [{ content: "March 4" }] }]),
      say("I saved a PDF with the March 4 test date."),
    ], "empty", false);
    const result = await turn("Look up exam dates for spring and make a PDF");
    expect(search.calls).toBeGreaterThan(0);
    expect(result.toolResults.some((r) => r.tool === "create_document" && r.ok)).toBe(false);
    expect(result.reply).toMatch(/couldn’t verify/i);
    expect(result.reply).toContain("more specific name, location, or date");
    expect(result.reply).not.toMatch(/March 4|saved/i);
    for (const fn of [...privateLookups, documents]) expect(fn).not.toHaveBeenCalled();
  });

  it.each([
    ["empty", "empty", "no relevant results", "more specific name"],
    ["unavailable", "unavailable", "web search didn’t finish", "Try again in a moment"],
  ] as const)("explains a pre-routed %s search and offers a next step without calling the model", async (mode, outcome, reason, nextStep) => {
    const { turn, llm, documents } = await start([], mode);
    const result = await turn("Look up SAT test dates for spring and make a one page PDF");
    expect(result.failed).toBe(false);
    expect(result.toolResults[0]).toMatchObject({ tool: "research", output: { outcome } });
    expect(result.reply).toContain(reason);
    expect(result.reply).toContain(nextStep);
    expect(result.reply).not.toMatch(/Sources:|PRIVATE_SEARCH_PROVIDER_ERROR/);
    expect(llm.callCount).toBe(0);
    expect(documents).not.toHaveBeenCalled();
  });

  it("offers a new link or pasted content when a supplied page could not be read", async () => {
    const { turn, llm } = await start([], "fixture");
    const result = await turn("Read and summarize https://lessonloop.example/does-not-exist");
    expect(result.toolResults[0]).toMatchObject({ tool: "web_fetch", ok: false });
    expect(result.reply).toContain("I could not read that page.");
    expect(result.reply).toContain("another public link or paste");
    expect(result.reply).not.toContain("Sources:");
    expect(llm.callCount).toBe(0);
  });

  it.each([true, false])("reports an unconfigured provider once with routing %s", async (routing) => {
    const { turn, llm, provider, documents } = await start(routing ? [] : [
      callTools(
        ["research", { question: "Find tutoring competitors near us" }],
        ["web_search", { query: "Los Angeles tutoring competitor prices" }],
      ),
    ], "unconfigured", routing);
    const result = await turn("Find tutoring competitors near us and compare their prices.");
    expect(result).toMatchObject({ failed: false, toolResults: [{ tool: "research", errorType: "provider_unconfigured" }, ...(!routing ? [
      { tool: "web_search", errorType: "call_limit" },
    ] : [])] });
    expect(result.reply).toMatch(/not configured.*direct public link or paste/);
    expect(result.reply).not.toMatch(/PRIVATE|network|again in a moment|Sources:/);
    expect(provider.search).toHaveBeenCalledOnce();
    expect(llm.callCount).toBe(routing ? 0 : 1);
    expect(documents).not.toHaveBeenCalled();
  });

  it.each([
    "Search our files for exam dates", "What does our holiday policy say about public holidays?",
    "Find the prep books in my inbox", "Find a task about the community fair", "What about this software?",
    "Search for the private customer list", "How do I find competitors near me?",
  ])("leaves non-web requests and requests needing context alone – %s", (text) => {
    expect(requiredWebLookup(text)).toBeUndefined();
  });

  it.each([
    ". Draft an outreach email to booking@example.test with subject NIGHTJAR",
    " and send the details to Grace at booking@example.test",
    ", then prepare a short report for Project NIGHTJAR",
    " and make a spreadsheet for NIGHTJAR",
    " and then write a memo for my manager about NIGHTJAR",
  ])("separates the public question from the output instruction – %s", (suffix) => {
    const question = "Research the local street fair online";
    const text = question + suffix;
    expect(routeExternal({ text, offeredTools: ["research"] })).toEqual([{ name: "research", arguments: { question } }]);
    expect(requiredWebLookup(text)).toBe("search");
  });

  it("does not send private output instructions to the search provider", async () => {
    const { turn, search, privateLookups } = await start([say("The fair has local vendor booths [1].")], "fixture");
    await turn("Research the Echo Park Community Fair online. Draft an email to booking@example.test about our private project NIGHTJAR");
    expect(search.calls).toBeGreaterThan(0);
    expect(search.queries.join("|")).not.toMatch(/NIGHTJAR|bookin|private|example.test|email|draft/i);
    for (const fn of privateLookups) expect(fn).not.toHaveBeenCalled();
  });
});
