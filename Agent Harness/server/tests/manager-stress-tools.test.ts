import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { callTools, MockLLMClient, say } from "../src/llm/mockLlmClient";
import { createManagerApp, type ManagerConnection } from "../src/manager/app";
import { COMPANIES, FIXED_NOW, seedOf, svcCtx, testRuntime, USERS } from "./helpers";

const connection = {
  apiKey: "manager-stress-fixture-key",
  companyId: COMPANIES.tutoring,
  userId: USERS.tutoringManager,
  phone: "+13125550201",
  dataMode: "fixture",
} satisfies ManagerConnection;
const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((close) => close()));
});

async function manager(script: ConstructorParameters<typeof MockLLMClient>[0]) {
  const rt = testRuntime(new MockLLMClient(script), {
    config: { memory: { enabled: true, consolidateEveryMinutes: 10 } },
    companySeeds: [seedOf(connection.companyId)],
    managerOnly: true,
    memoryAutoConsolidate: false,
  });
  const server = (await createManagerApp(rt, connection)).listen(0, "127.0.0.1");
  cleanup.push(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
    rt.db.close();
  });
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/manager/messages`;
  const context = await svcCtx(rt, connection.userId);
  let sequence = 0;
  return {
    send: async (text: string) => {
      const response = await fetch(url, {
        method: "POST",
        headers: { authorization: `Bearer ${connection.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({
          sender: connection.phone, conversationId: "tool-stress", messageId: String(++sequence),
          text, sentAt: FIXED_NOW.toISOString(),
        }),
        signal: AbortSignal.timeout(5_000),
      });
      expect(response.status).toBe(200);
      const body = await response.json() as { reply: string; status: string };
      expect(body.status).toBe("completed");
      return body.reply;
    },
    seedTicket: () => rt.services.tickets.createTicket(context, { title: "Replace projector lamp", assignee: "Sam Lee" }),
    tickets: () => rt.services.tickets.listTickets(context),
    profile: () => rt.services.companyProfile.getCompanyProfile(context),
    memoryRecords: () => rt.memory!.store.listRecords(connection.companyId),
  };
}

const confirmation = /\bCONFIRM [A-F0-9]{8}\b/;

