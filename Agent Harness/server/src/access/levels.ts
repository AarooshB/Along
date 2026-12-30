/**
 * The company hierarchy: owner > manager > lead > staff.
 *
 * `role` (manager / employee) still decides which tools exist for someone (toolRegistry). The level says
 * how far a person's reach goes inside those tools: whose tasks they see, who they may give work to, whose
 * approval counts, and whose private chats their memory can draw on. Levels come from the company's own
 * setup (seed `accessLevels`, or ACCESS_LEVELS) and are never read from a message or inferred from a job title.
 */
export const ACCESS_LEVELS = ["staff", "lead", "manager", "owner"] as const;
export type AccessLevel = (typeof ACCESS_LEVELS)[number];

export type Capability =
  | "tasks.view_team"      // see tasks that belong to other people
  | "tasks.assign_others"  // give a coworker a task
  | "tasks.edit_team"      // change tasks that belong to other people
  | "people.broadcast"     // send one message to the whole team
  | "requests.approve";    // a yes here is an approval (time off), not just an answer

const MINIMUM: Record<Capability, AccessLevel> = {
  "tasks.view_team": "lead",
  "tasks.assign_others": "lead",
  "tasks.edit_team": "lead",
  "people.broadcast": "lead",
  "requests.approve": "manager",
};

type Ranked = { role: string; level?: AccessLevel };

/** Role and level can't contradict each other: only managers reach manager/owner, and employees stop at lead. */
export function levelOf(actor: Ranked): AccessLevel {
  if (actor.role === "manager") return actor.level === "owner" ? "owner" : "manager";
  return actor.level === "lead" ? "lead" : "staff";
}

export const rankOf = (actor: Ranked): number => ACCESS_LEVELS.indexOf(levelOf(actor));

export function can(actor: Ranked, capability: Capability): boolean {
  return rankOf(actor) >= ACCESS_LEVELS.indexOf(MINIMUM[capability]);
}

/** ACCESS_LEVELS="crunch-tutor/ct-admin=lead, crunch-tutor/ct-owner=owner" */
export function parseAccessLevels(spec: string): { companyId: string; employeeId: string; level: AccessLevel }[] {
  return spec.split(/[,;\n]/).map((s) => s.trim()).filter(Boolean).map((entry) => {
    const match = /^([^/=\s]+)\/([^/=\s]+)\s*=\s*(\w+)$/.exec(entry);
    const level = match?.[3].toLowerCase() as AccessLevel | undefined;
    if (!match || !level || !ACCESS_LEVELS.includes(level)) {
      throw new Error(`ACCESS_LEVELS entry "${entry}" must look like companyId/employeeId=${ACCESS_LEVELS.join("|")}`);
    }
    return { companyId: match[1], employeeId: match[2], level };
  });
}
