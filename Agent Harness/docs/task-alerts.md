# Private task alerts

Text Along in a DM to watch a specific task. Each alert sends one update to the account that requested it. Staff can watch their assignments. Leads and managers can also watch assignments they are allowed to read.

| Text | Result |
| --- | --- |
| `Let me know when task #7 is done` | Receive a private update when the task is marked done. |
| `Notify me if task #7 becomes overdue` | Receive a private update if the task stays open past its saved deadline. |
| `Let me know when Maya completes task #7` | Watch for completion after checking the named teammate against the task’s current assignee. |
| `my alerts` or `show alert 3` | See the active alerts you set on this account and channel. |
| `cancel alert 3` | Stop an active alert using the number from your list. |

Use the task number from your task list and the alert number from `my alerts`. Repeating the same active request returns its existing alert number. You can keep up to ten active alerts per account and channel. For a one-time overview across your assignments, text `my work inbox`.

Each watch starts from an explicit request for an event on one task. For a check at a regular time, use a [private briefing or reminder](telegram.md#private-checks-and-uploads). [Slack's event-triggered task guide](https://slack.com/blog/news/slackbot-proactive-ai-updates) describes the distinction between reacting to a defined event and running on a schedule.

Overdue alerts use the company’s time zone and follow deadline changes while the task stays open. A date-only task becomes overdue at the start of the next local day. If a saved time repeats during a clock change, the first occurrence applies. If it falls in a gap, the first valid minute after the gap applies. Reassignment ends a watch. Completion also ends an overdue watch.

On reply-only iMessage, Along includes ready alerts in your next DM. When proactive delivery is enabled, the channel can send the update as a new private message. On Telegram, send `/stop` to pause proactive DMs and `/start` to resume future alerts. An event that comes due during a pause is skipped.

Along checks the current assignment, linked account and task permissions before delivering an alert. The update contains the task number and its new state. You can use that number to open the task in your private chat.
