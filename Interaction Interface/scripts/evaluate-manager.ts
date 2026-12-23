import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { parseArgs } from "node:util";
import { InteractionEngine } from "../src/engine.ts";
import { HttpHarnessRelay } from "../src/harness.ts";
import { PhotonMessagingProvider, type PhotonEvent } from "../src/photon.ts";
import { ConversationStore } from "../src/store.ts";

const FIXTURE_MANAGER = "+13125550201";
const FIXTURE_CONVERSATION = "evaluation-manager";
const USAGE = "Run node scripts/evaluate-manager.ts --mode harness|agenttest1 --url http://127.0.0.1:PORT [--db PATH].";

class EvaluationError extends Error {}

function readOptions() {
  let options;
  try {
    options = parseArgs({ options: { mode: { type: "string" }, url: { type: "string" }, db: { type: "string" } } }).values;
  } catch {
    throw new EvaluationError(USAGE);
  }
  const { mode, url, db } = options;
  if ((mode !== "harness" && mode !== "agenttest1") || !url || db === "") throw new EvaluationError(USAGE);
  const address = URL.parse(url);
  if (!address || address.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(address.hostname) ||
    address.username || address.password || address.pathname !== "/" || /[?#]/.test(url)) {
    throw new EvaluationError("The evaluation driver needs a numeric loopback HTTP origin.");
  }
  const apiKey = process.env.PHOTON_AGENT_API_KEY?.trim();
  if (!apiKey) throw new EvaluationError("Set PHOTON_AGENT_API_KEY for the fixture harness.");
  return { mode, baseUrl: address.origin, db, apiKey } as const;
}

interface FixtureInput {
  messageId: string;
  text: string;
  conversationId: string;
  sender: string;
  timestamp: Date;
  chatType: "dm" | "group";
}

function parseInput(line: string, lineNumber: number): FixtureInput {
  const invalid = new EvaluationError(`Invalid fixture message on line ${lineNumber}.`);
  let data: unknown;
  try {
    data = JSON.parse(line);
  } catch {
    throw invalid;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw invalid;
  const { messageId, text, conversationId = FIXTURE_CONVERSATION, sender = FIXTURE_MANAGER,
    timestamp = new Date().toISOString(), chatType = "dm" } = data as Record<string, unknown>;
  if (typeof messageId !== "string" || !messageId || typeof text !== "string" || typeof sender !== "string" ||
    typeof conversationId !== "string" || typeof timestamp !== "string" || (chatType !== "dm" && chatType !== "group")) throw invalid;
  const sentAt = new Date(timestamp);
  if (!Number.isFinite(sentAt.getTime())) throw invalid;
  return { messageId, text, conversationId, sender, timestamp: sentAt, chatType };
}

interface QueuedEvent {
  event: PhotonEvent;
  consumed: () => void;
}

async function evaluate(options: ReturnType<typeof readOptions>, databasePath: string): Promise<void> {
  const store = new ConversationStore(databasePath);
  const log = () => {};
  const relay = new HttpHarnessRelay(options.baseUrl, options.apiKey, undefined, undefined, options.mode);
  const engine = new InteractionEngine(store, { mode: options.mode, harness: relay }, log);
  const events = new PassThrough({ objectMode: true });
  async function* messages(): AsyncIterable<PhotonEvent> {
    for await (const entry of events as AsyncIterable<QueuedEvent>) {
      yield entry.event;
      // The provider has normalized and handed off the event before it asks for the next one.
      entry.consumed();
    }
  }
  const photon = new PhotonMessagingProvider(
    { projectId: "pho_prj_fixture", apiKey: "pho_sk_fixture", agentHandle: "+14155550100", databasePath }, new Set([FIXTURE_MANAGER]), log,
    async () => ({ messages: messages(), stop: async () => { events.end(); } }),
    { allowGroups: options.mode === "harness" },
  );
  photon.onMessage((incoming) => engine.receive(incoming));
  const controller = new AbortController();
  const listener = photon.start(controller.signal);
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });

  try {
    let lineNumber = 0;
    for await (const line of input) {
      lineNumber++;
      if (!line.trim()) continue;
      const fixture = parseInput(line, lineNumber);
      const consumed = Promise.withResolvers<void>();
      let reply: string | null = null;
      const event: PhotonEvent = [{
        id: fixture.conversationId,
        type: fixture.chatType,
        async send(text) {
          reply = text;
          return { id: `fixture-reply:${fixture.messageId}`, timestamp: new Date(), isSent: true };
        },
      }, {
        id: fixture.messageId,
        platform: "imessage",
        direction: "inbound",
        sender: { id: fixture.sender },
        content: { type: "text", text: fixture.text },
        timestamp: fixture.timestamp,
      }];
      const started = performance.now();
      events.write({ event, consumed: consumed.resolve } satisfies QueuedEvent);
      await consumed.promise;
      await engine.drain();
      console.log(JSON.stringify({ messageId: fixture.messageId, reply, durationMs: Math.round(performance.now() - started) }));
    }
  } finally {
    input.close();
    engine.stopAccepting();
    engine.abortPending();
    controller.abort();
    try {
      await listener;
      await engine.drain();
    } finally {
      store.close();
    }
  }
}

async function main() {
  const options = readOptions();
  const temporary = options.db === undefined ? mkdtempSync(join(tmpdir(), "along-manager-eval-")) : undefined;
  try {
    await evaluate(options, options.db ?? join(temporary!, "receipts.sqlite"));
  } finally {
    if (temporary) rmSync(temporary, { recursive: true, force: true });
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof EvaluationError ? error.message : "Manager evaluation failed. Check the loopback harness and SQLite path.");
  process.exitCode = 1;
}
