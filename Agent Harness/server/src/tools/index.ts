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
import { InMemoryPendingRelayStore, type PendingRelayStore } from "../channels/pendingRelays";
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
 *   list_tickets               yes      yes
 *   create_ticket              yes      yes
 *   update_ticket              yes      status only: tickets assigned to them or they reported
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
  opts: { profileMode?: "full" | "tool"; defaultTimezone?: string; intake?: IntakeService; staffTexts?: StaffTextStore; memory?: MemoryRecall; pendingRelays?: PendingRelayStore; relayDelivery?: "pending" | "instant" } = {},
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
  for (const tool of createScheduleTools(services.scheduling)) {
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
  for (const tool of createTicketTools({ tickets: services.tickets, employees: services.employees, companyProfile: services.companyProfile, timezoneOf }))
    register(tool, "tickets", ["task", "ticket", "todo", "reminder", "order", "fix", "restock", "done", "stock"]);
  if (opts.memory) register(createSearchMemoryTool(opts.memory), "memory", ["said", "remember", "preference", "recall", "previous"]);
  register(createMessagePersonTool({
    identities: services.identities,
    employees: services.employees,
    pendingRelays: opts.pendingRelays ?? new InMemoryPendingRelayStore(),
    delivery: opts.relayDelivery ?? "pending",
  }), "relay", ["tell", "ask", "message", "let", "pass", "relay", "forward"]);
  return registry;
}
