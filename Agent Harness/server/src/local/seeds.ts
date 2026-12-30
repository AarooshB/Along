/**
 * Loads the fictional demo companies from server/data/companies/*.json.
 * Each file holds one company's onboarding profile (Memory Engine data), its
 * roster and weekly shift templates (Action Engine data) and testing identities.
 *
 * Seeds are only the INITIAL data: profiles are copied into SQLite on first run
 * and SQLite is the source of truth afterwards (so dashboard edits persist).
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { addDays, weekdayOf } from "../util/dates";
import {
  companyProfileSchema,
  employeeSchema,
  endTimeSchema,
  timeSchema,
  roleRequirementSchema,
  roleSchema,
  weekdaySchema,
} from "../contracts/schemas";
import { ACCESS_LEVELS } from "../access/levels";
import type { Shift } from "../contracts";

export const shiftTemplateSchema = z.object({
  label: z.string().min(1),
  days: z.array(weekdaySchema).min(1),
  start: timeSchema,
  end: endTimeSchema,
  requiredEmployees: z.number().int().min(1).max(50),
  requiredSkills: z.array(z.string().min(1)).max(30).optional(),
  priority: z.number().int().min(1).max(10).optional(),
  requiredRoles: z.array(roleRequirementSchema).optional(),
});

export const testUserSchema = z.object({
  userId: z.string().min(1),
  displayName: z.string().min(1),
  role: roleSchema,
  employeeId: z.string().optional(),
});

/** Fictional phone numbers for the text-message channel (+1 …-555-01xx is reserved for fiction). */
export const contactSchema = z.object({
  phone: z.string().regex(/^\+[1-9]\d{6,14}$/, "E.164 phone number, e.g. +13105550101"),
  employeeId: z.string().min(1).optional(),
  userId: z.string().min(1).optional(),
}).refine((c) => c.employeeId || c.userId, "A contact needs an employeeId or a userId");

export const companySeedSchema = z.object({
  _notice: z.string().optional(),
  profile: companyProfileSchema,
  employees: z.array(employeeSchema),
  shiftTemplates: z.array(shiftTemplateSchema),
  schedulingConstraints: z.object({
    minRestMinutes: z.number().int().min(0).max(10_080).optional(),
    maxConsecutiveDays: z.number().int().min(1).max(29).optional(),
  }).optional(),
  testUsers: z.array(testUserSchema).min(1),
  /** Hierarchy by employee id (access/levels.ts). Unlisted people get the lowest level their role allows. */
  accessLevels: z.record(z.string(), z.enum(ACCESS_LEVELS)).optional(),
  contacts: z.array(contactSchema).optional(),
});

export type ShiftTemplate = z.infer<typeof shiftTemplateSchema>;
export type CompanySeed = z.infer<typeof companySeedSchema>;

export function loadCompanySeeds(dir: string): CompanySeed[] {
  const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  const seeds = files.map((f) => loadCompanySeed(join(dir, f)));
  const ids = new Set<string>();
  for (const s of seeds) {
    if (ids.has(s.profile.companyId)) throw new Error(`Duplicate companyId ${s.profile.companyId} in ${dir}`);
    ids.add(s.profile.companyId);
  }
  return seeds;
}

export function loadCompanySeed(path: string): CompanySeed {
  const parsed = companySeedSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
  if (!parsed.success) {
    throw new Error(
      `Invalid company seed ${path}: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    );
  }
  const seed = parsed.data;
  const empIds = new Set(seed.employees.map((e) => e.id));
  for (const u of seed.testUsers) {
    if (u.employeeId && !empIds.has(u.employeeId)) {
      throw new Error(`Seed ${path}: test user ${u.userId} references unknown employee ${u.employeeId}`);
    }
  }
  const userIds = new Set(seed.testUsers.map((u) => u.userId));
  for (const c of seed.contacts ?? []) {
    if (c.employeeId && !empIds.has(c.employeeId)) {
      throw new Error(`Seed ${path}: contact ${c.phone} references unknown employee ${c.employeeId}`);
    }
    if (c.userId && !userIds.has(c.userId)) {
      throw new Error(`Seed ${path}: contact ${c.phone} references unknown test user ${c.userId}`);
    }
  }
  return seed;
}

/** Expand recurring templates over the inclusive scheduling period. */
export function buildWeekShifts(templates: ShiftTemplate[], weekStart: string, periodEnd = addDays(weekStart, 6)): Shift[] {
  const shifts: Shift[] = [];
  for (let date = weekStart; date <= periodEnd; date = addDays(date, 1)) {
    const day = weekdayOf(date);
    for (const t of templates) {
      if (!t.days.includes(day)) continue;
      shifts.push({
        id: `${date}-${slug(t.label)}`,
        date,
        start: t.start,
        end: t.end,
        requiredEmployees: t.requiredEmployees,
        ...(t.requiredRoles?.length ? { requiredRoles: t.requiredRoles } : {}),
        label: t.label,
      });
    }
  }
  return shifts;
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
}