describe("manager tools under varied requests", () => {
  it("grounds a late-cancellation fee lookup and keeps unsupported refund and pickup fees absent", async () => {
    const api = await manager([
      callTools(["get_company_profile", { topic: "late cancellation fee" }]),
      say("The late cancellation fee is 50%."),
      callTools(["get_company_profile", { topic: "refunds on cancelled sessions" }]),
      say("The cancellation policy covers refunds."),
      callTools(["get_company_profile", { topic: "late pickup fee" }]),
      say("A late pickup fee applies."),
    ]);
    expect(await api.send("What’s the fee for cancelling a tutoring session late?")).toMatch(/24 hours.*50%/);
    expect(await api.send("Are there refunds on cancelled sessions?")).toMatch(/information.*refunds.*on file/i);
    expect(await api.send("Is there a late pickup fee?")).toMatch(/information.*pickup fee.*on file/i);
  });

  it("finds Friday evening hours from a short weekday and a natural time qualifier", async () => {
    const api = await manager([
      callTools(["get_company_profile", { topic: "opening hours on Fri evening" }]),
      say("We are open on Friday evening."),
    ]);
    expect(await api.send("Are we open Fri evening?")).toMatch(/Fri.*15:00.*20:00/i);
  });

  it("offers reopening as a confirmed change when the manager corrects an earlier action", async () => {
    const api = await manager([
      callTools(["update_ticket", { ticketId: 1, status: "done" }]),
      say("I closed it."),
      callTools(["update_ticket", { ticketId: 1, status: "open" }]),
      say("I reopened it."),
    ]);
    const { ticket } = await api.seedTicket();
    const close = await api.send(`Mark task #${ticket.id} done.`);
    expect(close).toMatch(confirmation);
    await api.send(close.match(confirmation)![0]);
    const reopen = await api.send(`Actually, reopen task #${ticket.id}.`);
    expect(reopen).toMatch(confirmation);
    expect(await api.tickets()).toMatchObject([{ status: "done" }]);
    expect(await api.send(reopen.match(confirmation)![0])).toMatch(/Updated task #1.*open/);
    expect(await api.tickets()).toMatchObject([{ status: "open" }]);
  });

  it("keeps a hypothetical question read-only even when the model proposes a change", async () => {
    const api = await manager([
      callTools(["update_ticket", { ticketId: 1, status: "done" }]),
      say("The task was marked done."),
    ]);
    const { ticket } = await api.seedTicket();
    const reply = await api.send(`What happens if we find task #${ticket.id} and mark it done?`);
    expect(reply).not.toMatch(confirmation);
    expect(reply).not.toMatch(/task was marked done/i);
    expect(await api.tickets()).toEqual([ticket]);
  });

  it("does not ground a task title in the assistant’s own incorrect follow-up question", async () => {
    const api = await manager([
      say("Who should audit invoices?"),
      callTools(["create_ticket", { title: "Audit invoices", assignee: "Sam Lee" }]),
      say("I created the task."),
    ]);
    await api.send("Create a task to replace the projector lamp.");
    expect(await api.send("Sam Lee.")).not.toMatch(confirmation);
    expect(await api.tickets()).toEqual([]);
  });

  it("uses the original manager wording for a valid clarification", async () => {
    const api = await manager([
      say("Who should handle that?"),
      callTools(["create_ticket", { title: "Replace projector lamp", assignee: "Sam Lee" }]),
      say("I created the task."),
    ]);
    await api.send("Create a task to replace the projector lamp.");
    const reply = await api.send("Sam Lee.");
    expect(reply).toMatch(confirmation);
    expect(await api.tickets()).toEqual([]);
    await api.send(reply.match(confirmation)![0]);
    expect(await api.tickets()).toMatchObject([{ title: "Replace projector lamp", assignee: "Sam Lee", status: "open" }]);
  });

  it("accepts a natural task-list reminder and resolves self-assignment to the current manager", async () => {
    const api = await manager([
      callTools(["create_ticket", { title: "Reorder graph paper", assignee: "me", dueDate: "2026-11-19" }]),
      say("I’ll remind you tomorrow."),
    ]);
    const proposal = await api.send("Put a reminder on my task list to reorder graph paper tomorrow.");
    expect(proposal).toMatch(confirmation);
    expect(proposal).toContain("Dana Whitfield");
    expect(await api.tickets()).toEqual([]);
    const result = await api.send(proposal.match(confirmation)![0]);
    expect(result).toMatch(/Created task.*Reorder graph paper.*Dana Whitfield.*2026-11-19/);
    expect(result).not.toMatch(/remind you/i);
    expect(await api.tickets()).toMatchObject([{
      title: "Reorder graph paper", assignee: "Dana Whitfield", dueDate: "2026-11-19", status: "open",
    }]);
  });

  it("does not create a proposal after a manager abandons an earlier request", async () => {
    const api = await manager([
      say("Who should replace the projector lamp?"),
      callTools(["create_ticket", { title: "Replace projector lamp", assignee: "Sam Lee" }]),
      say("I created the task."),
    ]);
    await api.send("Create a task to replace the projector lamp.");
    expect(await api.send("Never mind.")).not.toMatch(confirmation);
    expect(await api.tickets()).toEqual([]);
  });

  it("does not let the model claim it saved a new preference while recalling one", async () => {
    const api = await manager([
      say("I’ll remember this preference."),
    ]);
    const reply = await api.send("What priority did I ask you to remember for tutoring sessions?");
    expect(reply).toMatch(/haven’t saved a preference/i);
    expect(reply).not.toMatch(/I’ll remember/i);
    expect(api.memoryRecords()).toEqual([]);
  });

  it("rejects a model-substituted fee and confirms the value grounded in the current message", async () => {
    const policy = (rate: string) => ({ topic: "cancellations", title: "Session cancellation", details: `Charge a ${rate}% late cancellation fee within 24 hours.` });
    const api = await manager([
      callTools(["update_company_profile", { companyPolicies: [policy("90")] }]),
      say("I updated the cancellation fee."),
      callTools(["update_company_profile", { companyPolicies: [policy("10")] }]),
      say("I updated the cancellation fee."),
    ]);
    const request = "Update our cancellation policy. Charge a 10% late cancellation fee within 24 hours.";
    const original = (await api.profile())!.companyPolicies[0];
    expect(await api.send(request)).not.toMatch(confirmation);
    expect((await api.profile())!.companyPolicies[0]).toEqual(original);
    const good = await api.send(request);
    expect(good).toMatch(confirmation);
    await api.send(good.match(confirmation)![0]);
    expect((await api.profile())!.companyPolicies.find((item) => item.topic === "cancellations")).toEqual(policy("10"));
  });
});
