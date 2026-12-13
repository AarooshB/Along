import { readFileSync } from "node:fs";
import type { DatasetRow } from "./dataset.js";
import { TENANT_TZ, weekdayLong } from "./time.js";

export const SYSTEM_PROMPT_PATH = "prompts/router.md";

export function loadSystemPrompt(): string {
  return readFileSync(SYSTEM_PROMPT_PATH, "utf8");
}

/** Per-message user turn. The system prompt stays byte-identical across messages and models. */
export function userMessage(row: Pick<DatasetRow, "text" | "reference_datetime" | "sender_role">): string {
  return [
    `reference_datetime: ${row.reference_datetime} (${weekdayLong(row.reference_datetime.slice(0, 10))})`,
    `timezone: ${TENANT_TZ}`,
    `sender_role: ${row.sender_role}`,
    `message: ${row.text}`,
  ].join("\n");
}
