import { canonicalJson } from "../harness/executionLedger";
import { z } from "zod";
import type { CompanyProfile, CompanyProfilePatch, CompanyProfileService } from "../contracts";
import { companyProfilePatchSchema } from "../contracts/schemas";
import { defineTool, ToolInputError } from "../harness/toolRegistry";
import type { ToolContext } from "../harness/types";
import { missingProfileFields, renderProfileForModel } from "../context/profileText";
import { lookupTopic, type TopicLookup } from "../context/topicLookup";
import { groundedShare, serviceCtx, timesMentioned, timezoneMentioned, userAuthoredText } from "./common";

export type ProfileLookupResult =
  | { status: "found"; profile: CompanyProfile; missingFields: string[]; topicLookup?: TopicLookup }
  | { status: "not_found"; message: string };

export function createCompanyProfileTools(service: CompanyProfileService, opts: { profileMode: "full" | "tool" }) {
  const getProfile = defineTool({
    name: "get_company_profile",
    description:
      (opts.profileMode === "full"
        ? "Re-read the current company's stored profile. The profile is already in your instructions; call this only if you need to double-check it. "
        : "Get the current company's stored profile: business name and type, description, timezone, operating hours, locations, policies and other business information. Call this before answering ANY question about the company. ") +
      "When the user asks about ONE specific policy or fact, pass it as `topic` (e.g. \"refunds\", \"parking\", \"opening hours\") " +
      "and the result says whether it is on file. The company is known from the logged-in user. " +
      "Anything marked NOT PROVIDED is unknown: say so, never guess or substitute another policy.",
    inputSchema: z.object({
      topic: z
        .string()
        .trim()
        .min(2)
        .max(80)
        .optional()
        .describe("The specific policy or fact asked about, e.g. 'refunds'. Omit to get the whole profile."),
    }),
    resultKind: "company_profile",
    examples: [
      { label: "Current company (no arguments)", input: {} },
      { label: "Is there a refund policy?", input: { topic: "refunds" } },
    ],
    execute: async (input, ctx): Promise<ProfileLookupResult> => {
      const profile = await service.getCompanyProfile(serviceCtx(ctx));
      if (!profile) {
        return {
          status: "not_found",
          message: "No company profile has been set up for this company yet. No company facts are available.",
        };
      }
      return {
        status: "found",
        profile,
        missingFields: missingProfileFields(profile),
        ...(input.topic ? { topicLookup: lookupTopic(profile, input.topic, ctx.now) } : {}),
      };
    },
    formatForModel: (r) => {
      if (r.status !== "found") return JSON.stringify(r);
      const t = r.topicLookup;
      if (!t) return renderProfileForModel(r.profile);
      if (t.status === "found") {
        return [
          `TOPIC "${t.topic}": found in the stored company profile.`,
          ...t.matches.map((m) => `- ${m.title}: ${m.details}`),
          `Answer using exactly this information.`,
        ].join("\n");
      }
      return [
        `TOPIC "${t.topic}": NOT PROVIDED. ${r.profile.businessName}'s stored profile has no information about "${t.topic}".`,
        `Tell the user that this has not been provided yet. Do NOT describe other policies as if they were the "${t.topic}" policy.`,
      ].join("\n");
    },
  });

  const updateProfile = defineTool({
    name: "update_company_profile",
    description:
      "Save facts the user has explicitly told you about THEIR business (onboarding): business type, description, " +
      "timezone, operating hours, locations, policies or other information. Only include what the user stated in this " +
      "conversation; leave everything else out. Policies are saved by topic (e.g. 'refunds'). Never save suggestions " +
      "or typical values the user has not confirmed.",
    inputSchema: companyProfilePatchSchema,
    allowedRoles: ["manager"],
    mutating: true,
    resultKind: "company_profile_update",
    examples: [
      {
        label: "Add a refund policy",
        input: {
          companyPolicies: [{ topic: "refunds", title: "Refunds", details: "Full refund within 14 days with receipt." }],
        },
      },
      { label: "Set Sunday closed", input: { operatingHours: [{ day: "sunday", open: null, close: null }] } },
    ],
    execute: async (patch, ctx) => {
      if (ctx.source === "agent") {
        // Re-sending a value that is already stored is a no-op, not a new fact
        // (small models often echo the timezone from the prompt): drop it.
        const current = await service.getCompanyProfile(serviceCtx(ctx));
        if (current && patch.timezone === current.timezone) delete patch.timezone;
        if (Object.values(patch).every((v) => v === undefined)) {
          throw new ToolInputError("Nothing new to save: every value sent is already in the profile.");
        }
        assertPatchGrounded(patch, ctx, current);
      }
      const profile = await service.updateCompanyProfile(serviceCtx(ctx), patch);
      return { updatedFields: Object.keys(patch).filter((k) => patch[k as keyof CompanyProfilePatch] !== undefined), profile };
    },
    verify: async (_patch, r, ctx) => {
      const saved = await service.getCompanyProfile(serviceCtx(ctx));
      const matches = saved?.companyId === ctx.actor.companyId && r.updatedFields.every((key) =>
        canonicalJson(saved[key as keyof CompanyProfile]) === canonicalJson(r.profile[key as keyof CompanyProfile]));
      return matches ? { status: "verified", evidence: { fields: r.updatedFields } }
        : { status: "uncertain", evidence: { summary: "The profile update could not be verified." } };
    },
    formatForModel: (r) =>
      JSON.stringify({
        saved: true,
        updatedFields: r.updatedFields,
        stillMissing: missingProfileFields(r.profile),
        note: "Confirm to the user exactly what was saved.",
      }),
  });

  return [getProfile, updateProfile];
}

