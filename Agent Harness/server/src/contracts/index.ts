import type { ScheduleCheck, SolverIssue, SolverOptimization, SolverValidationResult } from "./schedulingSchemas";

/**
 * Integration contracts.
 *
 * These are the ONLY things the tool layer knows about the services behind it.
 * Today they are implemented by local mock code in `server/src/local/` (and by
 * HTTP clients in `server/src/adapters/http/` for when the real engines exist):
 *   - SchedulingService     -> Action Engine scheduling API
 *   - TicketService         -> Action Engine task API
 *   - EmployeeDirectory     -> Action Engine roster API
 *   - CompanyProfileService -> Memory Engine
 *   - IdentityService       -> whoever authenticates users (Photon maps phone -> userId)
 *
 * EVERY service call carries a `ServiceContext` whose `companyId` comes from the
 * authenticated identity, never from model-generated tool arguments. Services
 * must scope all reads and writes to that company.
 *
 * See docs/tool-contracts.md and docs/architecture.md.
 */

// ───────────────────────────── Identity & request context ─────────────────────────────

import type { AccessLevel } from "../access/levels";

export type Role = "manager" | "employee";

/** The authenticated (or, in the playground, simulated) person sending a message. */
export interface Actor {
  userId: string;
  /** Trusted: resolved from the identity store, never from the model. */
  companyId: string;
  role: Role;
  displayName: string;
  /** Place in the hierarchy (access/levels.ts). Absent means the lowest level the role allows. */
  level?: AccessLevel;
  /** Link to the roster when the user is also an employee (lets employees act on "their" tickets). */
  employeeId?: string;
}

/** Passed to every service call. */
export interface ServiceContext {
  companyId: string;
  actor: Pick<Actor, "userId" | "role" | "employeeId" | "level">;
  /** Correlation id for logs / idempotency (e.g. the chat turn id). */
  requestId?: string;
  /** Stable for retries, supplied by the caller or interaction channel. */
  idempotencyKey?: string;
  signal?: AbortSignal;
  traceHttp?: (event: ServiceHttpExchange) => void;
}

export interface ServiceHttpExchange {
  method: "GET" | "POST";
  path: string;
  request: unknown;
  response?: unknown;
  status?: number;
  durationMs: number;
  error?: string;
}

export interface IdentityService {
  /** Returns null when the user is unknown. */
  resolve(userId: string): Promise<Actor | null>;
  /** Playground only: list testing identities. */
  list(companyId?: string): Promise<Actor[]>;
  /**
   * Text-message channels: the person who owns this E.164 phone number, or null.
   * Optional so remote identity providers can opt in.
   */
  resolvePhone?(phone: string): Promise<Actor | null>;
  /**
   * Reverse of resolvePhone: the E.164 phone of a person in this company (by employee id, user id, or
   * role), for relaying a message to them. Undefined when the person has no number on file. Optional so
   * remote identity providers can opt in.
   */
  phoneFor?(companyId: string, target: { employeeId?: string; userId?: string; role?: string }): string | undefined;
}

// ───────────────────────────── Company profile (Memory Engine) ─────────────────────────────

export type Weekday =
  | "monday"
  | "tuesday"
  | "wednesday"
  | "thursday"
  | "friday"
  | "saturday"
  | "sunday";

export interface OperatingHoursEntry {
  day: Weekday;
  /** "HH:MM", or null when closed that day. Days absent from the list are "not provided". */
  open: string | null;
  close: string | null;
}

export interface CompanyLocation {
  name: string;
  address: string;
  phone?: string | null;
}

export interface CompanyPolicy {
  /** Short machine-friendly key, e.g. "refunds", "cancellations", "time_off". */
  topic: string;
  title: string;
  details: string;
}

export interface BusinessInfoItem {
  topic: string;
  details: string;
}

/**
 * - fictional_demo: seeded test data, clearly not a real business.
 * - customer_supplied: built from onboarding answers; only user-provided facts.
 */
export type DataClassification = "fictional_demo" | "customer_supplied";

/**
 * Stored onboarding data. `null` / empty arrays mean "not provided"; the agent
 * must say so rather than guess.
 */
