/**
 * Every user-facing string, in one place. Keep them short: these are texts.
 * Names are used instead of pronouns on purpose.
 */
export const copy = {
  unknownSender: (business: string) =>
    `Hi! This number is for staff of ${business}. If you work there, ask your manager to add you.`,

  optInPrompt: (name: string, business: string, owner: string) =>
    `Hi ${name}, this is the scheduling assistant for ${business}. ${owner} set this up to text you about shifts and requests. Reply YES to start getting texts. Msg & data rates may apply. Reply STOP to opt out, HELP for help.`,
  optInConfirmed: (business: string) =>
    `You're all set! You'll get scheduling texts from ${business} here. Reply STOP anytime to opt out.`,
  stopConfirmed: (business: string) =>
    `You're unsubscribed from ${business} scheduling texts and won't get more messages. Reply START to resubscribe.`,
  startConfirmed: (business: string) =>
    `You're resubscribed to ${business} scheduling texts. Reply STOP anytime to opt out.`,
  help: (business: string, owner: string) =>
    `${business} scheduling assistant. Text me about shifts, time off, or running late, and I'll pass anything else to ${owner}. Reply STOP to opt out.`,

  nothingPending: () =>
    `I don't have anything waiting on your answer right now. If you need something, just tell me.`,
  replyYesNo: (question: string) => `Sorry, I didn't catch that. ${question}`,
  replyNumber: (max: number) => `Please reply with a number from 1 to ${max}.`,
  disambiguate: (labels: string[]) =>
    `Which one are you answering?\n${labels.map((l, i) => `${i + 1}) ${l}`).join('\n')}\nReply with the number.`,
  unmatchedAnswer: (labels: string[]) =>
    `Sorry, I didn't catch that. These are waiting on you:\n${labels.map((l, i) => `${i + 1}) ${l}`).join('\n')}\nReply YES or NO and I'll ask which one.`,
  noLongerOpen: () => `That one isn't open anymore, so there's nothing to answer.`,

  // coverage
  coverageAcceptedThanks: (name: string, owner: string) =>
    `Thanks, ${name}! I've asked ${owner} to confirm and I'll text you once it's set.`,
  coverageDeclinedThanks: () => `No problem, thanks for letting me know.`,
  coverageAlreadyHandled: () => `Thanks! That shift has already been sorted out.`,
  coverageApprovalQuestion: (coverer: string, requester: string, shift: string) =>
    `${coverer} offered to cover ${requester}'s shift (${shift}). Approve? Reply YES or NO.`,
  coverageApprovalSummary: (coverer: string, requester: string, shift: string) =>
    `${coverer} covering ${requester}, ${shift}`,

  // owner approvals
  callOutQuestion: (name: string, when: string) =>
    `${name} can't make ${when}. Approve the call-out? Reply YES or NO.`,
  callOutSummary: (name: string, when: string) => `${name} calling out, ${when}`,
  timeOffQuestion: (name: string, when: string, shifts: string) =>
    `${name} asked for ${when} off${shifts}. Approve? Reply YES or NO.`,
  timeOffSummary: (name: string, when: string) => `${name} time off, ${when}`,
  requestAck: (owner: string, what: string) =>
    `Got it. I've sent ${what} to ${owner} and I'll text you when ${owner} replies.`,

  approvedToRequester: (owner: string, what: string) => `Good news: ${owner} approved ${what}.`,
  rejectedToRequester: (owner: string, what: string) =>
    `${owner} wasn't able to approve ${what}. Reach out to ${owner} if you have questions.`,
  coverConfirmed: (shift: string) => `You're confirmed to cover ${shift}. Thanks!`,
  ownerDone: (names: string[]) =>
    names.length ? `Done. I've let ${names.join(' and ')} know.` : 'Done.',
  alreadyDecided: () => `That request was already handled, so nothing changed.`,

  // late
  lateAlert: (name: string, minutes: number | undefined, shift: string | null) =>
    `Heads up: ${name} is running ${minutes ? `about ${minutes} min ` : ''}late${shift ? ` for ${shift}` : ''}.`,
  lateAck: (owner: string) => `Thanks for the heads-up. I've let ${owner} know.`,

  // escalation
  escalationToOwner: (name: string, text: string) =>
    `${name} texted: "${text}". I wasn't sure how to handle it, so I'm passing it to you.`,
  escalationAck: (owner: string) =>
    `Thanks. I've passed this to ${owner}, who will get back to you.`,
  managerUnsupported: () =>
    `Sorry, I can't handle that yet. For now I can take YES/NO answers to approval requests, new tickets, and ticket replies like "#14 done".`,

  // ---- tickets ----
  ticketLogged: (n: number, title: string, assignee: string) =>
    `Got it, logged #${n}: ${title}. I'll make sure ${assignee} sees it.`,
  ticketLoggedSelf: (n: number, title: string, due: string | null) =>
    due
      ? `Got it, logged #${n}: ${title}, due ${due}. I'll remind you then.`
      : `Got it, logged #${n}: ${title}. It'll be in your morning list until it's done.`,
  ticketLoggedOwn: (n: number, title: string) =>
    `Got it, logged #${n}: ${title}. It's on your list.`,
  ticketDuplicate: (n: number) => `Already on the list as #${n}, I added your note.`,
  ticketNotice: (n: number, from: string, priority: string, title: string, extra: string) =>
    `New #${n} from ${from}${priority === 'normal' ? '' : ` (${priority})`}: ${title}${extra}. Reply DONE, ON IT, or SNOOZE 2H.`,
  ticketReminder: (n: number, priority: string, title: string, extra: string) =>
    `${priority === 'urgent' ? 'Still urgent' : 'Reminder'}: #${n} is open: ${title}${extra}. Reply DONE, ON IT, or SNOOZE 2H.`,
  ticketDueToday: (n: number, title: string) =>
    `Due today: #${n} ${title}. Reply DONE when it's handled.`,
  ticketBack: (n: number, title: string) =>
    `Back on your list: #${n} ${title}. Reply DONE, ON IT, or SNOOZE 2H.`,
  ticketEscalation: (n: number, priority: string, title: string, assignee: string, age: string) =>
    `#${n} (${priority}) has been open ${age} without an answer from ${assignee}: ${title}. Reply ON IT, DONE, or GIVE IT TO <name>.`,
  ticketHandedTo: (from: string, n: number, title: string) =>
    `${from} gave you #${n}: ${title}. Reply DONE, ON IT, or SNOOZE 2H.`,
  ticketDoneToRequester: (n: number, title: string, by: string, note: string | null) =>
    `Update on #${n} (${title}): ${by} marked it done.${note ? ` Note: ${note}` : ''}`,
  ticketCancelledToRequester: (n: number, title: string, by: string) =>
    `#${n} (${title}) was closed by ${by} as not needed.`,
  ticketClosedByRequester: (who: string, n: number, title: string, how: 'done' | 'cancelled') =>
    how === 'done'
      ? `${who} says #${n} (${title}) is taken care of. I've closed it.`
      : `${who} says #${n} (${title}) isn't needed anymore. I've closed it.`,
  ticketMergedToRequester: (n: number, into: number) =>
    `Your #${n} is being handled as #${into}. I'll let you know when it's done.`,
  ticketPriorityToAssignee: (by: string, n: number, priority: string) =>
    `${by} made #${n} ${priority}.`,

  ticketMarkedDone: (n: number, told: string[]) =>
    told.length ? `Marked #${n} done. I've let ${told.join(' and ')} know.` : `Marked #${n} done.`,
  ticketAskNote: (n: number, told: string[]) =>
    `${copy.ticketMarkedDone(n, told)} Want to add a one-line note on what was done? Just reply, or ignore this.`,
  ticketNoteAdded: (n: number) => `Thanks, added your note to #${n}.`,
  ticketAcked: (n: number) => `Thanks, #${n} is marked as on it.`,
  ticketStarted: (n: number) => `Got it, #${n} is in progress.`,
  ticketBlocked: (n: number) =>
    `Got it, #${n} is marked blocked. I'll keep it in your morning list.`,
  ticketSnoozed: (n: number, until: string) => `Snoozed #${n} until ${until}.`,
  ticketSnoozeUnclear: () =>
    `When should I bring it back? For example "snooze 2h" or "snooze monday".`,
  ticketCancelled: (n: number, told: string[]) =>
    told.length
      ? `Closed #${n} as not needed. I've let ${told.join(' and ')} know.`
      : `Closed #${n} as not needed.`,
  ticketPriorityChanged: (n: number, priority: string) => `#${n} is now ${priority}.`,
  ticketReassigned: (n: number, to: string) => `Done, #${n} is ${to}'s now. I've let ${to} know.`,
  ticketReassignAsked: (owner: string, n: number, to: string) =>
    `I've asked ${owner} to OK giving #${n} to ${to}. I'll text you when ${owner} replies.`,
  ticketReassignQuestion: (by: string, n: number, title: string, to: string) =>
    `${by} wants to give #${n} (${title}) to ${to}. OK? Reply YES or NO.`,
  ticketReassignSummary: (n: number, to: string) => `Give #${n} to ${to}`,
  ticketReassignApproved: (owner: string, n: number, to: string) =>
    `${owner} OK'd it: #${n} is ${to}'s now. I've let ${to} know.`,
  ticketReassignDeclined: (owner: string, n: number) =>
    `${owner} said no to handing off #${n}, so it stays with you.`,
  ticketReassignActed: (by: string, n: number, to: string) => `FYI: ${by} gave #${n} to ${to}.`,
  ticketAlreadyAssigned: (n: number, to: string) => `#${n} is already ${to}'s.`,
  ticketUnknownPerson: (name: string) =>
    `I don't know anyone named ${name} here. Try their first name as it's saved.`,
  ticketMerged: (n: number, into: number) => `Merged #${n} into #${into}.`,
  ticketNotFound: (n: number) => `I couldn't find an open #${n}.`,
  ticketAlreadyClosed: (n: number, status: string) => `#${n} is already closed (${status}).`,
  ticketNotAllowed: (n: number, manager: string) =>
    `Sorry, only the person it's assigned to, the person who reported it, or ${manager} can change #${n} that way.`,
  ticketReplyHint: () =>
    `To update a ticket, reply DONE, ON IT, SNOOZE 2H, or name it, like "#14 done".`,
  ticketDisambiguate: (labels: string[]) =>
    `Which ticket?\n${labels.join('\n')}\nReply with the ticket number, like ${labels[0]?.match(/#(\d+)/)?.[1] ?? '14'}.`,
  ticketSummary: (n: number, title: string) => `#${n} ${title}`,
  ticketDigest: (name: string, total: number, lines: string[], more: number, example: number) =>
    `Morning, ${name}. ${total} open ticket${total === 1 ? '' : 's'}:\n${lines.join('\n')}${more ? `\n+${more} more` : ''}\nReply like "#${example} done".`,
};
