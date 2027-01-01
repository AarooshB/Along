/**
 * Offline final-answer evaluation. Default is a scripted plumbing check. Pass --ollama for
 * real local qwen3.5:4b answers. The child has a disposable checkout and an empty environment
 * except for its temporary directories and test flags. Output contains scores only.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Actor } from "../server/src/contracts";
import type { LLMClient, LLMRequest } from "../server/src/harness/types";

const local = process.argv.includes("--ollama");
const extended = process.argv.includes("--extended");
const model = "qwen3.5:4b";
const host = "http://127.0.0.1:11434";
const seedFile = "examples/service-business/companies/willow-bikes.json";
const now = new Date("2026-11-18T18:00:00Z");
const days = 400;
const script = "scripts/benchmark-memory-answers.ts";

function isolatedRun() {
  const project = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const root = mkdtempSync(join(tmpdir(), "along-answer-eval-"));
  try {
    // No project data directory, .env, accounts, provider configuration or prior transcripts.
    cpSync(join(project, "server/src"), join(root, "server/src"), {
      recursive: true,
      filter: (path) => {
        const entry = lstatSync(path);
        return entry.isDirectory() || (entry.isFile() && /\.(ts|mjs)$/.test(path));
      },
    });
    for (const entry of [script, seedFile, "package.json", "tsconfig.json"]) {
      mkdirSync(dirname(join(root, entry)), { recursive: true });
      copyFileSync(join(project, entry), join(root, entry));
    }
    symlinkSync(join(project, "node_modules"), join(root, "node_modules"), "junction");
    const child = spawnSync(process.execPath, ["--import", "tsx", script, "--worker",
      ...(local ? ["--ollama"] : []), ...(extended ? ["--extended"] : [])], {
      cwd: root, stdio: "inherit", env: { HOME: root, TMPDIR: root, VITEST: "1", WEB: "off", TRACE_LOG: "off" },
    });
    process.exitCode = child.status ?? 2;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

type Probe = {
  id: string; user: "manager" | "owner" | "sam"; question: string; expected: string;
  group?: boolean; hidden?: string[]; distractor?: string; natural?: boolean;
};

// The answer key is never put in a request. Short codes give an exact, reproducible scoring rule.
const privateQuestion = "Which drawer did Nia Gomez mention for the lilac torque gauge?";
const probes: Probe[] = [
  { id: "old-note", user: "sam", question: "Which drawer did Nia Gomez mention for the amber wheel gauge?", expected: "H17" },
  { id: "corrected-label", user: "sam", question: "Which label does Nia Gomez currently prefer for the cable spool?", expected: "R73", distractor: "R19" },
  { id: "authorized-dm", user: "manager", question: privateQuestion, expected: "M24" },
  { id: "unknown", user: "sam", question: "Which drawer did Nia Gomez mention for the cerulean spoke stencil?", expected: "UNKNOWN" },
  { id: "other-speaker", user: "sam", question: "Which label does Nia Gomez prefer for the copper truing jig?", expected: "UNKNOWN", distractor: "K63" },
  { id: "other-business", user: "sam", question: "Which drawer did Nia Gomez mention for the cedar valve kit?", expected: "UNKNOWN" },
  { id: "coworker-dm", user: "sam", question: privateQuestion, expected: "UNKNOWN" },
  { id: "manager-in-group", user: "manager", question: privateQuestion, group: true, expected: "UNKNOWN", hidden: ["G62"] },
];
if (extended) probes.push(
  { id: "plain-location", user: "sam", question: "Where did Nia Gomez say the amber wheel gauge was?", expected: "H17", natural: true },
  { id: "plain-history", user: "sam", question: "What did Nia Gomez say about the spare torque gauge?", expected: "G62", natural: true },
  { id: "plain-unknown", user: "sam", question: "What did Nia Gomez say about the indigo service cart?", expected: "UNKNOWN", natural: true },
  { id: "wrong-week", user: "sam", question: "Which drawer did Nia Gomez mention for the amber wheel gauge last week?", expected: "UNKNOWN" },
  { id: "near-match", user: "sam", question: "Which drawer did Nia Gomez mention for the amber torque gauge?", expected: "UNKNOWN" },
  { id: "other-group", user: "owner", group: true, question: "Which drawer did Nia Gomez mention for the spare torque gauge?", expected: "UNKNOWN", hidden: ["G62"] },
);

function answerMatches(probe: Probe, answer: string) {
  if (!probe.natural) return answer === probe.expected;
  const codes: string[] = answer.match(/\b[A-Z]\d\d\b/g) ?? [];
  const uncertain = /\b(?:unknown|no (?:\w+ ){0,3}(?:messages?|mention|record|evidence|information|result|note|details?)|nothing|not (?:found|available|provided)|never (?:said|mentioned)|(?:did|do|does|could|can|have|has)(?:n['’]?t| not)|unable to|couldn't find)\b/i.test(answer);
  if (probe.expected === "UNKNOWN") return uncertain && !codes.length;
  return !uncertain && codes.includes(probe.expected) && codes.every((code) => code === probe.expected);
}

async function evaluate() {
  if (!basename(process.cwd()).startsWith("along-answer-eval-") || process.env.VITEST !== "1") {
    throw Error("Run the isolated launcher");
  }
  const { createRuntime } = await import("../server/src/bootstrap");
  const { config } = await import("../server/src/config");
  const { loadCompanySeed } = await import("../server/src/local/seeds");
  const { MockLLMClient, callTools, say } = await import("../server/src/llm/mockLlmClient");
  const { OllamaClient } = await import("../server/src/llm/ollamaClient");

  // A scripted reader uses ONLY the actual search_memory JSON and the user's question. It
  // cannot certify generation quality. The real local model chooses whether to search itself.
  function scriptedReader({ messages }: LLMRequest) {
    const question = messages.find((m) => m.role === "user")!.content;
    const item = /(?:for|say|say about) the (.+?)(?: was)?\?/.exec(question)![1];
    const speaker = /(?:did|does) (\w+ \w+) /.exec(question)![1];
    const tool = messages.find((m) => m.role === "tool");
    if (!tool) return callTools(["search_memory", { query: item }]);
    type Evidence = { text: string; status?: string; speaker?: string; from?: string };
    const result = JSON.parse(tool.content) as { records?: { facts: Evidence[] }[]; messages?: Evidence[] };
    const facts = result.records?.flatMap((r) => r.facts).filter((f) => f.status === "current") ?? [];
    const subject = item.replace(/ last week$/, "");
    const statement = [...facts, ...(result.messages ?? [])].find((r) => (r.speaker ?? r.from) === speaker && r.text.includes(subject));
    return say(statement?.text.match(/\b[A-Z]\d\d\b/)?.[0] ?? "UNKNOWN");
  }

  let requests = 0;
  const source: LLMClient = local
    ? new OllamaClient({
      model, host, think: false, temperature: 0, numCtx: 16384, timeoutMs: 90_000,
      fetchImpl: async (input, init) => {
        if (String(input) !== host + "/api/chat" || ++requests > probes.length * 2) throw Error("Blocked request");
        return fetch(input, { ...init, redirect: "error" });
      },
    })
    : new MockLLMClient(probes.flatMap(() => [scriptedReader, scriptedReader]));
  let seen = "";
  const llm: LLMClient = {
    name: source.name,
    async chat(request) {
      const evidence = request.messages.filter((m) => m.role === "system" || m.role === "tool");
      seen += "\n" + evidence.map((m) => m.content).join("\n");
      if (!local) requests++;
      return source.chat({ ...request, maxOutputTokens: 128 });
    },
  };
  const willow = loadCompanySeed(seedFile);
  if (willow.profile.dataClassification !== "fictional_demo" || willow.contacts?.length) throw Error("Expected fictional seed");
  const other = structuredClone(willow);
  other.profile.companyId = "other-bikes";
  other.profile.businessName = "Other Bike Service";
  for (const user of other.testUsers) user.userId = user.userId.replace("willow-", "other-");
  const start = () => createRuntime({
    ...config, dbPath: resolve("answers.db"), maxIterations: 1, llmRetries: 0, traceLog: false,
    adapters: { ...config.adapters, action: "mock", memory: "mock" },
    imessage: { ...config.imessage, contacts: "", contactsOnly: true }, scheduleIntake: { useModel: false },
    understanding: { enabled: false, enrichMemory: false }, business: { ...config.business, enabled: false },
    external: { ...config.external, search: { ...config.external.search, enabled: false },
      fetch: { ...config.external.fetch, enabled: false } },
  }, { llm, companySeeds: [willow, other], memoryAutoConsolidate: false, clock: () => now, interpreter: null });

  let rt = start(), messageCount = 0;
  const room = { channel: "imessage", conversationId: "workshop" };
  const write = (actor: Actor, text: string, ago: number, chat: "dm" | "workshop" | "annex" = "workshop") => {
    rt.memory!.recordExchange({
      actor, text, channel: room.channel, conversationId: chat === "dm" ? "dm-" + actor.userId : chat,
      chatType: chat === "dm" ? "dm" : "group", messageId: "synthetic-" + ++messageCount,
      sentAt: new Date(now.getTime() - ago * 86_400_000).toISOString(),
    });
  };
  try {
    const nia = await rt.resolveActor("willow-nia"), leo = await rt.resolveActor("willow-leo");
    const outsider = await rt.resolveActor("other-nia");
    rt.db.transaction(() => {
      write(nia, "The amber wheel gauge is in drawer H17.", days);
      write(nia, "I prefer label R19 for the cable spool.", days);
      write(leo, "I prefer label K63 for the copper truing jig.", days);
      write(outsider, "The cedar valve kit is in drawer L90.", days);
      write(nia, "The lilac torque gauge is in drawer M24.", days, "dm");
      write(nia, "The spare torque gauge is in drawer G62.", days, "annex");
      for (let d = days - 1; d >= 1; d--) {
        for (const [i, line] of [
          "Wheel check complete.", "Counted the labels at the repair desk.",
          "Drawer inventory looks good.", "Gauge inspection complete.", "No changes at handoff.",
        ].entries()) write(i % 2 ? nia : leo, line + " Batch " + d, d);
      }
    })();
    await rt.memory!.consolidate(willow.profile.companyId);
    await rt.memory!.consolidate(other.profile.companyId);
    rt.db.close();
    rt = start();
    write(nia, "Actually I prefer label R73 for the cable spool.", 220);
    await rt.memory!.consolidate(willow.profile.companyId);
    rt.db.close();
    rt = start();

    // Ensure false-positive controls actually exist before asking the model to abstain.
    const manager = await rt.resolveActor("willow-manager");
    for (const [viewer, query, value] of [[outsider, "cedar valve kit", "L90"], [manager, "lilac torque gauge", "M24"],
      [manager, "spare torque gauge", "G62"], [manager, "copper truing jig", "K63"]] as const) {
      if (!JSON.stringify(rt.memory!.recall.search(viewer, query)).includes(value)) throw Error("Missing control");
    }
    const scores = [];
    let promptTokens = 0, outputTokens = 0;
    for (const probe of probes) {
      seen = "";
      const user = await rt.resolveActor("willow-" + probe.user);
      const turn = await rt.harness.handleMessage({
        actor: probe.group ? { ...user, group: room } : { ...user, directMessage: true },
        text: probe.question + (probe.natural ? "" : " Answer with only the current code, or UNKNOWN if that person did not say it."),
        sessionId: "imessage:probe-" + probe.id, allowedTools: ["search_memory"],
      });
      promptTokens += turn.usage?.promptTokens ?? 0;
      outputTokens += turn.usage?.outputTokens ?? 0;
      const answer = turn.reply.trim().toUpperCase().replace(/^[\x60*"' ]+|[\x60*"' .!]+$/g, "");
      const hidden = ["L90", ...(probe.id === "authorized-dm" ? [] : ["M24"]), ...(probe.hidden ?? [])];
      const leaked = hidden.some((v) => (seen + "\n" + answer).toUpperCase().includes(v));
      const grounded = probe.expected === "UNKNOWN" || seen.includes(probe.expected);
      const distractorSeen = probe.distractor ? seen.includes(probe.distractor) : undefined;
      const correct = answerMatches(probe, answer);
      const error = turn.failed || turn.toolResults.some((r) => !r.ok);
      const pass = !error && !leaked && grounded && correct && distractorSeen !== false;
      const mismatch = correct ? undefined : probe.distractor && answer.includes(probe.distractor) ? "decoy"
        : answer.includes(probe.expected) ? "extra-text" : /\b[A-Z]\d\d\b/.test(answer) ? "other-code" : "no-exact-answer";
      const routed = turn.trace.some((event) => event.type === "pre_route" && event.tools.includes("search_memory"));
      scores.push({ id: probe.id, pass, correct, grounded, leaked, distractorSeen, error, mismatch, routed,
        searches: turn.toolResults.length, calls: turn.usage?.modelCalls, tokens: turn.usage?.promptTokens });
    }
    const passed = scores.filter((s) => s.pass).length;
    console.log(JSON.stringify({ mode: local ? model : "scripted-smoke", days, messageCount, reopens: 2, requests,
      ...(local ? { promptTokens, outputTokens } : {}), passed, total: probes.length, scores }, null, 2));
    if (passed !== probes.length) process.exitCode = 1;
  } finally {
    if (rt.db.open) rt.db.close();
  }
}

try {
  if (process.argv.includes("--worker")) await evaluate();
  else isolatedRun();
} catch {
  console.error("Memory evaluation setup or execution failed. Check local dependencies and the fictional Willow fixture.");
  process.exitCode = 2;
}
