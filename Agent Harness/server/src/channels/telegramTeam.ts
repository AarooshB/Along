import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import type { DB } from "../local/db";
import type { LocalDirectory } from "../local/localDirectory";

import { availabilitySchema } from "../contracts/schemas";

const fields = {
  name: z.string().trim().min(1).max(50).regex(/^[\p{L}\p{M} &.'’-]+$/u),
  role: z.string().trim().min(1).max(50),
  skills: z.array(z.string().trim().min(1).max(40)).max(10),
  availability: z.array(availabilitySchema.refine(v => v.start < v.end)).max(28),
  maxHours: z.number().int().min(0).max(168),
};
const profile = z.strictObject(fields);
type Details = z.infer<typeof profile>;
const id = z.string().regex(/^[1-9]\d{0,15}$/);
export const teamCommand = z.union([
  z.strictObject({ op: z.literal("sync") }),
  z.strictObject({ op: z.literal("join"), sender: id, ...fields }),
  z.strictObject({ op: z.enum(["team", "add", "remove"]), sender: id, arg: z.string().max(32) }),
]);
type Member = { handle: string; name: string; account: string; details: string };
const company = "crunch-tutor";

/** Dedicated Telegram server only. The manager mapping is configured outside chat. */
export class TelegramTeam {
  private readonly configured = new Map<string, string>();

  constructor(private db: DB, private directory: LocalDirectory, private owner: string, private clock: () => Date) {
    db.exec(`CREATE TABLE IF NOT EXISTS telegram_staff (
      handle TEXT PRIMARY KEY, name TEXT NOT NULL, account TEXT UNIQUE NOT NULL, details TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS telegram_join (
      handle TEXT PRIMARY KEY, name TEXT NOT NULL, code TEXT UNIQUE NOT NULL, expires INTEGER NOT NULL, details TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS telegram_owner (handle TEXT PRIMARY KEY, details TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS telegram_linked_profiles (
        handle TEXT PRIMARY KEY, account TEXT NOT NULL, details TEXT NOT NULL);`);
    // The operator's roster is rebuilt on every launch. A profile may update
    // an existing link, but must never create one or follow a reassigned ID.
    const linked = db.prepare(`SELECT substr(c.phone, 4) AS handle, c.user_id AS account, p.details
      FROM phone_contacts c LEFT JOIN telegram_linked_profiles p
        ON p.handle = substr(c.phone, 4) AND p.account = c.user_id
      WHERE c.company_id = ? AND c.phone GLOB 'tg:*' AND c.user_id GLOB 'staff-*'`)
      .all(company) as { handle: string; account: string; details: string | null }[];
    for (const { handle, account, details } of linked) {
      this.configured.set(handle, account);
      if (details) this.update(account, profile.parse(JSON.parse(details)));
    }
    const saved = db.prepare("SELECT details FROM telegram_owner WHERE handle=?").get(owner) as { details: string } | undefined;
    if (saved) this.update("crunch-manager", profile.parse(JSON.parse(saved.details)));
    for (const member of this.members()) this.install(member);
    // Earlier pilots seeded fictional staffing into SQLite independently of the roster.
    // Remove only those demo facts. Keep later edits to the business profile intact.
    const row = db.prepare("SELECT profile_json FROM company_profiles WHERE company_id=?").get(company) as { profile_json: string };
    const data = JSON.parse(row.profile_json);
    data.description = data.description?.replace("Crunch Tutor is a small tutoring business with 10 employees", "Crunch Tutor is a small tutoring business");
    data.relevantBusinessInformation = data.relevantBusinessInformation?.filter((entry: { topic: string; details: string }) =>
      !(entry.topic === "company_size" && entry.details.startsWith("10 employees: 1 owner/manager")) &&
      !(entry.topic === "team_structure" && entry.details.includes("8 tutors conduct sessions")));
    for (const item of data.companyPolicies ?? []) if (item.topic === "billing")
      item.details = item.details.replace(" The Administrative Coordinator manages payments and follows up on unpaid invoices.", "");
    if (JSON.stringify(data) !== row.profile_json) db.prepare("UPDATE company_profiles SET profile_json=?, version=version+1, updated_at=? WHERE company_id=?")
      .run(JSON.stringify(data), clock().toISOString(), company);
  }
  private update(account: string, details: Details) {
    const manager = account === "crunch-manager";
    this.directory.changeTelegramEmployee(company, account, { ...details,
      id: manager ? "ct-owner" : account, role: manager ? "Owner/Manager" : details.role });
  }
  private members() {
    const rows = this.db.prepare("SELECT * FROM telegram_staff ORDER BY name").all() as Member[];
    return rows.filter(m => m.handle !== this.owner && !this.configured.has(m.handle));
  }
  private install(m: Member) {
    this.directory.addUser({ companyId: company, userId: m.account, employeeId: m.account, role: "employee", displayName: m.name });
    this.directory.addContact({ phone: "tg:" + m.handle, companyId: company, userId: m.account });
    this.update(m.account, profile.parse(JSON.parse(m.details)));
  }
  handle(command: z.infer<typeof teamCommand>) {
    const respond = (reply: string) => ({ reply, contacts: this.members().map(m => [m.handle, m.account]) });
    if (command.op === "sync") return respond("");
    const { sender } = command;
    const now = +this.clock();
    this.db.prepare("DELETE FROM telegram_join WHERE expires <= ?").run(now);
    const roster = this.directory.roster(company)!.employees;
    if (command.op === "join") {
      const { op: _op, sender: _sender, ...details } = command;
      const manager = sender === this.owner;
      const linked = this.configured.get(sender);
      const account = manager ? "crunch-manager" : linked ?? this.members().find(m => m.handle === sender)?.account;
      if (!manager && /owner|manager|supervisor|director|admin|lead|boss|founder|ceo|principal/i.test(details.role))
        return respond("Management access cannot be requested here.");
      const ownId = manager ? "ct-owner" : account;
      if (roster.some(e => e.id !== ownId && e.name.toLowerCase() === details.name.toLowerCase()))
        return respond("That name is in use. Send /onboard and include your last name.");
      const json = JSON.stringify(details);
      if (account) {
        if (manager) this.db.prepare("INSERT OR REPLACE INTO telegram_owner VALUES (?,?)").run(sender,json);
        else if (linked) this.db.prepare("INSERT OR REPLACE INTO telegram_linked_profiles VALUES (?,?,?)").run(sender,account,json);
        else this.db.prepare("UPDATE telegram_staff SET name=?, details=? WHERE handle=?").run(details.name,json,sender);
        this.update(account, details);
        return respond("Saved your Crunch Tutor profile. Your access level is unchanged.");
      }
      const code = randomBytes(5).toString("hex").toUpperCase();
      this.db.prepare("DELETE FROM telegram_join WHERE handle=?").run(sender);
      this.db.prepare("INSERT INTO telegram_join VALUES (?,?,?,?,?)").run(sender,details.name,code,now + 900000,json);
      return respond(`Send this privately to your Crunch Tutor manager within 15 minutes:\n/add ${code}\nAfter approval, send /start to enable staff messages.`);
    }
    if (sender !== this.owner) return respond("Only the linked manager can manage staff.");
    if (command.op === "team") {
      const staff = this.members();
      return respond([roster.map(e => e.name).join(", "), ...staff.map(m => m.name + " — /remove " + m.handle),
        "To add staff, ask them to DM me /onboard and send you their code privately. Verify who sent it before using /add."].join("\n"));
    }
    if (command.op === "remove") {
      const m = this.members().find(m => m.handle === command.arg);
      if (!m) return respond("No matching linked employee. Check /team.");
      this.db.transaction(() => {
        this.db.prepare("DELETE FROM telegram_staff WHERE handle=?").run(m.handle);
        this.directory.changeTelegramEmployee(company, m.account);
      }).immediate();
      return respond("Removed " + m.name + " from staff access.");
    }
    const request = this.db.prepare("SELECT handle,name,details FROM telegram_join WHERE code=?").get(command.arg.toUpperCase()) as Omit<Member,"account"> | undefined;
    if (!request) return respond("Code expired or already used. Check /team or ask them to send /onboard again.");
    if (request.handle === this.owner || this.configured.has(request.handle)) return respond("Already linked. Ask them to send /onboard again.");
    if (roster.length >= 30 || roster.some(e => e.name.toLowerCase() === request.name.toLowerCase())) {
      return respond("The name is already on the team or the 30-person pilot is full. Check /team.");
    }
    const member = { ...request, account: "staff-" + randomUUID() };
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM telegram_join WHERE handle=?").run(member.handle);
      this.db.prepare("INSERT INTO telegram_staff VALUES (?,?,?,?)").run(member.handle,member.name,member.account,member.details);
      this.install(member);
    }).immediate();
    return respond(`Added ${member.name} as an employee. Ask them to DM /start before assigning tasks or sending messages.`);
  }
}
