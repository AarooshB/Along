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
    `Sorry, I can't handle that yet. For now I can take YES/NO answers to approval requests.`,
};