export interface CompanyProfile {
  companyId: string;
  dataClassification: DataClassification;
  businessName: string;
  businessType: string | null;
  description: string | null;
  /** IANA timezone, e.g. "America/Los_Angeles". Needed to interpret "today"/"tomorrow". */
  timezone: string;
  operatingHours: OperatingHoursEntry[];
  locations: CompanyLocation[];
  companyPolicies: CompanyPolicy[];
  relevantBusinessInformation: BusinessInfoItem[];
  updatedAt?: string;
}

/** Fields an onboarding conversation (or the dashboard) may set. */
export interface CompanyProfilePatch {
  businessName?: string;
  businessType?: string;
  description?: string;
  timezone?: string;
  operatingHours?: OperatingHoursEntry[];
  locations?: CompanyLocation[];
  /** Upserted by topic. */
  companyPolicies?: CompanyPolicy[];
  /** Upserted by topic. */
  relevantBusinessInformation?: BusinessInfoItem[];
}

export interface CompanySummary {
  companyId: string;
  businessName: string;
  businessType: string | null;
  dataClassification: DataClassification;
}

export interface CompanyProfileService {
  /** Returns null when no profile exists for ctx.companyId. */
  getCompanyProfile(ctx: ServiceContext): Promise<CompanyProfile | null>;
  /** Merge a patch into the current company's profile. Returns the new profile. */
  updateCompanyProfile(ctx: ServiceContext, patch: CompanyProfilePatch): Promise<CompanyProfile>;
  /** Replace the whole profile (dashboard editor). */
  replaceCompanyProfile(ctx: ServiceContext, profile: CompanyProfile): Promise<CompanyProfile>;
  /** Playground only. */
  listCompanies(): Promise<CompanySummary[]>;
}

// ───────────────────────────── Roster (Action Engine) ─────────────────────────────

/** A recurring weekly window when an employee can work. Times are "HH:MM" (24h). */
export interface AvailabilityWindow {
  day: Weekday;
  start: string;
  end: string;
}

export interface Employee {
  id: string;
  name: string;
  role?: string;
  /** Extra roles this person is qualified to fill (e.g. a manager who can also cover "barista"). */
  qualifiedRoles?: string[];
  /** Maximum hours this employee may work per local Monday-to-Monday week. */
  maxHours: number;
  availability: AvailabilityWindow[];
  skills?: string[];
  minPreferredHours?: number;
  approvedTimeOff?: { date: string; start?: string; end?: string }[];
  preferredShifts?: AvailabilityWindow[];
  undesiredShifts?: AvailabilityWindow[];
}

export type EmployeeMatch =
  | { status: "matched"; employee: Employee }
  | { status: "role"; role: string; employees: Employee[] }
  | { status: "ambiguous"; candidates: Employee[] }
  | { status: "not_found" };

export interface EmployeeDirectory {
  listEmployees(ctx: ServiceContext): Promise<Employee[]>;
  /** Resolve "Alex", "alex kim", or a role like "manager" within the current company. */
  resolveEmployee(ctx: ServiceContext, nameOrRole: string): Promise<EmployeeMatch>;
}

// ───────────────────────────── Scheduling (Action Engine) ─────────────────────────────

export interface RoleRequirement {
  role: string;
  count: number;
  skills?: string[];
}

/** A concrete shift. An end before the start rolls into the next local day. */
export interface Shift {
  id: string;
  /** "YYYY-MM-DD" */
  date: string;
  start: string;
  end: string;
  requiredEmployees: number;
  /** At least `count` of the assigned people must hold `role`. Sum of counts <= requiredEmployees. */
  requiredRoles?: RoleRequirement[];
  requiredSkills?: string[];
  priority?: number;
  label?: string;
}

/** One-off unavailability on a specific date (e.g. "Alex is out Tuesday"). */
export interface DateUnavailability {
  /** Employee id or name (resolved within the current company). */
  employee: string;
  date?: string;
  weekday?: Weekday;
  /** Optional partial-day window; omit for the whole day. */
  start?: string;
  end?: string;
}

