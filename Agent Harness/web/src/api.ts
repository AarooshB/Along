// Types are imported straight from the server so the UI can't drift from the API.
import type { AgentTurnResult, ToolExecutionResult } from "../../server/src/harness/types";
import type { CompanyProfile, ScheduleDraft, Ticket } from "../../server/src/contracts";

export type { AgentTurnResult, ToolExecutionResult, CompanyProfile, ScheduleDraft, Ticket };
export type { TraceEvent } from "../../server/src/harness/types";
export type { ScheduleResult } from "../../server/src/contracts";

export interface ToolInfo {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  resultKind?: string;
  examples: { label: string; input: unknown }[];
}

export interface Health {
  ok: boolean;
  llm: { name: string; ok: boolean; message: string; model?: string; host?: string };
  tools: string[];
}

async function request<T>(path: string, init?: RequestInit): Promise<{ status: number; body: T }> {
  const res = await fetch(path, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
  const text = await res.text();
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    throw new Error(`Server returned non-JSON (${res.status}): ${text.slice(0, 200)}`);
  }
  return { status: res.status, body: body as T };
}

export const api = {
  health: () => request<Health>("/api/health").then((r) => r.body),
  tools: () => request<ToolInfo[]>("/api/tools").then((r) => r.body),
  tickets: () => request<Ticket[]>("/api/tickets").then((r) => r.body),
  schedules: () => request<ScheduleDraft[]>("/api/schedules").then((r) => r.body),
  chat: (sessionId: string, message: string) =>
    request<AgentTurnResult>("/api/chat", {
      method: "POST",
      body: JSON.stringify({ sessionId, message }),
    }).then((r) => r.body),
  resetChat: (sessionId: string) =>
    request("/api/chat/reset", { method: "POST", body: JSON.stringify({ sessionId }) }),
  callTool: (name: string, args: unknown) =>
    request<ToolExecutionResult>(`/api/tools/${encodeURIComponent(name)}`, {
      method: "POST",
      body: JSON.stringify(args),
    }),
};
