import type {
  Actor,
  Employee,
  EmployeeDirectory,
  EmployeeMatch,
  IdentityService,
  Role,
  ServiceContext,
} from "../contracts";
import { hasRole } from "./scheduler/solver";
import type { DB } from "./db";
import type { CompanySeed } from "./seeds";

/**
 * MOCK identity store + roster.
 *  - Identities (testing users) live in SQLite so onboarding companies created
 *    from the dashboard survive a restart.
 *  - Rosters and shift templates come from the seed files (Action Engine data).
 */
export class LocalDirectory implements IdentityService, EmployeeDirectory {
  private readonly rosters = new Map<string, Pick<CompanySeed, "employees" | "shiftTemplates" | "schedulingConstraints">>();

  constructor(private readonly db: DB) {}

  seed(seeds: CompanySeed[]): void {
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO users (user_id, company_id, role, display_name, employee_id) VALUES (?, ?, ?, ?, ?)`,
    );
    for (const s of seeds) {
      this.rosters.set(s.profile.companyId, {
        employees: s.employees,
        shiftTemplates: s.shiftTemplates,
        schedulingConstraints: s.schedulingConstraints,
      });
      for (const u of s.testUsers) {
        insert.run(u.userId, s.profile.companyId, u.role, u.displayName, u.employeeId ?? null);
      }
    }
  }

  addUser(actor: Actor): void {
    this.db
      .prepare(
        `INSERT INTO users (user_id, company_id, role, display_name, employee_id) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(actor.userId, actor.companyId, actor.role, actor.displayName, actor.employeeId ?? null);
  }

  // ── IdentityService ──

  async resolve(userId: string): Promise<Actor | null> {
    const row = this.db.prepare(`SELECT * FROM users WHERE user_id = ?`).get(userId) as UserRow | undefined;
    return row ? toActor(row) : null;
  }

  async list(companyId?: string): Promise<Actor[]> {
    const rows = (
      companyId
        ? this.db.prepare(`SELECT * FROM users WHERE company_id = ? ORDER BY role, user_id`).all(companyId)
        : this.db.prepare(`SELECT * FROM users ORDER BY company_id, role, user_id`).all()
    ) as UserRow[];
    return rows.map(toActor);
  }

  // ── EmployeeDirectory ──

  roster(companyId: string) {
    return this.rosters.get(companyId) ?? null;
  }

  async listEmployees(ctx: ServiceContext): Promise<Employee[]> {
    return this.rosters.get(ctx.companyId)?.employees ?? [];
  }

  async resolveEmployee(ctx: ServiceContext, nameOrRole: string): Promise<EmployeeMatch> {
    return matchEmployee(await this.listEmployees(ctx), nameOrRole);
  }
}

/**
 * Pure matching logic (exported for tests):
 *   exact id -> full name -> unique first/last name -> role -> not found.
 */
export function matchEmployee(employees: Employee[], input: string): EmployeeMatch {
  const q = normalize(input);
  if (!q) return { status: "not_found" };
  const byId = employees.find((e) => e.id.toLowerCase() === q);
  if (byId) return { status: "matched", employee: byId };
  const full = employees.filter((e) => normalize(e.name) === q);
  if (full.length === 1) return { status: "matched", employee: full[0] };
  const partial = employees.filter((e) => normalize(e.name).split(" ").includes(q));
  if (partial.length === 1) return { status: "matched", employee: partial[0] };
  if (partial.length > 1) return { status: "ambiguous", candidates: partial };
  const singular = q.replace(/s$/, "");
  const roleMatches = employees.filter((e) => hasRole(e, q) || hasRole(e, singular));
  if (roleMatches.length > 0) {
    const canonical =
      roleMatches
        .flatMap((e) => [e.role ?? "", ...(e.qualifiedRoles ?? [])])
        .find((r) => [q, singular].includes(r.toLowerCase())) ?? input.trim();
    return { status: "role", role: canonical, employees: roleMatches };
  }
  return { status: "not_found" };
}

function normalize(s: string): string {
  return s
    .toLowerCase()
    .trim()
    .replace(/^(the|a|an|our|my)\s+/, "")
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, " ");
}

interface UserRow {
  user_id: string;
  company_id: string;
  role: Role;
  display_name: string;
  employee_id: string | null;
}

function toActor(r: UserRow): Actor {
  return {
    userId: r.user_id,
    companyId: r.company_id,
    role: r.role,
    displayName: r.display_name,
    ...(r.employee_id ? { employeeId: r.employee_id } : {}),
  };
}
