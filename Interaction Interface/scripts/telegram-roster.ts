// Refresh only operator-linked identities. No demo employees, contacts or availability.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readTelegramConfig } from "../src/config.ts";
import { TelegramApi } from "../src/telegramApi.ts";

try {
  const dir = process.argv[2];
  const cfg = readTelegramConfig({ ...process.env, HARNESS_API_KEY: "preflight" });
  const api = new TelegramApi(cfg.token);
  const { profile, shiftTemplates, schedulingConstraints } = JSON.parse(
    readFileSync(new URL("../../Agent Harness/server/data/companies/crunch-tutor.json", import.meta.url), "utf8"));
  profile.description = profile.description.replace(" with 10 employees", "");
  profile.relevantBusinessInformation = profile.relevantBusinessInformation.filter(
    (entry: { topic: string }) => !["team_structure", "company_size"].includes(entry.topic));
  for (const policy of profile.companyPolicies) {
    if (policy.topic === "billing") policy.details = policy.details.split(" The Administrative Coordinator")[0];
  }
  const employees = [], testUsers = [];
  const seen = new Set<string>();
  if (![...cfg.contacts.values()].includes("crunch-manager")) throw new Error();
  for (const [id, userId] of cfg.contacts) {
    const manager = userId === "crunch-manager";
    if (!manager && !/^staff-[a-z0-9_-]+$/i.test(userId)) throw new Error();
    const name = await api.displayName(id, AbortSignal.timeout(10000));
    if (seen.has(name.toLowerCase())) throw new Error();
    seen.add(name.toLowerCase());
    const employeeId = manager ? "ct-owner" : userId;
    employees.push({ id: employeeId, name, role: manager ? "Owner/Manager" : "Employee",
      maxHours: 0, availability: [], skills: [] });
    testUsers.push({ userId, employeeId, displayName: name, role: manager ? "manager" : "employee" });
  }
  const file = join(dir, "crunch-tutor.json");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(file + ".tmp", JSON.stringify({ profile, shiftTemplates, schedulingConstraints, employees,
    testUsers, accessLevels: { "ct-owner": "owner" } }), { mode: 0o600 });
  renameSync(file + ".tmp", file);
  console.log("Linked Telegram roster refreshed (" + employees.length + " staff).");
} catch {
  console.error("Check linked Telegram IDs, unique names and the crunch-manager / staff-<name> mappings.");
  process.exitCode = 1;
}
