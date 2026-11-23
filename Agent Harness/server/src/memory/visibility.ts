/**
 * Who may see a remembered fact or message. Code, not prompt wording, decides this:
 * the profile and search_memory only ever contain what the asking actor may see.
 */
import type { Audience, ChatType } from "./types";

export interface Viewer {
  role: string;
  employeeId?: string;
}

export function canSee(viewer: Viewer, audience: Audience): boolean {
  if (viewer.role === "manager") return true;
  if (audience === "company") return true;
  if (audience === "managers") return false;
  return !!viewer.employeeId && audience === `person:${viewer.employeeId}`;
}

/** The audience of a conversation: a group is shared; a DM is private to the person (and managers). */
export function audienceOf(chatType: ChatType, sender: { role: string; employeeId?: string; userId: string }): Audience {
  if (chatType === "group") return "company";
  if (sender.role === "manager") return "managers";
  return `person:${sender.employeeId ?? sender.userId}`;
}

/** Where a fact was said, for the prompt ("said in a DM"). */
export function describeAudience(audience: Audience): string {
  if (audience === "company") return "group chat";
  if (audience === "managers") return "manager DM";
  return "DM";
}
