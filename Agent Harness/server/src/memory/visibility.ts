/**
 * Who may see a remembered fact or message. Code, not prompt wording, decides this:
 * the profile and search_memory only ever contain what the asking actor may see.
 *
 * Group scope and optional sharing with DMs are checked separately from the sender's role.
 */
import { levelOf, type AccessLevel } from "../access/levels";
import type { Audience, ChatType, MemoryFact } from "./types";

export type TelegramGroupMemory = "room" | "managers" | "company";

export interface Viewer {
  role: string;
  employeeId?: string;
  level?: AccessLevel;
  /** The actual audience of a reply, supplied by the channel independently of the sender's role. */
  group?: { channel: string; conversationId: string };
}

/** The policy comes from the runtime, never a request. An omitted viewer denotes an
 * internal consolidation read. Replies to groups always use the exact group instead. */
export function excludeTelegramGroups(viewer: Viewer | undefined, policy: TelegramGroupMemory): boolean {
  return !!viewer && !viewer.group && policy !== "company" && !(policy === "managers" && viewer.role === "manager");
}

/** Audiences the viewer is limited to (`only`) or shut out of (`not`). Neither = the whole company. */
export function audienceRule(viewer: Viewer): { only?: Audience[]; not?: Audience[] } {
  if (viewer.group) return { only: ["company"] };
  const level = levelOf(viewer);
  if (level === "owner") return {};
  if (level === "manager") return { not: ["owners"] };
  return { only: viewer.employeeId ? ["company", `person:${viewer.employeeId}`] : ["company"] };
}

/** Even a manager addressing the assistant in a group may only bring up that group's own messages. */
export function canSeeFact(
  viewer: Viewer, fact: MemoryFact, policy: TelegramGroupMemory = "room", legacyChannel?: () => string | undefined,
): boolean {
  if (!canSee(viewer, fact.audience)) return false;
  if (viewer.group) return fact.source.channel === viewer.group.channel &&
    fact.source.conversationId === viewer.group.conversationId;
  if (fact.audience !== "company" || !excludeTelegramGroups(viewer, policy)) return true;
  const channel = fact.source.channel ?? legacyChannel?.();
  return !!channel && channel !== "telegram";
}

export function canSee(viewer: Viewer, audience: Audience): boolean {
  const { only, not } = audienceRule(viewer);
  return only ? only.includes(audience) : !not?.includes(audience);
}

/** The audience of a conversation: a group is shared; a DM is private to the person (and those above them). */
export function audienceOf(chatType: ChatType, sender: { role: string; employeeId?: string; userId: string; level?: AccessLevel }): Audience {
  if (chatType === "group") return "company";
  const level = levelOf(sender);
  if (level === "owner") return "owners";
  if (level === "manager") return "managers";
  return `person:${sender.employeeId ?? sender.userId}`;
}

/** Where a fact was said, for the prompt ("said in a DM"). */
export function describeAudience(audience: Audience): string {
  if (audience === "company") return "group chat";
  if (audience === "owners") return "owner DM";
  if (audience === "managers") return "manager DM";
  return "DM";
}
