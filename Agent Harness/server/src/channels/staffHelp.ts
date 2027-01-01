/** Match only standalone questions about how to use staff chat. */
import { readText } from "./factContext";
import type { Channel } from "./outbox";

type Topic = "general" | "automation" | "briefing" | "reminders" | "alerts" | "files" | "receipts" | "team" | "receive_messages" | "shift" | "approvals";
const HELP_TOPICS: [Topic, RegExp][] = [
  ["general", /^(?:help|what can you (?:do|help(?: me)? with)|what can i ask you(?: about| to do)?|how do i use (?:along|this bot|you)|what are your capabilities)$/],
  ["automation", /^(?:what can (?:i automate|you automate(?: for me)?)|how can i automate (?:my work|routine checks)|help with automation)$/],
  ["briefing", /^(?:help with (?:daily |private )?(?:briefings?|digests?)|how (?:do|can) i (?:set up|schedule|get|enable) (?:my |an? )?(?:(?:short|morning|daily|weekday|private|task) )*(?:briefing|digest))$/],
  ["reminders", /^(?:help with (?:timed )?reminders?|how (?:do|can) i (?:set|set up|schedule|manage|use) (?:an? |my |timed |recurring )?reminders?|how do reminders work)$/],
  ["alerts", /^(?:help with (?:task )?alerts|how (?:do|can) i (?:set|set up|manage|use) (?:a |my )?(?:task )?alerts?|how do task alerts work)$/],
  ["files", /^(?:help with (?:business )?(?:files|uploads|documents)|what can (?:i|you) do with (?:business )?(?:files|uploads|documents)|how (?:do|can) i (?:upload|send|read|ask about) (?:an? |my )?(?:files?|documents?|pdfs?|photos?))$/],
  ["receipts", /^(?:help with (?:receipts?|invoices?|bills?)(?: and (?:receipts?|invoices?|bills?))?|how can you help(?: me)? with (?:receipts?|invoices?|bills?)(?: and (?:receipts?|invoices?|bills?))?)$/],
  ["team", /^(?:help with team follow[- ]?ups|how can you help(?: me)? follow up with (?:my|the|our) team|how (?:do|can) i (?:follow up with (?:my|the|our) team|ask a teammate a question|message a teammate))$/],
  ["receive_messages", /^(?:how (?:do|can) i (?:get|receive|read|see|check) (?:(?:my|waiting|team) (?:messages|replies)|(?:messages|replies) from (?:my |our |the )?(?:coworkers|co-workers|teammates|team))|how (?:do|can) (?:my |our |the )?(?:coworkers|co-workers|teammates|team) (?:send me (?:a message|messages)|message me)(?: (?:here|through along))?|how (?:are|do) (?:team|staff) messages (?:delivered|reach me))$/],
  ["shift", /^(?:help with (?:my )?shifts?|how (?:do|can) i (?:see|find|check|look up) (?:my (?:next )?shifts?|(?:when|whether) i (?:work|am scheduled)))$/],
  ["approvals", /^(?:help with (?:reviewing )?approvals|which things need my approval|what (?:types?|kinds?) of (?:actions|requests|changes) (?:need|require) (?:my )?approval|how (?:do|can) i (?:approve|review) (?:a proposal|proposals))$/],
];

export function staffHelpTopic(raw: string): Topic | undefined {
  const text = readText(raw);
  return HELP_TOPICS.find(([, pattern]) => pattern.test(text))?.[0];
}

export interface StaffHelpCapabilities {
  channel: Channel;
  replyOnly: boolean;
  manager: boolean;
  teamTasks: boolean;
  linkedStaff: boolean;
  taskRead: boolean;
  taskWrite: boolean;
  scheduleRead: boolean;
  scheduleDraft: boolean;
  companyRead: boolean;
  messages: boolean;
  reminders: boolean;
  taskAlerts: boolean;
  workspace: boolean;
  fileRead: boolean;
  fileChecks: boolean;
  fileUpload: boolean;
  reviewEmail: boolean;
}

const BRIEFING = "“send me a daily briefing at 8:15am”";
const REMINDER = "“remind me in 15 minutes to check the front desk”";
const REPEAT = "“remind me every weekday at 9am to check the front desk”";
const ALERT = "“let me know when task #7 is done”";
const NO_AGENDA = "Ask a manager to check which work tools are enabled for your account here.";

function delivery(c: StaffHelpCapabilities) {
  if (c.channel === "imessage" && c.replyOnly) {
    return "On this reply-only iMessage line, due reminders and alerts wait for your next DM.";
  }
  if (c.channel === "telegram" && !c.replyOnly) {
    return "DM /start to opt in to proactive messages or /stop to pause them. Your manager controls staff roster access.";
  }
  return "";
}

function lines(...text: (string | false | undefined)[]) {
  return text.filter(Boolean).join("\n");
}

function files(c: StaffHelpCapabilities, receipts: boolean) {
  if (!c.manager) return "Ask your manager to handle that business request.";
  if (!c.workspace) return "Business integrations are unavailable here.";
  if (!c.fileRead) return "Ask a manager with permission to read the company workspace.";
  if (receipts) {
    return lines(
      c.fileUpload
        ? "Send a supported receipt or invoice here and ask “What is the total on page 1?”"
        : "For a receipt or invoice already in the workspace, text “Read page 1 of invoice.pdf” using its exact filename.",
      c.reminders && "After checking the amount and due date, text “remind me tomorrow at 9am to review the invoice” or give your own time.",
      c.reminders && delivery(c),
    );
  }
  return lines(
    c.fileUpload
      ? "Send a supported document or photo up to 5 MiB with a caption like “What is the total on page 1?”"
      : "For a document already in the business workspace, text “Read page 1 of estimate.pdf” using its exact filename.",
    c.fileChecks && "Text “check for new files” to see recent uploads to the company workspace.",
  );
}

