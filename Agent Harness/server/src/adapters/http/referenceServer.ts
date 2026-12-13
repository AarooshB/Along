/**
 * REFERENCE implementation of the Action Engine + Memory Engine HTTP API that
 * the harness's HTTP adapters expect, backed by the local mocks.
 *
 * It is an executable spec for teammates: their engines must answer the same
 * routes with the same shapes and error format. Run it standalone with
 * `npm run engines:mock` and point the harness at it:
 *
 *   ACTION_ENGINE_MODE=http ACTION_ENGINE_URL=http://localhost:4001 \
 *   MEMORY_ENGINE_MODE=http MEMORY_ENGINE_URL=http://localhost:4001 npm run dev
 */
import express, { type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import type { Role, ServiceContext } from "../../contracts";
import { isServiceError, ServiceError } from "../../contracts/errors";
import {
  companyProfilePatchSchema,
  companyProfileSchema,
  createTicketSchema,
  listTicketsSchema,
  scheduleRequestSchema,
  schedulePeriodSchema,
} from "../../contracts/schemas";
import type { Services } from "../../tools";

const STATUS = { invalid_input: 400, permission_denied: 403, not_found: 404, conflict: 409, unavailable: 503 } as const;

const updateBody = z.object({
  status: z.enum(["open", "in_progress", "done"]).optional(),
  assignee: z.string().min(1).optional(),
  assigneeEmployeeId: z.string().nullable().optional(),
  dueDate: z.string().nullable().optional(),
  dueTime: z.string().nullable().optional(),
});

export function createReferenceEngineApp(services: Omit<Services, "identities">, opts: { apiKey?: string } = {}) {
  const app = express();
  app.use(express.json({ limit: "1mb" }));

  const ctxOf = (req: Request): ServiceContext => {
    if (opts.apiKey && req.header("authorization") !== `Bearer ${opts.apiKey}`) {
      throw new ServiceError("permission_denied", "Missing or invalid API key.");
    }
    const userId = req.header("x-actor-user-id");
    const role = req.header("x-actor-role");
    if (!userId || (role !== "manager" && role !== "employee")) {
      throw new ServiceError("invalid_input", "x-actor-user-id and x-actor-role headers are required.");
    }
    return {
      companyId: String(req.params.companyId),
      actor: { userId, role: role as Role, employeeId: req.header("x-actor-employee-id") ?? undefined },
      requestId: req.header("x-request-id") ?? undefined,
      idempotencyKey: parse(z.string().min(1).max(600).optional(), req.header("idempotency-key")),
    };
  };
  const parse = <T>(schema: z.ZodType<T>, data: unknown): T => {
    const r = schema.safeParse(data);
    if (!r.success) throw new ServiceError("invalid_input", r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
    return r.data;
  };
  const wrap =
    (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) =>
      fn(req, res).catch(next);

  const base = "/v1/companies/:companyId";

  // ── Action Engine ──
  app.post(`${base}/schedules\\:generate`, wrap(async (req, res) => {
    res.json(await services.scheduling.generateSchedule(ctxOf(req), parse(scheduleRequestSchema, req.body ?? {})));
  }));
  app.get(`${base}/schedules/drafts`, wrap(async (req, res) => {
    res.json(await services.scheduling.listDrafts(ctxOf(req), Number(req.query.limit ?? 10)));
  }));
  const draftId = z.coerce.number().int().positive();
  app.get(`${base}/schedules/drafts/:id`, wrap(async (req, res) => {
    const draft = await services.scheduling.getDraft(ctxOf(req), parse(draftId, req.params.id));
    if (!draft) throw new ServiceError("not_found", "No matching schedule draft for this company.");
    res.json(draft);
  }));
  app.post(`${base}/schedules/drafts/:id/validate`, wrap(async (req, res) => {
    res.json(await services.scheduling.validateDraft(ctxOf(req), parse(draftId, req.params.id)));
  }));
  app.get(`${base}/schedules/inputs`, wrap(async (req, res) => {
    res.json(await services.scheduling.getInputs(ctxOf(req), parse(schedulePeriodSchema, req.query)));
  }));
  app.get(`${base}/employees`, wrap(async (req, res) => {
    res.json(await services.employees.listEmployees(ctxOf(req)));
  }));
  app.post(`${base}/tickets`, wrap(async (req, res) => {
    const body = parse(createTicketSchema.extend({ assigneeEmployeeId: z.string().nullable().optional() }), req.body);
    const result = await services.tickets.createTicket(ctxOf(req), body);
    res.status(result.deduplicated ? 200 : 201).json(result);
  }));
  app.get(`${base}/tickets`, wrap(async (req, res) => {
    const q = { ...req.query, ...(req.query.limit ? { limit: Number(req.query.limit) } : {}) };
    res.json(await services.tickets.listTickets(ctxOf(req), parse(listTicketsSchema, q)));
  }));
  app.get(`${base}/tickets/:id`, wrap(async (req, res) => {
    const t = await services.tickets.getTicket(ctxOf(req), Number(req.params.id));
    if (!t) throw new ServiceError("not_found", `Ticket ${req.params.id} not found.`);
    res.json(t);
  }));
  app.patch(`${base}/tickets/:id`, wrap(async (req, res) => {
    const t = await services.tickets.updateTicket(ctxOf(req), { ticketId: Number(req.params.id), ...parse(updateBody, req.body) });
    if (!t) throw new ServiceError("not_found", `Ticket ${req.params.id} not found.`);
    res.json(t);
  }));

  // ── Memory Engine ──
  app.get(`${base}/profile`, wrap(async (req, res) => {
    const p = await services.companyProfile.getCompanyProfile(ctxOf(req));
    if (!p) throw new ServiceError("not_found", "No profile for this company.");
    res.json(p);
  }));
  app.patch(`${base}/profile`, wrap(async (req, res) => {
    res.json(await services.companyProfile.updateCompanyProfile(ctxOf(req), parse(companyProfilePatchSchema, req.body)));
  }));
  app.put(`${base}/profile`, wrap(async (req, res) => {
    res.json(await services.companyProfile.replaceCompanyProfile(ctxOf(req), parse(companyProfileSchema, req.body)));
  }));

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (isServiceError(err)) {
      res.status(STATUS[err.code]).json({ error: { code: err.code, message: err.message } });
      return;
    }
    res.status(500).json({ error: { code: "unavailable", message: err instanceof Error ? err.message : String(err) } });
  });
  return app;
}