/**
 * Onboarding guard: every free-text value must be traceable to what the user
 * wrote in this conversation (>= 60% of its meaningful words), and every
 * time in operating hours must have been mentioned. Model-drafted policies the
 * user never stated are rejected, so they can't become "verified" facts.
 */
export function assertPatchGrounded(patch: CompanyProfilePatch, ctx: ToolContext, current?: CompanyProfile | null): void {
  const text = userAuthoredText(ctx);
  const numbers = new Set(numericFacts(text));
  const problems: string[] = [];
  // A value that is already stored is not a new fact: changing only the phone resends the location's
  // existing name and address (live 2026-12-13).
  const stored = new Set([
    ...(current?.locations ?? []).flatMap((l) => [l.name, l.address, l.phone ?? ""]),
    ...(current?.companyPolicies ?? []).map((p) => p.details),
    ...(current?.relevantBusinessInformation ?? []).map((i) => i.details),
    current?.businessName ?? "", current?.businessType ?? "", current?.description ?? "",
  ].filter(Boolean).map((v) => v.trim()));
  const check = (label: string, value: string | null | undefined) => {
    if (value && !stored.has(value.trim()) && (groundedShare(value, text) < 0.6 || numericFacts(value).some((number) => !numbers.has(number)))) {
      problems.push(`${label} ("${value.slice(0, 80)}")`);
    }
  };
  check("businessName", patch.businessName);
  check("businessType", patch.businessType);
  check("description", patch.description);
  if (patch.timezone && !timezoneMentioned(patch.timezone, text, ctx.now)) problems.push(`timezone ("${patch.timezone}")`);
  for (const l of patch.locations ?? []) {
    check("location address", l.address);
    check("location phone", l.phone);
  }
  for (const p of patch.companyPolicies ?? []) check(`policy "${p.title}"`, p.details);
  for (const i of patch.relevantBusinessInformation ?? []) check(`info "${i.topic}"`, i.details);
  const times = timesMentioned(text);
  for (const h of patch.operatingHours ?? []) {
    for (const t of [h.open, h.close]) if (t && !times.has(t)) problems.push(`${h.day} hours (${t} was never mentioned)`);
  }
  if (problems.length) {
    throw new ToolInputError(
      `These values were not stated by the user, so they cannot be saved as company facts: ${problems.join("; ")}. ` +
        `Save only what the user explicitly said. If you drafted a suggestion, show it to the user and ask them to confirm it first.`,
    );
  }
}

/** A grounded sentence cannot change a number or turn it into a percentage. */
function numericFacts(text: string): string[] {
  return [...text.matchAll(/\b\d+(?:\.\d+)?(?:\s*(?:%|percent\b))?/gi)]
    .map(([fact]) => fact.toLowerCase().replace(/\s+/g, "").replace(/percent$/, "%"));
}