export function staffHelp(topic: Topic, c: StaffHelpCapabilities): string {
  const ownBriefing = c.taskRead && c.linkedStaff;
  const workInbox = c.linkedStaff && (c.taskRead || c.messages);
  switch (topic) {
    case "briefing":
      if (!ownBriefing) return "A private task briefing needs a linked staff roster entry and permission to read tasks.";
      return lines(
        c.reminders ? "Text " + BRIEFING + ". Use your company time zone. Text “my reminders” to manage it." :
          "Timed briefings are unavailable here. Text “my day” for a one-time overview of your assignments.",
        c.reminders && delivery(c),
      );
    case "reminders":
      if (!c.reminders) return "Timed reminders are unavailable on this account and channel." +
        (ownBriefing ? " For a one-time view of your assignments, text “my day”." : "");
      return lines(
        "Text " + REMINDER + " for a one-time reminder, or " + REPEAT + " to repeat it.",
        "Text “my reminders” for the list. To move or cancel one, use its number in “move reminder 3 to 8:30am” or “cancel reminder 3”.",
        delivery(c),
      );
    case "alerts":
      if (!c.taskAlerts) return "Private task alerts need a linked staff account with task access on a supported channel.";
      return lines(
        "Text " + ALERT + " or “notify me if task #7 becomes overdue” using the actual task number. " +
          (c.teamTasks ? "You can watch assigned tasks you can read." : "You can watch your own assignments."),
        "Text “my alerts” to see the alert numbers or “cancel alert 3” with the number you want to stop.",
        delivery(c),
      );
    case "automation": {
      const options = lines(
        c.reminders && "• " + REPEAT + " for a repeating reminder.",
        c.reminders && ownBriefing && "• " + BRIEFING + " for a fresh private task summary.",
        c.taskAlerts && "• " + ALERT + " for a one-time task update. Use your task number.",
        c.reminders && c.fileChecks && "• “check for new files every day at 11am” for a private workspace upload summary.",
      );
      if (!options) return "Scheduled checks are unavailable here." + (ownBriefing ? " Text “my day” for a one-time overview." : "");
      return lines(options, c.taskAlerts ? "Use “my reminders” or “my alerts” to review what you’ve set up."
        : "Use “my reminders” to review what you’ve set up.", delivery(c));
    }
    case "files":
    case "receipts":
      return files(c, topic === "receipts");
    case "team":
      if (!c.messages || !c.linkedStaff) return "Ask your manager how staff follow-ups are handled here.";
      return lines(
        "Text “ask Maya if they can open on Friday”, using a linked teammate’s name. To check for answers, text “any replies?”",
        c.channel === "imessage" && c.replyOnly && "On this reply-only iMessage line, the teammate sees the question the next time they DM Along.",
        c.channel === "telegram" && "Teammates need a linked account and must DM /start to opt in to messages.",
        workInbox && "Text “my work inbox” for questions you’ve sent and those that need your reply.",
      );
    case "receive_messages":
      if (!c.messages || !c.linkedStaff) return "Ask your manager to check whether your account is linked for team messages.";
      return lines(
        c.replyOnly ? "Messages from linked teammates wait for your next DM to Along."
          : "Messages from linked teammates can arrive in this private chat.",
        !c.replyOnly && c.channel === "telegram" && delivery(c),
        "If more messages are waiting, text “next messages”. For answers to questions you asked, text “any replies?”.",
        workInbox && "Text “my work inbox” to see which questions need your reply and which are waiting for an answer.",
      );
    case "shift":
      return c.scheduleRead ? "Text “when do I work?” to check the latest saved schedule, or “am I working Friday?” for a specific day."
        : "Ask a manager to share the schedule or check your schedule access.";
    case "approvals":
      if (!c.manager) return "Managers review proposals in their private chat." + (workInbox
        ? " Text “my work inbox” for follow-ups assigned to you." : "");
      return lines(
        "When I show a proposal, review the details before deciding. Text “show my pending approvals” to see what’s waiting.",
        c.fileRead && c.taskWrite && "Tasks proposed from a document wait for review before they are added.",
        c.reviewEmail && "Sending an email requires approval here.",
        "Use “approve item 1” or “cancel item 1” with the number from your list.",
      );
    case "general": {
      const options = lines(
        ownBriefing && "• Assignments and follow-ups. Text “my day” or “my work inbox”.",
        !ownBriefing && workInbox && "• Follow-ups. Text “my work inbox”.",
        c.taskRead && !c.linkedStaff && "• Check work. Text “show #7” with a task number you can access.",
        c.taskWrite && c.linkedStaff && (c.teamTasks ? "• Assign work. Text “give Maya a task to check the front desk”, using your teammate’s name."
          : "• Add your own task. Text “add a task for me to check the front desk”."),
        c.scheduleRead && "• Saved shifts. Text “when do I work?”",
        c.scheduleDraft && "• Schedule drafts. Text “build next week’s schedule from the staff texts”.",
        c.companyRead && "• Company information. Text “what are our hours?”",
        c.reminders && "• Private reminders. Text “help with reminders” for examples or “what can I automate?” for scheduled checks.",
        c.fileRead && "• Business workspace. Text “what can I do with files?”",
      );
      return options ? lines(options, delivery(c)) : NO_AGENDA;
    }
  }
}
