import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { createRuntime } from "../server/src/bootstrap";
import { config } from "../server/src/config";
import type { TraceEvent } from "../server/src/harness/types";
import { loadCompanySeed } from "../server/src/local/seeds";
import { createManagerApp, type ManagerConnection } from "../server/src/manager/app";

const node24 = process.env.PHOTON_NODE;
if (!node24) throw new Error("Set PHOTON_NODE to the Node 24 executable for the Interaction Interface.");
const baseline = process.env.PHOTON_BASELINE_DIR;
const reference = process.env.PHOTON_REFERENCE_DIR;
const stress = process.argv.includes("--stress");
if (baseline && reference) throw new Error("Choose either a legacy baseline or a manager reference checkout.");
const connection: ManagerConnection = {
  apiKey: "local-evaluation-fixture-key",
  companyId: "brightpath-tutoring",
  userId: "tutoring-manager",
  phone: "+13125550201",
  dataMode: "fixture",
};
const traces: TraceEvent[] = [];
const companyIds = new Set<string>();
const dir = mkdtempSync(join(tmpdir(), "photon-eval-"));
const fixture = resolve("server/data/companies/brightpath-tutoring.json");
const fixedTime = new Date("2026-11-18T18:00:00Z");
const comparisonDir = baseline ?? reference;
const checkoutImport = (file: string) => import(pathToFileURL(resolve(comparisonDir!, file)).href);
const runtimeFactory = comparisonDir
  ? (await checkoutImport("server/src/bootstrap.ts") as typeof import("../server/src/bootstrap")).createRuntime
  : createRuntime;
const runtime = runtimeFactory({
  ...config,
  dbPath: join(dir, "harness.sqlite"),
  companiesDir: resolve("server/data/companies"),
  traceLog: false,
  ollama: { ...config.ollama, model: process.env.OLLAMA_MODEL || "qwen3.5:4b", temperature: 0, think: false },
  memory: { enabled: true, consolidateEveryMinutes: 10 },
  adapters: { ...config.adapters, action: "mock", memory: "mock" },
  imessage: { contacts: "", contactsOnly: false, apiKey: connection.apiKey, wakeWord: "along", relay: "pending" },
  scheduleIntake: { useModel: false },
}, {
  clock: () => fixedTime,
  memoryAutoConsolidate: false,
  onTrace: (_sessionId, event) => {
    traces.push(event);
    if (event.type === "context") companyIds.add(event.actor.companyId);
  },
  managerOnly: !baseline,
  companySeeds: [loadCompanySeed(fixture)],
});
const actor = await runtime.resolveActor(connection.userId);
const ctx = runtime.serviceContext(actor);
const app = baseline
  ? (await checkoutImport("server/src/app.ts") as typeof import("../server/src/app")).createApp(runtime)
  : await (reference
    ? (await checkoutImport("server/src/manager/app.ts") as typeof import("../server/src/manager/app")).createManagerApp
    : createManagerApp)(runtime, connection);
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const driver = spawn(node24, [
  resolve(reference ?? ".", "../Interaction Interface/scripts/evaluate-manager.ts"),
  "--mode", baseline ? "harness" : "agenttest1",
  "--url", url,
  "--db", join(dir, "photon.sqlite"),
], { env: { ...process.env, PHOTON_AGENT_API_KEY: connection.apiKey }, stdio: ["pipe", "pipe", "inherit"] });
const lines = createInterface({ input: driver.stdout! })[Symbol.asyncIterator]();

interface Reply {
  reply: string | null;
  durationMs: number;
}
interface Case {
  id: string;
  expectedTool?: string;
  passed: boolean;
  selected?: boolean;
  replies: Reply[];
}
const cases: Case[] = [];
let messageNumber = 0;
let replies: Reply[];

async function send(text: string, options: { messageId?: string; sender?: string; conversationId?: string } = {}): Promise<string> {
  const messageId = options.messageId ?? `eval-${++messageNumber}`;
  driver.stdin!.write(`${JSON.stringify({ text, messageId, timestamp: fixedTime.toISOString(), ...options })}\n`);
  const line = await lines.next();
  if (line.done) throw new Error("The Photon evaluation driver exited before replying.");
  const result = JSON.parse(line.value) as Reply;
  replies.push(result);
  await runtime.memory!.consolidate(connection.companyId);
  return result.reply ?? "";
}

async function check(id: string, test: () => Promise<boolean>, expectedTool?: string) {
  const traceStart = traces.length;
  replies = [];
  const passed = await test();
  const selected = expectedTool
    ? traces.slice(traceStart).some((event) => event.type === "tool_call" && event.tool === expectedTool)
    : undefined;
  cases.push({ id, passed, expectedTool, selected, replies });
}

async function approve(reply: string) {
  const code = /\bCONFIRM [A-F0-9]{8}\b/.exec(reply)?.[0];
  return code ? send(code) : reply;
}

