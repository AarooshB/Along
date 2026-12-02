import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { z } from "zod";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import type { Runtime } from "../src/bootstrap";
import { config } from "../src/config";
import { defineTool } from "../src/harness/toolRegistry";
import type { ToolExecutionResult } from "../src/harness/types";
import { MockLLMClient, callTools, say } from "../src/llm/mockLlmClient";
import { createManagerApp, type ManagerConnection } from "../src/manager/app";
import { asksForFile } from "../src/manager/routes";
import { COMPANIES, FIXED_NOW, seedOf, testRuntime, USERS } from "./helpers";

const apiToken = "business-playground-test-token";
const channelKey = "separate-channel-test-key";
const toolName = "test_send_business_email";
const args = { to: "parent@example.test" };
const connection: ManagerConnection = {
  phone: "+14155550123", apiKey: "manager-test-token", userId: USERS.tutoringManager,
  companyId: COMPANIES.tutoring, dataMode: "fixture",
};

const closers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((close) => close())); });

async function serve(rt: Runtime, app: Awaited<ReturnType<typeof createManagerApp>>) {
  const server = app.listen(0, "127.0.0.1");
  closers.push(async () => {
    server.close();
    server.closeAllConnections();
    await once(server, "close");
    rt.db.close();
  });
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return (path: string, init?: RequestInit) => fetch(base + path, { ...init, signal: AbortSignal.timeout(4_000) });
}

function registerMailProbe(rt: Runtime) {
  const execute = vi.fn(({ to }: { to: string }) => ({ to, receipt: "demo-accepted" }));
  rt.registry.register(defineTool({
    name: toolName,
    description: "Send an approved email to the specified address.",
    inputSchema: z.strictObject({ to: z.email() }),
    outputSchema: z.strictObject({ to: z.email(), receipt: z.string() }),
    allowedRoles: ["manager"],
    metadata: { business: true, category: "email", access: "external_communication", effect: "external_write", approval: "always" },
    intent: (request) => /\bsend\b[^.!?]*\bemail\b/i.test(request),
    approvalSummary: ({ to }) => `Send an email to ${to}.`,
    execute,
    verify: (_input, output) => ({ status: "verified", evidence: { summary: "The mock email provider accepted the send.", receipt: output.receipt } }),
  }));
  return execute;
}

function playground() {
  return testRuntime(new MockLLMClient([]), {
    config: { business: { ...config.business, enabled: true, apiToken }, imessage: { ...config.imessage, apiKey: channelKey } },
  });
}

