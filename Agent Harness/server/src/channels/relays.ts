/**
 * Relay directives a turn produced: each `message_person` call that resolved to a reachable person.
 * The channel sends each into that person's own thread after the reply (see docs/imessage-channel.md).
 */
import type { AgentTurnResult } from "../harness/types";

export interface Outbound {
  toPhone: string;
  text: string;
}

export function turnRelays(result: Pick<AgentTurnResult, "toolResults">): Outbound[] {
  const out = new Map<string, Outbound>();
  for (const call of result.toolResults) {
    if (!call.ok || call.resultKind !== "relay") continue;
    const o = call.output as { delivered?: unknown; toPhone?: unknown; text?: unknown };
    if (o?.delivered === true && typeof o.toPhone === "string" && typeof o.text === "string") {
      out.set(`${o.toPhone}\n${o.text}`, { toPhone: o.toPhone, text: o.text });
    }
  }
  return [...out.values()];
}
