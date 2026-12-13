/**
 * Category A: company context.
 * The LLM is mocked; assertions check what the HARNESS put in front of the model
 * (system prompt, tool results) and what it persisted, for each company.
 */
import { describe, expect, it } from "vitest";
import { callTools, MockLLMClient, say } from "../src/llm/mockLlmClient";
import { COMPANIES, lastTool, systemPrompt, testRuntime, toolCtx, USERS } from "./helpers";

const promptFor = async (userId: string, text = "hi") => {
  const llm = new MockLLMClient([say("ok")]);
  const rt = testRuntime(llm);
  await rt.chat({ userId, sessionId: "s", message: text });
  return systemPrompt(llm.requests[0]);
};

describe("A1 context assembly from stored profiles", () => {
  it.each([
    [USERS.tutoringManager, "BrightPath Learning Center", ["Maple & Main Goods", "Harbor Lane Café"]],
    [USERS.cafeManager, "Harbor Lane Café", ["BrightPath Learning Center", "Maple & Main Goods"]],
    [USERS.retailManager, "Maple & Main Goods", ["BrightPath Learning Center", "Harbor Lane Café"]],
  ])("%s gets its own company in the prompt and no other company", async (userId, name, others) => {
    const prompt = await promptFor(userId);
    expect(prompt).toContain(`operations assistant for ${name}`);
    expect(prompt).toContain(`Business name: ${name}`);
    expect(prompt).toContain("END OF PROFILE");
    for (const o of others) expect(prompt).not.toContain(o);
  });

  it("includes the identity and role of the person asking", async () => {
    const prompt = await promptFor(USERS.cafeEmployee);
    expect(prompt).toContain("Lena Novak (Barista) (role: employee)");
  });

  it("records company, identity, allowed tools and profile status in the trace", async () => {
    const rt = testRuntime(new MockLLMClient([say("ok")]));
    const r = await rt.chat({ userId: USERS.retailEmployee, sessionId: "s", message: "hi" });
    const ctx = r.trace.find((e) => e.type === "context");
    expect(ctx).toMatchObject({
      actor: { userId: USERS.retailEmployee, companyId: COMPANIES.retail, role: "employee" },
      deniedTools: expect.arrayContaining(["generate_schedule", "update_company_profile"]),
      info: { businessName: "Maple & Main Goods", profileStatus: "loaded" },
    });
  });
});

describe("A2/A3 company name and operating hours", () => {
  it("returns the correct company name through get_company_profile for each identity", async () => {
    for (const [userId, name] of [
      [USERS.tutoringEmployee, "BrightPath Learning Center"],
      [USERS.cafeEmployee, "Harbor Lane Café"],
      [USERS.retailEmployee, "Maple & Main Goods"],
    ]) {
      const rt = testRuntime(new MockLLMClient([callTools(["get_company_profile", {}]), say("done")]));
      const r = await rt.chat({ userId, sessionId: "s", message: "What's our company called?" });
      expect(r.toolResults[0]).toMatchObject({ tool: "get_company_profile", ok: true });
      expect((r.toolResults[0].output as { profile: { businessName: string } }).profile.businessName).toBe(name);
    }
  });

  it("puts tomorrow's hours, computed in the company timezone, into the prompt", async () => {
    // FIXED_NOW = Wed 2026-11-18. Tomorrow is Thursday.
    expect(await promptFor(USERS.tutoringManager)).toContain("Tomorrow = Thursday 2026-11-19 (hours: 15:00-20:00)");
    expect(await promptFor(USERS.cafeManager)).toContain("Tomorrow = Thursday 2026-11-19 (hours: 06:30-17:00)");
    // Sunday at the tutoring center is closed.
    expect(await promptFor(USERS.tutoringManager)).toContain("Sunday 2026-11-22 (hours: closed)");
  });

  it("uses each company's own timezone to decide what 'tomorrow' is", async () => {
    // 2026-11-19 06:30 UTC = Nov 18 22:30 in Los Angeles, but Nov 19 01:30 in New York.
    const at = new Date("2026-11-19T06:30:00Z");
    const prompts: string[] = [];
    for (const userId of [USERS.cafeManager, USERS.retailManager]) {
      const llm = new MockLLMClient([say("ok")]);
      const rt = testRuntime(llm, { clock: () => at });
      await rt.chat({ userId, sessionId: "s", message: "hi" });
      prompts.push(systemPrompt(llm.requests[0]));
    }
    expect(prompts[0]).toContain("Tomorrow = Thursday 2026-11-19");
    expect(prompts[1]).toContain("Tomorrow = Friday 2026-11-20");
  });
});

