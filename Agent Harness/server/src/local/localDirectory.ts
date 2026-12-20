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
import { normalizePhone } from "../channels/phone";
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
      for (const c of s.contacts ?? []) {
        this.addContact({ phone: c.phone, companyId: s.profile.companyId, employeeId: c.employeeId, userId: c.userId });
      }
    }
  }

  /**
   * Link a phone number to a person (text-message channel). A later call for the same number
   * replaces the earlier link, so local overrides (IMESSAGE_CONTACTS) win over seed data.
   */
  addContact(contact: { phone: string; companyId: string; employeeId?: string; userId?: string }): void {
    const phone = normalizePhone(contact.phone);
    if (!phone) throw new Error(`"${contact.phone}" is not a phone number (use E.164, e.g. +13105550101).`);
    if (!contact.employeeId && !contact.userId) throw new Error(`Contact ${phone} needs an employeeId or a userId.`);
    this.db
      .prepare(
        `INSERT INTO phone_contacts (phone, company_id, employee_id, user_id) VALUES (?, ?, ?, ?)
         ON CONFLICT (phone) DO UPDATE SET company_id = excluded.company_id,
           employee_id = excluded.employee_id, user_id = excluded.user_id`,
      )
      .run(phone, contact.companyId, contact.employeeId ?? null, contact.userId ?? null);
  }

  /** Company of a known user id (sync; used when applying contact overrides at startup). */
  userCompany(userId: string): string | undefined {
    const row = this.db.prepare(`SELECT company_id FROM users WHERE user_id = ?`).get(userId) as { company_id: string } | undefined;
    return row?.company_id;
  }

  /** Playground: the phone contacts of one company (for the iMessage simulator). */
  async listContacts(companyId: string): Promise<{ phone: string; actor: Actor }[]> {
    const rows = this.db
      .prepare(`SELECT phone FROM phone_contacts WHERE company_id = ? ORDER BY phone`)
      .all(companyId) as { phone: string }[];
    const out: { phone: string; actor: Actor }[] = [];
    for (const { phone } of rows) {
      const actor = await this.resolvePhone(phone);
      if (actor) out.push({ phone, actor });
    }
    return out;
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

  /**
   * Phone → trusted identity. A number linked to a testing user resolves to that user; a number
   * linked only to a roster employee resolves to a staff identity with the employee role (or to
   * the user account that already carries that employee id). Unknown numbers → null.
   */
  async resolvePhone(raw: string): Promise<Actor | null> {
    const phone = normalizePhone(raw);
    if (!phone) return null;
    const row = this.db.prepare(`SELECT * FROM phone_contacts WHERE phone = ?`).get(phone) as ContactRow | undefined;
    if (!row) return null;
    if (row.user_id) {
      const actor = await this.resolve(row.user_id);
      return actor && actor.companyId === row.company_id ? actor : null;
    }
    if (!row.employee_id) return null;
    const account = this.db
      .prepare(`SELECT * FROM users WHERE company_id = ? AND employee_id = ? ORDER BY role LIMIT 1`)
      .get(row.company_id, row.employee_id) as UserRow | undefined;
    if (account) return toActor(account);
    const employee = this.rosters.get(row.company_id)?.employees.find((e) => e.id === row.employee_id);
    if (!employee) return null;
    return {
      userId: `staff:${row.company_id}:${employee.id}`,
      companyId: row.company_id,
      // Roster staff without an account are employees; manager rights come only from a user account.
      role: "employee",
      displayName: employee.role ? `${employee.name} (${employee.role})` : employee.name,
      employeeId: employee.id,
    };
  }

  /**
   * Reverse of resolvePhone: a person's linked phone, matched whether their contact was stored by
   * employee id or by user id. A role (e.g. "manager") expands through the company's user accounts.
   */
  phoneFor(companyId: string, target: { employeeId?: string; userId?: string; role?: string }): string | undefined {
    const userIds = new Set<string>();
    const employeeIds = new Set<string>();
    if (target.userId) userIds.add(target.userId);
    if (target.employeeId) employeeIds.add(target.employeeId);
    const addUser = (row: { user_id: string; employee_id: string | null } | undefined) => {
      if (!row) return;
      userIds.add(row.user_id);
      if (row.employee_id) employeeIds.add(row.employee_id);
    };
    if (target.role) {
      for (const row of this.db.prepare(`SELECT user_id, employee_id FROM users WHERE company_id = ? AND role = ?`)
        .all(companyId, target.role) as { user_id: string; employee_id: string | null }[]) addUser(row);
    }
    if (target.employeeId) {
      addUser(this.db.prepare(`SELECT user_id, employee_id FROM users WHERE company_id = ? AND employee_id = ?`)
        .get(companyId, target.employeeId) as { user_id: string; employee_id: string | null } | undefined);
    }
    if (target.userId) {
      addUser(this.db.prepare(`SELECT user_id, employee_id FROM users WHERE user_id = ?`)
        .get(target.userId) as { user_id: string; employee_id: string | null } | undefined);
    }
    const rows = this.db.prepare(`SELECT phone, employee_id, user_id FROM phone_contacts WHERE company_id = ?`)
      .all(companyId) as { phone: string; employee_id: string | null; user_id: string | null }[];
    return rows.find((r) => (r.user_id && userIds.has(r.user_id)) || (r.employee_id && employeeIds.has(r.employee_id)))?.phone;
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

interface ContactRow {
  phone: string;
  company_id: string;
  employee_id: string | null;
  user_id: string | null;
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
