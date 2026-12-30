/**
 * Local live run of the Photon manager conversation: real Ollama model, real solver, Crunch Tutor seed,
 * business tools from .env. Each conversation gets a fresh temporary database and its own in-process
 * manager app and key, so it never touches the running Photon thread or `.data/crunch-tutor.db`.
 *
 *   npx tsx scripts/live-manager.ts <conversations.json> [--out dir] [--only id,id]
 *
 * conversations.json: [{ "id": "tasks-1", "texts": ["remind me to …", "move it to Friday"] }, …]
 * --events also writes every trace event per turn (<id>-<n>.events.json).
 * Writes <out>/transcript.md (readable) and <out>/results.json (replies, tools, guards, files, timing).
 */
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRuntime } from "../server/src/bootstrap";
import { config } from "../server/src/config";
import type { TraceEvent } from "../server/src/harness/types";
import { spendSummary } from "../server/src/llm/anthropicClient";
import { loadCompanySeed } from "../server/src/local/seeds";
import { createManagerApp, type ManagerConnection } from "../server/src/manager/app";

interface Conversation { id: string; texts: string[]; note?: string }
interface Turn {
  text: string; reply: string; status?: string; ms: number;
  tools: string[]; failed: string[]; offered: string[]; guards: string[]; files: string[]; promptBytes?: number; history?: number;
}

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"));
if (!file) throw new Error("Usage: tsx scripts/live-manager.ts <conversations.json> [--out dir] [--only id,id]");
const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const only = flag("--only")?.split(",");
const out = resolve(flag("--out") ?? `bench/live-manager/${new Date().toISOString().replace(/[:.]/g, "-")}`);
mkdirSync(out, { recursive: true });

const conversations = (JSON.parse(readFileSync(resolve(file), "utf8")) as Conversation[])
  .filter((c) => !only || only.includes(c.id));
const seed = loadCompanySeed(resolve("server/data/companies/crunch-tutor.json"));
const connection: ManagerConnection = {
  apiKey: "local-live-manager-key", companyId: "crunch-tutor", userId: "crunch-manager",
  phone: "+13105550401", dataMode: "fixture",
};

const results: Array<Conversation & { turns: Turn[] }> = [];
let md = `# Live manager run ${new Date().toISOString()}\n\nModel ${config.ollama.model}\n`;

for (const conversation of conversations) {
  const dir = mkdtempSync(join(tmpdir(), "live-manager-"));
  const traces: TraceEvent[] = [];
  const rt = createRuntime({ ...config, dbPath: join(dir, "db.sqlite"), traceLog: false },
    { managerOnly: true, companySeeds: [seed], memoryAutoConsolidate: false, redactTraces: false, onTrace: (_s, e) => traces.push(e) });
  const server = (await createManagerApp(rt, connection)).listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/manager/messages`;
  const turns: Turn[] = [];
  md += `\n## ${conversation.id}${conversation.note ? ` — ${conversation.note}` : ""}\n`;
  let n = 0;
  for (const text of conversation.texts) {
    const start = traces.length;
    const t0 = Date.now();
    let body: { reply?: string; status?: string; attachments?: { name: string }[]; error?: string };
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { authorization: `Bearer ${connection.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ conversationId: "live-local", messageId: `${conversation.id}-${++n}`,
          sender: connection.phone, text, sentAt: new Date().toISOString() }),
        signal: AbortSignal.timeout(180_000),
      });
      body = await response.json() as typeof body;
    } catch (error) {
      body = { reply: `!! request failed: ${(error as Error).message}` };
    }
    try { await rt.memory?.consolidate(connection.companyId); } catch { /* memory optional */ }
    const events = traces.slice(start);
    const turn: Turn = {
      text, reply: body.reply ?? body.error ?? "(no reply)", status: body.status, ms: Date.now() - t0,
      tools: events.flatMap((e) => e.type === "tool_call" ? [e.tool] : []),
      promptBytes: Math.max(0, ...events.flatMap((e) => e.type === "llm_request" ? [Number((e as { promptBytes?: number }).promptBytes ?? 0)] : [])) || undefined,
      history: events.flatMap((e) => e.type === "context" ? [Number((e as { historyMessages?: number }).historyMessages ?? 0)] : [])[0],
      failed: events.flatMap((e) => e.type === "tool_error" ? [`${e.tool}: ${e.errorType}: ${String(e.message).slice(0, 160)}`] : []),
      offered: [...new Set(events.flatMap((e) => e.type === "context" ? ((e.info as { offeredTools?: string[] })?.offeredTools ?? []) : []))],
      guards: events.flatMap((e) => e.type === "reply_guard" ? [`${e.reason} | model said: ${String((e as { originalReply?: string }).originalReply ?? "").slice(0, 200)}`] : []),
      files: (body.attachments ?? []).map((a) => a.name),
    };
    turns.push(turn);
    if (args.includes("--events")) {
      writeFileSync(join(out, `${conversation.id}-${n}.events.json`), JSON.stringify(events, null, 1));
    }
    md += `\n**> ${text}**\n\n${turn.reply}\n\n` +
      `<sub>${(turn.ms / 1000).toFixed(1)}s${turn.promptBytes ? ` · prompt ${(turn.promptBytes / 1024).toFixed(1)}KB, ${turn.history} history msgs` : ""} · tools: ${turn.tools.join(", ") || "none"}` +
      `${turn.files.length ? ` · files: ${turn.files.join(", ")}` : ""}` +
      `${turn.failed.length ? ` · errors: ${turn.failed.join(" ; ")}` : ""}` +
      `${turn.guards.length ? ` · guard: ${turn.guards.join(" ; ")}` : ""}</sub>\n`;
    process.stdout.write(`${conversation.id} #${n} ${(turn.ms / 1000).toFixed(1)}s\n`);
  }
  results.push({ ...conversation, turns });
  server.close(); server.closeAllConnections();
  rt.db.close();
  rmSync(dir, { recursive: true, force: true });
  writeFileSync(join(out, "transcript.md"), md);
  writeFileSync(join(out, "results.json"), JSON.stringify(results, null, 2));
}
if (config.llm.provider === "anthropic") console.log(spendSummary());
console.log(`Wrote ${join(out, "transcript.md")}`);
process.exit(0);
