/**
 * Code routes for the manager conversation, tried in order before the model.
 *
 *   1. confirmation   "CONFIRM 1A2B3C4D" / "CANCEL …" for a pending profile edit
 *   2. preference     "Remember that we prioritize weekend sessions"
 *   3. taskRead       "What tasks do I have?"                    (reads.ts)
 *   4. scheduleRead   "What's the schedule?" "Who's working Sat?" (reads.ts)
 *   5. teamSchedule   "I got 3 employees A, B and C …"           (teamSchedule.ts)
 *   6. appointment    student bookings, which this Harness doesn't have
 *
 * A route returns a reply, or undefined to pass the text on. Everything else
 * (adding tasks, schedules with roster changes, policy questions) goes to the
 * model loop with the guards in actions.ts.
 */
import type { Runtime } from "../bootstrap";
import type { Actor, CompanyProfile, ScheduleResult } from "../contracts";
import type { ToolExecutionResult } from "../harness/types";
import { extractManagerPreference, PHOTON_MANAGER_CHANNEL } from "../memory";
import { confirmedReply, isAppointmentRequest } from "./actions";
import { answerSchedule, answerTasks, scheduleQuery, taskQuery } from "./reads";
import type { ManagerStore, TurnStatus } from "./store";
import { asksForSchedule, mentionsSchedule, parseTeam, planTeamSchedule, teamScheduleReply, teamScheduleRequest } from "./teamSchedule";

export const SESSION_ID = PHOTON_MANAGER_CHANNEL;

export interface Turn {
  rt: Runtime;
  store: ManagerStore;
  actor: Actor;
  profile: CompanyProfile;
  /** Execution id of this turn (idempotency and receipts). */
  id: string;
  text: string;
  messageId: string;
  /** The manager's previous messages in this conversation, oldest first. */
  priorUserTexts: string[];
}

export interface RouteResult {
  reply: string;
  status?: TurnStatus;
  toolResult?: ToolExecutionResult;
}

type Route = (turn: Turn) => Promise<RouteResult | undefined>;

export function sourceId(messageId: string): string {
  return `photon:${messageId}`;
}

const directContext = (turn: Turn) => ({
  actor: turn.actor, sessionId: SESSION_ID, source: "direct" as const, now: turn.rt.clock(), turnId: turn.id,
});

const confirmation: Route = async ({ rt, store, actor, id, text }) => {
  const command = /^(confirm|cancel)\s+([a-f0-9]{8})$/i.exec(text);
  if (!command) return undefined;
  const action = command[1].toLowerCase() === "confirm" ? "confirm" : "cancel";
  const proposal = store.claim(id, command[2].toUpperCase(), action, rt.clock());
  if (!proposal || action === "cancel") {
    return { reply: proposal ? "Cancelled that proposed change." : "That confirmation code is no longer active. You can check the current records or request a new proposal." };
  }
  const result = await rt.registry.execute(proposal.tool, proposal.args, {
    actor,
    sessionId: SESSION_ID,
    source: "agent",
    now: rt.clock(),
    conversation: proposal.conversation,
    turnId: id,
    idempotencyKey: `photon-manager:${id}`,
    confirmedProposal: true,
    proposalTime: new Date(proposal.now),
  });
  return {
    reply: confirmedReply(result, proposal.conversation.userMessage),
    status: result.ok ? "completed" : "failed",
    toolResult: result,
  };
};

const preference: Route = async ({ rt, actor, text, messageId }) => {
  if (!extractManagerPreference(text)) return undefined;
  const memory = rt.memory!;
  await memory.consolidate(actor.companyId);
  const saved = memory.findManagerPreference(actor, SESSION_ID, sourceId(messageId));
  return {
    reply: saved
      ? `I’ll remember this preference: ${saved.text}`
      : "Which saved preference should I replace? Include the subject and the new preference.",
  };
};

const taskRead: Route = async (turn) => {
  const query = taskQuery(turn.text);
  if (!query) return undefined;
  return { reply: await answerTasks(query, { registry: turn.rt.registry, actor: turn.actor, profile: turn.profile, ctx: directContext(turn) }) };
};

const scheduleRead: Route = async (turn) => {
  const query = isAppointmentRequest(turn.text) ? undefined : scheduleQuery(turn.text);
  if (!query) return undefined;
  return { reply: await answerSchedule(query, { registry: turn.rt.registry, actor: turn.actor, profile: turn.profile, ctx: directContext(turn) }) };
};

const teamSchedule: Route = async (turn) => {
  const { rt, store, text, profile, priorUserTexts } = turn;
  const listedTeam = parseTeam(text);
  if (listedTeam) store.saveTeam(listedTeam);
  const team = listedTeam ?? store.team();
  const wantsSchedule = listedTeam
    ? mentionsSchedule(text) || priorUserTexts.slice(-3).some(mentionsSchedule)
    : asksForSchedule(text);
  if (listedTeam && !wantsSchedule) {
    return { reply: `Got it, your team is ${listedTeam.join(", ")}. Text “make this week’s schedule” and tell me who’s off which day.` };
  }
  if (!team || !wantsSchedule || isAppointmentRequest(text)) return undefined;
  const plan = planTeamSchedule(text, team, profile, rt.clock());
  const result = await rt.registry.execute("generate_schedule", teamScheduleRequest(plan, profile), {
    ...directContext(turn), idempotencyKey: `photon-team:${turn.id}`,
  });
  if (!result.ok) {
    return { reply: "I couldn’t reach the scheduler just now, so nothing was saved. Please try again in a minute.", status: "failed", toolResult: result };
  }
  const output = result.output as ScheduleResult;
  return { reply: teamScheduleReply(plan, { id: output.draftId, result: output }), toolResult: result };
};

const appointment: Route = async ({ text }) => isAppointmentRequest(text)
  ? { reply: "I can work with staffing drafts here. Appointment lookup, booking and changes aren’t available." }
  : undefined;

const ROUTES: Route[] = [confirmation, preference, taskRead, scheduleRead, teamSchedule, appointment];

/** The first code route that answers this turn, or undefined to use the model. */
export async function routeInCode(turn: Turn): Promise<RouteResult | undefined> {
  for (const route of ROUTES) {
    const result = await route(turn);
    if (result) return result;
  }
  return undefined;
}