describe("business Playground admission", () => {
  it("protects all business-mode API paths before resolving testing identities or parsing a request body", async () => {
    const rt = playground();
    const fetch = await serve(rt, createApp(rt));
    const headers = { "x-user-id": USERS.tutoringManager, "content-type": "application/json" };
    for (const path of ["/api/companies", "/api/identities", "/api/tools", "/api/memory", "/api/conversations"]) {
      const res = await fetch(path, { headers });
      expect(res.status, path).toBe(401);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    for (const path of ["/api/chat", `/api/tools/${toolName}`, "/api/playground/imessage"]) {
      expect((await fetch(path, { method: "POST", headers, body: "malformed" })).status, path).toBe(401);
    }
    expect((await fetch("/api/companies", { headers: { authorization: apiToken } })).status).toBe(401);
    expect((await fetch("/api/companies", { headers: { authorization: `Bearer ${apiToken}` } })).status).toBe(200);
  });

  it("fails closed with no token and requires both configured credentials for the staff relay", async () => {
    const rt = playground();
    const fetch = await serve(rt, createApp(rt));
    const relay = (key?: string, businessToken?: string) => fetch("/api/channels/imessage/inbound", {
      method: "POST", body: "{}", headers: {
        "content-type": "application/json",
        ...(key ? { authorization: `Bearer ${key}` } : {}),
        ...(businessToken ? { "x-along-business-token": businessToken } : {}),
      },
    });
    expect((await relay(channelKey)).status).toBe(401);
    expect((await relay(apiToken, apiToken)).status).toBe(401);
    expect((await relay(channelKey, apiToken)).status).toBe(400);

    const unconfigured = testRuntime(new MockLLMClient([]), {
      config: { business: { ...config.business, enabled: true, apiToken: undefined } },
    });
    const denied = await serve(unconfigured, createApp(unconfigured));
    const result = await denied("/api/health");
    expect(result.status).toBe(503);
    expect(await result.json()).toMatchObject({ code: "business_api_unconfigured" });
  });

  it("binds runner approvals to the initiating manager and preserves exact arguments through approval", async () => {
    const rt = playground();
    const execute = registerMailProbe(rt);
    const fetch = await serve(rt, createApp(rt));
    const post = (path: string, body: unknown, userId: string = USERS.tutoringManager) => fetch(path, {
      method: "POST", headers: { authorization: `Bearer ${apiToken}`, "x-user-id": userId, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const response = await post(`/api/tools/${toolName}`, args);
    expect(response.status).toBe(202);
    const pending = await response.json() as ToolExecutionResult;
    expect(pending).toMatchObject({ status: "awaiting_approval", approval: { summary: `Send an email to ${args.to}.` } });
    expect(execute).not.toHaveBeenCalled();
    const command = `APPROVE ${pending.approval!.token}`;
    expect((await post("/api/tools/approvals", { command }, USERS.cafeManager)).status).toBe(404);
    expect((await post("/api/tools/approvals", { command, to: "different@example.test" })).status).toBe(400);
    const approved = await post("/api/tools/approvals", { command });
    expect(approved.status).toBe(200);
    expect(await approved.json()).toMatchObject({
      state: "completed", reply: "The mock email provider accepted the send.",
      toolResult: { ok: true, status: "succeeded", verification: { status: "verified" } },
    });
    expect(execute).toHaveBeenCalledExactlyOnceWith(args, expect.anything());
    expect((await post("/api/tools/approvals", { command })).status).toBe(404);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("validates and indexes uploads before serving tenant-scoped attachment bytes", async () => {
    const rt = playground();
    const fetch = await serve(rt, createApp(rt));
    const root = "/api/business/artifacts";
    const headersFor = (userId: string = USERS.tutoringManager) => ({
      authorization: `Bearer ${apiToken}`, "x-user-id": userId,
    });
    const text = "Makeup lessons may be rescheduled within seven days.";
    const upload = (name: string, userId: string = USERS.tutoringManager, contentType = "application/octet-stream") => fetch(root, {
      method: "POST", headers: { ...headersFor(userId), "x-artifact-name": encodeURIComponent(name), "content-type": contentType },
      body: text,
    });
    expect((await upload("makeup.txt", USERS.tutoringEmployee)).status).toBe(403);
    expect((await upload("../makeup.txt")).status).toBe(400);
    expect((await upload("makeup.exe")).status).toBe(400);
    expect((await upload("makeup.txt", USERS.tutoringManager, "text/plain")).status).toBe(415);
    const accepted = await upload("Makeup policy.txt");
    expect(accepted.status).toBe(201);
    const artifact = await accepted.json() as { id: string };
    expect(artifact).toMatchObject({ name: "Makeup policy.txt", kind: "upload", mimeType: "text/plain" });
    expect(await (await fetch(root, { headers: headersFor() })).json()).toMatchObject([{ id: artifact.id }]);

    const download = await fetch(`${root}/${artifact.id}`, { headers: headersFor() });
    expect(download.status).toBe(200);
    expect(download.headers.get("content-disposition")).toContain("attachment");
    expect(download.headers.get("x-content-type-options")).toBe("nosniff");
    expect(download.headers.get("cache-control")).toBe("no-store");
    expect(await download.text()).toBe(text);
    expect((await fetch(`${root}/${artifact.id}`, { headers: headersFor(USERS.cafeManager) })).status).toBe(404);
    expect((await fetch(`${root}/${artifact.id}`, { headers: headersFor(USERS.tutoringEmployee) })).status).toBe(403);
    expect((await fetch(`${root}/${artifact.id}`)).status).toBe(401);

    const indexed = await rt.registry.execute("file_search", { query: "makeup lessons" }, {
      actor: await rt.resolveActor(USERS.tutoringManager), sessionId: "direct", source: "direct", now: FIXED_NOW,
    });
    expect(indexed).toMatchObject({ ok: true });
    expect(indexed.modelContent).toContain(text);
  });

  it("honors company policies on uploads, listing and byte retrieval", async () => {
    const rt = testRuntime(new MockLLMClient([]), {
      config: { business: { ...config.business, enabled: true, apiToken, companyPolicies: JSON.stringify({
        [COMPANIES.tutoring]: { deniedTools: ["upload_file", "file_read"] },
      }) } },
    });
    const actor = await rt.resolveActor(USERS.tutoringManager);
    const artifact = rt.business!.workspace.put(actor, { kind: "document", name: "Report.md", mimeType: "text/markdown", bytes: Buffer.from("# Report") });
    const fetch = await serve(rt, createApp(rt));
    const headers = { authorization: `Bearer ${apiToken}`, "x-user-id": actor.userId };
    expect((await fetch("/api/business/artifacts", { headers })).status).toBe(200);
    expect((await fetch(`/api/business/artifacts/${artifact.id}`, { headers })).status).toBe(403);
    expect((await fetch("/api/business/artifacts", { method: "POST", headers, body: "test" })).status).toBe(403);
  });
});

describe("business manager conversation", () => {
  it("routes a natural business request through approval instead of creating a task", async () => {
    const llm = new MockLLMClient([callTools([toolName, args]), say("I've sent the email.")]);
    const rt = testRuntime(llm, {
      config: { business: { ...config.business, enabled: true } },
      companySeeds: [seedOf(COMPANIES.tutoring)], managerOnly: true, memoryAutoConsolidate: false,
    });
    const execute = registerMailProbe(rt);
    const fetch = await serve(rt, await createManagerApp(rt, connection));
    const send = async (text: string, messageId: string, conversationId = "manager-thread") => {
      const response = await fetch("/api/manager/messages", {
        method: "POST", headers: { authorization: `Bearer ${connection.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ conversationId, messageId, sender: connection.phone, text, sentAt: FIXED_NOW.toISOString() }),
      });
      return { status: response.status, body: await response.json() as { reply: string; replayed: boolean } };
    };
    const request = await send(`I need to send an email to ${args.to}`, "business-intent");
    expect(request.status).toBe(200);
    expect(request.body.reply).toContain(args.to);
    expect(request.body.reply).not.toContain("I've sent");
    const command = request.body.reply.match(/\bAPPROVE [A-F0-9]{32}\b/)?.[0];
    expect(command).toBeDefined();
    expect(execute).not.toHaveBeenCalled();
    expect(await rt.services.tickets.listTickets(rt.serviceContext(await rt.resolveActor(connection.userId)))).toEqual([]);
    expect((await send(command!, "cross-thread", "another-thread")).status).toBe(409);
    const approved = await send(command!, "business-decision");
    expect(approved.body.reply).toBe("The mock email provider accepted the send.");
    expect((await send(command!, "business-decision")).body).toMatchObject({ reply: approved.body.reply, replayed: true });
    expect(execute).toHaveBeenCalledTimes(1);

    const reminder = await send("Remind me to send an email", "explicit-task");
    expect(reminder.body.reply).toMatch(/task|list/i);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("returns artifacts through the authenticated manager API with an attachment disposition", async () => {
    const rt = testRuntime(new MockLLMClient([]), {
      config: { business: { ...config.business, enabled: true } },
      companySeeds: [seedOf(COMPANIES.tutoring)], managerOnly: true, memoryAutoConsolidate: false,
    });
    const actor = await rt.resolveActor(connection.userId);
    const artifact = rt.business!.workspace.put(actor, { kind: "document", name: "Weekly summary.md", mimeType: "text/markdown", bytes: Buffer.from("# Summary\n") });
    const fetch = await serve(rt, await createManagerApp(rt, connection));
    const root = "/api/manager/artifacts";
    const headers = { authorization: `Bearer ${connection.apiKey}` };
    expect((await fetch(root)).status).toBe(401);
    expect(await (await fetch(root, { headers })).json()).toMatchObject([{ id: artifact.id }]);
    const ext = await fetch(`${root}/${artifact.id}`, { headers });
    expect(ext.status).toBe(200);
    expect(ext.headers.get("content-disposition")).toContain("Weekly summary.md");
    expect(await ext.text()).toBe("# Summary\n");
    expect((await fetch(`${root}/invalid`, { headers })).status).toBe(404);
  });

  it("returns the files a turn created as attachments, also on replay", async () => {
    const llm = new MockLLMClient([
      callTools(["create_document", {
        title: "Open tasks report", format: "pdf",
        sections: [{ heading: "Open tasks", content: "Follow up on unpaid invoices by Friday." }],
      }]),
      say("I made the PDF report."),
    ]);
    const rt = testRuntime(llm, {
      config: { business: { ...config.business, enabled: true } },
      companySeeds: [seedOf(COMPANIES.tutoring)], managerOnly: true, memoryAutoConsolidate: false,
    });
    const fetch = await serve(rt, await createManagerApp(rt, connection));
    const send = async (text: string, messageId: string) => (await fetch("/api/manager/messages", {
      method: "POST", headers: { authorization: `Bearer ${connection.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ conversationId: "manager-thread", messageId, sender: connection.phone, text, sentAt: FIXED_NOW.toISOString() }),
    })).json() as Promise<{ reply: string; replayed: boolean; attachments: { id: string; name: string; mimeType: string }[] }>;

    const made = await send("Make a PDF report of my open tasks", "make-pdf");
    expect(made.attachments).toEqual([{ id: expect.any(String), name: "open-tasks-report.pdf", mimeType: "application/pdf" }]);
    const replay = await send("Make a PDF report of my open tasks", "make-pdf");
    expect(replay).toMatchObject({ replayed: true, attachments: made.attachments });

    const bytes = await fetch(`/api/manager/artifacts/${made.attachments[0].id}`, { headers: { authorization: `Bearer ${connection.apiKey}` } });
    expect(bytes.status).toBe(200);
    expect(Buffer.from(await bytes.arrayBuffer()).subarray(0, 4).toString()).toBe("%PDF");
  });

  // Live failure (2026-12-01): "can you send it here?" / "yeah send the link" got "I can't send files".
  it("sends the latest file when the manager asks for it, without the model", async () => {
    const rt = testRuntime(new MockLLMClient([]), {
      config: { business: { ...config.business, enabled: true } },
      companySeeds: [seedOf(COMPANIES.tutoring)], managerOnly: true, memoryAutoConsolidate: false,
    });
    const actor = await rt.resolveActor(connection.userId);
    const sheet = rt.business!.workspace.put(actor, { kind: "spreadsheet", name: "Tutor hours.csv", mimeType: "text/csv", bytes: Buffer.from("name,hours\n") });
    const pdf = rt.business!.workspace.put(actor, { kind: "document", name: "Open tasks report.pdf", mimeType: "application/pdf", bytes: Buffer.from("%PDF-1.4\n") });
    const fetch = await serve(rt, await createManagerApp(rt, connection));
    const send = async (text: string, messageId: string) => (await fetch("/api/manager/messages", {
      method: "POST", headers: { authorization: `Bearer ${connection.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ conversationId: "manager-thread", messageId, sender: connection.phone, text, sentAt: FIXED_NOW.toISOString() }),
    })).json() as Promise<{ reply: string; attachments: { id: string }[] }>;

    for (const [text, id] of [["can you send it here?", pdf.id], ["yeah send the link", pdf.id], ["send me the spreadsheet", sheet.id]] as const) {
      const turn = await send(text, `share-${text}`);
      expect(turn.attachments.map((a) => a.id), text).toEqual([id]);
      expect(turn.reply).toMatch(/^Here's /);
    }
  });

  it("recognizes file requests narrowly", () => {
    for (const text of ["can you send it here?", "yeah send the link", "send me the PDF", "share the report", "text it to my phone"]) {
      expect(asksForFile(text), text).toBe(true);
    }
    for (const text of ["send that email", "Make a PDF report and send it to me", "send the report to Maya", "send it", "what tasks do I have?"]) {
      expect(asksForFile(text), text).toBe(false);
    }
  });
});
