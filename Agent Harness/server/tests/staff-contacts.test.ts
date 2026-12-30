import { describe, expect, it } from "vitest";
import { applyContactOverrides, createLocalServices, StaffContactError } from "../src/bootstrap";
import { openDatabase } from "../src/local/db";
import { FIXED_NOW, SEEDS, testConfig } from "./helpers";

const local = (contactsOnly: boolean, db: ReturnType<typeof openDatabase>) =>
  createLocalServices(testConfig(), db, () => FIXED_NOW, undefined, SEEDS, contactsOnly).directory;

describe("Staff launch uses the current roster on this connection only", () => {
  it("leaves existing links and users intact and cannot inherit a stale account or role", async () => {
    const db = openDatabase(":memory:");
    try {
      const original = local(false, db);
      original.addContact({ phone: "+14155551212", userId: "crunch-employee", companyId: "crunch-tutor" });
      db.prepare("UPDATE users SET role = 'manager' WHERE user_id = 'crunch-employee'").run();
      original.addUser({ userId: "former", companyId: "crunch-tutor", role: "manager", displayName: "Old" });
      const active = local(true, db);
      expect(await active.listContacts("crunch-tutor")).toEqual([]);
      expect(await active.resolve("former")).toBeNull();
      expect(() => applyContactOverrides(active, "tg:411=former", "telegram")).toThrow(StaffContactError);
      applyContactOverrides(active, "tg:411=crunch-employee,tg:422=crunch-tutor/ct-t2", "telegram");
      expect(await active.resolvePhone("tg:411")).toMatchObject({ role: "employee", employeeId: "ct-t1" });
      expect(active.phoneFor("crunch-tutor", { employeeId: "ct-t2" })).toBe("tg:422");
      expect(await active.resolvePhone("+14155551212")).toBeNull();
      expect(db.prepare("SELECT phone FROM main.phone_contacts WHERE phone = '+14155551212'").get()).toBeTruthy();
      expect(db.prepare("SELECT phone FROM main.phone_contacts WHERE phone LIKE 'tg:%'").get()).toBeUndefined();
      expect(db.prepare("SELECT role FROM main.users WHERE user_id = 'crunch-employee'").get()).toEqual({ role: "manager" });
    } finally { db.close(); }
  });

  it.each([
    ["telegram", "tg:411=crunch-manager,tg:411=crunch-employee"],
    ["telegram", "tg:411=crunch-employee,tg:422=crunch-tutor/ct-t1"],
    ["telegram", "tg:411=crunch-manager,tg:422=crunch-tutor/ct-t2/wrong"],
    ["telegram", "tg:411=crunch-manager,tg:422=crunch-employee=other"],
    ["telegram", "+14155551212=crunch-manager"],
    ["imessage", "tg:411=crunch-manager"],
    ["whatsapp", "+14155551212=crunch-manager,4155551212=crunch-employee"],
  ])("rejects ambiguous or cross-channel %s links before applying any of them", async (channel, contacts) => {
    const db = openDatabase(":memory:");
    try {
      const active = local(true, db);
      expect(() => applyContactOverrides(active, contacts, channel)).toThrow(StaffContactError);
      expect(await active.listContacts("crunch-tutor")).toEqual([]);
      try { applyContactOverrides(active, contacts, channel); }
      catch (error) { expect(String(error)).not.toMatch(/411|555|crunch/); }
    } finally { db.close(); }
  });
});
