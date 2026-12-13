// pnpm review [--all] [--hard] [--id m042]
// Walks rows that are unreviewed or skipped (or every row with --all). For each:
//   a = accept the label as-is (marks it reviewed)
//   e = edit the label in $EDITOR (re-validated against zod), then mark it reviewed
//   s = skip for now (marks it skipped so you can return to it)
//   q = save and quit
// The file is saved after every decision, so quitting or crashing loses nothing.
import { expand, editor } from "@inquirer/prompts";
import { z } from "zod";
import { loadDataset, saveDataset, isHard, type DatasetRow } from "./dataset.js";
import { Entities, Intent } from "./schema.js";
import { weekdayLong } from "./time.js";

const EditableLabel = z.object({
  expected_intent: Intent,
  expected_entities: Entities,
  notes: z.string(),
});

const args = process.argv.slice(2);
const all = args.includes("--all");
const hardOnly = args.includes("--hard");
const idIdx = args.indexOf("--id");
const onlyId = idIdx >= 0 ? args[idIdx + 1] : undefined;

const c = {
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
  cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
};

function show(row: DatasetRow, pos: number, total: number): void {
  const e = row.expected_entities;
  const lines: string[] = [];
  if (e.dates.length) lines.push(`dates        ${e.dates.map((d) => `${d} (${weekdayLong(d).slice(0, 3)})`).join(", ")}`);
  if (e.start) lines.push(`start        ${e.start}`);
  if (e.end) lines.push(`end          ${e.end}`);
  if (e.minutes_late !== null) lines.push(`minutes_late ${e.minutes_late}`);
  if (e.shift_ref) lines.push(`shift_ref    ${e.shift_ref}`);
  if (e.coworker) lines.push(`coworker     ${e.coworker}`);
  for (const w of e.availability)
    lines.push(`availability ${w.available ? "CAN" : "CANNOT"} ${w.days.join(",")} ${w.start ?? "…"}-${w.end ?? "…"}`);
  if (e.secondary_intents.length) lines.push(`secondary    ${e.secondary_intents.join(", ")}`);

  const refDate = row.reference_datetime.slice(0, 10);
  console.log("\n" + c.dim("─".repeat(70)));
  console.log(
    `${c.dim(`[${pos}/${total}]`)} ${c.bold(row.id)}  ${row.sender_role}  ${c.dim(`sent ${weekdayLong(refDate)} ${row.reference_datetime}`)}  ${c.dim(row.label_status)}`,
  );
  console.log(`\n  ${c.cyan(`“${row.text}”`)}\n`);
  console.log(`  intent       ${c.bold(row.expected_intent)}`);
  for (const l of lines) console.log(`  ${l}`);
  if (row.notes) console.log(`  ${isHard(row) ? c.yellow("notes") : "notes"}        ${row.notes}`);
}

async function main(): Promise<void> {
  const rows = loadDataset();
  const queue = rows.filter(
    (r) =>
      (onlyId ? r.id === onlyId : all || r.label_status !== "reviewed") && (!hardOnly || isHard(r)),
  );
  const reviewed = rows.filter((r) => r.label_status === "reviewed").length;
  console.log(`${rows.length} rows, ${reviewed} reviewed. ${queue.length} in this session.`);

  for (const [i, row] of queue.entries()) {
    show(row, i + 1, queue.length);
    const action = await expand({
      message: "Label?",
      default: "a",
      choices: [
        { key: "a", name: "Accept", value: "accept" },
        { key: "e", name: "Edit in $EDITOR", value: "edit" },
        { key: "s", name: "Skip", value: "skip" },
        { key: "q", name: "Save and quit", value: "quit" },
      ],
    });
    if (action === "quit") break;
    if (action === "skip") row.label_status = "skipped";
    if (action === "accept") row.label_status = "reviewed";
    if (action === "edit") {
      const current = {
        expected_intent: row.expected_intent,
        expected_entities: row.expected_entities,
        notes: row.notes,
      };
      const text = await editor({
        message: "Edit label JSON (save and close the editor)",
        default: JSON.stringify(current, null, 2),
        postfix: ".json",
        validate: (s) => {
          try {
            const r = EditableLabel.safeParse(JSON.parse(s));
            return r.success ? true : z.prettifyError(r.error);
          } catch (err) {
            return `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`;
          }
        },
      });
      const next = EditableLabel.parse(JSON.parse(text));
      row.expected_intent = next.expected_intent;
      row.expected_entities = { ...next.expected_entities, dates: [...next.expected_entities.dates].sort() };
      row.notes = next.notes;
      row.label_status = "reviewed";
      show(row, i + 1, queue.length);
    }
    saveDataset(rows);
  }
  saveDataset(rows);
  const done = rows.filter((r) => r.label_status === "reviewed").length;
  console.log(`\nSaved. ${done}/${rows.length} reviewed.`);
}

main().catch((err: unknown) => {
  if (err instanceof Error && err.name === "ExitPromptError") {
    console.log("\nExited; progress saved.");
    return;
  }
  throw err;
});
