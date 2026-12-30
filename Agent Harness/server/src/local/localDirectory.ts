import type {
  Actor,
  Employee,
  EmployeeDirectory,
  EmployeeMatch,
  IdentityService,
  Role,
  ServiceContext,
} from "../contracts";
import { levelOf, type AccessLevel } from "../access/levels";
import { hasRole } from "./scheduler/solver";
import { normalizeStaffHandle } from "../channels/phone";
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

  private readonly levels = new Map<string, AccessLevel>();

  constructor(private readonly db: DB, private readonly contactsOnly = false) {
    if (contactsOnly) {
      // A dedicated listener sees only its provisioned identities. Never clear saved
      // dashboard links or inherit accounts removed/demoted since the last launch.
      db.exec(`
        CREATE TEMP TABLE phone_contacts AS SELECT * FROM main.phone_contacts WHERE 0;
        CREATE UNIQUE INDEX temp.channel_handle ON phone_contacts (phone);
        CREATE TEMP TABLE users AS SELECT * FROM main.users WHERE 0;
        CREATE UNIQUE INDEX temp.channel_user ON users (user_id);
        CREATE UNIQUE INDEX temp.channel_employee ON users (company_id, employee_id);
      `);
    }
  }

  /** Place a roster employee in the hierarchy (seed `accessLevels`, then ACCESS_LEVELS). */
  setLevel(companyId: string, employeeId: string, level: AccessLevel): void {
    if (!this.rosters.get(companyId)?.employees.some((e) => e.id === employeeId)) {
      throw new Error(`Access level: "${companyId}/${employeeId}" is not on a roster.`);
    }
    this.levels.set(`${companyId}/${employeeId}`, level);
  }

  private withLevel(actor: Actor): Actor {
    const set = actor.employeeId ? this.levels.get(`${actor.companyId}/${actor.employeeId}`) : undefined;
    return set ? { ...actor, level: levelOf({ role: actor.role, level: set }) } : { ...actor, level: levelOf(actor) };
  }

  /** A day off a manager approved: from now on every roster read, and so every schedule, carries it. */
  approveTimeOff(companyId: string, employeeId: string, date: string, approvedBy: string, at: Date): void {
    this.db.prepare(`INSERT OR IGNORE INTO approved_time_off (company_id, employee_id, date, approved_by, created_at) VALUES (?, ?, ?, ?, ?)`)
      .run(companyId, employeeId, date, approvedBy, at.toISOString());
  }

  /** The manager changed their mind: the person can be scheduled that day again. */
  revokeTimeOff(companyId: string, employeeId: string, date: string): void {
    this.db.prepare(`DELETE FROM approved_time_off WHERE company_id = ? AND employee_id = ? AND date = ?`).run(companyId, employeeId, date);
  }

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
      for (const [employeeId, level] of Object.entries(s.accessLevels ?? {})) this.setLevel(s.profile.companyId, employeeId, level);
      for (const u of s.testUsers) {
        const added = insert.run(u.userId, s.profile.companyId, u.role, u.displayName, u.employeeId ?? null);
        if (this.contactsOnly && !added.changes) throw new Error("Duplicate staff account or employee in company rosters.");
      }
      if (this.contactsOnly) continue;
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
    const phone = normalizeStaffHandle(contact.phone);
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

  /** Resolve aliases before validating the operator's contact list. */
  contactAccount(userId: string): Pick<Actor, "companyId" | "employeeId"> | undefined {
    const row = this.db.prepare(`SELECT * FROM users WHERE user_id = ?`).get(userId) as UserRow | undefined;
    return row ? toActor(row) : undefined;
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

  changeTelegramEmployee(companyId: string, account: string, employee?: Employee): void {
    if (!this.contactsOnly || (!account.startsWith("staff-") && account !== "crunch-manager")) throw new Error("Dedicated staff directory required.");
    const roster = this.rosters.get(companyId)!;
    if (employee) {
      this.db.prepare("UPDATE users SET display_name=? WHERE company_id=? AND user_id=? AND employee_id=?")
        .run(employee.name, companyId, account, employee.id);
      const found = roster.employees.find(e => e.id === employee.id);
      if (found) Object.assign(found, employee);
      else roster.employees = [...roster.employees, employee];
    } else if (account !== "crunch-manager") {
      this.db.prepare("DELETE FROM phone_contacts WHERE company_id=? AND user_id=?").run(companyId, account);
      this.db.prepare("DELETE FROM users WHERE company_id=? AND user_id=? AND role='employee'").run(companyId, account);
      roster.employees = roster.employees.filter(e => e.id !== account);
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
    return row ? this.withLevel(toActor(row)) : null;
  }

  /**
   * Phone → trusted identity. A number linked to a testing user resolves to that user; a number
   * linked only to a roster employee resolves to a staff identity with the employee role (or to
   * the user account that already carries that employee id). Unknown numbers → null.
   */
  async resolvePhone(raw: string): Promise<Actor | null> {
    const phone = normalizeStaffHandle(raw);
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
    if (account) return this.withLevel(toActor(account));
    const employee = this.rosters.get(row.company_id)?.employees.find((e) => e.id === row.employee_id);
    if (!employee) return null;
    return this.withLevel({
      userId: `staff:${row.company_id}:${employee.id}`,
      companyId: row.company_id,
      // Roster staff without an account are employees; manager rights come only from a user account.
      role: "employee",
      displayName: employee.role ? `${employee.name} (${employee.role})` : employee.name,
      employeeId: employee.id,
    });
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
      addUser(this.db.prepare(`SELECT user_id, employee_id FROM users WHERE company_id = ? AND user_id = ?`)
        .get(companyId, target.userId) as { user_id: string; employee_id: string | null } | undefined);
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
    return rows.map((r) => this.withLevel(toActor(r)));
  }

  // ── EmployeeDirectory ──

  roster(companyId: string) {
    const roster = this.rosters.get(companyId);
    if (!roster) return null;
    const rows = this.db.prepare(`SELECT employee_id, date FROM approved_time_off WHERE company_id = ? ORDER BY date`)
      .all(companyId) as { employee_id: string; date: string }[];
    if (!rows.length) return roster;
    return {
      ...roster,
      employees: roster.employees.map((e) => {
        const known = e.approvedTimeOff ?? [];
        const extra = rows.filter((r) => r.employee_id === e.id && !known.some((k) => k.date === r.date && !k.start && !k.end));
        // The contract allows 100 windows: keep the latest ones.
        return extra.length ? { ...e, approvedTimeOff: [...known, ...extra.map((r) => ({ date: r.date }))].slice(-100) } : e;
      }),
    };
  }

  async listEmployees(ctx: ServiceContext): Promise<Employee[]> {
    return this.roster(ctx.companyId)?.employees ?? [];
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
