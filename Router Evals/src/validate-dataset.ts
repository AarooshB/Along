// pnpm validate: schema-check every row and print label review progress.
import { loadDataset, isHard } from "./dataset.js";

const rows = loadDataset();
const ids = new Set<string>();
for (const r of rows) {
  if (ids.has(r.id)) throw new Error(`duplicate id ${r.id}`);
  ids.add(r.id);
}
const count = (s: string) => rows.filter((r) => r.label_status === s).length;
console.log(
  `${rows.length} rows valid | reviewed ${count("reviewed")} | unreviewed ${count("unreviewed")} | skipped ${count("skipped")} | hard ${rows.filter(isHard).length}`,
);
