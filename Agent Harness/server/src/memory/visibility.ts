/**
 * Who may see a remembered fact or message. Code, not prompt wording, decides this:
 * the profile and search_memory only ever contain what the asking actor may see.
 *
 *   owner    everything
 *   manager  everything except the owner's private chat
 *   lead     group chats and their own chat (a lead's reach over tasks doesn't open coworkers' private chats)
 *   staff    group chats and their own chat
 */
import { levelOf, type AccessLevel } from "../access/levels";
import type { Audience, ChatType } from "./types";

export interface Viewer {
  role: string;
  employeeId?: string;
  level?: AccessLevel;
}

/** Audiences the viewer is limited to (`only`) or shut out of (`not`). Neither = the whole company. */
export function audienceRule(viewer: Viewer): { only?: Audience[]; not?: Audience[] } {
  const level = levelOf(viewer);
  if (level === "owner") return {};
  if (level === "manager") return { not: ["owners"] };
  return { only: viewer.employeeId ? ["company", `person:${viewer.employeeId}`] : ["company"] };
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
