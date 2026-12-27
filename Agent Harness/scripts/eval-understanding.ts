/**
 * How well does the real model read texts? Runs the interpreter alone (no actions) over
 * bench/understanding/cases.json. `dev` cases may be used to tune the instructions; `holdout` may not.
 *
 *   npx tsx scripts/eval-understanding.ts [--split dev|holdout] [--repeat n]
 */
import { readFileSync } from "node:fs";
import { config } from "../server/src/config";
import { spent } from "../server/src/llm/anthropicClient";
import { createLLM } from "../server/src/llm/createLLM";
import { ModelInterpreter } from "../server/src/understanding/interpret";
import type { Act, InterpretInput, Understanding } from "../server/src/understanding/types";

interface Case {
  split: string; sender: string; text: string; expect: (Partial<Record<keyof Act, string>> & { intent: string })[]; topic?: string;
  recent?: InterpretInput["recent"]; waiting?: InterpretInput["waitingForSender"]; asked?: InterpretInput["askedBySender"]; tasks?: InterpretInput["tasks"];
}
const flag = (name: string) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const cases = (JSON.parse(readFileSync("bench/understanding/cases.json", "utf8")) as Case[]).filter((c) => !flag("--split") || c.split === flag("--split"));
const interpreter = new ModelInterpreter(createLLM(config, { precise: true }), { timeoutMs: 60_000, log: console.error });
const team = ["Alex Morgan", "Jamie Fox", "Maya Patel", "Jordan Kim", "Priya Shah", "Lucas Rivera", "Emma Chen", "Noah Williams", "Ava Johnson", "Ethan Brooks"];
const norm = (s: string) => s.toLowerCase().replace(/[‘’]/g, "'");

function problems(c: Case, got: Understanding | null): string[] {
  if (!got) return ["no reading"];
  const left = [...got.acts];
  const out: string[] = [];
  for (const want of c.expect) {
    const fits = (a: Act) => Object.entries(want).every(([k, v]) => k === "intent" ? v!.split("|").includes(a.intent)
      : v!.split("|").some((o) => norm(a[k as keyof Act]).includes(o)) || (k === "person" && v === "me" && ["", norm(c.sender)].some((s) => norm(a.person).split(" ")[0] === s)));
    const i = left.findIndex(fits);
    if (i < 0) out.push(`missing ${JSON.stringify(want)}`); else left.splice(i, 1);
  }
  const extra = left.filter((a) => a.intent !== "other");
  if (extra.length) out.push(`extra ${extra.map((a) => a.intent).join(",")}`);
  if (c.topic && got.topic !== c.topic) out.push(`topic ${got.topic}`);
  return out;
}

const repeat = Number(flag("--repeat") ?? 1);
const score = new Map<string, { ok: number; soft: number; n: number }>();
const times: number[] = [];
for (let r = 0; r < repeat; r++) for (const c of cases) {
  const t = performance.now();
  const got = await interpreter.interpret({
    text: c.text, sender: { name: c.sender, level: c.sender === "Alex" ? "owner" : "staff" }, managers: ["Alex"], team,
    recent: c.recent ?? [], waitingForSender: c.waiting ?? [], askedBySender: c.asked ?? [], tasks: c.tasks ?? [],
  });
  times.push(performance.now() - t);
  const bad = problems(c, got);
  const s = score.get(c.split) ?? { ok: 0, soft: 0, n: 0 };
  s.n++; if (!bad.length) s.ok++; if (bad.every((b) => b.startsWith("topic"))) s.soft++;
  score.set(c.split, s);
  if (bad.length) console.log(`✖ [${c.split}] ${c.sender}: ${c.text}\n    ${bad.join("; ")}\n    got ${JSON.stringify(got)}`);
}
times.sort((a, b) => a - b);
for (const [split, s] of score) console.log(`${split}: ${s.ok}/${s.n} fully right, ${s.soft}/${s.n} right action (topic aside)`);
console.log(`median ${Math.round(times[times.length >> 1])}ms, p95 ${Math.round(times[Math.floor(times.length * 0.95)])}ms`);
console.log(`spent $${spent.usd.toFixed(5)} over ${spent.calls} calls (${spent.input} in, ${spent.cacheRead} cached, ${spent.output} out)`);
