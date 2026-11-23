import type {
  CompanyProfileService,
  EmployeeDirectory,
  IdentityService,
  SchedulingService,
  TicketService,
} from "../contracts";
import { ToolRegistry } from "../harness/toolRegistry";
import { createCompanyProfileTools } from "./companyProfileTools";
import type { IntakeService } from "../scheduling/intake/service";
import { createScheduleFromMessagesTool } from "./scheduleFromMessagesTool";
import { createScheduleFromStaffTextsTool } from "./scheduleFromStaffTextsTool";
import type { StaffTextStore } from "../channels/staffTexts";
import { createScheduleTools } from "./scheduleTool";
import { createTicketTools } from "./ticketTools";
import { createSearchMemoryTool } from "./searchMemoryTool";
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
  opts: { profileMode?: "full" | "tool"; defaultTimezone?: string; intake?: IntakeService; staffTexts?: StaffTextStore; memory?: MemoryRecall } = {},
): ToolRegistry {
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
    registry.register(tool);
  for (const tool of createScheduleTools(services.scheduling)) registry.register(tool);
  if (opts.intake) registry.register(createScheduleFromMessagesTool(opts.intake));
  if (opts.intake && opts.staffTexts) {
    registry.register(createScheduleFromStaffTextsTool({
      intake: opts.intake,
      staffTexts: opts.staffTexts,
      companyProfile: services.companyProfile,
      defaultTimezone: opts.defaultTimezone ?? "UTC",
    }));
  }
  for (const tool of createTicketTools({ tickets: services.tickets, employees: services.employees, timezoneOf }))
    registry.register(tool);
  if (opts.memory) registry.register(createSearchMemoryTool(opts.memory));
  return registry;
}
