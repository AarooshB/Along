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