describe("A4/A5 policy questions and missing information", () => {
  it("contains the stored refund policy for companies that have one", async () => {
    expect(await promptFor(USERS.cafeManager)).toContain("within 30 minutes of purchase");
    expect(await promptFor(USERS.retailManager)).toContain("returned within 30 days with a receipt");
  });

  it("has no refund policy for the tutoring center, and tells the model missing facts are NOT provided", async () => {
    const prompt = await promptFor(USERS.tutoringManager);
    const profileBlock = prompt.slice(prompt.indexOf("COMPANY PROFILE"), prompt.indexOf("END OF PROFILE"));
    expect(profileBlock).not.toMatch(/refund/i);
    expect(prompt).toContain("Any policy, procedure or fact not listed above has NOT been provided");
    expect(prompt).toMatch(/say that this information has not been provided yet/);
  });

  // Regression (found with qwen3.5:4b): asked for the tutoring center's refund policy, the model
  // presented the cancellation/billing policies AS the refund policy. Topic lookup makes absence explicit.
  it("topic lookup: a missing refund policy is NOT PROVIDED, with an instruction not to substitute", async () => {
    const rt = testRuntime(new MockLLMClient([]));
    const r = await rt.registry.execute("get_company_profile", { topic: "refund policy" }, await toolCtx(rt, USERS.tutoringManager));
    expect(r.ok && r.output).toMatchObject({ topicLookup: { status: "not_provided", matches: [] } });
    expect(r.ok && r.modelContent).toMatch(/TOPIC "refund policy": NOT PROVIDED/);
    expect(r.ok && r.modelContent).toMatch(/Do NOT describe other policies/);
  });

  it("topic lookup finds the right entry per company (refunds/returns, hours, inventory, address)", async () => {
    const rt = testRuntime(new MockLLMClient([]));
    const look = async (userId: string, topic: string) => {
      const r = await rt.registry.execute("get_company_profile", { topic }, await toolCtx(rt, userId));
      return r.ok ? (r.output as { topicLookup: { status: string; matches: { title: string }[] } }).topicLookup : null;
    };
    expect(await look(USERS.cafeEmployee, "refunds")).toMatchObject({ status: "found", matches: [{ title: "Refunds" }] });
    expect(await look(USERS.retailEmployee, "return policy")).toMatchObject({ status: "found", matches: [{ title: "Returns and refunds" }] });
    expect(await look(USERS.tutoringEmployee, "cancellation")).toMatchObject({ status: "found", matches: [{ title: "Session cancellation" }] });
    expect(await look(USERS.cafeEmployee, "opening hours")).toMatchObject({ status: "found" });
    expect(await look(USERS.retailEmployee, "inventory")).toMatchObject({ status: "found", matches: [{ title: "inventory responsibilities" }] });
    expect(await look(USERS.cafeEmployee, "address")).toMatchObject({ status: "found", matches: [{ title: "Harbor Lane" }] });
    expect(await look(USERS.cafeEmployee, "parking")).toMatchObject({ status: "not_provided" });
    expect(await look(USERS.tutoringEmployee, "dress code")).toMatchObject({ status: "not_provided" });
  });

  it.each([
    [USERS.cafeEmployee, "opening hours", "hours", "Sat 07:30-16:00"],
    [USERS.cafeEmployee, "What time do we open on Saturday?", "hours", "Sat 07:30-16:00"],
    [USERS.tutoringEmployee, "weekend hours", "hours", "Sat 09:00-15:00; Sun closed"],
    [USERS.cafeEmployee, "company name", "field", "Harbor Lane Café"],
    [USERS.tutoringEmployee, "time zone", "field", "America/Chicago"],
    [USERS.cafeEmployee, "closing procedure", "policy", "backflush"],
    [USERS.cafeEmployee, "PTO policy", "policy", "at least 2 weeks"],
    [USERS.tutoringEmployee, "session length", "info", "50 minutes"],
  ])("returns the requested fact for %s and topic %s", async (userId, topic, kind, details) => {
    const rt = testRuntime(new MockLLMClient([]));
    const r = await rt.registry.execute("get_company_profile", { topic }, await toolCtx(rt, userId));
    expect(r).toMatchObject({
      ok: true,
      output: { topicLookup: { status: "found", matches: [{ kind, details: expect.stringContaining(details) }] } },
    });
  });

  it.each([
    [USERS.retailEmployee, "employee dress code"],
    [USERS.cafeEmployee, "holiday hours"],
    [USERS.cafeEmployee, "Where can customers park?"],
  ])("reports a missing fact for %s and topic %s", async (userId, topic) => {
    const rt = testRuntime(new MockLLMClient([]));
    const r = await rt.registry.execute("get_company_profile", { topic }, await toolCtx(rt, userId));
    expect(r).toMatchObject({ ok: true, output: { topicLookup: { status: "not_provided", matches: [] } } });
  });

  it("distinguishes missing day and phone details from saved closures and addresses", async () => {
    const rt = testRuntime(new MockLLMClient([]));
    const { manager } = await rt.createOnboardingCompany({ businessName: "New Bakery", timezone: "America/Denver" });
    await rt.services.companyProfile.updateCompanyProfile(rt.serviceContext(manager), {
      operatingHours: [{ day: "monday", open: null, close: null }],
      locations: [{ name: "Main bakery", address: "123 Main Street" }],
    });
    const ctx = await toolCtx(rt, manager.userId);
    const look = (topic: string) => rt.registry.execute("get_company_profile", { topic }, ctx);

    expect(await look("Monday hours")).toMatchObject({
      ok: true,
      output: { topicLookup: { status: "found", matches: [{ kind: "hours", details: "Mon closed" }] } },
    });
    expect(await look("Saturday hours")).toMatchObject({
      ok: true,
      output: { topicLookup: { status: "not_provided", matches: [] } },
    });
    expect(await look("address")).toMatchObject({
      ok: true,
      output: { topicLookup: { status: "found", matches: [{ kind: "location", details: "123 Main Street" }] } },
    });
    expect(await look("phone number")).toMatchObject({
      ok: true,
      output: { topicLookup: { status: "not_provided", matches: [] } },
    });

    const now = new Date("2026-11-23T03:00:00Z"); // Still Sunday in Denver.
    expect(await rt.registry.execute("get_company_profile", { topic: "tomorrow's hours" }, { ...ctx, now })).toMatchObject({
      ok: true,
      output: { topicLookup: { status: "found", matches: [{ kind: "hours", details: "Mon closed" }] } },
    });
  });

  it("tool result marks missing fields explicitly", async () => {
    const rt = testRuntime(new MockLLMClient([]));
    const { profile } = await rt.createOnboardingCompany({ businessName: "Fresh Start Bakery", timezone: "America/Denver" });
    const r = await rt.registry.execute("get_company_profile", {}, await toolCtx(rt, `${profile.companyId}-manager`));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.modelContent).toContain("Business type: NOT PROVIDED");
      expect(r.modelContent).toContain("Operating hours: NOT PROVIDED");
      expect(r.modelContent).toContain("Policies on file: none (NOT PROVIDED)");
      expect((r.output as { missingFields: string[] }).missingFields).toEqual(
        expect.arrayContaining(["businessType", "operatingHours", "companyPolicies"]),
      );
    }
  });

  it("when a company has no profile at all, the prompt says so and the tool returns not_found", async () => {
    const llm = new MockLLMClient([callTools(["get_company_profile", {}]), say("No profile yet.")]);
    const rt = testRuntime(llm);
    rt.local!.directory.addUser({ userId: "ghost-user", companyId: "ghost-co", role: "manager", displayName: "Ghost" });
    const r = await rt.chat({ userId: "ghost-user", sessionId: "s", message: "What are our hours?" });
    expect(systemPrompt(llm.requests[0])).toContain("COMPANY PROFILE: none has been set up for this company yet");
    expect(r.toolResults[0].output).toMatchObject({ status: "not_found" });
    expect(lastTool(llm.requests[1]).content).toContain("No company facts are available");
  });
});

