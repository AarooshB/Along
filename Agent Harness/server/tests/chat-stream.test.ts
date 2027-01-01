import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createApp } from "../src/app";
import { config } from "../src/config";
import { defineTool } from "../src/harness/toolRegistry";
import type { RunningAgentTurn } from "../src/harness/turnProgress";
import { LLMError, type AgentTurnResult, type LLMClient } from "../src/harness/types";
import { callTools, MockLLMClient, say } from "../src/llm/mockLlmClient";
import { COMPANIES, svcCtx, testRuntime, USERS, type TestRuntime } from "./helpers";

type Frame =
  | { type: "progress"; stage: string; label: string }
  | { type: "result"; result: AgentTurnResult }
  | { type: "error"; error: string };

const chat = { userId: USERS.cafeManager, sessionId: "web-chat-test", messageId: "message-1", message: "Hello Along" };
const token = "playground-stream-test-token";
const resources: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(resources.splice(0).map((close) => close())); });

async function serve(rt: TestRuntime) {
  const server = createApp(rt).listen(0, "127.0.0.1");
  resources.push(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
    rt.db.close();
  });
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return (body: unknown = chat, opts: { path?: string; signal?: AbortSignal; token?: string } = {}) => fetch(base + (opts.path ?? "/api/chat/stream"), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.any([AbortSignal.timeout(5000), ...(opts.signal ? [opts.signal] : [])]),
  });
}

function latch() {
  let open: () => void = () => {};
  const waiting = new Promise<void>((resolve) => { open = resolve; });
  return { open, waiting };
}

async function* readFrames(response: Response): AsyncGenerator<Frame> {
  expect(response.status).toBe(200);
  expect(response.headers.get("Content-Type")).toMatch(/^application\/x-ndjson/);
  assert(response.body);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) yield JSON.parse(line) as Frame;
    }
    expect(pending + decoder.decode()).toBe("");
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function frames(response: Response) {
  const received = [];
  for await (const frame of readFrames(response)) received.push(frame);
  return received;
}

function final(received: Frame[]): AgentTurnResult {
  const terminal = received.at(-1);
  expect(received.slice(0, -1).every((frame) => frame.type === "progress")).toBe(true);
  assert(terminal?.type === "result", JSON.stringify(terminal));
  return terminal.result;
}

