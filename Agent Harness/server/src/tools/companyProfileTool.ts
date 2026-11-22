import { z } from "zod";
import type { CompanyProfileService } from "../contracts";
import { defineTool } from "../harness/toolRegistry";

export function createCompanyProfileTool(service: CompanyProfileService) {
  return defineTool({
    name: "get_company_profile",
    description:
      "Get the company's profile: name, business type, address, phone, opening hours, timezone and " +
      "policies (shift swaps, time off, breaks, refunds, food safety, catering). Call this before " +
      "answering ANY question about the company. Takes no arguments.",
    inputSchema: z.object({}),
    resultKind: "company_profile",
    examples: [{ label: "No arguments", input: {} }],
    execute: () => service.getCompanyProfile(),
  });
}