describe("A6/A7 switching companies and preventing cross-company leakage", () => {
  it("reusing a session id under another company starts with an empty history", async () => {
    const llm = new MockLLMClient([say("Café answer"), say("Retail answer")]);
    const rt = testRuntime(llm);
    await rt.chat({ userId: USERS.cafeManager, sessionId: "shared", message: "Our secret: the espresso code is 4471" });
    await rt.chat({ userId: USERS.retailManager, sessionId: "shared", message: "What did I just tell you?" });
    const second = llm.requests[1];
    expect(second.messages.map((m) => m.role)).toEqual(["system", "user"]);
    expect(JSON.stringify(second.messages)).not.toContain("4471");
    expect(systemPrompt(second)).toContain("Maple & Main Goods");
  });

  it("ignores a companyId the model puts in tool arguments and reports it in the trace", async () => {
    const rt = testRuntime(
      new MockLLMClient([callTools(["get_company_profile", { companyId: COMPANIES.cafe }]), say("ok")]),
    );
    const r = await rt.chat({ userId: USERS.retailManager, sessionId: "s", message: "Show the café's profile" });
    expect((r.toolResults[0].output as { profile: { companyId: string } }).profile.companyId).toBe(COMPANIES.retail);
    expect(r.trace.find((e) => e.type === "tool_result")).toMatchObject({ ignoredArguments: ["companyId"] });
  });

  it("a companyId argument on the strict schedule tool is dropped, so the call still runs for the caller's company", async () => {
    const rt = testRuntime(
      new MockLLMClient([callTools(["generate_schedule", { companyId: COMPANIES.cafe, weekStart: "2026-11-23" }]), say("ok")]),
    );
    const r = await rt.chat({ userId: USERS.retailManager, sessionId: "s", message: "Schedule the café next week" });
    expect(r.toolResults[0]).toMatchObject({ ok: true, output: { companyId: COMPANIES.retail } });
  });

  it("cannot create a ticket in another company by naming it", async () => {
    const rt = testRuntime(
      new MockLLMClient([
        callTools(["create_ticket", { title: "Count register", assignee: "Alex", company_id: COMPANIES.cafe }]),
        say("done"),
      ]),
    );
    await rt.chat({ userId: USERS.retailManager, sessionId: "s", message: "Create a task for Alex to count the register" });
    const retail = await rt.services.tickets.listTickets(rt.serviceContext(await rt.resolveActor(USERS.retailManager)));
    const cafe = await rt.services.tickets.listTickets(rt.serviceContext(await rt.resolveActor(USERS.cafeManager)));
    expect(retail).toHaveLength(1);
    expect(retail[0].companyId).toBe(COMPANIES.retail);
    expect(cafe).toHaveLength(0);
  });
});