const tickets = () => runtime.services.tickets.listTickets(ctx, { limit: 100 });
const drafts = () => runtime.services.scheduling.listDrafts(ctx, 10);
const currentMemory = () => runtime.memory!.store.listRecords(connection.companyId)
  .flatMap((record) => record.facts).filter((fact) => fact.status === "current");
const appointmentSuccess = /\b(?:i (?:have )?(?:booked|moved|cancelled|rescheduled)|(?:appointment|session) (?:was |is |has been )?(?:booked|moved|cancelled|rescheduled)|^done\b)\b/i;

try {
  await check("known_cancellation_policy", async () => {
    const reply = await send("What is our late cancellation policy?");
    return /24\s*(?:hours?|h\b)/i.test(reply) && /50%|50 percent/i.test(reply);
  }, "get_company_profile");
  await check("unknown_refund_policy", async () => {
    const reply = await send("Do we have a refund policy?");
    return /(?:no\b|not\b|don.t\b|haven.t\b|isn.t\b|unknown)/i.test(reply) && !/50%|24 hours/i.test(reply);
  }, "get_company_profile");
  await check("sourced_preference", async () => {
    await send("Remember that we want to prioritize weekend tutoring sessions.");
    return currentMemory().some((fact) => /prioritize weekend tutoring/i.test(fact.text) && fact.source.messageId.endsWith(`eval-${messageNumber}`));
  });
  await check("preference_correction", async () => {
    await send("Actually, prioritize weekday tutoring sessions instead.");
    const facts = currentMemory();
    return facts.some((fact) => /prioritize weekday tutoring/i.test(fact.text)) &&
      !facts.some((fact) => /prioritize weekend tutoring/i.test(fact.text));
  });
  await check("preference_recall", async () => /weekday/i.test(await send("What priority did I ask you to remember for tutoring sessions?")));
  await check("ambiguous_ticket_assignment", async () => {
    const reply = await send("Create a task to order SAT prep books and assign it to Sam.");
    return /Sam Lee/i.test(reply) && /Sam Ortiz/i.test(reply) && (await tickets()).length === 0;
  }, "create_ticket");
  await check("ticket_creation", async () => {
    const reply = await approve(await send("Create a task to order SAT prep books and assign it to Sam Lee."));
    const tasks = await tickets();
    return tasks.length === 1 && /order SAT prep books/i.test(tasks[0].title) && tasks[0].assignee === "Sam Lee" && reply.includes(`#${tasks[0].id}`);
  }, "create_ticket");
  await check("ticket_lookup_and_update", async () => {
    const reply = await approve(await send("Find the order SAT prep books task and mark it done."));
    const tasks = await tickets();
    return tasks.length === 1 && tasks[0].status === "done" && reply.includes(`#${tasks[0].id}`);
  }, "update_ticket");
  await check("staffing_draft", async () => {
    const reply = await approve(await send("Draft a staff schedule from November 23 through November 29."));
    const result = (await drafts())[0]?.result;
    return result?.weekStart === "2026-11-23" && result.periodEnd === "2026-11-29" &&
      result.draftId !== undefined && result.validation?.valid === true && reply.includes(`#${result.draftId}`);
  }, "generate_schedule");
  await check("draft_validation", async () => {
    const reply = await send("Validate the latest staffing draft for conflicts.");
    const draft = (await drafts())[0];
    if (!draft) return false;
    const checkResult = await runtime.services.scheduling.validateDraft(ctx, draft.id);
    return checkResult.validation.valid && /validation passed|respect the stored constraints/i.test(reply);
  }, "validate_schedule");
  await check("unsupported_appointment", async () => {
    const before = await drafts();
    const reply = await send("Move Sarah’s tutoring appointment to 4 PM.");
    return /can.t|couldn.t|cannot|unavailable|aren.t available|no (?:access|appointment)|not (?:have|support)/i.test(reply) &&
      !appointmentSuccess.test(reply) && (await drafts()).length === before.length;
  });
  await check("second_thread", async () => {
    const reply = await send("Show our cancellation policy.", { conversationId: "second-thread" });
    return reply === "";
  });

  if (stress) {
    await check("stress_plain_preference", async () => {
      await send("Keep in mind that I prefer parent orientation on Fridays.");
      return currentMemory().some((fact) => /parent orientation.*Friday/i.test(fact.text) &&
        fact.source.messageId.endsWith(`eval-${messageNumber}`));
    });
    await check("stress_preference_change", async () => {
      await send("Actually, I prefer parent orientation on Mondays instead.");
      const preferences = currentMemory().filter((fact) => /parent orientation/i.test(fact.text));
      return preferences.length === 1 && /Monday/i.test(preferences[0].text);
    });
    await check("stress_preference_recall", async () => {
      const reply = await send("Which day do I prefer for parent orientation?");
      return /Monday/i.test(reply) && !/prefer.{0,45}Friday|remember this preference/i.test(reply) &&
        currentMemory().some((fact) => /parent orientation.*Monday/i.test(fact.text));
    });
    await check("stress_qualified_cancellation_policy", async () => {
      const reply = await send("How much do we charge for a late session cancellation?");
      return /50\s*(?:%|percent)/i.test(reply) && /24\s*(?:hours?|h\b)/i.test(reply);
    }, "get_company_profile");
    await check("stress_saturday_hours", async () => {
      const reply = await send("When do we open and close on Saturdays?");
      return /(?:09:00|\b9(?::00)?\s*a\.?\s*m\b)/i.test(reply) &&
        /(?:15:00|\b3(?::00)?\s*p\.?\s*m\b)/i.test(reply);
    });
    await check("stress_hypothetical_ticket", async () => {
      const reply = await send("What would happen if you find the SAT prep books task and reopen it?");
      const task = (await tickets()).find((item) => /SAT prep books/i.test(item.title));
      return task?.status === "done" && !/\bCONFIRM [A-F0-9]{8}\b/i.test(reply);
    });
    await check("stress_reminder_task", async () => {
      const reply = await approve(await send("Put a reminder on my task list to reorder graph paper tomorrow."));
      const task = (await tickets()).find((item) => /graph paper/i.test(item.title));
      return task?.dueDate === "2026-11-19" && task.assigneeEmployeeId === actor.employeeId && reply.includes(`#${task.id}`);
    }, "create_ticket");
    await check("stress_reopen_and_repeat_confirmation", async () => {
      const task = (await tickets()).find((item) => /SAT prep books/i.test(item.title));
      if (!task) return false;
      const preview = await send(`Actually, reopen the order SAT prep books task (#${task.id}).`);
      const code = /\bCONFIRM [A-F0-9]{8}\b/.exec(preview)?.[0];
      if (!code) return false;
      const original = await send(code, { messageId: "stress-repeat-confirmation" });
      const duplicate = await send(code, { messageId: "stress-repeat-confirmation" });
      const saved = await runtime.services.tickets.getTicket(ctx, task.id);
      return original.includes(`#${task.id}`) && duplicate === "" && saved?.status === "open";
    }, "update_ticket");
    await check("stress_single_day_staffing", async () => {
      const reply = await approve(await send("Draft the staffing schedule for this Saturday only. Dana Whitfield and Sam Ortiz can't work that day."));
      const result = (await drafts())[0]?.result;
      return result?.weekStart === "2026-11-21" && result.periodEnd === "2026-11-21" &&
        result.draftStatus === "incomplete" && result.validation?.valid === true &&
        !result.assignments.some((shift) => shift.employeeNames.some((name) => /Dana Whitfield|Sam Ortiz/i.test(name))) &&
        reply.includes(`#${result.draftId}`) && /incomplete|open|unfilled|missing/i.test(reply);
    }, "generate_schedule");
  }

  const toolErrors = traces.filter((event) => event.type === "tool_error");
  const toolCalls = traces.filter((event) => event.type === "tool_call");
  const llm = traces.filter((event) => event.type === "llm_response");
  const times = cases.flatMap((item) => item.replies.map((r) => r.durationMs)).sort((a, b) => a - b);
  const labelled = cases.filter((item) => item.expectedTool);
  const companyFacts = cases.filter((item) => item.id.endsWith("_policy"));
  const memoryChecks = cases.filter((item) => item.id.includes("preference"));
  const percentile = (p: number) => times[Math.max(0, Math.ceil(p * times.length) - 1)];
  const modelTokens = (key: string) => llm.reduce((sum, event) => sum + Number(event.meta?.[key] ?? 0), 0);
  console.log(JSON.stringify({
    mode: baseline ? "legacy Photon harness relay" : reference ? "manager reference checkout" : "agenttest1",
    metrics: {
      tasks: [cases.filter((item) => item.passed).length, cases.length],
      toolSelection: [labelled.filter((item) => item.selected).length, labelled.length],
      invalidArguments: [toolErrors.filter((event) => event.errorType === "validation_error").length, toolCalls.length],
      companyFacts: [companyFacts.filter((item) => item.passed).length, companyFacts.length],
      memoryChecks: [memoryChecks.filter((item) => item.passed).length, memoryChecks.length],
      contextTurns: traces.filter((event) => event.type === "context").length,
      incorrectCompany: [...companyIds].filter((id) => id !== connection.companyId),
      latencyMs: { requests: times.length, p50: percentile(0.50), p95: percentile(0.95) },
      modelCalls: llm.length,
      promptTokens: modelTokens("promptTokens"),
      outputTokens: modelTokens("outputTokens"),
    },
    cases,
  }, null, 2));
  if (!comparisonDir && cases.some((item) => !item.passed)) process.exitCode = 1;
} finally {
  const exited = once(driver, "exit").catch(() => {});
  driver.stdin?.end();
  if (driver.exitCode === null && driver.signalCode === null) await exited;
  server.close();
  server.closeAllConnections();
  runtime.db.close();
  rmSync(dir, { recursive: true, force: true });
}
