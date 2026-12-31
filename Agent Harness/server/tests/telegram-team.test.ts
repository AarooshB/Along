import { expect, it } from "vitest";
import { config } from "../src/config";
import { MockLLMClient } from "../src/llm/mockLlmClient";
import { seedOf, testRuntime } from "./helpers";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

it("rejects expired or replaced invitations and restores only approved employees after restarting", async () => {
  const folder = mkdtempSync(join(tmpdir(), "along-team-"));
  let now = Date.now();
  const start = () => {
    const seed = structuredClone(seedOf("crunch-tutor"));
    seed.employees = seed.employees.slice(0, 1);
    seed.testUsers = seed.testUsers.slice(0, 1);
    seed.contacts = [];
    seed.accessLevels = { "ct-owner": "owner" };
    return testRuntime(new MockLLMClient([]), { companySeeds: [seed], clock: () => new Date(now),
      config: { dbPath: join(folder, "staff.db"), staffChannel: "telegram", telegramRoster: "crunch-tutor",
        imessage: { ...config.imessage, contacts: "tg:123=crunch-manager", contactsOnly: true } } });
  };
  let rt = start();
  try {
    const apply = () => rt.telegramTeam!.handle({ op: "join", sender: "456", name: "Kit Lee", role: "Tutor",
      skills: ["English"], availability: [], maxHours: 0 }).reply.match(/\/add (\w+)/)![1];
    const approve = (arg: string) => rt.telegramTeam!.handle({ op: "add", sender: "123", arg });
    const old = apply();
    const fresh = apply();
    expect(approve(old).contacts).toHaveLength(0);
    now += 16 * 60_000;
    expect(approve(fresh).contacts).toHaveLength(0);
    const added = approve(apply());
    expect(added.contacts).toHaveLength(1);
    rt.db.close();
    rt = start();
    expect(rt.telegramTeam!.handle({ op: "sync" }).contacts).toEqual(added.contacts);
    expect(await rt.services.identities.resolvePhone!("tg:456")).toMatchObject({ displayName: "Kit Lee", role: "employee" });
    expect(await rt.services.identities.resolvePhone!("tg:123")).toMatchObject({ role: "manager" });
  } finally {
    rt.db.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

it("updates an operator-linked profile in place, restores it only for that link, and never creates a second employee", async () => {
  const folder = mkdtempSync(join(tmpdir(), "along-linked-"));
  const start = (handle = "456") => {
    const seed = structuredClone(seedOf("crunch-tutor"));
    seed.employees = [seed.employees[0], { id: "staff-001", name: "Kit Lee", role: "Employee", availability: [], maxHours: 0 }];
    seed.testUsers = [seed.testUsers[0], { userId: "staff-001", employeeId: "staff-001", displayName: "Kit Lee", role: "employee" }];
    seed.contacts = [];
    seed.accessLevels = { "ct-owner": "owner" };
    return testRuntime(new MockLLMClient([]), { companySeeds: [seed],
      config: { dbPath: join(folder, "staff.db"), staffChannel: "telegram", telegramRoster: "crunch-tutor",
        imessage: { ...config.imessage, contacts: "tg:123=crunch-manager,tg:" + handle + "=staff-001", contactsOnly: true } } });
  };
  let rt = start();
  try {
    const save = (name: string) => rt.telegramTeam!.handle({ op: "join", sender: "456", name, role: "Tutor",
      skills: ["Math"], availability: [{ day: "friday", start: "15:00", end: "18:00" }], maxHours: 6 });
    expect(save("Kit Lee").reply).toMatch(/saved/i);
    expect(save("Kit Lin")).toMatchObject({ reply: expect.stringMatching(/saved/i), contacts: [] });
    expect(rt.db.prepare("SELECT handle FROM telegram_join").all()).toEqual([]);
    rt.db.close();
    rt = start();
    expect(await rt.services.identities.resolvePhone!("tg:456")).toMatchObject({ userId: "staff-001", displayName: "Kit Lin", role: "employee" });
    expect(rt.local!.directory.roster("crunch-tutor")!.employees).toMatchObject([
      { id: "ct-owner" }, { id: "staff-001", name: "Kit Lin", role: "Tutor", maxHours: 6, skills: ["Math"] },
    ]);
    rt.db.close();
    rt = start("789");
    expect(await rt.services.identities.resolvePhone!("tg:456")).toBeNull();
    expect(await rt.services.identities.resolvePhone!("tg:789")).toMatchObject({ displayName: "Kit Lee" });
    expect(rt.local!.directory.roster("crunch-tutor")!.employees[1].maxHours).toBe(0);
  } finally {
    rt.db.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

it("uses the same whitespace and separator rules for team commands as staff contact resolution", () => {
  const rt = testRuntime(new MockLLMClient([]), { config: { staffChannel: "telegram", telegramRoster: "crunch-tutor",
    imessage: { ...config.imessage, contacts: "tg:456=crunch-employee; tg:123 = crunch-manager", contactsOnly: true } } });
  try {
    expect(rt.telegramTeam?.handle({ op: "team", sender: "123", arg: "" }).reply).toContain("Alex");
  } finally { rt.db.close(); }
});
