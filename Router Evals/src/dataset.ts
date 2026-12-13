import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { z } from "zod";
import { Entities, Intent } from "./schema.js";

export const DATASET_PATH = "data/messages.jsonl";

export const LabelStatus = z.enum(["unreviewed", "reviewed", "skipped"]);

export const DatasetRow = z.object({
  id: z.string(),
  text: z.string(),
  sender_role: z.enum(["employee", "owner"]),
  reference_datetime: z.string().datetime({ offset: true }),
  expected_intent: Intent,
  expected_entities: Entities,
  notes: z.string(),
  label_status: LabelStatus,
});
export type DatasetRow = z.infer<typeof DatasetRow>;

export function isHard(row: DatasetRow): boolean {
  return row.notes.startsWith("[hard]");
}

export function loadDataset(path: string = DATASET_PATH): DatasetRow[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((line, i) => {
      const parsed = DatasetRow.safeParse(JSON.parse(line));
      if (!parsed.success) {
        throw new Error(`${path}:${i + 1} invalid row: ${z.prettifyError(parsed.error)}`);
      }
      return parsed.data;
    });
}

/** Atomic write so a crash mid-review never truncates the dataset. */
export function saveDataset(rows: DatasetRow[], path: string = DATASET_PATH): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  renameSync(tmp, path);
}
