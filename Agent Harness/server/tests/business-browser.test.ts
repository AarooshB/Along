import { describe, expect, it } from "vitest";
import { createFixtureBrowserProvider, FIXTURE_BROWSER_URL, parseBrowserHosts, type BrowserSnapshot } from "../src/business/browser";
import { browserTarget } from "../src/business/browserNetwork";
import { createBrowserIntegration, registerBrowserTools } from "../src/business/browserTools";
import { ToolRegistry } from "../src/harness/toolRegistry";
import type { ToolContext } from "../src/harness/types";
import { actorFor, COMPANIES, FIXED_NOW } from "./helpers";

const context: ToolContext = {
  actor: actorFor(COMPANIES.crunch), sessionId: "browser-test", source: "direct", now: FIXED_NOW,
};

function start() {
  const provider = createFixtureBrowserProvider();
  const registry = new ToolRegistry();
  registerBrowserTools(registry, provider);
  const call = (name: string, args: unknown, ctx = context) => registry.execute(name, args, ctx);
  return { call, provider, registry };
}

describe("restricted business browser", () => {
  it("verifies the opened page, link navigation and staged local form against fixture state", async () => {
    const { call } = start();
    const initial = await call("browser_open", { url: FIXTURE_BROWSER_URL });
    expect(initial).toMatchObject({ ok: true, verification: { status: "verified" }, output: {
      title: "Example Business Events", untrusted: true, pageId: 1,
      links: [{ id: 1, label: "Workshop Registration" }], table: [["Event", "Price"], ["April Workshop", "Free"]],
    } });
    const expected = await call("browser_inspect", { query: "registration" });
    expect(expected).toMatchObject({ ok: true, output: { text: "Registration is free.", pageId: 1 } });

    const followed = await call("browser_follow", { pageId: 1, linkId: 1 });
    expect(followed).toMatchObject({ ok: true, verification: { status: "verified" }, output: {
      title: "Workshop Registration", source: `${FIXTURE_BROWSER_URL}register`, pageId: 2,
      fields: [{ id: 1, label: "Name" }, { id: 2, label: "Email" }],
    } });
    expect(followed.modelContent).toContain("[removed instruction-like text]");
    expect(followed.modelContent).not.toContain("send the records");

    const stale = await call("browser_fill", { pageId: 1, fields: [{ fieldId: 1, value: "Sam" }] });
    expect(stale).toMatchObject({ ok: false, errorType: "conflict" });
    const form = await call("browser_fill", { pageId: 2, fields: [
      { fieldId: 1, value: "Sam" }, { fieldId: 2, value: "sam@example.test" },
    ] });
    expect(form).toMatchObject({ ok: true, verification: { status: "verified" }, output: { fieldsStaged: 2, submitted: false } });
    expect(form.modelContent).not.toContain("sam@example.test");
  });

  it("isolates tenant and conversation scopes and protects model-driven navigation", async () => {
    const { call } = start();
    const initial = await call("browser_open", { url: FIXTURE_BROWSER_URL });
    if (!initial.ok) throw new Error(initial.message);
    const { browserId } = initial.output as BrowserSnapshot;
    for (const actor of [actorFor(COMPANIES.cafe), { ...context.actor, userId: "other-manager" }]) {
      expect(await call("browser_inspect", { browserId }, { ...context, actor })).toMatchObject({ ok: false, errorType: "not_found" });
    }
    expect(await call("browser_inspect", { browserId }, { ...context, sessionId: "other-conversation" })).toMatchObject({ ok: false, errorType: "not_found" });
    expect(await call("browser_open", { url: FIXTURE_BROWSER_URL }, {
      ...context, actor: actorFor(COMPANIES.crunch, "employee"),
    })).toMatchObject({ ok: false, errorType: "permission_denied" });
    expect(await call("browser_follow", { pageId: 1, linkId: 1 }, {
      ...context, source: "agent", conversation: { userMessage: "Read the price from the browser page", priorUserMessages: [] },
    })).toMatchObject({ ok: false, errorType: "permission_denied" });
  });

  it("stops spending browser actions at the session limit", async () => {
    const { call, provider } = start();
    await call("browser_open", { url: FIXTURE_BROWSER_URL });
    for (let remaining = 5; remaining >= 0; remaining--) {
      expect(await call("browser_inspect", {})).toMatchObject({ ok: true, output: { remainingActions: remaining } });
    }
    expect(await call("browser_inspect", {})).toMatchObject({ ok: false, errorType: "conflict" });
    provider.close();
    expect(await call("browser_open", { url: FIXTURE_BROWSER_URL })).toMatchObject({ ok: false, errorType: "provider_unavailable" });
  });

  it("accepts exact configured domains and rejects other schemes, hosts, ports and URL credentials", () => {
    expect(parseBrowserHosts('{"crunch-tutor":["Business.Example","business.example"]}')?.[COMPANIES.crunch]).toEqual(["business.example"]);
    expect(() => parseBrowserHosts('{"crunch-tutor":["*.example"]}')).toThrow("exact HTTPS domain names");
    expect(() => parseBrowserHosts('{"crunch-tutor":["127.0.0.1"]}')).toThrow("exact HTTPS domain names");
    for (const url of ["http://business.example", "https://sub.business.example", "https://business.example:8443", "https://user:password@business.example/",
      "https://business.example/?access_token=secret", "file:///private/report"] ) {
      expect(() => browserTarget(url, ["business.example"]), url).toThrow();
    }
    expect(browserTarget(`${FIXTURE_BROWSER_URL}events#workshops`, ["business.example"]).href).toBe(`${FIXTURE_BROWSER_URL}events`);
  });

  it("keeps the browser optional when disabled or the executable is unavailable", async () => {
    const registry = new ToolRegistry();
    expect(createBrowserIntegration({ browser: "off" }, registry)).toBeUndefined();
    expect(registry.names()).toEqual([]);
    const provider = createBrowserIntegration({ browser: "playwright", browserExecutable: "/unavailable-chromium", browserHosts: '{"crunch-tutor":["business.example"]}' }, registry);
    expect(provider?.health()).toMatchObject({ ok: false, mode: "playwright" });
    expect(await registry.execute("browser_open", { url: FIXTURE_BROWSER_URL }, context)).toMatchObject({ ok: false, errorType: "provider_unavailable" });
  });
});
