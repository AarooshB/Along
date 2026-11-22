import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { JsonCompanyProfileService } from "../src/local/jsonCompanyProfileService";
import { MockLLMClient } from "../src/llm/mockLlmClient";
import { createSystemPrompt } from "../src/systemPrompt";
import { FIXED_NOW, testRuntime } from "./helpers";

const dir = mkdtempSync(join(tmpdir(), "profile-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("company profile", () => {
  it("reads the fictional company profile from JSON", async () => {
    const svc = new JsonCompanyProfileService(resolve("server/data/company-profile.json"));
    const p = await svc.getCompanyProfile();
    expect(p.name).toBe("Harbor Lane Café");
    expect(p.businessType).toMatch(/café/i);
    expect(p.timezone).toBe("America/Los_Angeles");
    expect(p.openingHours).toHaveLength(7);
    expect(p.openingHours.find((h) => h.day === "saturday")).toEqual({ day: "saturday", open: "08:00", close: "16:00" });
    expect(p.policies.map((x) => x.title)).toContain("Refunds");
  });

  it("is retrievable through the get_company_profile tool", async () => {
    const rt = testRuntime(new MockLLMClient([]));
    const r = await rt.registry.execute("get_company_profile", {}, { sessionId: "t", now: FIXED_NOW });
    expect(r.ok).toBe(true);
    expect(r.ok && r.resultKind).toBe("company_profile");
    expect(r.ok && (r.output as { name: string }).name).toBe("Harbor Lane Café");
  });

  it("surfaces missing or invalid profile files as execution errors", async () => {
    const bad = join(dir, "bad.json");
    writeFileSync(bad, JSON.stringify({ name: "No hours" }));
    const rt = testRuntime(new MockLLMClient([]), {
      services: { companyProfile: new JsonCompanyProfileService(bad) },
    });
    const r = await rt.registry.execute("get_company_profile", {}, { sessionId: "t", now: FIXED_NOW });
    expect(r).toMatchObject({ ok: false, errorType: "execution_error" });
    if (!r.ok) expect(r.message).toMatch(/invalid/i);

    const missing = new JsonCompanyProfileService(join(dir, "nope.json"));
    await expect(missing.getCompanyProfile()).rejects.toThrow(/Could not read company profile/);
  });

  it("feeds the company name, today's date and next week's start into the system prompt", async () => {
    const prompt = await createSystemPrompt({
      companyProfile: new JsonCompanyProfileService(resolve("server/data/company-profile.json")),
      defaultTimezone: "UTC",
    })({ now: FIXED_NOW });
    expect(prompt).toContain("Harbor Lane Café");
    expect(prompt).toContain("Today is Wednesday 2026-11-18");
    expect(prompt).toContain("Friday = 2026-11-20");
    expect(prompt).toContain('"weekStart": "2026-11-23"');
  });
});
