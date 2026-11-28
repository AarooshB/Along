import type { z } from "zod";
import type { Employee, OperatingHoursEntry, RoleRequirement, ServiceContext, Shift } from "../../contracts";
import { ServiceError, isServiceError } from "../../contracts/errors";
import {
  solverGenerationSchema, solverValidationSchema,
  type SolverAssignment, type SolverGeneration, type SolverValidationResult,
} from "../../contracts/schedulingSchemas";

type DateWindow = { date: string; start?: string; end?: string };
type AllowedWindow = { date?: string; start?: string; end?: string };

export interface SolverProblem {
  companyId: string;
  timezone: string;
  period: { startDate: string; endDate: string };
  operatingHours: OperatingHoursEntry[];
  employees: {
    employeeId: string;
    name: string;
    roles: string[];
    skills?: string[];
    maxWeeklyHours: number;
    minPreferredHours?: number;
    availability: Employee["availability"];
    approvedTimeOff?: Employee["approvedTimeOff"];
    preferredShifts?: Employee["preferredShifts"];
    undesiredShifts?: Employee["undesiredShifts"];
    unavailability?: DateWindow[];
    availabilityLimits?: AllowedWindow[];
  }[];
  shifts: (Omit<Shift, "id" | "requiredRoles"> & { shiftId: string; requirements?: RoleRequirement[] })[];
  constraints?: { minRestMinutes?: number; maxConsecutiveDays?: number };
}

interface Options {
  baseUrl: string;
  timeoutMs: number;
  apiKey?: string;
  fetchImpl?: typeof fetch;
}

export class SchedulingApi {
  constructor(private readonly options: Options) {}

  generate(ctx: ServiceContext, problem: SolverProblem): Promise<SolverGeneration> {
    return this.post(ctx, "/v1/schedules/generate", problem, problem, solverGenerationSchema);
  }

  validate(ctx: ServiceContext, problem: SolverProblem, assignments: SolverAssignment[]): Promise<SolverValidationResult> {
    return this.post(ctx, "/v1/schedules/validate", problem, { problem, assignments }, solverValidationSchema);
  }

  private async post<T extends SolverValidationResult>(
    ctx: ServiceContext, path: string, problem: SolverProblem, request: unknown, schema: z.ZodType<T>,
  ): Promise<T> {
    const start = performance.now();
    let status: number | undefined;
    let response: unknown;
    let error: string | undefined;
    try {
      const res = await (this.options.fetchImpl ?? fetch)(this.options.baseUrl + path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-company-id": ctx.companyId,
          ...(ctx.requestId ? { "x-request-id": ctx.requestId } : {}),
          ...(this.options.apiKey ? { authorization: `Bearer ${this.options.apiKey}` } : {}),
        },
        body: JSON.stringify(request),
        signal: AbortSignal.any([AbortSignal.timeout(this.options.timeoutMs), ...(ctx.signal ? [ctx.signal] : [])]),
      });
      status = res.status;
      response = await res.json();
      if (!res.ok) {
        const payload = response as { error?: { message?: string; issues?: { path: string; message: string }[] } };
        const message = payload?.error?.message ?? `Scheduling API returned HTTP ${status}.`;
        const issues = payload?.error?.issues?.map((i) => `${i.path || "problem"}: ${i.message}`).join(" · ");
        const code = status === 422 ? "invalid_input" : status === 403 ? "permission_denied" : "unavailable";
        throw new ServiceError(code, issues ? `${message} ${issues}` : message);
      }
      if (response && typeof response === "object" && "companyId" in response && response.companyId !== ctx.companyId) {
        response = undefined;
        throw new ServiceError("unavailable", "The scheduling API returned a response for a different company.");
      }
      const result = schema.safeParse(response);
      if (!result.success) throw new ServiceError("unavailable", "The scheduling API returned an invalid response.");
      const out = result.data;
      if (
        out.companyId !== ctx.companyId ||
        out.period.startDate !== problem.period.startDate ||
        out.period.endDate !== problem.period.endDate
      ) {
        response = undefined;
        throw new ServiceError("unavailable", "The scheduling API returned a response for a different company or period.");
      }
      return out;
    } catch (err) {
      error = isServiceError(err) ? err.message : `Scheduling API request failed: ${(err as Error).message}`;
      if (isServiceError(err)) throw err;
      throw new ServiceError("unavailable", error);
    } finally {
      ctx.traceHttp?.({ method: "POST", path, request, response, status, error, durationMs: Math.round(performance.now() - start) });
    }
  }
}
