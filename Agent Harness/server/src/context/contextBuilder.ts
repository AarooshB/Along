/**
 * Context assembly: builds the per-turn system prompt from TRUSTED data only.
 *
 *   1. identity (actor)          -> who is asking, their role       (from IdentityService)
 *   2. actor.companyId           -> which company                    (never from the model)
 *   3. stored company profile    -> facts the model may state        (CompanyProfileService, read every turn)
 *   4. allowed / denied tools    -> what the model may do            (ToolRegistry permissions)
 *   5. date context              -> today/tomorrow in the company tz (small models can't do date math)
 *
 * Profile modes:
 *   - "full" (default): the whole rendered profile is in the prompt, so answers
 *     are grounded even if the model skips get_company_profile.
 *   - "tool": only name/type/timezone; the model must call get_company_profile.
 *     Kept for benchmarking the difference.
 */
import type { CompanyProfile, CompanyProfileService } from "../contracts";
import type { ContextBuilder } from "../harness/agent";
import { addDays, dateInTimezone, nextMonday, timeInTimezone, weekdayOf } from "../util/dates";
import { hoursOnDay, missingProfileFields, renderProfileForModel } from "./profileText";

export type ProfileContextMode = "full" | "tool";

export interface ContextBuilderOptions {
  companyProfile: CompanyProfileService;
  defaultTimezone: string;
  profileMode?: ProfileContextMode;
}

export function createContextBuilder(opts: ContextBuilderOptions): ContextBuilder {
  const mode = opts.profileMode ?? "full";
  return async ({ actor, now, allowedTools, deniedTools }) => {
    let profile: CompanyProfile | null = null;
    let profileStatus: "loaded" | "missing" | "error" = "missing";
    let profileError: string | undefined;
    try {
      profile = await opts.companyProfile.getCompanyProfile({
        companyId: actor.companyId,
        actor: { userId: actor.userId, role: actor.role as "manager" | "employee", employeeId: actor.employeeId },
      });
      profileStatus = profile ? "loaded" : "missing";
    } catch (err) {
      profileStatus = "error";
      profileError = err instanceof Error ? err.message : String(err);
    }

    const timezone = profile?.timezone ?? opts.defaultTimezone;
    const today = dateInTimezone(now, timezone);
    const dayLine = (d: string, label: string) =>
      `${label}${cap(weekdayOf(d))} ${d}${profile ? ` (hours: ${hoursOnDay(profile, weekdayOf(d))})` : ""}`;
    const upcoming = Array.from({ length: 7 }, (_, i) => dayLine(addDays(today, i + 1), i === 0 ? "Tomorrow = " : ""));
    const weekStart = nextMonday(today);
    const name = profile?.businessName ?? "this business";

    const sections: string[] = [];
    sections.push(
      `You are the operations assistant for ${name}. You help its staff with schedules, task tickets and questions about the business.`,
      `You are talking with ${actor.displayName} (role: ${actor.role}).`,
      ``,
      `Today is ${dayLine(today, "")}; local time ${timeInTimezone(now, timezone)} (${timezone}).`,
      `Next days: ${upcoming.join("; ")}.`,
      `"Next week" starts Monday ${weekStart}.`,
      ``,
    );

    if (profileStatus !== "loaded") {
      sections.push(
        `COMPANY PROFILE: ${profileStatus === "missing" ? "none has been set up for this company yet" : "could not be loaded right now"}.`,
        `You know NO facts about this company (hours, policies, locations). If asked, say the information is not available yet.`,
        ``,
      );
    } else if (mode === "full") {
      sections.push(renderProfileForModel(profile!), ``);
    } else {
      sections.push(
        `Company: ${profile!.businessName} (${profile!.businessType ?? "type not provided"}).`,
        `You do not know any other company facts. Call get_company_profile before answering questions about hours, policies, locations or procedures.`,
        ``,
      );
    }

    const can = (t: string) => allowedTools.includes(t);
    const rules: string[] = [
      `Company facts (hours, policies, procedures, locations) may come ONLY from the company profile${mode === "tool" ? " returned by get_company_profile" : " above"} or from tool results. If the answer is not there, say that this information has not been provided yet. Never guess, never use "typical" policies, never fill gaps from general knowledge.`,
    ];
    if (can("generate_schedule"))
      rules.push(
        `Schedules: call generate_schedule. For "next week" pass {"weekStart": "${weekStart}"}. If the user says someone is unavailable on a day, pass it in "unavailability". The solver does the assignments; never invent shifts or assignments yourself. Report the status, draft id and any unfilled shifts from the result.`,
      );
    if (can("create_ticket"))
      rules.push(
        `Tasks: to create a task/ticket/to-do/reminder call create_ticket. It needs WHAT (title) and WHO (assignee: a person's name or a role) from the user's request. If either is missing, ask one short question instead of calling the tool. Convert relative dates ("Friday", "tomorrow") to YYYY-MM-DD with the dates above, and set dueTime (HH:MM) only if the user gave or implied a time. If the deadline is vague ("soon", "later"), ask. To see tasks call list_tickets${can("update_ticket") ? "; to change status/assignee/due date call update_ticket with the ticket number" : ""}.`,
      );
    if (can("update_company_profile"))
      rules.push(
        `Onboarding: when the user states facts about their business (hours, policies, address, etc.), save them with update_company_profile using ONLY what they said. You may suggest wording, but never save a suggestion until the user confirms it.`,
      );
    if (deniedTools.length)
      rules.push(
        `This user (${actor.role}) is NOT allowed to: ${deniedTools.map(describeTool).join("; ")}. If asked, explain that a manager has to do it. Do not attempt it.`,
      );
    rules.push(
      `Only state an action as done if the tool result confirms it (e.g. a ticket id or draft id). If a tool returns an error, do not claim success: fix the call once with information the user gave, or explain the problem / ask for what is missing.`,
      `Never ask for or mention a company id; the system already knows which company this is.`,
      `Reply briefly in plain language.`,
    );
    sections.push(`Rules:`, ...rules.map((r, i) => `${i + 1}. ${r}`));

    return {
      systemPrompt: sections.join("\n"),
      info: {
        companyId: actor.companyId,
        businessName: profile?.businessName ?? null,
        dataClassification: profile?.dataClassification ?? null,
        profileStatus,
        ...(profileError ? { profileError } : {}),
        profileMode: mode,
        profileUpdatedAt: profile?.updatedAt ?? null,
        missingProfileFields: profile ? missingProfileFields(profile) : [],
        timezone,
        today,
      },
    };
  };
}

const TOOL_PHRASES: Record<string, string> = {
  generate_schedule: "generate schedules",
  update_company_profile: "change the company profile",
  update_ticket: "change tickets",
};
const describeTool = (t: string) => TOOL_PHRASES[t] ?? `use ${t}`;
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
