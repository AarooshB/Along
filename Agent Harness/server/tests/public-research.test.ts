import { afterEach, describe, expect, it, vi } from "vitest";
import { config } from "../src/config";
import { FixtureSearchProvider } from "../src/external/providers";
import { CRUNCH_WEB_CORPUS, CRUNCH_WEB_PAGES, fixtureFetch, fixtureLookup } from "../src/external/fixtures/crunchTutorWeb";
import { callTools, MockLLMClient, say, type ScriptStep } from "../src/llm/mockLlmClient";
import { requiredWebLookup, routeExternal } from "../src/tools/externalRouting";
import { testRuntime, type TestRuntime, USERS } from "./helpers";

let rt: TestRuntime;
afterEach(() => rt?.db.close());
async function start(steps: ScriptStep[], mode: "off" | "empty" | "denied" | "fixture") {
  const llm = new MockLLMClient(steps);
  const search = new FixtureSearchProvider(mode === "empty" ? [] : CRUNCH_WEB_CORPUS);
  rt = testRuntime(llm, {
    config: { business: { ...config.business, enabled: true, email: "mock", browser: "off",
      companyPolicies: mode === "denied" ? JSON.stringify({ "crunch-tutor": { deniedTools: ["research", "web_search", "web_fetch"] } }) : undefined } },
    external: mode === "off" ? {} : { forceWeb: true, searchProvider: search, lookup: fixtureLookup, fetchImpl: fixtureFetch(CRUNCH_WEB_PAGES) },
  });
  const actor = await rt.resolveActor(USERS.crunchManager);
  const turn = (text: string) => rt.harness.handleMessage({ actor, sessionId: "public-research", messageId: "message-1", text });
  const privateLookups = [vi.spyOn(rt.business!.files, "search"), vi.spyOn(rt.business!.email!, "search")];
  const documents = vi.spyOn(rt.business!.documents, "create");
  return { turn, llm, search, privateLookups, documents };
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
      callTools(["create_document", { title: "Spring dates", format: "pdf", sections: [{ content: "March 4" }] }]),
      say("I saved a PDF with the March 4 test date."),
    ], "empty");
    const result = await turn("Look up exam dates for spring and make a PDF");
    expect(search.calls).toBeGreaterThan(0);
    expect(result.toolResults.some((r) => r.tool === "create_document" && r.ok)).toBe(false);
    expect(result.reply).toMatch(/couldn’t verify/i);
    expect(result.reply).not.toMatch(/March 4|saved/i);
    for (const fn of [...privateLookups, documents]) expect(fn).not.toHaveBeenCalled();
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
