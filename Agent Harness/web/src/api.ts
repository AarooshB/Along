// Types are imported straight from the server so the UI can't drift from the API.
import type { AgentTurnResult, ToolExecutionResult } from "../../server/src/harness/types";
import type { ToolApprovalResolution } from "../../server/src/harness/approvalCommands";
import type { ArtifactRef } from "../../server/src/business/workspace";
import type { Actor, CompanyProfile, CompanySummary, ScheduleDraft, SchedulePlan, ScheduleRequest, ScheduleResult, Ticket } from "../../server/src/contracts";

export type { AgentTurnResult, ToolExecutionResult, CompanyProfile, CompanySummary, ScheduleDraft, Ticket, Actor };
export type { ArtifactRef };
export type { TraceEvent } from "../../server/src/harness/types";
export type { ScheduleResult } from "../../server/src/contracts";
import type { IntakeMessageInput, IntakeMode, IntakeResult } from "../../server/src/scheduling/intake/types";
export type { ExtractedConstraint, IntakeMessageInput, IntakeMode, IntakeResult } from "../../server/src/scheduling/intake/types";
import type { ImessageInbound, ImessageOutcome } from "../../server/src/channels/imessageGateway";
import type { StaffText } from "../../server/src/channels/staffTexts";
export type { ImessageInbound, ImessageOutcome, StaffText };
import type { CoverageRequest, GroupMember, GroupPrompt } from "../../server/src/bots/store";
export type { CoverageRequest, GroupMember, GroupPrompt };

/** GET /api/groups/:conversationId/coverage: the personal assistants in one group chat. */
export interface GroupCoverage {
  enabled: boolean;
  members: GroupMember[];
  coverage: CoverageRequest[];
  prompts: GroupPrompt[];
  messages: { seq: number; coverageId?: number; fromBot: string; kind: string; text: string; createdAt: string }[];
}
import type { ConsolidationReport, Digest, MemoryRecord, TranscriptMessage } from "../../server/src/memory/types";
import type { ConversationSummary } from "../../server/src/memory/transcript";
export type { ConsolidationReport, ConversationSummary, Digest, MemoryRecord, TranscriptMessage };

/** POST /api/schedules/intake: turn a manager message or a group text thread into scheduling constraints. */
export interface ScheduleIntakeBody {
  mode?: IntakeMode;
  /** Single message, or a pasted thread export ("Name: message" per line). */
  text?: string;
  /** Structured thread messages (alternative to `text`). */
  messages?: IntakeMessageInput[];
  weekStart?: string;
  periodEnd?: string;
  /** Let the model read messages the rules could not explain. */
  useModel?: boolean;
}

/** POST /api/schedules/intake/generate */
export interface IntakeGenerateBody {
  intake: IntakeResult;
  /** needs_confirmation constraints the manager accepted. */
  confirmedConstraintIds?: string[];
}

export interface IntakeGenerateResponse {
  request: ScheduleRequest;
  schedule: ScheduleResult;
  dropped: { id: string; reason: string }[];
}

export interface ToolInfo {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  agentParameters?: Record<string, unknown>;
  allowedRoles: string[] | null;
  mutating: boolean;
  available?: boolean;
  resultKind?: string;
  examples: { label: string; input: unknown }[];
}

export interface Health {
  ok: boolean;
  llm: { name: string; ok: boolean; message: string; model?: string; host?: string };
  tools: string[];
  profileContextMode: "full" | "tool";
  adapters: { action: string; memory: string };
  businessEnabled?: boolean;
}

export interface ProfileResponse {
  profile: CompanyProfile;
  missingFields: string[];
}

export class PlaygroundAccessError extends Error {
  constructor(readonly code: "business_api_unauthorized" | "business_api_unconfigured") {
    super(code === "business_api_unauthorized" ? "Playground access token required." : "Set BUSINESS_API_TOKEN to open the business playground.");
  }
}

// Keep the operator token in this tab's memory. Reloading the tab clears it.
let playgroundAccessToken = "";
export function setPlaygroundAccessToken(token: string): void {
  playgroundAccessToken = token.trim();
}

function playgroundFetch(path: string, init?: RequestInit & { userId?: string }): Promise<Response> {
  return fetch(path, {
    ...init,
    headers: {
      "content-type": "application/json",
      ...(playgroundAccessToken ? { authorization: `Bearer ${playgroundAccessToken}` } : {}),
      ...(init?.userId ? { "x-user-id": init.userId } : {}),
      ...(init?.headers ?? {}),
    },
  });
}

async function request<T>(path: string, init?: RequestInit & { userId?: string }): Promise<{ status: number; body: T }> {
  const res = await playgroundFetch(path, init);
  const text = await res.text();
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    throw new Error(`Server returned non-JSON (${res.status}): ${text.slice(0, 200)}`);
  }
  if (body && typeof body === "object" && "code" in body &&
      (body.code === "business_api_unauthorized" || body.code === "business_api_unconfigured")) {
    throw new PlaygroundAccessError(body.code);
  }
  return { status: res.status, body: body as T };
}

const ok = <T>(r: { status: number; body: T }) => {
  if (r.status >= 400) throw new Error((r.body as { error?: string })?.error ?? `HTTP ${r.status}`);
  return r.body;
};

