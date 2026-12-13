/**
 * Who may see a remembered fact or message. Code, not prompt wording, decides this:
 * the profile and search_memory only ever contain what the asking actor may see.
 */
import type { Audience, ChatType } from "./types";

export interface Viewer {
  role: string;
  employeeId?: string;
}

/** A null filter grants access to every audience in the viewer's company. */
export function visibleAudiences(viewer: Viewer): Audience[] | null {
  if (viewer.role === "manager") return null;
  return viewer.employeeId ? ["company", `person:${viewer.employeeId}`] : ["company"];
}

export function canSee(viewer: Viewer, audience: Audience): boolean {
  const visible = visibleAudiences(viewer);
  return visible === null || visible.includes(audience);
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