export interface AvailabilityLimit {
  employee: string;
  date?: string;
  weekday?: Weekday;
  start?: string;
  end?: string;
}

/**
 * Soft scheduling preference for one draft (e.g. from a staff text thread).
 * Mapped to the solver's preferredShifts / undesiredShifts scoring; never a hard rule.
 */
export interface SchedulePreference {
  employee: string;
  kind: "prefers" | "avoids";
  date?: string;
  weekday?: Weekday;
  start?: string;
  end?: string;
}

export interface CoverageOverride {
  shiftId: string;
  requiredEmployees: number;
}

/**
 * What a caller sends. `employees` / `shifts` are optional: when omitted the
 * service uses the company's stored roster / weekly shift templates for
 * `weekStart`. The agent-facing schema does NOT expose employees/shifts, so the
 * model cannot invent a roster.
 */
export interface ScheduleRequest {
  /** Monday of the week to schedule, "YYYY-MM-DD". Defaults to next Monday. */
  weekStart?: string;
  /** Inclusive end date. Defaults to six days after weekStart. */
  periodEnd?: string;
  employees?: Employee[];
  shifts?: Shift[];
  unavailability?: DateUnavailability[];
  availabilityLimits?: AvailabilityLimit[];
  coverageOverrides?: CoverageOverride[];
  /** Soft preferences applied to this draft only. */
  preferences?: SchedulePreference[];
  /** Persist verified company schedules as drafts (default true). */
  saveDraft?: boolean;
}

export interface ShiftAssignment {
  shiftId: string;
  date: string;
  weekday: Weekday;
  start: string;
  end: string;
  label?: string;
  hours: number;
  requiredEmployees: number;
  requiredRoles?: RoleRequirement[];
  employeeIds: string[];
  employeeNames: string[];
}

export interface EmployeeHours {
  employeeId: string;
  name: string;
  hours: number;
  maxHours: number;
}

export interface UnfilledShift {
  shiftId: string;
  date: string;
  start: string;
  end: string;
  label?: string;
  required: number;
  assigned: number;
  /** Per-role shortfall, when the shift has role requirements. */
  missingRoles?: { role: string; required: number; assigned: number }[];
  reason: string;
}

export type ScheduleStatus =
  /** Every shift fully staffed with all constraints respected. */
  | "feasible"
  /** Exhaustive search proved full staffing is impossible; best partial schedule returned. */
  | "infeasible"
  /** Search budget hit before a full schedule was found; best partial returned (not a proof). */
  | "search_limit_reached"
  /** Request exceeds the documented problem-size limit; nothing was solved. */
  | "too_large"
  | "timeout"
  | "error";

export interface ScheduleResult {
  status: ScheduleStatus;
  feasible: boolean;
  message: string;
  companyId?: string;
  weekStart?: string;
  periodEnd?: string;
  timezone?: string;
  draftStatus?: "complete" | "incomplete" | "none";
  validation?: ScheduleCheck;
  diagnostics?: SolverIssue[];
  optimization?: SolverOptimization | null;
  /** Set when the schedule was saved as a draft. */
  draftId?: number;
  assignments: ShiftAssignment[];
  totalHours: number;
  requiredHours: number;
  hoursByEmployee: EmployeeHours[];
  unfilledShifts: UnfilledShift[];
  /** Notes about inputs, e.g. which one-off unavailability was applied. */
  notes?: string[];
  stats: {
    employees: number;
    shifts: number;
    slots: number;
    nodesExplored: number;
    searchComplete: boolean;
    durationMs: number;
  };
}

export interface ScheduleDraft {
  id: number;
  companyId: string;
  status: "draft";
  weekStart: string | null;
  createdAt: string;
  result: ScheduleResult;
}

export interface SchedulePlan {
  companyId: string;
  weekStart: string;
  periodEnd: string;
  timezone: string;
  employees: Pick<Employee, "id" | "name">[];
  shifts: Shift[];
}

export interface ShiftSwapTarget {
  employee: string;
  /** ISO date, explicit relative day, or weekday occurring exactly once in the draft. */
  day: string;
  /** Local HH:MM, needed when the employee has multiple shifts on one date. */
  start?: string;
}
export type ShiftSwapRequest = [ShiftSwapTarget, ShiftSwapTarget];