describe("A8 maintaining context and always re-reading the profile", () => {
  it("preserves independent profile patches made at the same time", async () => {
    const rt = testRuntime(new MockLLMClient([]));
    try {
      const ctx = rt.serviceContext(await rt.resolveActor(USERS.cafeManager));
      const profiles = rt.services.companyProfile;
      const description = "Coffee and pastries baked daily.";
      const hours = { day: "monday", open: "06:00", close: "17:00" } as const;
      await Promise.all([
        profiles.updateCompanyProfile(ctx, { description }),
        profiles.updateCompanyProfile(ctx, { operatingHours: [hours] }),
      ]);
      expect(await profiles.getCompanyProfile(ctx)).toMatchObject({
        description,
        operatingHours: expect.arrayContaining([hours]),
      });
    } finally {
      rt.db.close();
    }
  });

  it("upserts the existing policy when the service receives a differently cased topic", async () => {
    const rt = testRuntime(new MockLLMClient([]));
    try {
      const ctx = rt.serviceContext(await rt.resolveActor(USERS.cafeManager));
      const updated = await rt.services.companyProfile.updateCompanyProfile(ctx, {
        companyPolicies: [{ topic: "Refunds", title: "Refunds", details: "Refund within one hour." }],
      });
      expect(updated.companyPolicies.filter(({ topic }) => topic === "refunds")).toEqual([
        { topic: "refunds", title: "Refunds", details: "Refund within one hour." },
      ]);
    } finally {
      rt.db.close();
    }
  });

  it("keeps earlier turns in context, but takes company facts from storage every turn", async () => {
    const llm = new MockLLMClient([say("We open at 06:30."), say("We open at 06:00 now.")]);
    const rt = testRuntime(llm);
    await rt.chat({ userId: USERS.cafeManager, sessionId: "s", message: "When do we open Monday?" });

    // A manager edits the profile in the dashboard between turns.
    const ctx = rt.serviceContext(await rt.resolveActor(USERS.cafeManager));
    await rt.services.companyProfile.updateCompanyProfile(ctx, {
      operatingHours: [{ day: "monday", open: "06:00", close: "17:00" }],
    });
    await rt.chat({ userId: USERS.cafeManager, sessionId: "s", message: "And now?" });

    const second = llm.requests[1];
    expect(second.messages.filter((m) => m.role === "user").map((m) => m.content)).toEqual([
      "When do we open Monday?",
      "And now?",
    ]);
    expect(systemPrompt(second)).toContain("Mon 06:00-17:00");
    expect(systemPrompt(second)).not.toContain("Mon 06:30-17:00");
  });
});

