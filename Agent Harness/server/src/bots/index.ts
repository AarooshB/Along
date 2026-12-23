/** Personal assistants in group chats: one assistant per person, coordinating in code. */
export { GroupCoordinator, COVER_ASK, MAX_LINES_PER_COVERAGE, MAX_LINES_PER_TURN, parseAnswer, type GroupTurnInput } from "./coordinator";
export { GroupBotStore, type CoverageRequest, type GroupMember, type GroupPrompt } from "./store";
export { botMessageSchema, speakerOf, type BotLine, type BotMessage } from "./protocol";
export { render } from "./renderer";