export interface SchedulingService {
  generateSchedule(ctx: ServiceContext, request: ScheduleRequest): Promise<ScheduleResult>;
  /** Validate two changed assignments against a complete snapshot, then append a new draft. */
  swapShifts?(ctx: ServiceContext, request: ShiftSwapRequest): Promise<ScheduleResult>;
  listDrafts(ctx: ServiceContext, limit?: number): Promise<ScheduleDraft[]>;
  getDraft(ctx: ServiceContext, scheduleId?: number): Promise<ScheduleDraft | null>;
  validateDraft(ctx: ServiceContext, scheduleId?: number): Promise<SolverValidationResult>;
  getInputs(ctx: ServiceContext, period: Pick<ScheduleRequest, "weekStart" | "periodEnd">): Promise<SchedulePlan>;
}

// ───────────────────────────── Tickets (Action Engine) ─────────────────────────────

export type TicketStatus = "open" | "in_progress" | "done";

export interface Ticket {
  id: number;
  companyId: string;
  title: string;
  description: string;
  /** Display name of the assignee (canonical employee name when resolved, else the role). */
  assignee: string;
  /** Set when the assignee resolved to a specific employee. */
  assigneeEmployeeId: string | null;
  /** "YYYY-MM-DD" or null when no due date was given. */
  dueDate: string | null;
  /** "HH:MM" in the company timezone, or null. */
  dueTime: string | null;
  status: TicketStatus;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateTicketInput {
  title: string;
  description?: string;
  assignee: string;
  assigneeEmployeeId?: string | null;
  dueDate?: string | null;
  dueTime?: string | null;
  status?: TicketStatus;
}

export interface UpdateTicketInput {
  ticketId: number;
  title?: string;
  status?: TicketStatus;
  assignee?: string;
  assigneeEmployeeId?: string | null;
  dueDate?: string | null;
  dueTime?: string | null;
}

export interface ListTicketsInput {
  status?: TicketStatus;
  assignee?: string;
  limit?: number;
}

export interface CreateTicketResult {
  ticket: Ticket;
  /** True when an identical open ticket already existed and was returned instead of creating a copy. */
  deduplicated: boolean;
}

/** Trusted conversation context, separate from the model's list filters. */
export interface TicketGroup { channel: string; conversationId: string }

export interface VisibleTicketsInput extends ListTicketsInput {
  /** Private work briefing. Filter active assignments by stable roster ID before paging. */
  briefing?: { employeeId: string; day: string; time: string };
  /** If provided, return only deadlines on/after this date, earliest first. */
  nextDueFrom?: string;
}

/** Read-only staff task view. Providers apply visibility and filters before totals and the display limit. */
export interface TaskViewFilter {
  status: TicketStatus | "active";
  assignedTo?: { employeeId?: string; roles?: string[] };
  deadline?: { from?: string; through?: string; before?: { day: string; time?: string }; missing?: true };
  limit: number;
  byAssignee?: boolean;
}

export interface TaskAssigneeCount {
  employeeId: string | null;
  name: string;
  count: number;
}

export interface TaskView {
  count: number;
  tasks: Ticket[];
  assignees?: TaskAssigneeCount[];
}

export interface TicketService {
  createTicket(ctx: ServiceContext, input: CreateTicketInput): Promise<CreateTicketResult>;
  /** Returns null if the ticket doesn't exist IN THIS COMPANY. */
  getTicket(ctx: ServiceContext, ticketId: number): Promise<Ticket | null>;
  updateTicket(ctx: ServiceContext, input: UpdateTicketInput): Promise<Ticket | null>;
  listTickets(ctx: ServiceContext, filter?: ListTicketsInput): Promise<Ticket[]>;
  /** Providers with local audience data can apply visibility before the row limit. */
  listVisibleTickets?(ctx: ServiceContext, filter: VisibleTicketsInput, group?: TicketGroup): Promise<Ticket[]>;
  readTaskView?(ctx: ServiceContext, filter: TaskViewFilter): Promise<TaskView>;
}
