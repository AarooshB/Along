/**
 * Files a single agent turn created, as lightweight references for a messaging channel to send.
 * Shared by the Photon manager API and the iMessage channel so both compute attachments one way.
 */
import type { AgentTurnResult } from "../harness/types";
import { artifactRefSchema } from "./workspace";

/** A workspace file to send after the reply. Bytes are fetched separately, scoped to the reader. */
export interface Attachment {
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
}

/**
 * The distinct artifacts a turn produced: every tool call that succeeded with an artifact result,
 * deduped by id. A failed or non-artifact call contributes nothing.
 */
export function turnAttachments(result: Pick<AgentTurnResult, "toolResults">): Attachment[] {
  const files = new Map<string, Attachment>();
  for (const call of result.toolResults) {
    if (!call.ok || call.resultKind !== "artifact" || call.status === "failed") continue;
    const parsed = artifactRefSchema.safeParse(call.output);
    if (parsed.success) files.set(parsed.data.id, { id: parsed.data.id, name: parsed.data.name, mimeType: parsed.data.mimeType });
  }
  return [...files.values()];
}
