import type { CompanyProfileService, SchedulingService, TicketService } from "../contracts";
import { ToolRegistry } from "../harness/toolRegistry";
import { createCompanyProfileTool } from "./companyProfileTool";
import { createScheduleTool } from "./scheduleTool";
import { createTicketTools } from "./ticketTools";

export interface Services {
  scheduling: SchedulingService;
  tickets: TicketService;
  companyProfile: CompanyProfileService;
}

/**
 * Registers the three capabilities. Tools depend only on the service interfaces,
 * so swapping a local implementation for an engine client changes nothing here.
 */
export function registerDefaultTools(registry: ToolRegistry, services: Services): ToolRegistry {
  registry.register(createScheduleTool(services.scheduling));
  for (const tool of createTicketTools(services.tickets)) registry.register(tool);
  registry.register(createCompanyProfileTool(services.companyProfile));
  return registry;
}
