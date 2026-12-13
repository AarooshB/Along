import type {
  CompanyProfile,
  CompanyProfilePatch,
  CompanyProfileService,
  CompanySummary,
  ServiceContext,
} from "../contracts";
import { ServiceError } from "../contracts/errors";
import { companyProfilePatchSchema, companyProfileSchema } from "../contracts/schemas";
import type { DB } from "./db";

/**
 * MOCK Memory Engine: company onboarding profiles stored in SQLite.
 * SQLite is the source of truth; seed JSON files are copied in once (insert-if-missing).
 * Every method is scoped to ctx.companyId.
 */
export class SqliteCompanyProfileService implements CompanyProfileService {
  constructor(
    private readonly db: DB,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  /** Insert seed profiles that are not in the database yet. Never overwrites edits. */
  seed(profiles: CompanyProfile[]): void {
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO company_profiles (company_id, profile_json, version, updated_at) VALUES (?, ?, 1, ?)`,
    );
    const now = this.clock().toISOString();
    for (const p of profiles) insert.run(p.companyId, JSON.stringify({ ...p, updatedAt: now }), now);
  }

  async getCompanyProfile(ctx: ServiceContext): Promise<CompanyProfile | null> {
    return this.readProfile(ctx.companyId);
  }

  selectionHints(companyId: string): string | undefined {
    const profile = this.readProfile(companyId);
    return profile ? `${profile.businessName} ${profile.businessType ?? ""}` : undefined;
  }

  private readProfile(companyId: string): CompanyProfile | null {
    const row = this.db
      .prepare(`SELECT profile_json FROM company_profiles WHERE company_id = ?`)
      .get(companyId) as { profile_json: string } | undefined;
    if (!row) return null;
    const parsed = companyProfileSchema.safeParse(JSON.parse(row.profile_json));
    if (!parsed.success) {
      throw new ServiceError(
        "unavailable",
        `Stored profile for ${companyId} is invalid: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
      );
    }
    return parsed.data;
  }

  async updateCompanyProfile(ctx: ServiceContext, input: CompanyProfilePatch): Promise<CompanyProfile> {
    this.requireManager(ctx);
    const parsed = companyProfilePatchSchema.safeParse(input);
    if (!parsed.success) {
      throw new ServiceError(
        "invalid_input",
        parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; "),
      );
    }
    const patch = parsed.data;
    return this.db.transaction(() => {
      const current = this.readProfile(ctx.companyId);
      if (!current) throw new ServiceError("not_found", "No company profile exists for this company.");
      const next: CompanyProfile = { ...current };
      if (patch.businessName !== undefined) next.businessName = patch.businessName;
      if (patch.businessType !== undefined) next.businessType = patch.businessType;
      if (patch.description !== undefined) next.description = patch.description;
      if (patch.timezone !== undefined) next.timezone = patch.timezone;
      if (patch.locations !== undefined) next.locations = patch.locations;
      if (patch.operatingHours !== undefined) {
        const byDay = new Map(current.operatingHours.map((h) => [h.day, h]));
        for (const h of patch.operatingHours) byDay.set(h.day, h);
        next.operatingHours = [...byDay.values()];
      }
      if (patch.companyPolicies !== undefined) {
        next.companyPolicies = upsertByTopic(current.companyPolicies, patch.companyPolicies);
      }
      if (patch.relevantBusinessInformation !== undefined) {
        next.relevantBusinessInformation = upsertByTopic(
          current.relevantBusinessInformation,
          patch.relevantBusinessInformation,
        );
      }
      return this.writeProfile(ctx, next);
    }).immediate();
  }

  async replaceCompanyProfile(ctx: ServiceContext, profile: CompanyProfile): Promise<CompanyProfile> {
    return this.writeProfile(ctx, profile);
  }

  private requireManager(ctx: ServiceContext): void {
    if (ctx.actor.role !== "manager") {
      throw new ServiceError("permission_denied", "Only managers can edit the company profile.");
    }
  }

  /** Synchronous so onboarding can save the profile and manager in the same transaction. */
  writeProfile(ctx: ServiceContext, profile: CompanyProfile): CompanyProfile {
    this.requireManager(ctx);
    if (profile.companyId !== ctx.companyId) {
      // A profile can never be moved to / written into another company.
      throw new ServiceError("permission_denied", "companyId in the profile does not match the current company.");
    }
    const now = this.clock().toISOString();
    const parsed = companyProfileSchema.safeParse({ ...profile, updatedAt: now });
    if (!parsed.success) {
      throw new ServiceError(
        "invalid_input",
        parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; "),
      );
    }
    this.db
      .prepare(
        `INSERT INTO company_profiles (company_id, profile_json, version, updated_at) VALUES (?, ?, 1, ?)
         ON CONFLICT(company_id) DO UPDATE SET profile_json = excluded.profile_json,
           version = company_profiles.version + 1, updated_at = excluded.updated_at`,
      )
      .run(ctx.companyId, JSON.stringify(parsed.data), now);
    return parsed.data;
  }

  async listCompanies(): Promise<CompanySummary[]> {
    const rows = this.db
      .prepare(`SELECT profile_json FROM company_profiles ORDER BY company_id`)
      .all() as { profile_json: string }[];
    return rows.map((r) => {
      const p = JSON.parse(r.profile_json) as CompanyProfile;
      return {
        companyId: p.companyId,
        businessName: p.businessName,
        businessType: p.businessType,
        dataClassification: p.dataClassification,
      };
    });
  }
}

function upsertByTopic<T extends { topic: string }>(current: T[], updates: T[]): T[] {
  const byTopic = new Map(current.map((entry) => [entry.topic, entry]));
  for (const entry of updates) byTopic.set(entry.topic, entry);
  return [...byTopic.values()];
}