export const api = {
  health: () => request<Health>("/api/health").then(ok),
  tools: () => request<ToolInfo[]>("/api/tools").then(ok),
  artifacts: (userId: string) => request<ArtifactRef[]>("/api/business/artifacts", { userId }).then(ok),
  uploadArtifact: (userId: string, file: File) => request<ArtifactRef>("/api/business/artifacts", {
    method: "POST", userId, body: file,
    headers: { "content-type": "application/octet-stream", "x-artifact-name": encodeURIComponent(file.name) },
  }).then(ok),
  downloadArtifact: async (userId: string, id: string) => {
    const response = await playgroundFetch(`/api/business/artifacts/${encodeURIComponent(id)}`, { userId });
    if (!response.ok) throw new Error(`The file could not be downloaded (HTTP ${response.status}).`);
    return response.blob();
  },
  companies: () => request<CompanySummary[]>("/api/companies").then(ok),
  identities: () => request<Actor[]>("/api/identities").then(ok),
  createCompany: (businessName: string, timezone: string) =>
    request<{ profile: CompanyProfile; manager: Actor }>("/api/companies", {
      method: "POST",
      body: JSON.stringify({ businessName, timezone }),
    }).then(ok),
  profile: (userId: string) => request<ProfileResponse>("/api/company-profile", { userId }).then(ok),
  saveProfile: (userId: string, profile: unknown) =>
    request<ProfileResponse>("/api/company-profile", { method: "PUT", userId, body: JSON.stringify({ profile }) }).then(ok),
  tickets: (userId: string) => request<Ticket[]>("/api/tickets", { userId }).then(ok),
  scheduleInputs: (userId: string, period: Pick<ScheduleRequest, "weekStart" | "periodEnd">) => {
    const params = new URLSearchParams();
    if (period.weekStart) params.set("weekStart", period.weekStart);
    if (period.periodEnd) params.set("periodEnd", period.periodEnd);
    return request<SchedulePlan>(`/api/schedules/inputs?${params}`, { userId }).then(ok);
  },
  scheduleIntake: (userId: string, body: ScheduleIntakeBody) =>
    request<IntakeResult>("/api/schedules/intake", { method: "POST", userId, body: JSON.stringify(body) }).then(ok),
  generateFromIntake: (userId: string, body: IntakeGenerateBody) =>
    request<IntakeGenerateResponse>("/api/schedules/intake/generate", {
      method: "POST",
      userId,
      body: JSON.stringify(body),
    }).then(ok),
  schedules: (userId: string) => request<ScheduleDraft[]>("/api/schedules", { userId }).then(ok),
  chat: (userId: string, sessionId: string, message: string) =>
    request<AgentTurnResult & { error?: string }>("/api/chat", {
      method: "POST",
      body: JSON.stringify({ userId, sessionId, message }),
    }).then((r) => {
      if (r.status !== 200 && r.status !== 502) throw new Error(r.body?.error ?? `HTTP ${r.status}`);
      return r.body;
    }),
  /** Playground iMessage simulator: the same handler the Photon Interaction Engine calls. */
  imessage: (body: ImessageInbound) =>
    request<ImessageOutcome>("/api/playground/imessage", { method: "POST", body: JSON.stringify(body) }).then(ok),
  imessageContacts: (companyId: string) =>
    request<{ phone: string; actor: Actor }[]>(`/api/playground/imessage/contacts?companyId=${encodeURIComponent(companyId)}`).then(ok),
  staffTexts: (userId: string) => request<StaffText[]>("/api/staff-texts", { userId }).then(ok),
  groupCoverage: (userId: string, conversationId: string) =>
    request<GroupCoverage>(`/api/groups/${encodeURIComponent(conversationId)}/coverage`, { userId }).then(ok),
  conversations: (userId: string, prefix = "") =>
    request<ConversationSummary[]>(`/api/conversations?prefix=${encodeURIComponent(prefix)}`, { userId }).then(ok),
  conversationMessages: (userId: string, conversationId: string) =>
    request<TranscriptMessage[]>(`/api/conversations/${encodeURIComponent(conversationId)}/messages`, { userId }).then(ok),
  memory: (userId: string) =>
    request<{ enabled: boolean; records: MemoryRecord[]; digests: Digest[] }>("/api/memory", { userId }).then(ok),
  consolidateMemory: (userId: string) =>
    request<ConsolidationReport>("/api/memory/consolidate", { method: "POST", userId }).then(ok),
  resetChat: (userId: string, sessionId: string) =>
    request("/api/chat/reset", { method: "POST", body: JSON.stringify({ userId, sessionId }) }),
  callTool: (userId: string, name: string, args: unknown, idempotencyKey?: string) =>
    request<ToolExecutionResult>(`/api/tools/${encodeURIComponent(name)}`, {
      method: "POST",
      userId,
      body: JSON.stringify(args),
      headers: idempotencyKey ? { "idempotency-key": idempotencyKey } : undefined,
    }),
  decideToolApproval: (userId: string, action: "APPROVE" | "CANCEL", token: string) =>
    request<ToolApprovalResolution & { error?: string }>("/api/tools/approvals", {
      method: "POST", userId, body: JSON.stringify({ command: `${action} ${token}` }),
    }),
};

export const scheduleStatusLabel: Record<ScheduleResult["status"], string> = {
  feasible: "Feasible",
  infeasible: "Infeasible",
  timeout: "Timed out",
  error: "Solver error",
  search_limit_reached: "Search limit reached",
  too_large: "Too large",
};
