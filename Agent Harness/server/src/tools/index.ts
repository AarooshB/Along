import { serviceOutputs } from "./outputContracts";
import { verifySchedule } from "./scheduleTool";
import type {
  CompanyProfileService,
  EmployeeDirectory,
  IdentityService,
  SchedulingService,
  TicketService,
} from "../contracts";
import { ToolRegistry, type ToolDefinition } from "../harness/toolRegistry";
import { createCompanyProfileTools } from "./companyProfileTools";
import type { IntakeService } from "../scheduling/intake/service";
import { createScheduleFromMessagesTool } from "./scheduleFromMessagesTool";
import { createScheduleFromStaffTextsTool } from "./scheduleFromStaffTextsTool";
import type { StaffTextStore } from "../channels/staffTexts";
import { createScheduleTools } from "./scheduleTool";
import { createTicketTools } from "./ticketTools";
import { createSearchMemoryTool } from "./searchMemoryTool";
import { createMessagePersonTool } from "./messagePersonTool";
import type { PeopleMessenger } from "../channels/messenger";
import type { GroupStore } from "../channels/groups";
import type { MemoryRecall } from "../memory/recall";

/** Everything the harness depends on. Each entry is an interface from ../contracts. */
export interface Services {
  scheduling: SchedulingService;
  tickets: TicketService;
  employees: EmployeeDirectory;
  companyProfile: CompanyProfileService;
  identities: IdentityService;
}

/**
 * Registers the business tools. Tools depend only on the service interfaces,
 * so swapping a local mock for an engine client changes nothing here.
 *
 * Permissions (also enforced at execution time):
 *   tool                     manager  employee
 *   get_company_profile        yes      yes
 *   list_tickets               yes      leads: all; staff: theirs, ones they reported, and role tasks
 *   create_ticket              yes      leads: anyone; staff: themselves, a manager or a role
 *   update_ticket              yes      leads: any; staff: status of theirs, everything on ones they made for themselves
 *   search_memory              yes      yes  (only what they may see; registered with long-term memory)
 *   generate_schedule          yes      no
 *   get_schedule               yes      yes
 *   validate_schedule          yes      no
 *   schedule_from_messages     yes      no   (registered when an intake service is supplied)
 *   schedule_from_staff_texts  yes      no   (also needs the iMessage staff-text store)
 *   update_company_profile     yes      no
 */
export function registerDefaultTools(
  registry: ToolRegistry,
  services: Services,
  opts: { profileMode?: "full" | "tool"; defaultTimezone?: string; intake?: IntakeService; staffTexts?: StaffTextStore; memory?: MemoryRecall; messenger?: PeopleMessenger; groups?: GroupStore } = {},
): ToolRegistry {
  const register = (tool: ToolDefinition, category: string, keywords: string[], timeoutMs = 12_000) => {
    const scheduleWrite = category === "schedule" && tool.mutating;
    registry.register({
      ...tool, outputSchema: tool.outputSchema ?? serviceOutputs[tool.name],
      verify: scheduleWrite ? (_, out, ctx) => verifySchedule(services.scheduling, out.schedule ?? out, ctx) : tool.verify,
      metadata: { category, keywords, timeoutMs, selectable: true, readRetries: tool.mutating ? 0 : 1,
        ...(scheduleWrite ? { access: "draft", effect: "local_draft" } : {}), ...tool.metadata },
    });
  };
  const timezoneOf = async (companyId: string) => {
    try {
      const p = await services.companyProfile.getCompanyProfile({
        companyId,
        actor: { userId: "system", role: "manager" },
      });
      return p?.timezone ?? opts.defaultTimezone ?? "UTC";
    } catch {
      return opts.defaultTimezone ?? "UTC";
    }
  };
  for (const tool of createCompanyProfileTools(services.companyProfile, { profileMode: opts.profileMode ?? "full" }))
    register(tool, "profile", ["policy", "hours", "refund", "onboarding", "price", "company", "our"]);
  for (const tool of createScheduleTools(services.scheduling, { intake: opts.intake, timezoneOf })) {
    const keywords = tool.name === "generate_schedule" ? ["make", "next", "draft", "generate", "create"]
      : tool.name === "validate_schedule" ? ["validate", "conflict", "check", "verify"] : ["read", "who", "latest", "get", "show", "working"];
    register(tool, "schedule", keywords, 35_000);
  }
  if (opts.intake) register(createScheduleFromMessagesTool(opts.intake), "schedule", ["pasted", "forwarded", "thread"], 75_000);
  if (opts.intake && opts.staffTexts) {
    register(createScheduleFromStaffTextsTool({
      intake: opts.intake,
      staffTexts: opts.staffTexts,
      companyProfile: services.companyProfile,
      defaultTimezone: opts.defaultTimezone ?? "UTC",
    }), "schedule", ["texts", "staff", "availability"], 75_000);
  }
  for (const tool of createTicketTools({
    tickets: services.tickets, employees: services.employees, companyProfile: services.companyProfile, timezoneOf, groups: opts.groups,
    canReadProfile: (ctx) => registry.allowsWithoutApproval("get_company_profile", ctx.actor, ctx.sessionId),
  }))
    register(tool, "tickets", ["task", "ticket", "todo", "reminder", "order", "fix", "restock", "done", "stock"]);
  if (opts.memory) register(createSearchMemoryTool(opts.memory, timezoneOf), "memory", ["said", "remember", "preference", "recall", "previous"]);
  if (opts.messenger) register(createMessagePersonTool(opts.messenger), "relay", ["tell", "ask", "message", "let", "pass", "relay", "forward"]);
  return registry;
}
