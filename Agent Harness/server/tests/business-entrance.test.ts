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
  it("suggests a private review on invoice upload without creating a reminder or payment", async () => {
    const rt = playground();
    const request = await serve(rt, createApp(rt));
    const response = await request("/api/business/artifacts", {
      method: "POST", headers: { authorization: "Bearer " + apiToken, "x-user-id": USERS.crunchManager,
        "x-artifact-name": "invoice.txt", "content-type": "application/octet-stream", "x-playground-session": "web-cafefeed" },
      body: "Invoice #42\nTotal: $412.50\nDue date: 2027-03-15",
    });
    expect(response.status).toBe(201);
    const { suggestion } = await response.json() as { suggestion: string };
    expect(suggestion).toContain("remind me on 2027-03-15 at 9am to review the $412.50 invoice");
    await request("/api/business/artifacts", {
      method: "POST", headers: { authorization: "Bearer " + apiToken, "x-user-id": USERS.crunchManager,
        "x-artifact-name": "another.txt", "content-type": "application/octet-stream", "x-playground-session": "web-11223344" },
      body: "Unrelated notes",
    });
    const chat = { userId: USERS.crunchManager, sessionId: "web-cafefeed", message: "When is this invoice due?" };
    const turn = await rt.chat(chat);
    expect(turn.reply).toContain(suggestion);
    await rt.resetChat(chat.userId, chat.sessionId);
    expect((await rt.chat(chat)).reply).toMatch(/Which file/);
    expect(rt.db.prepare("SELECT * FROM outbox").all()).toHaveLength(0);
    expect(rt.db.prepare("SELECT * FROM tool_approvals").all()).toHaveLength(0);
  });

  it("rechecks the linked manager before accepting Telegram file bytes", async () => {
    const rt = testRuntime(new MockLLMClient([]), { config: {
      staffChannel: "telegram", business: { ...config.business, enabled: true, apiToken },
      imessage: { ...config.imessage, apiKey: channelKey, contactsOnly: true, contacts: "tg:411=crunch-manager" },
    } });
    const request = await serve(rt, createApp(rt));
    const headers = { authorization: "Bearer " + channelKey, "x-along-business-token": apiToken,
      "x-telegram-user-id": "411", "x-telegram-conversation-id": "telegram%3A123%3A411%3Atopic%3A7",
      "x-telegram-message-id": "411%3A5", "x-artifact-name": "note.txt", "content-type": "application/octet-stream" };
    const url = "/api/channels/imessage/artifacts";
    const check = async (overrides = {}) => (await request(url, { method: "HEAD", headers: { ...headers, ...overrides } })).status;
    expect(await check()).toBe(204);
    expect(await check({ authorization: "" })).toBe(401);
    expect(await check({ "x-along-business-token": "" })).toBe(401);
    expect(await check({ "x-telegram-conversation-id": "telegram:123:-400" })).toBe(403);
    expect(await check({ "x-telegram-message-id": "412:5" })).toBe(403);
    rt.db.prepare("UPDATE users SET role='employee' WHERE user_id=?").run(USERS.crunchManager);
    expect((await request(url, { method: "POST", headers, body: "Order paper" })).status).toBe(403);
    expect(rt.db.prepare("SELECT * FROM business_artifacts").all()).toHaveLength(0);
  });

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
    expect(request.body.reply).toMatch(/Reply APPROVE to send it or CANCEL to drop it/);
    const code = request.body.reply.match(/\b[A-F0-9]{32}\b/)?.[0];
    expect(code).toBeDefined();
    const command = `APPROVE ${code}`;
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

  // Live failure (2026-12-13): the manager wrapped the whole text in quotes. Quoted spans never count as a
  // request, so sheet_create was not offered, and the refusal written for the model became the reply.
  const sheetArgs = {
    name: "Payments", format: "csv", columns: ["Student", "Amount", "Paid"],
    rows: [["Sam", 120, "no"], ["Priya", 90, "yes"]],
  };
  async function managerTurn(llm: MockLLMClient, text: string) {
    const rt = testRuntime(llm, {
      config: { business: { ...config.business, enabled: true } },
      companySeeds: [seedOf(COMPANIES.tutoring)], managerOnly: true, memoryAutoConsolidate: false,
    });
    const fetch = await serve(rt, await createManagerApp(rt, connection));
    const response = await fetch("/api/manager/messages", {
      method: "POST", headers: { authorization: `Bearer ${connection.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ conversationId: "manager-thread", messageId: "quoted", sender: connection.phone, text, sentAt: FIXED_NOW.toISOString() }),
    });
    return (await response.json()) as { reply: string; attachments: { name: string }[] };
  }

  it("treats a text wrapped entirely in quotes as the manager's own request (live 2026-12-13)", async () => {
    const llm = new MockLLMClient([callTools(["sheet_create", sheetArgs]), say("I've created the Payments sheet. Sam still owes 120.")]);
    const turn = await managerTurn(llm, `"Make a payments sheet with Sam 120 unpaid and Priya 90 paid, then tell me what's outstanding"`);
    expect(llm.requests[0].tools?.map((t) => t.name)).toContain("sheet_create");
    expect(turn.attachments.map((a) => a.name)).toEqual(["Payments.csv"]);
  });

  it("never shows the manager a refusal written for the model (live 2026-12-13)", async () => {
    const llm = new MockLLMClient([callTools(["sheet_create", sheetArgs]), say("Done! I've created the Payments sheet.")]);
    const turn = await managerTurn(llm, "how much do Sam and Priya owe?");
    expect(turn.reply).not.toMatch(/not available for this request|Answer with the other tools/i);
    expect(turn.attachments).toEqual([]);
  });

  async function managerChat(llm: MockLLMClient) {
    const rt = testRuntime(llm, {
      config: { business: { ...config.business, enabled: true, email: "mock" } },
      companySeeds: [seedOf(COMPANIES.tutoring)], managerOnly: true, memoryAutoConsolidate: false,
    });
    const fetch = await serve(rt, await createManagerApp(rt, connection));
    let n = 0;
    return async (text: string) => (await (await fetch("/api/manager/messages", {
      method: "POST", headers: { authorization: `Bearer ${connection.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ conversationId: "manager-thread", messageId: `chat-${++n}`, sender: connection.phone, text, sentAt: FIXED_NOW.toISOString() }),
    })).json()) as { reply: string; attachments: { name: string }[] };
  }
  const offeredTo = (llm: MockLLMClient, i: number) => llm.requests[i].tools?.map((t) => t.name) ?? [];

  it("doesn't add the same row twice in one turn when the model names the sheet two ways", async () => {
    const llm = new MockLLMClient([
      callTools(["sheet_create", { name: "Attendance Tracker", format: "csv", columns: ["Student", "Date", "Present"], rows: [] }]), say("Made it."),
      callTools(["sheet_append", { workbook: "Attendance Tracker", rows: [["Leo", "12/14", "yes"]] }]),
      callTools(["sheet_append", { workbook: "Attendance Tracker.csv", rows: [["Leo", "12/14", "yes"]] }]),
      callTools(["sheet_query", { workbook: "Attendance Tracker", metrics: [{ column: "Student", op: "count" }] }]),
      (req) => say(`Rows: ${/"value":(\d+)/.exec(req.messages.at(-1)!.content)?.[1]}`),
    ]);
    const send = await managerChat(llm);
    await send("start an attendance tracker with Student, Date, Present");
    const added = await send("put in Leo, 12/14, yes");
    expect(added.reply.match(/Saved/g)).toHaveLength(1);
    expect(llm.callCount).toBe(4); // The replay ends the loop without another completion.
    expect((await send("how many rows are in the tracker sheet?")).reply).toBe("Rows: 1");
  });

  it("filters out paid rows for “how much is still unpaid?” when the model forgets (live 2026-12-13: $210, $0)", async () => {
    const llm = new MockLLMClient([
      callTools(["sheet_create", { name: "Student Payments", format: "csv", columns: ["Student", "Amount", "Paid"], rows: [["Sam", 120, false], ["Priya", 90, true], ["Leo", 40, "no"]] }]), say("Made it."),
      callTools(["sheet_query", { workbook: "Student Payments", metrics: [{ column: "Amount", op: "sum" }] }]),
      (req) => say(`Unpaid: ${/"value":(\d+)/.exec(req.messages.at(-1)!.content)?.[1]}`),
      callTools(["sheet_query", { workbook: "Student Payments", metrics: [{ column: "Amount", op: "sum" }] }]),
      (req) => say(`Total: ${/"value":(\d+)/.exec(req.messages.at(-1)!.content)?.[1]}`),
    ]);
    const send = await managerChat(llm);
    await send("make a spreadsheet of student payments: Sam 120 unpaid, Priya 90 paid, Leo 40 unpaid");
    expect((await send("how much is still unpaid on the payments sheet?")).reply).toBe("Unpaid: 160");
    expect((await send("what's the total of all payments on the sheet")).reply).toBe("Total: 250");
  });

  it("offers sheet_append for “add Sam, 120, no …” right after making the sheet (live 2026-12-13)", async () => {
    const llm = new MockLLMClient([
      callTools(["sheet_create", { name: "Student Payments", format: "csv", columns: ["Student", "Amount", "Paid"], rows: [] }]), say("Made it."),
      callTools(["sheet_append", { workbook: "Student Payments", rows: [["Sam", 120, "no"], ["Priya", 90, "yes"]] }]), say("Added both."),
    ]);
    const send = await managerChat(llm);
    expect((await send("make a spreadsheet of student payments with columns Student, Amount, Paid")).reply).toBe("Saved Student Payments.csv.");
    const added = await send("add Sam, 120, no and Priya, 90, yes");
    expect(offeredTo(llm, 2)).toContain("sheet_append");
    expect(added.reply).not.toMatch(/empty response|lost track/i);
  });

  it("keeps the model's answer after the receipt when the text also asks a question (live 2026-12-13)", async () => {
    const llm = new MockLLMClient([callTools(["sheet_create", sheetArgs]), say("I've created the Payments sheet. Sam still owes $120.")]);
    const send = await managerChat(llm);
    const turn = await send("Make a payments sheet with Sam 120 unpaid and Priya 90 paid, then tell me what's outstanding");
    expect(turn.reply).toBe("Saved Payments.csv.\nSam still owes $120.");
  });

  it("asks for a missing recipient instead of showing a validation error, then drafts from the follow-up (live #13)", async () => {
    const llm = new MockLLMClient([
      callTools(["email_draft", { subject: "Sessions canceled", body: "Hi, sessions are canceled this week." }]),
      say("Who should I send it to? What's the parent's email address?"),
      callTools(["email_draft", { to: ["parent@example.com"], subject: "Sessions canceled", body: "Hi, sessions are canceled this week." }]),
      say("Drafted."),
    ]);
    const send = await managerChat(llm);
    expect((await send("draft an email to a parent saying sessions are canceled")).reply).toBe("Who should I send it to? What's the parent's email address?");
    const drafted = await send("send it to parent@example.com");
    expect(offeredTo(llm, 2)).toContain("email_draft");
    expect(drafted.reply).toMatch(/^Drafted this email to parent@example.com \(not sent yet\):/);
    const approval = await send("send it");
    expect(approval.reply).toMatch(/^Ready to send to parent@example.com:/);
    expect(approval.reply).toMatch(/Reply APPROVE to send it or CANCEL to drop it/);
    // A bare "approve" acts on the one pending send; a second one finds nothing left.
    expect((await send("approve")).reply).toBe("Sent ✅ (this is the practice mailbox, so nothing actually went out).");
    expect((await send("approve")).reply).toBe("There’s nothing waiting for approval right now.");
    expect(llm.callCount).toBe(4);
  });

  it("sends the file again for “try again” right after sending it (live 2026-12-13)", async () => {
    const llm = new MockLLMClient([
      callTools(["create_document", { title: "Onboarding guide", format: "pdf", sections: [{ heading: "Welcome", content: "Welcome to the team." }] }]),
      say("Done."),
    ]);
    const send = await managerChat(llm);
    const made = await send("make a one page pdf onboarding guide for new tutors");
    expect(made.attachments.map((a) => a.name)).toEqual(["onboarding-guide.pdf"]);
    const again = await send("try again");
    expect(again.attachments.map((a) => a.name)).toEqual(["onboarding-guide.pdf"]);
    expect(llm.callCount).toBe(2);
  });

  it("never drafts to an address the manager didn't give (held-out live: garcia@example.com was invented)", async () => {
    const llm = new MockLLMClient([
      callTools(["email_draft", { to: ["garcia@example.com"], subject: "No tutoring Monday", body: "Tutoring is off next Monday." }]),
      say("What's the Garcias' email address?"),
    ]);
    const send = await managerChat(llm);
    const turn = await send("write an email to the Garcias letting them know tutoring is off next Monday");
    expect(turn.reply).toBe("What's the Garcias' email address?");
    const toolMessage = llm.requests[1].messages.find((m) => m.role === "tool");
    expect(toolMessage?.content).toMatch(/was not given by the user/);
  });

  it("bare APPROVE / CANCEL act only when exactly one action is waiting", async () => {
    const llm = new MockLLMClient([
      callTools(["email_draft", { to: ["a@example.com"], subject: "One", body: "First." }]),
      callTools(["email_draft", { to: ["b@example.com"], subject: "Two", body: "Second." }]),
    ]);
    const send = await managerChat(llm);
    expect((await send("draft an email to a@example.com saying first")).reply).toContain("a@example.com");
    await send("send it");
    expect((await send("draft an email to b@example.com saying second")).reply).toContain("b@example.com");
    await send("send it");
    expect(llm.callCount).toBe(2);
    expect((await send("approve")).reply).toBe("You have 2 actions waiting. Reply with the code from the one you mean, like APPROVE <code>.");
    const { parseToolApprovalCommand } = await import("../src/harness/approvalCommands");
    expect(parseToolApprovalCommand("cancel")).toEqual({ action: "cancel" });
    expect(parseToolApprovalCommand("don't send it")).toEqual({ action: "cancel" });
    expect(parseToolApprovalCommand("cancel the order")).toBeUndefined();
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