describe("playground NDJSON chat", () => {
  it("flushes acceptance and real model stages before returning exactly one guarded result", async () => {
    const release = latch();
    const llm: LLMClient = {
      name: "blocking-local-model",
      chat: vi.fn(async () => {
        if (vi.mocked(llm.chat).mock.calls.length === 1) throw new LLMError("PRIVATE_PROVIDER_DETAIL", true);
        await release.waiting;
        return say("Happy to help.");
      }),
    };
    const request = await serve(testRuntime(llm, { memoryAutoConsolidate: false }));
    const response = await request({ ...chat, message: "PRIVATE_REQUEST_BODY" });
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    const stream = readFrames(response);
    const progress = [];
    try {
      for (const stage of ["accepted", "thinking", "retrying"]) {
        const event = (await stream.next()).value;
        expect(event).toMatchObject({ type: "progress", stage, label: expect.any(String) });
        progress.push(event);
      }
      expect(JSON.stringify(progress)).not.toMatch(/PRIVATE|trace|arguments|callId/);
    } finally {
      release.open();
    }
    const received: Frame[] = [];
    for await (const frame of stream) received.push(frame);
    expect(received[0]).toMatchObject({ type: "progress", stage: "checking" });
    expect(final(received)).toMatchObject({ reply: "Happy to help.", failed: false, sessionId: chat.sessionId });
    expect(llm.chat).toHaveBeenCalledTimes(2);
  });

  it("detaches a disconnected observer and gives JSON and stream retries the same completed write", async () => {
    const llm = new MockLLMClient([callTools(["create_ticket", { title: "Order paper", assignee: "Maya Chen" }]), say("The task is saved.")]);
    const rt = testRuntime(llm, { memoryAutoConsolidate: false });
    const release = latch();
    const originalCreate = rt.services.tickets.createTicket.bind(rt.services.tickets);
    const create = vi.spyOn(rt.services.tickets, "createTicket").mockImplementation(async (...args) => {
      await release.waiting;
      args[0].signal?.throwIfAborted();
      return originalCreate(...args);
    });
    let observers = 0;
    const begin = rt.streamChat.bind(rt);
    vi.spyOn(rt, "streamChat").mockImplementation((actor, body): RunningAgentTurn => {
      const run = begin(actor, body);
      return {
        ...run,
        subscribe(observer) {
          observers++;
          const unsubscribe = run.subscribe(observer);
          return () => { observers--; unsubscribe(); };
        },
      };
    });
    const request = await serve(rt);
    const body = { ...chat, message: "Create a task for Maya Chen to order paper" };
    const disconnect = new AbortController();
    const first = readFrames(await request(body, { signal: disconnect.signal }));
    try {
      expect((await first.next()).value).toMatchObject({ type: "progress", stage: "accepted" });
      await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
      expect(observers).toBe(1);
      disconnect.abort();
      await first.return(undefined);
      await vi.waitFor(() => expect(observers).toBe(0));
      const replay = await request(body);
      const json = request(body, { path: "/api/chat" });
      expect((await request({ ...body, message: "Create a task to buy toner" })).status).toBe(409);
      release.open();
      const resumed = final(await frames(replay));
      expect(resumed).toMatchObject({ failed: false, replayed: true, toolResults: [{ tool: "create_ticket", ok: true }] });
      expect(await (await json).json()).toMatchObject({ turnId: resumed.turnId, replayed: true });
      expect(final(await frames(await request(body)))).toMatchObject({ turnId: resumed.turnId, replayed: true });
      expect((await request({ ...body, message: "Different text after completion" })).status).toBe(409);
      expect(create).toHaveBeenCalledTimes(1);
      expect(llm.callCount).toBe(2);
      expect(await rt.services.tickets.listTickets(await svcCtx(rt, chat.userId))).toHaveLength(1);
      expect(observers).toBe(0);
    } finally {
      release.open();
    }
  });

  it("isolates the same message ID by company, actor and session, including progress", async () => {
    const release = latch();
    const llm: LLMClient = {
      name: "tenant-fixture",
      async chat(req) {
        const message = req.messages.filter((item) => item.role === "user").at(-1)?.content;
        if (message === "Private first request") {
          if (req.messages.some((item) => item.role === "tool")) return say("First response.");
          await release.waiting;
          return callTools(["get_company_profile", {}]);
        }
        return say(`Reply to ${message}.`);
      },
    };
    const request = await serve(testRuntime(llm, { memoryAutoConsolidate: false }));
    const first = await request({ ...chat, message: "Private first request" });
    try {
      const separate = [
        { ...chat, userId: USERS.cafeEmployee, message: "second actor" },
        { ...chat, userId: USERS.retailManager, message: "third company" },
        { ...chat, sessionId: "another-web-session", message: "fourth session" },
      ];
      const received = await Promise.all(separate.map((body) => request(body).then(frames)));
      for (const [index, stream] of received.entries()) {
        const body = separate[index];
        expect(stream).not.toContainEqual(expect.objectContaining({ stage: "reading" }));
        expect(final(stream)).toMatchObject({ actor: { userId: body.userId }, sessionId: body.sessionId, reply: `Reply to ${body.message}.` });
        expect(JSON.stringify(stream)).not.toContain("Private first request");
      }
    } finally {
      release.open();
    }
    const stream = await frames(first);
    expect(stream).toContainEqual(expect.objectContaining({ type: "progress", stage: "reading" }));
    expect(final(stream)).toMatchObject({ actor: { userId: chat.userId, companyId: COMPANIES.cafe }, reply: "First response." });
  });

  it("returns a single failed receipt and replays it without restarting the model", async () => {
    const llm: LLMClient = { name: "offline-fixture", chat: vi.fn(async () => { throw new Error("Fixture model unavailable"); }) };
    const request = await serve(testRuntime(llm, { redactTraces: true, memoryAutoConsolidate: false }));
    const first = final(await frames(await request()));
    const second = final(await frames(await request()));
    expect(first).toMatchObject({ failed: true, status: "failed" });
    expect(second).toMatchObject({ failed: true, replayed: true, turnId: first.turnId });
    expect(JSON.stringify(first)).not.toContain("Fixture model unavailable");
    expect(llm.chat).toHaveBeenCalledOnce();
  });

  it("limits new streamed turns while still accepting a retry of a pending turn", async () => {
    const release = latch();
    const llm: LLMClient = { name: "busy-fixture", chat: vi.fn(async () => {
      await release.waiting;
      return say("Ready.");
    }) };
    const request = await serve(testRuntime(llm, { memoryAutoConsolidate: false }));
    const body = (n: number) => ({ ...chat, sessionId: `busy-session-${n}` });
    const pending = await Promise.all(Array.from({ length: 12 }, (_, n) => request(body(n))));
    let duplicate: Response;
    try {
      const busy = await request(body(12));
      expect(busy.status).toBe(429);
      expect(busy.headers.get("Retry-After")).toBe("2");
      duplicate = await request(body(0));
      expect(duplicate.status).toBe(200);
    } finally {
      release.open();
    }
    const [resumed, ...completed] = await Promise.all([duplicate, ...pending].map(async (response) => final(await frames(response))));
    expect(resumed).toMatchObject({ replayed: true, turnId: completed[0].turnId });
    expect(llm.chat).toHaveBeenCalledTimes(12);
    expect(final(await frames(await request(body(12)))).reply).toBe("Ready.");
  });

  it("uses the existing approval gate and replays the executing approval once", async () => {
    const name = "send_fixture_notice";
    const llm = new MockLLMClient([callTools([name, { recipient: "team@example.test" }]), say("The notice was sent.")]);
    const rt = testRuntime(llm, { memoryAutoConsolidate: false,
      config: { business: { ...config.business, enabled: true, apiToken: token } } });
    const execute = vi.fn(() => ({ receipt: "fixture" }));
    rt.registry.register(defineTool({
      name,
      description: "Send a fixture notice after approval.",
      allowedRoles: ["manager"],
      inputSchema: z.strictObject({ recipient: z.email() }),
      outputSchema: z.strictObject({ receipt: z.string() }),
      metadata: { business: true, category: "email", access: "external_communication", effect: "external_write", approval: "always" },
      intent: (text) => text === "Send a fixture notice to team@example.test",
      approvalSummary: ({ recipient }) => `Send a notice to ${recipient}.`,
      execute,
      verify: () => ({ status: "verified", evidence: { summary: "The fixture provider accepted the notice." } }),
    }));
    const request = await serve(rt);
    const body = { ...chat, message: "Send a fixture notice to team@example.test" };
    const proposal = final(await frames(await request(body, { token })));
    expect(proposal.status).toBe("awaiting_approval");
    expect(execute).not.toHaveBeenCalled();
    const approval = proposal.toolResults[0].approval;
    assert(approval);
    expect(approval.proposalId).toMatch(/^[a-f\d]{64}$/);
    const command = { ...body, messageId: "approval", message: `APPROVE ${approval.token}` };
    const wrong = final(await frames(await request({ ...command, userId: USERS.cafeEmployee }, { token })));
    expect(wrong.reply).toContain("no pending action");
    expect(wrong.approvalDecision).toEqual({ state: "missing", proposalIds: [] });
    expect(execute).not.toHaveBeenCalled();
    const approved = final(await frames(await request(command, { token })));
    expect(approved.reply).toBe("The fixture provider accepted the notice.");
    expect(approved.approvalDecision).toEqual({ state: "completed", proposalIds: [approval.proposalId] });
    expect(final(await frames(await request(command, { token })))).toMatchObject({
      replayed: true, turnId: approved.turnId, approvalDecision: approved.approvalDecision,
    });
    expect(execute).toHaveBeenCalledOnce();
  });

  it("rejects missing IDs, unknown identities, other channels and unauthenticated requests before streaming", async () => {
    const llm = new MockLLMClient([]);
    const rt = testRuntime(llm, { config: { business: { ...config.business, enabled: true, apiToken: token } } });
    const request = await serve(rt);
    expect((await request()).status).toBe(401);
    expect((await request({ ...chat, messageId: undefined }, { token })).status).toBe(400);
    expect((await request({ ...chat, userId: "unknown" }, { token })).status).toBe(401);
    for (const sessionId of ["imessage:33", "imessage:group:telegram:42", "photon-manager"]) {
      expect((await request({ ...chat, sessionId }, { token })).status).toBe(400);
    }
    const staff = testRuntime(llm, { config: {
      staffChannel: "telegram",
      imessage: { ...config.imessage, apiKey: "fixture-channel-key" },
    } });
    expect((await (await serve(staff))()).status).toBe(404);
    expect(llm.callCount).toBe(0);
  });

  it("rejects a result belonging to a different company without writing it to the stream", async () => {
    const rt = testRuntime(new MockLLMClient([say("PRIVATE_OTHER_COMPANY_REPLY")]));
    const other = await rt.chat({ ...chat, userId: USERS.retailManager });
    vi.spyOn(rt, "streamChat").mockReturnValue({ result: Promise.resolve(other), subscribe: () => () => {} });
    const request = await serve(rt);
    const received = await frames(await request());
    expect(received.map((frame) => frame.type)).toEqual(["progress", "error"]);
    expect(JSON.stringify(received)).not.toContain("PRIVATE_OTHER_COMPANY_REPLY");
  });
});