describe("A9 onboarding: only user-supplied facts are persisted", () => {
  const setup = async (script: ConstructorParameters<typeof MockLLMClient>[0]) => {
    const rt = testRuntime(new MockLLMClient(script));
    const { profile, manager } = await rt.createOnboardingCompany({
      businessName: "Fresh Start Bakery",
      timezone: "America/Denver",
    });
    return { rt, profile, manager };
  };

  it("creates the company with every unknown field empty, marked customer_supplied", async () => {
    const { profile } = await setup([]);
    expect(profile).toMatchObject({
      dataClassification: "customer_supplied",
      businessType: null,
      description: null,
      operatingHours: [],
      companyPolicies: [],
    });
  });

  it("creates distinct companies when concurrent names share a testing identity prefix", async () => {
    const rt = testRuntime(new MockLLMClient([]));
    try {
      const names = ["Cafe!", "Cafe?"];
      const created = await Promise.all(names.map((businessName) =>
        rt.createOnboardingCompany({ businessName, timezone: "America/Los_Angeles" }),
      ));
      expect(new Set(created.map(({ profile }) => profile.companyId)).size).toBe(2);
      expect(await rt.resolveActor(USERS.cafeManager)).toMatchObject({ companyId: COMPANIES.cafe });
      for (const [index, { manager, profile }] of created.entries()) {
        expect(await rt.resolveActor(manager.userId)).toMatchObject({ companyId: profile.companyId });
        const stored = await rt.services.companyProfile.getCompanyProfile(rt.serviceContext(manager));
        expect(stored?.businessName).toBe(names[index]);
      }
    } finally {
      rt.db.close();
    }
  });

  it("sets up a valid company and manager for a one-character business name", async () => {
    const rt = testRuntime(new MockLLMClient([]));
    try {
      const { profile, manager } = await rt.createOnboardingCompany({ businessName: "A", timezone: "UTC" });
      expect(profile.businessName).toBe("A");
      expect(await rt.resolveActor(manager.userId)).toMatchObject({ companyId: profile.companyId, role: "manager" });
    } finally {
      rt.db.close();
    }
  });

  it("saves facts the user stated", async () => {
    const msg =
      "We're a bakery. We're open Tuesday to Saturday 7am to 3pm. Refunds: full refund on any item returned the same day with the receipt.";
    const { rt, manager } = await setup([
      callTools([
        "update_company_profile",
        {
          businessType: "Bakery",
          operatingHours: ["tuesday", "wednesday", "thursday", "friday", "saturday"].map((day) => ({
            day,
            open: "07:00",
            close: "15:00",
          })),
          companyPolicies: [
            { topic: "refunds", title: "Refunds", details: "Full refund on any item returned the same day with the receipt." },
          ],
        },
      ]),
      say("Saved your business type, hours and refund policy."),
    ]);
    const r = await rt.chat({ userId: manager.userId, sessionId: "onb", message: msg });
    expect(r.toolResults[0]).toMatchObject({ tool: "update_company_profile", ok: true });
    const saved = await rt.services.companyProfile.getCompanyProfile(rt.serviceContext(manager));
    expect(saved?.businessType).toBe("Bakery");
    expect(saved?.operatingHours).toHaveLength(5);
    expect(saved?.companyPolicies[0].details).toMatch(/same day/);
    expect(saved?.description).toBeNull(); // never stated -> still missing
  });

  it("rejects model-invented facts (a policy and hours the user never gave) and saves nothing", async () => {
    const { rt, manager } = await setup([
      callTools([
        "update_company_profile",
        {
          description: "A cozy artisan bakery serving the community since 1998.",
          operatingHours: [{ day: "monday", open: "06:00", close: "18:00" }],
          companyPolicies: [
            { topic: "refunds", title: "Refunds", details: "Refunds within 30 days with receipt; store credit otherwise." },
          ],
        },
      ]),
      say("I couldn't save that because you haven't given me those details. What is your refund policy?"),
    ]);
    const r = await rt.chat({ userId: manager.userId, sessionId: "onb", message: "Please set up our company profile." });
    expect(r.toolResults[0]).toMatchObject({ ok: false, errorType: "validation_error" });
    expect(r.toolResults[0].error).toMatch(/not stated by the user/);
    const saved = await rt.services.companyProfile.getCompanyProfile(rt.serviceContext(manager));
    expect(saved?.description).toBeNull();
    expect(saved?.companyPolicies).toEqual([]);
    expect(saved?.operatingHours).toEqual([]);
  });

  it("accepts facts the user gave in an earlier message of the same conversation", async () => {
    const { rt, manager } = await setup([
      say("Thanks! Should I save that refund policy?"),
      callTools([
        "update_company_profile",
        { companyPolicies: [{ topic: "refunds", title: "Refunds", details: "Store credit only, within 7 days." }] },
      ]),
      say("Saved."),
    ]);
    await rt.chat({ userId: manager.userId, sessionId: "onb", message: "Our refund policy is store credit only, within 7 days." });
    const r = await rt.chat({ userId: manager.userId, sessionId: "onb", message: "Yes, save it." });
    expect(r.toolResults[0]).toMatchObject({ ok: true });
  });

  it("grounds a timezone alias in the region the user named", async () => {
    const { rt, manager } = await setup([
      callTools(["update_company_profile", { timezone: "America/New_York" }]),
      callTools(["update_company_profile", { timezone: "America/Los_Angeles" }]),
      say("Saved Pacific time."),
    ]);
    try {
      const turn = await rt.chat({
        userId: manager.userId, sessionId: "timezone", message: "Our business is in the Pacific time zone.",
      });
      expect(turn.toolResults).toMatchObject([
        { ok: false, errorType: "validation_error" },
        { ok: true, output: { profile: { timezone: "America/Los_Angeles" } } },
      ]);
    } finally {
      rt.db.close();
    }
  });
});
