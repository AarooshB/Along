/**
 * Local live run of the multi-number iMessage channel: real Ollama model, Crunch Tutor seed, business
 * tools from .env. Several people (by phone) text the one assistant through the real gateway, on a single
 * throwaway database shared across the run so memory persists between conversations. It never touches the
 * running Photon thread or `.data/crunch-tutor.db`.
 *
 *   npx tsx scripts/live-channel.ts bench/live-channel/conversations.json [--out dir] [--now ISO|live]
 *
 * conversations.json: [{ "id", "sender": "+1…", "conversationId", "text", "expect": { route?, attachment? } }, …]
 * Each turn's `expect` is checked deterministically (route, whether a file came back). After the turns it
 * also checks that per-person memory is isolated and recalled. Prints a PASS/FAIL summary; exits non-zero
 * if any check fails.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRuntime } from "../server/src/bootstrap";
import { config } from "../server/src/config";
import { spendSummary } from "../server/src/llm/anthropicClient";
import { loadCompanySeed } from "../server/src/local/seeds";

interface Turn {
  id: string;
  chatType?: "dm" | "group";
  channel?: "imessage" | "whatsapp";
  advanceMinutes?: number;
  sender: string;
  conversationId: string;
  text: string;
  expect?: {
    route?: string; attachment?: boolean; replyContains?: string; match?: string; notMatch?: string; silent?: boolean;
    tasks?: number; completed?: number; ownerOf?: [number, string]; approvedDays?: number; drafts?: number;
    pendingRelays?: number; reminders?: number;
  };
}

const COMPANY = "crunch-tutor";
const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"));
if (!file) throw new Error("Usage: tsx scripts/live-channel.ts <conversations.json> [--out dir]");
const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const out = resolve(flag("--out") ?? `bench/live-channel/${new Date().toISOString().replace(/[:.]/g, "-")}`);
// The calendar in the shipped conversations starts on a Sunday. Use the same dates on every replay.
const at = flag("--now") ?? "2026-12-27T18:00:00Z";
let now = at === "live" ? undefined : new Date(at);
if (now && !Number.isFinite(+now)) throw new Error("Use an ISO date or --now live.");
const clock = () => now ?? new Date();
mkdirSync(out, { recursive: true });

const turns = JSON.parse(readFileSync(resolve(file), "utf8")) as Turn[];
const seed = loadCompanySeed(resolve("server/data/companies/crunch-tutor.json"));
const dir = mkdtempSync(join(tmpdir(), "live-channel-"));
const rt = createRuntime(
  { ...config, dbPath: join(dir, "db.sqlite"), traceLog: false, staffChannel: undefined,
    imessage: { ...config.imessage, contacts: "", contactsOnly: false, relay: "pending", wakeWord: "along" },
    adapters: { ...config.adapters, action: "mock", memory: "mock" },
    business: { ...config.business, email: "mock", browser: "fixture" } },
  { companySeeds: [seed], memoryAutoConsolidate: false, clock },
);

const failures: string[] = [];
const check = (name: string, ok: boolean, detail = "") => {
  process.stdout.write(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}\n`);
  if (!ok) failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
};

let md = `# Live channel run ${new Date().toISOString()}\n\nModel ${rt.llm.name}, clock ${at}\n`;

async function run() {
  for (const turn of turns) {
    const t0 = Date.now();
    if (now) now = new Date(+now + 1 + 60_000 * (turn.advanceMinutes ?? 0));
    const outcome = await rt.imessage.handle({
      conversationId: turn.conversationId,
      messageId: turn.id,
      chatType: turn.chatType,
      channel: turn.channel,
      sender: turn.sender,
      text: turn.text,
      sentAt: clock().toISOString(),
    });
    try { await rt.memory?.consolidate(COMPANY); } catch { /* memory optional */ }
    const files = (outcome.attachments ?? []).map((a) => a.name);
    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    process.stdout.write(`\n[${turn.id}] ${turn.sender} "${turn.text}"  (${secs}s, route=${outcome.route})\n  ↳ ${String(outcome.reply).replace(/\n/g, " ").slice(0, 400)}\n`);
    md += `\n## ${turn.id} — ${turn.sender}\n\n**> ${turn.text}**\n\n${outcome.reply}\n\n<sub>route ${outcome.route}${files.length ? ` · files: ${files.join(", ")}` : ""}</sub>\n`;

    // Every mapped sender is recognised (never refused).
    check(`${turn.id}: recognised`, outcome.route !== "unknown_sender", `route=${outcome.route}`);
    if (turn.expect?.route) check(`${turn.id}: route`, outcome.route === turn.expect.route, `got ${outcome.route}`);
    if (turn.expect?.attachment === true) check(`${turn.id}: made a file`, files.length > 0, files.join(", ") || "no file");
    if (turn.expect?.attachment === false) check(`${turn.id}: no file (permission)`, files.length === 0, files.join(", "));
    const said = String(outcome.reply ?? "");
    if (turn.expect?.silent !== undefined) check(`${turn.id}: silence`, (outcome.reply === null) === turn.expect.silent);
    // Check state, including forbidden side effects. A plausible reply alone is insufficient.
    const count = (key: "tasks" | "completed" | "approvedDays" | "drafts" | "pendingRelays" | "reminders", table: string, filter = "") => {
      const expected = turn.expect?.[key];
      if (expected === undefined) return;
      const { n } = rt.db.prepare(`SELECT count(*) AS n FROM ${table} WHERE company_id = ? ${filter}`).get(COMPANY) as { n: number };
      check(`${turn.id}: ${key} = ${expected}`, n === expected, "got " + n);
    };
    count("tasks", "tickets");
    count("completed", "tickets", "AND status = 'done'");
    count("approvedDays", "approved_time_off");
    count("drafts", "schedule_drafts");
    count("pendingRelays", "pending_relays", "AND delivered_at IS NULL");
    count("reminders", "outbox", "AND status = 'scheduled'");
    if (turn.expect?.ownerOf) {
      const [id, employee] = turn.expect.ownerOf;
      const row = rt.db.prepare("SELECT assignee_employee_id AS assignee FROM tickets WHERE company_id = ? AND id = ?").get(COMPANY, id) as { assignee?: string } | undefined;
      check(`${turn.id}: #${id} belongs to ${employee}`, row?.assignee === employee, "got " + row?.assignee);
    }
    if (turn.expect?.match) check(`${turn.id}: says /${turn.expect.match}/`, new RegExp(turn.expect.match, "is").test(said), said.slice(0, 200));
    if (turn.expect?.notMatch) check(`${turn.id}: never says /${turn.expect.notMatch}/`, !new RegExp(turn.expect.notMatch, "is").test(said), said.slice(0, 200));
    if (turn.expect?.replyContains) {
      const needle = turn.expect.replyContains;
      check(`${turn.id}: reply mentions "${needle}"`, String(outcome.reply ?? "").toLowerCase().includes(needle.toLowerCase()), String(outcome.reply ?? "").slice(0, 120));
    }
  }

  if (!turns.some((t) => t.id === "emp-availability")) return finish();
  // Per-person memory: Maya's private availability is recalled for her and the manager, not for another tutor.
  const q = "Tuesday exam";
  const mayaViewer = { companyId: COMPANY, role: "employee" as const, employeeId: "ct-t1" };
  const managerViewer = { companyId: COMPANY, role: "manager" as const };
  const otherTutor = { companyId: COMPANY, role: "employee" as const, employeeId: "ct-t2" };
  const hits = (v: { companyId: string; role: string; employeeId?: string }) => {
    const r = rt.memory!.recall.search(v, q);
    return r.records.length + r.messages.length;
  };
  check("memory: Maya recalls her own availability", hits(mayaViewer) > 0);
  check("memory: manager recalls Maya's availability", hits(managerViewer) > 0);
  check("memory: another tutor cannot see Maya's availability", hits(otherTutor) === 0);

  finish();
}

function finish() {
  writeFileSync(join(out, "transcript.md"), md);
  rt.db.close();
  rmSync(dir, { recursive: true, force: true });

  if (config.llm.provider === "anthropic") console.log(spendSummary());
  process.stdout.write(`\nWrote ${join(out, "transcript.md")}\n`);
  if (failures.length) {
    process.stdout.write(`\n${failures.length} CHECK(S) FAILED:\n${failures.map((f) => `  - ${f}`).join("\n")}\n`);
    process.exit(1);
  }
  process.stdout.write(`\nAll checks passed.\n`);
  process.exit(0);
}

run();
