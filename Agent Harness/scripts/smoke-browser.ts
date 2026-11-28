import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createPlaywrightBrowserProvider } from "../server/src/business/browser";
import { createPlaywrightRenderer } from "../server/src/business/browserRenderer";
import { registerBrowserTools } from "../server/src/business/browserTools";
import { ToolRegistry } from "../server/src/harness/toolRegistry";
import type { ToolContext } from "../server/src/harness/types";

const executablePath = process.env.BUSINESS_BROWSER_EXECUTABLE;
const renderer = createPlaywrightRenderer(executablePath);
assert(renderer.available(), "Set BUSINESS_BROWSER_EXECUTABLE to a working Chrome or Chromium binary.");

let egress = 0;
const observer = createServer((_req, res) => { egress++; res.end(); });
observer.listen(0, "127.0.0.1");
await once(observer, "listening");
try {
  const { port } = observer.address() as AddressInfo;
  const document = {
    url: "https://business.example/form",
    html: `<title>Workshop sign-up</title><script>document.title = "Script ran"</script>
      <main><img src="http://127.0.0.1:${port}/asset"><p>Workshop enrollment</p>
      <form action="http://127.0.0.1:${port}/submit">
        <label>Name <input name="name" required></label>
        <label>Password <input name="secret" type="password"></label>
      </form></main>`,
  };
  const started = performance.now();
  const page = await renderer.capture(document);
  assert.equal(page.title, "Workshop sign-up");
  assert.deepEqual(page.fields, [{ label: "Name", required: true, type: "text", index: 0 }]);
  await renderer.fill(document, [{ index: 0, value: "Fixture name" }]);
  assert.equal(egress, 0);
  console.log(JSON.stringify({ check: "Local Chromium form", egressRequests: egress, verifiedFields: 1,
    durationMs: Math.round(performance.now() - started) }));
} finally {
  observer.close();
  await once(observer, "close");
}

const url = process.env.BUSINESS_BROWSER_SMOKE_URL ?? "https://example.com/";
const companyId = "browser-smoke";
const ctx: ToolContext = {
  actor: { companyId, userId: "manager", role: "manager", displayName: "Smoke test manager" },
  sessionId: "smoke", now: new Date(), source: "direct",
};
const registry = new ToolRegistry();
const provider = createPlaywrightBrowserProvider({ executablePath, hostsByCompany: { [companyId]: [new URL(url).hostname] } });
try {
  registerBrowserTools(registry, provider);
  const opened = await registry.execute("browser_open", { url }, ctx);
  if (!opened.ok) throw new Error(`Live HTTPS browser check ${opened.errorType}: ${opened.message}`);
  assert.equal(opened.verification?.status, "verified");
  const title = (opened.output as { title: string }).title;
  assert(title.trim().length > 0);
  console.log(JSON.stringify({ check: "Pinned HTTPS browser", title, verified: true, durationMs: opened.durationMs,
    status: opened.httpTrace?.[0]?.status }));
} finally { provider.close(); }
