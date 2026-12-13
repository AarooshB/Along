/**
 * HTTP clients for the real Action Engine and Memory Engine. They implement the
 * same contracts as the local mocks, so switching is a config change:
 *
 *   ACTION_ENGINE_MODE=http ACTION_ENGINE_URL=http://localhost:4001
 *   MEMORY_ENGINE_MODE=http MEMORY_ENGINE_URL=http://localhost:4002
 *
 * Wire format (documented in docs/architecture.md):
 *   - every path is scoped: /v1/companies/{companyId}/...
 *   - headers: X-Actor-User-Id, X-Actor-Role, X-Request-Id, Authorization: Bearer <ENGINE_API_KEY>
 *   - errors:  HTTP 4xx/5xx with body { "error": { "code": ServiceErrorCode, "message": string } }
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import type { AppConfig } from "../../config";
import type {
  CompanyProfile,
  CompanyProfilePatch,
  CompanyProfileService,
  CompanySummary,
  CreateTicketInput,
  CreateTicketResult,
  Employee,
  EmployeeDirectory,
  EmployeeMatch,
  ListTicketsInput,
  ScheduleDraft,
  SchedulePlan,
  ScheduleRequest,
  ScheduleResult,
  SchedulingService,
  ServiceContext,
  Ticket,
  TicketService,
  UpdateTicketInput,
} from "../../contracts";
import { isServiceErrorCode, ServiceError, type ServiceErrorCode } from "../../contracts/errors";
import { companyProfileSchema, createTicketResultSchema, employeeSchema, ticketSchema } from "../../contracts/schemas";
import {
  scheduleDraftSchema, schedulePlanSchema, scheduleResultSchema, solverValidationSchema,
  type SolverValidationResult,
} from "../../contracts/schedulingSchemas";
import { matchEmployee } from "../../local/localDirectory";

export interface HttpClientOptions {
  baseUrl: string;
  apiKey?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const STATUS_TO_CODE: Record<number, ServiceErrorCode> = {
  400: "invalid_input",
  401: "permission_denied",
  403: "permission_denied",
  404: "not_found",
  409: "conflict",
  422: "invalid_input",
};

export class EngineHttpClient {
  private readonly fetchImpl: typeof fetch;
  constructor(private readonly opts: HttpClientOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async request<T>(
    ctx: ServiceContext,
    method: string,
    path: string,
    body?: unknown,
    extraHeaders: Record<string, string> = {},
  ): Promise<{ status: number; data: T | null }> {
    if (!this.opts.baseUrl) throw new ServiceError("unavailable", "Engine URL is not configured.");
    const url = `${this.opts.baseUrl.replace(/\/$/, "")}/v1/companies/${encodeURIComponent(ctx.companyId)}${path}`;
    let res: Response;
    let text: string;
    try {
      res = await this.fetchImpl(url, {
        method,
        headers: {
          "content-type": "application/json",
          "x-actor-user-id": ctx.actor.userId,
          "x-actor-role": ctx.actor.role,
          ...(ctx.actor.employeeId ? { "x-actor-employee-id": ctx.actor.employeeId } : {}),
          ...(ctx.requestId ? { "x-request-id": ctx.requestId } : {}),
          ...(this.opts.apiKey ? { authorization: `Bearer ${this.opts.apiKey}` } : {}),
          ...extraHeaders,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.any([AbortSignal.timeout(this.opts.timeoutMs ?? 10_000), ...(ctx.signal ? [ctx.signal] : [])]),
      });
      text = await res.text();
    } catch (err) {
      throw new ServiceError("unavailable", `Engine request failed (${method} ${path}): ${(err as Error).message}`);
    }
    let data: unknown = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        throw new ServiceError("unavailable", `Engine returned non-JSON (${res.status}) for ${method} ${path}`);
      }
    }
    if (!res.ok) {
      const err = (data as { error?: { code?: unknown; message?: unknown } } | null)?.error;
      const code = isServiceErrorCode(err?.code) ? err.code : STATUS_TO_CODE[res.status] ?? "unavailable";
      const message = typeof err?.message === "string"
        ? err.message
        : `Engine returned HTTP ${res.status} for ${method} ${path}`;
      throw new ServiceError(code, message);
    }
    return { status: res.status, data: data as T };
  }
}

const qs = (o: Record<string, unknown>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null) p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : "";
};

export class HttpSchedulingService implements SchedulingService {
  constructor(private readonly http: EngineHttpClient) {}

  private parseScoped<T extends { companyId?: string }>(ctx: ServiceContext, schema: z.ZodType<T>, data: unknown): T {
    const parsed = schema.safeParse(data);
    if (!parsed.success || parsed.data.companyId !== ctx.companyId) {
      throw new ServiceError("unavailable", "Action Engine returned an invalid or out-of-scope schedule response.");
    }
    return parsed.data;
  }

  private parseDraft(ctx: ServiceContext, data: unknown): ScheduleDraft {
    const draft = this.parseScoped(ctx, scheduleDraftSchema, data);
    if (draft.result.companyId !== undefined && draft.result.companyId !== ctx.companyId) {
      throw new ServiceError("unavailable", "Action Engine returned a draft result for a different company.");
    }
    return draft;
  }

  async generateSchedule(ctx: ServiceContext, request: ScheduleRequest): Promise<ScheduleResult> {
    const { data } = await this.http.request(ctx, "POST", "/schedules:generate", request,
      ctx.idempotencyKey ? { "idempotency-key": ctx.idempotencyKey } : {});
    return this.parseScoped(ctx, scheduleResultSchema, data);
  }

  async listDrafts(ctx: ServiceContext, limit = 10): Promise<ScheduleDraft[]> {
    const { data } = await this.http.request<unknown[]>(ctx, "GET", `/schedules/drafts${qs({ limit })}`);
    if (!Array.isArray(data)) throw new ServiceError("unavailable", "Action Engine returned an invalid drafts list.");
    return data.map((draft) => this.parseDraft(ctx, draft));
  }

  async getDraft(ctx: ServiceContext, scheduleId?: number): Promise<ScheduleDraft | null> {
    if (scheduleId === undefined) return (await this.listDrafts(ctx, 1))[0] ?? null;
    try {
      const { data } = await this.http.request(ctx, "GET", `/schedules/drafts/${scheduleId}`);
      const draft = this.parseDraft(ctx, data);
      if (draft.id !== scheduleId) {
        throw new ServiceError("unavailable", "Action Engine returned a different schedule draft.");
      }
      return draft;
    } catch (err) {
      if (err instanceof ServiceError && err.code === "not_found") return null;
      throw err;
    }
  }

  async validateDraft(ctx: ServiceContext, scheduleId?: number): Promise<SolverValidationResult> {
    const id = scheduleId ?? (await this.getDraft(ctx))?.id;
    if (id === undefined) throw new ServiceError("not_found", "No schedule draft for this company.");
    const { data } = await this.http.request(ctx, "POST", `/schedules/drafts/${id}/validate`);
    return this.parseScoped(ctx, solverValidationSchema, data);
  }

  async getInputs(ctx: ServiceContext, period: Pick<ScheduleRequest, "weekStart" | "periodEnd">): Promise<SchedulePlan> {
    const { data } = await this.http.request(ctx, "GET", `/schedules/inputs${qs(period)}`);
    return this.parseScoped(ctx, schedulePlanSchema, data);
  }
}

export class HttpTicketService implements TicketService {
  constructor(private readonly http: EngineHttpClient) {}

  private parse<T>(schema: z.ZodType<T>, data: unknown, matchesRequest: (value: T) => boolean): T {
    const parsed = schema.safeParse(data);
    if (!parsed.success || !matchesRequest(parsed.data)) {
      throw new ServiceError("unavailable", "Action Engine returned an invalid or out-of-scope ticket response.");
    }
    return parsed.data;
  }

  async createTicket(ctx: ServiceContext, input: CreateTicketInput): Promise<CreateTicketResult> {
    // The digest keeps ticket text in the JSON body and makes the retry key safe to send as a header.
    const key = createHash("sha256").update(JSON.stringify([
      ctx.companyId, ctx.idempotencyKey ?? ctx.requestId ?? "", input.title, input.assignee,
      input.dueDate ?? null, input.dueTime ?? null,
    ])).digest("hex");
    const { data } = await this.http.request(ctx, "POST", "/tickets", input, { "idempotency-key": key });
    return this.parse(createTicketResultSchema, data, ({ ticket }) => ticket.companyId === ctx.companyId);
  }
  async getTicket(ctx: ServiceContext, ticketId: number): Promise<Ticket | null> {
    try {
      const { data } = await this.http.request(ctx, "GET", `/tickets/${ticketId}`);
      return this.parse(ticketSchema, data, (ticket) => ticket.companyId === ctx.companyId && ticket.id === ticketId);
    } catch (err) {
      if (err instanceof ServiceError && err.code === "not_found") return null;
      throw err;
    }
  }
  async updateTicket(ctx: ServiceContext, input: UpdateTicketInput): Promise<Ticket | null> {
    const { ticketId, ...changes } = input;
    try {
      const { data } = await this.http.request(ctx, "PATCH", `/tickets/${ticketId}`, changes);
      return this.parse(ticketSchema, data, (ticket) => ticket.companyId === ctx.companyId && ticket.id === ticketId);
    } catch (err) {
      if (err instanceof ServiceError && err.code === "not_found") return null;
      throw err;
    }
  }
  async listTickets(ctx: ServiceContext, filter: ListTicketsInput = {}): Promise<Ticket[]> {
    const { data } = await this.http.request(ctx, "GET", `/tickets${qs({ ...filter })}`);
    return this.parse(z.array(ticketSchema), data, (tickets) => tickets.every((ticket) => ticket.companyId === ctx.companyId));
  }
}

export class HttpEmployeeDirectory implements EmployeeDirectory {
  constructor(private readonly http: EngineHttpClient) {}
  async listEmployees(ctx: ServiceContext): Promise<Employee[]> {
    const data = (await this.http.request<unknown>(ctx, "GET", "/employees")).data;
    const parsed = z.array(employeeSchema).safeParse(data ?? []);
    if (!parsed.success) throw new ServiceError("unavailable", "Action Engine returned an invalid employee list.");
    return parsed.data;
  }
  async resolveEmployee(ctx: ServiceContext, nameOrRole: string): Promise<EmployeeMatch> {
    return matchEmployee(await this.listEmployees(ctx), nameOrRole);
  }
}

export class HttpCompanyProfileService implements CompanyProfileService {
  constructor(private readonly http: EngineHttpClient) {}
  private parse(ctx: ServiceContext, data: unknown): CompanyProfile {
    const parsed = companyProfileSchema.safeParse(data);
    if (!parsed.success) {
      throw new ServiceError(
        "unavailable",
        `Memory Engine returned an invalid profile: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
      );
    }
    if (parsed.data.companyId !== ctx.companyId) {
      throw new ServiceError("unavailable", "Memory Engine returned a profile for a different company.");
    }
    return parsed.data;
  }
  async getCompanyProfile(ctx: ServiceContext): Promise<CompanyProfile | null> {
    try {
      return this.parse(ctx, (await this.http.request(ctx, "GET", "/profile")).data);
    } catch (err) {
      if (err instanceof ServiceError && err.code === "not_found") return null;
      throw err;
    }
  }
  async updateCompanyProfile(ctx: ServiceContext, patch: CompanyProfilePatch): Promise<CompanyProfile> {
    return this.parse(ctx, (await this.http.request(ctx, "PATCH", "/profile", patch)).data);
  }
  async replaceCompanyProfile(ctx: ServiceContext, profile: CompanyProfile): Promise<CompanyProfile> {
    return this.parse(ctx, (await this.http.request(ctx, "PUT", "/profile", profile)).data);
  }
  async listCompanies(): Promise<CompanySummary[]> {
    // Not tenant-scoped; only used by the playground. Real deployments may not expose it.
    return [];
  }
}

export function createHttpServices(config: AppConfig, fetchImpl?: typeof fetch) {
  const action = new EngineHttpClient({
    baseUrl: config.adapters.actionEngineUrl,
    apiKey: config.adapters.apiKey,
    timeoutMs: config.adapters.timeoutMs,
    fetchImpl,
  });
  const memory = new EngineHttpClient({
    baseUrl: config.adapters.memoryEngineUrl,
    apiKey: config.adapters.apiKey,
    timeoutMs: config.adapters.timeoutMs,
    fetchImpl,
  });
  return {
    scheduling: new HttpSchedulingService(action),
    tickets: new HttpTicketService(action),
    employees: new HttpEmployeeDirectory(action),
    companyProfile: new HttpCompanyProfileService(memory),
  };
}
