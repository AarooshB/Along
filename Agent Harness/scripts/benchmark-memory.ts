/**
 * Offline long-term memory benchmark. Uses a throwaway database, a fictional team and a fixed clock.
 * Run from Agent Harness with ./node_modules/.bin/tsx scripts/benchmark-memory.ts
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Actor } from "../server/src/contracts";
import { openDatabase } from "../server/src/local/db";
import { LocalDirectory } from "../server/src/local/localDirectory";
import { loadCompanySeed } from "../server/src/local/seeds";
import { SqliteCompanyProfileService } from "../server/src/local/sqliteCompanyProfileService";
import { LongTermMemory } from "../server/src/memory";
import type { RecallViewer } from "../server/src/memory/recall";
import { createSearchMemoryTool } from "../server/src/tools/searchMemoryTool";

const now = new Date("2026-11-18T18:00:00Z");
const clock = () => now;
const days = process.argv.includes("--stress") ? 3 * 365 : 365;
const seed = loadCompanySeed("server/data/companies/harbor-lane-cafe.json");
const { timezone, companyId } = seed.profile;
const owner: Actor = { ...seed.testUsers.find((u) => u.role === "manager")!, companyId, level: "owner" };
const lena: Actor = { ...seed.testUsers.find((u) => u.role === "employee")!, companyId };
const priya: Actor = { userId: "priya", displayName: "Priya Patel", role: "employee", employeeId: "cafe-3", companyId };
const group = { channel: "imessage", conversationId: "downtown" };
const room = { ...owner, group };
const dir = mkdtempSync(join(tmpdir(), "along-eval-memory-"));

function restart() {
  const db = openDatabase(join(dir, "year.db"));
  const employees = new LocalDirectory(db);
  employees.seed([seed]);
  const companyProfile = new SqliteCompanyProfileService(db, clock);
  companyProfile.seed([seed.profile]);
  const memory = new LongTermMemory({ db, clock, employees, companyProfile, defaultTimezone: timezone, autoConsolidate: false });
  return { db, memory };
}

let { db, memory } = restart();
let id = 0;
function send(actor: Actor, text: string, ago: number, options: {
  inGroup?: string; session?: string; channel?: string; reply?: string; minute?: number; replay?: boolean;
} = {}) {
  const event = {
    channel: options.channel ?? "imessage",
    conversationId: options.inGroup ?? options.session ?? actor.userId,
    actor, text, reply: options.reply, messageId: `text-${++id}`,
    chatType: options.inGroup ? "group" as const : "dm" as const,
    sentAt: new Date(now.getTime() - ago * 86_400_000 + (options.minute ?? 0) * 60_000).toISOString(),
  };
  memory.recordExchange(event);
  if (options.replay) memory.recordExchange(event);
}

// Twenty distinctive notes interleaved with a year's routine check-ins and the same common words.
const subjects = [
  "alpine", "birch", "ceramic", "dahlia", "ember", "fennel", "garden", "harbor", "iris", "juniper",
  "kettle", "lagoon", "maple", "navy", "orchard", "peony", "quartz", "raven", "sequoia", "timber",
];
const routine = [
  "Pastry order is ready for pickup at the front desk.",
  "Invoice goes in the binder after the truck arrives.",
  "Inventory count finished before the morning rush.",
  "Please check pastry boxes at the side entrance.",
  "Everything looked good at the afternoon handoff.",
  "Milk delivery came in before lunch.",
  "Thanks for helping with the coffee cart.",
  "Receipt in the usual place next to the register.",
];
const check: Record<string, boolean> = {};
const elapsed = (start: number) => Math.round(performance.now() - start);
function stats(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p: number) => Number(sorted[Math.floor((values.length - 1) * p)].toFixed(2));
  return { median: at(0.5), p95: at(0.95), max: at(1) };
}
function search(viewer: RecallViewer, q: string) {
  return memory.recall.search(viewer, q, { now, timezone });
}
function prompt(query: string, viewer: RecallViewer = room) {
  return memory.recall.render(viewer, { now, timezone, conversationId: viewer.group?.conversationId ?? "current-dm", query });
}

try {
  const importStart = performance.now();
  for (const [i, topic] of subjects.entries()) {
    send(lena, `Pastry ${topic} paperwork belongs in the violet binder, drawer ${100 + i}.`, days - i * 7, {
      session: `old-shift-${i}`, replay: true,
    });
  }
  send(lena, "The projector remote is under the amber tray.", days - 1, { inGroup: "downtown" });
  send(priya, "The second projector key went to café Mélanie.", days - 2, { inGroup: "downtown" });
  send(owner, "I prefer mossgreen envelopes for payroll.", days - 3);
  send(priya, "I prefer glacierblue envelopes for payroll.", days - 4);
  send(owner, "I like topaz envelopes for payroll.", days - 5, { inGroup: "uptown" });
  send(priya, "I love silver envelopes for payroll.", days - 6, { inGroup: "downtown" });
  send({ ...owner, companyId: "another-cafe" }, "Use vermilion envelopes for payroll.", 5);
  send(lena, "This inventory receipt belongs to order 5237.", days - 6, { inGroup: "downtown" });

  let consolidationMs = 0;
  for (let day = days; day > 0; day--) {
    db.transaction(() => {
      for (let i = 0; i < 36; i++) {
        const actor = [priya, lena, owner][i % 3];
        const where = i % 4 === 0 ? {} : { inGroup: i % 4 === 1 ? "uptown" : "downtown" };
        send(actor, `${routine[(day + i) % routine.length]} Shift ${day}-${i}`, day, {
          ...where, minute: i + 1, reply: i % 5 === 0 ? "Got it." : undefined,
        });
      }
      if (day % 7 === 0) {
        send(lena, "I can't work Saturday", day, { minute: 40 });
        send(lena, "Actually I can work Saturday after all", day, { minute: 60 });
      }
      send(priya, "The kitchen scale is broken", day, { inGroup: "downtown", minute: 70 });
      send(priya, "Fixed the kitchen scale", day, { inGroup: "downtown", minute: 80 });
    })();
    if (day === 183 || day === 1) {
      const start = performance.now();
      await memory.consolidate(companyId);
      consolidationMs += elapsed(start);
      db.close();
      ({ db, memory } = restart());
    }
  }
  const elapsedImport = elapsed(importStart);

  // The late report, repeated gateway delivery and two independent preferences must survive the restart.
  send(priya, "The kitchen scale is broken", 1, { inGroup: "downtown", minute: 75, replay: true });
  send(lena, "I prefer handwritten receipts", 0, { minute: -30 });
  send(lena, "I prefer gluten-free lunches", 0, { minute: -15 });
  send(lena, "The autumn festival budget was revised in September.", 50);
  send(lena, "The autumn festival budget was approved in October.", 30);
  const oneStart = performance.now();
  const delta = await memory.consolidate(companyId);
  const incrementalMs = elapsed(oneStart);
  db.close();
  ({ db, memory } = restart());

  const notes = subjects.map((s) => `pastry ${s}`);
  const raw = notes.filter((q, i) => search(lena, q).messages[0]?.text.includes(`drawer ${100 + i}`));
  const automatic = notes.filter((q, i) => prompt(q, lena).includes(`drawer ${100 + i}`));
  check["specific old receipt ranks first"] = raw.length === subjects.length;
  check["old evidence available without another model call"] = automatic.length === subjects.length;
  check["numeric ID"] = search(owner, "inventory 5237").messages[0]?.text.includes("5237");
  check["typo in transcript"] = search(room, "projectro").messages.some((m) => m.text.includes("amber"));
  check["accent-insensitive"] = search(room, "melanie").messages[0]?.text.includes("Mélanie");
  check["calendar month"] = search(lena, "autumn festival last month").messages.length === 1;
  check["multiple speakers in one group"] = search(owner, "projector").messages.filter((m) => m.text.includes("projector")).length === 2;
  const audience = JSON.stringify(search(room, "payroll envelopes")) + prompt("payroll envelopes");
  check["group boundary"] = audience.includes("silver") && !/topaz|mossgreen|glacierblue|vermilion/.test(audience);
  check["private staff and other tenant"] = !/glacierblue|vermilion|mossgreen/.test(JSON.stringify(search(lena, "payroll envelopes")));
  check["manager can read staff"] = JSON.stringify(search(owner, "payroll envelopes")).includes("glacierblue");
  check["separate preferences"] = ["handwritten", "gluten-free"].every((term) =>
    search(lena, term).records.some((r) => r.facts.some((f) => f.status === "current" && f.text.includes(term))));
  check["late report loses to newer fix"] = search(room, "kitchen scale").records[0]?.facts[0].text.includes("Fixed");
  check["replays and cursors"] = delta.messages === 5 && (await memory.consolidate(companyId)).messages === 0;
  const missing = search(owner, "xylophone");
  check["abstention"] = missing.messages.length + missing.records.length === 0;

  const queries = [...notes, "projector remote", "inventory 5237", "kitchen scale", "pastry yesterday",
    "last month invoice", "pastry", "inventory yesterday", "xylophone", "where are the payroll envelopes", "open tomorrow"];
  const tool = createSearchMemoryTool(memory.recall, async () => timezone);
  const searchTimes: number[] = [], renderTimes: number[] = [], renderLengths: number[] = [], toolLengths: number[] = [];
  for (let round = 0; round < 3; round++) for (const query of queries) {
    const start = performance.now();
    const result = search(owner, query);
    searchTimes.push(performance.now() - start);
    const renderStart = performance.now();
    renderLengths.push(prompt(query).length);
    renderTimes.push(performance.now() - renderStart);
    toolLengths.push(tool.formatForModel!(result).length);
  }
  const counts = db.prepare(`SELECT count(*) AS messages, count(DISTINCT conversation_id) AS chats,
                            sum(length(text)) AS textChars FROM channel_messages WHERE company_id = ?`).get(companyId);
  console.log(JSON.stringify({
    days, counts, importMs: elapsedImport - consolidationMs, consolidationMs, incrementalMs,
    needleAt1: `${raw.length}/${subjects.length}`, automaticRecall: `${automatic.length}/${subjects.length}`,
    checksPassed: Object.values(check).filter(Boolean).length, checksTotal: Object.keys(check).length,
    failed: Object.keys(check).filter((k) => !check[k]), queries: searchTimes.length,
    searchMs: stats(searchTimes), renderMs: stats(renderTimes),
    promptMemoryChars: stats(renderLengths), searchToolChars: stats(toolLengths),
  }, null, 2));
  if (!Object.values(check).every(Boolean)) process.exitCode = 1;
} finally {
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
