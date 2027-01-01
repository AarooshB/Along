# Telegram for staff

**Open demo**. Set `TELEGRAM_OPEN_DEMO=true` in the private telegram.env or harness .env. Leave IDs blank for open chat. Anyone can DM or use `/along@YourBotName` in any group. Unlinked users and unlisted rooms use local Ollama with `qwen3.5:4b`, six recent turns per sender and topic, no paid calls or staff data. DM `/id` to see your numeric ID. Verify each roster mapping separately. Only link the verified owner to the manager account. Set the flag to false to close the demo. The rest of this guide covers staff access.

A single bot can answer staff DMs, join approved groups, and post later even when nobody is texting. Along can remind a team to close up, ask a coworker about coverage, carry the answer back privately and notify a manager about a booking request. Staff workflows require a verified account link.

The [Telegram bot platform](https://core.telegram.org/bots) is free for ordinary use. A bot needs each person to open a private conversation first. Adding the bot to a group alone does **not** authorize private messages. Along uses regular [Bot API](https://core.telegram.org/bots/api) calls, with long polling and no paid broadcasts. Hosting, model calls and optional web searches have their own costs.

## First run on this Mac

Use the launcher from your checkout. The examples use `main` for a new test service. For an existing pilot, use its current worktree and branch to retain its data. The private `.along-env/` folder is alongside the main clone. See the [launcher guide](../../LAUNCH.md) for paired Photon and Telegram setup.

1. [Create a dedicated bot](https://core.telegram.org/bots/tutorial#obtain-your-bot-token) with `/newbot` in [@BotFather](https://t.me/BotFather). Put its token in `TELEGRAM_BOT_TOKEN` in the private file `.along-env/telegram.env`. If the file is missing, running `./launch.sh telegram-ids` creates a blank template. Keep the token out of chat, git, screenshots and command history.
2. Add the bot to a private staff-only group where it can post. Have each tester DM it `/id`. In the group, send `/id@YourBotName`, using the actual bot username. Run `./launch.sh telegram-ids` **before** starting the listener. The terminal displays pending IDs. It sends no replies, changes no webhook and grants no access. It reads one batch, so use a new bot without a backlog. Verify each numeric ID with its owner, for example by having one person at a time send the command.
3. Map each Telegram user once and list the approved negative group IDs. Leave `TELEGRAM_GROUP_IDS` empty for DMs only. Display names, @usernames and phone numbers cannot claim accounts. Keep only members who should see **everything posted in the group**, including replies and reminders. The sender list cannot prevent other group members from reading them.
4. Choose **one** roster for this bot. With the standard Crunch Tutor demo, the remaining lines in `.along-env/telegram.env` might look like this. Replace every example number.

   ```dotenv
   TELEGRAM_CONTACTS=123456789=crunch-manager,234567890=crunch-employee,345678901=crunch-tutor/ct-t2
   TELEGRAM_GROUP_IDS=-1001234567890
   ```

   For the [Willow Bike Service example](../examples/service-business/README.md) use `123456789=willow-manager,234567890=willow-nia` instead. Set `COMPANIES_DIR=examples/service-business/companies` in the branch's `Agent Harness/.env` or prefix the launch command with that setting every time. The launcher copies `.along-env/agent-harness.env` only if the branch has no harness file yet. Use a separate test bot and database when switching businesses. Keep account and employee IDs stable.
5. Start the staff service when ready to **replace the previously running mode**. `main` is the Git branch. `telegram` selects the provider. For a configured pilot that uses both providers, select `paired` with the pilot's existing branch and worktree.

   ```sh
   ./launch.sh main telegram
   ./launch.sh status
   ```

   Startup checks the roster and bot before stopping the old stack. The bot must have no webhook and no other poller. The launcher uses a loopback staff API with an automatically provisioned channel key. See [dependencies and paths](../../LAUNCH.md). For a local model, start Ollama with `qwen3.5:4b` installed and set `LLM_PROVIDER=ollama`, `MEMORY_ENRICH=off` and `WEB=off` in the branch's harness file. A hosted model may receive staff text. Review that choice with staff before use.
6. Wait for **Telegram connected**, then have everyone send `/start` **privately**. A direct text can open an initial conversation too. `/stop` pauses proactive DMs across the person's private topics. Direct questions still work. Send `/start` to resume recurring reminders at their next scheduled time. If Along says someone is unavailable, open the DM first and then repeat the request.

## Group visibility

With [Telegram privacy mode](https://core.telegram.org/bots/features#privacy-mode) on, use `/along@YourBotName what time do we open on Saturday?` or reply to one of the bot's messages. Those are the most reliable ways to address the bot in a busy group. The bot can only act on messages Telegram actually delivers to it.

For **ordinary group questions without a tag**, tell the group what Along will receive and retain, disable privacy for this bot in BotFather (`/setprivacy`), then remove and re-add the bot to the approved group. It doesn't need administrator privileges. This setting affects all groups using the bot. Along also checks its own group and sender lists. Use a dedicated bot only in staff groups.

- A tag, its real @username, a reply to the bot or a directed command gets its attention. It can answer a clear question about a known company fact or a dated shift without a tag. Uncertain or unrelated chatter stays quiet. Clear task requests, issue reports, resolutions and reminders can also trigger it. Availability updates can be recorded quietly for scheduling.
- Replies to a group stay in that group and forum topic. The assistant can recall the same room's messages and show tasks created there. A manager speaking in a group has the same public audience as a coworker. Use a DM for approvals, private questions, customer details and schedule changes.
- The default `TELEGRAM_GROUP_MEMORY=room` keeps group transcripts, learned facts and digests inside the original room. `managers` also permits manager and owner recall by DM. `company` lets any employee in the company recall them by DM. Set this in **Agent Harness/.env**. It governs recall of stored history too. [Memory rules](memory.md) still permit supervisors to review relevant staff DMs. Shared records such as tasks, explicit availability, time off and shift drafts have separate permissions.

## Two-minute test

Use imaginary data. Send one instruction at a time. For these examples Kit is the manager and Nia is an employee at Willow. With Crunch Tutor substitute Alex and Maya. Replace `YourBotName` and use the actual numbers returned by the bot.

| Where | Text | Expected result |
| --- | --- | --- |
| Each person's DM | `/start` | A greeting matching the correct account. |
| Group topic | `/remind@YourBotName us in 2 minutes to check the front desk` | One acknowledgement now and **one new post in this topic** when due. Nobody needs to reply. |
| Manager DM | `remind Nia in 2 minutes to bring the keys` | Nia gets a new private message from Along. |
| Group | `/along@YourBotName ask Nia if she can cover my Friday shift` | Nia gets a private question. Her DM reply goes back to the requester privately. The schedule stays unchanged. |
| Employee DM | `can I take Friday off?` | The manager receives a private question. A matching yes returns the decision to the employee and records the absence. |
| Manager DM | `remind me every weekday at 9am to check the workbench` | A repeating reminder in company time. Use `my reminders` then `cancel reminder 3` with the actual ID. |
| Employee DM | `book Guest One for a tune-up tomorrow at 3pm for 45 minutes` | A pending [staff booking](staff-bookings.md) and a private review alert with its number. No customer message. |

For ordinary ambient mode, try `lol see you there` (silence) then `what time do we open on Saturday?` (regular hours if known). Also try `/help`, `/tasks`, [availability corrections](staff-availability.md) and [draft shift swaps](shift-swaps.md). Regular group members may set one-time reminders for the group. Recurring reminders for other people require lead or manager access.

## Private checks and uploads

Each person can opt in by DM and choose a time in the company's time zone. Send `my reminders` to see scheduled checks. Use `move reminder 3 to 8:30am` to change the time of a private check or `cancel reminder 3` to stop it. Use the reminder number from your list. In reply-only iMessage mode a due check waits for the next DM.

To look up a scheduled reminder in a DM, text `reminder #3` or ask `what was the reminder about inventory?` with a word from its subject. After opening one, you can ask `what time was that for?`. Use `my reminders page 2` when the list has more entries. Searches cover reminders addressed to you and currently scheduled.

| Send in a DM | Result |
| --- | --- |
| `my work inbox` | A one-time checklist of your open task IDs and deadlines, questions to answer, replies you're waiting for, and booking requests. Managers see company booking requests they can review. Staff see their own requests. The preview uses IDs and times. Open an item with `my task #12`, `question #3` or `booking #5`. |
| `my inbox every weekday at 9am` | Opt in to a fresh private checklist. The assistant rereads the records and your permissions each time. |
| `my day` | A one-time briefing with up to eight active assignments grouped by deadline, plus unanswered-question counts when available. |
| `send me a daily briefing at 8:15am` | A fresh private task briefing each morning. You can also say `I want a short morning briefing every weekday at 8am`. |
| `remind me about task #7 every weekday at 9am` | Checks the current assignment and title at delivery. Stops at the next check if the task is finished, reassigned, deleted or no longer readable. |
| `check Maya's tasks every Monday at 10am` | A lead or manager can check a teammate's permitted assignments. Omit the schedule to check once. |
| `check for new files every day at 11am` | Managers see the count and up to five new filenames in the company workspace. A one-time check covers 24 hours. External inboxes and folders are outside this check. |
| `check public mentions of Acme Bikes every weekday at 9am` | With web search enabled, returns up to three matching links in the top results. Use a public name and omit private details. Links can repeat. |
| `let me know when task #7 is done` | Opt into a one-time [private task alert](task-alerts.md). You can also watch for a task becoming overdue. Use `my alerts` to see what you’ve set. |

For document uploads, the dedicated Telegram harness needs `BUSINESS_ENABLED=true` and a private `BUSINESS_API_TOKEN`. The launcher forwards that token to the listener alongside the separate channel key. The listener checks manager access before downloading a file. The server checks again on upload. Only linked manager DMs can add files this way. The workspace is shared with authorized company managers.

Send a [supported document or photo](business-integrations.md#reading-a-file) up to 5 MiB. Add a caption of up to 400 characters, such as “What is the total on page 3?” or “Propose tasks from this file”. Short follow-ups reuse recent verified context in the same DM topic. An exact, tabular source can also be used to [preview and approve a spreadsheet append](business-integrations.md#appending-from-an-email-or-file). Review the amount and date of an invoice before sending any suggested reminder. Along does not make payments.

## Keeping it running

- Keep the Mac awake and the listener online for prompt delivery. Use `./launch.sh logs listener` for standalone Telegram and `./launch.sh logs telegram-listener` for paired mode. `./launch.sh stop` stops the current stack. Use the same launch command and roster to resume. For recipients who stay subscribed, a repeated reminder catches up once after downtime, then returns to its local clock time. Telegram [retains incoming updates for up to 24 hours](https://core.telegram.org/bots/api#getting-updates).
- Preserve both `Agent Harness/server/data/telegram-<botID>.db` and `Interaction Interface/.data/telegram-<botID>.sqlite`, including SQLite journals during backups. They hold business data, opt-outs and replay protection. Restrict access and protect backups. Revoke lost tokens in BotFather. Remove departing staff from the mapping **and** from the Telegram group. Restart after an edit to the private file. Recheck IDs if Telegram upgrades a group to a supergroup.
- A queued message or an API acceptance can't prove a person read it. Along retries explicit rate limits, reuses delivery receipts and avoids blindly repeating a send after an ambiguous timeout. Verify uncertain handoffs directly with the recipient. [Delivery and evaluation notes](agent-reliability.md) explain the trade-offs.
- For an offline end-to-end check, run `./tests/check.sh` from the repository root after installing the Node packages and Python test environment. `npm run test:channels` inside `Agent Harness` runs just the simulated channel integration against a local staff HTTP server and temporary databases. Both use simulated providers.


The owner’s pilot uses `TELEGRAM_GROUP_MEMORY=company`. Tell staff before adding the bot that teammates can recall group discussions in a private chat. Removing the bot or removing a room from its allowlist invalidates old delivery targets once the listener sees the change. After rejoining, speak to the bot in each topic and recreate group reminders. Along skips deliveries that came due during a `/stop` pause. Use `my reminders` to see the recurring reminders still scheduled after `/start`.

### Telegram names for Crunch Tutor

Set `TELEGRAM_ROSTER=crunch-tutor` in telegram.env. Map the verified owner to `crunch-manager` and each linked employee to a unique stable ID such as `staff-001` in TELEGRAM_CONTACTS. Never recycle IDs. On launch the listener looks up private Telegram display names for these IDs and prepares a private roster outside Git. Exact duplicate names stop startup. Refresh after profile changes by relaunching. Public guests stay separate. The business profile remains Crunch Tutor. New staff have no shift availability or hours assigned.

### Quick staff onboarding

1. In a private chat send `/onboard` (or `/join`). Accept the Telegram name or choose a recognizable name. Enter a job title, subjects or skills, regular availability in company time and maximum weekly hours. For example, `Mon-Fri 15-19; Sat 10-14`. Skip availability to stay off shift drafts.
2. Check the preview. Send `save` or `/cancel`. Unfinished forms expire after 15 minutes or a listener restart. Existing linked staff can replace their own profiles through this flow. Access levels never change from a profile edit.
3. A new person sends their single-use `/add CODE` privately to the manager. Verify the sender before entering it in the bot DM. It expires after 15 minutes. Ask them to send `/start` once approved.
4. The manager can use `/team` to check membership and `/remove ID` to remove an employee added this way. Approved profiles persist in the private Telegram harness database. Removing access does not erase historical work records. Remove former staff from staff group chats separately.

The Crunch Tutor pilot allows 30 people including the manager. Keep the owner configured in the private file. Use onboarding for all other employees. Only authorized staff groups share the staff workspace.

If an employee already has a configured `staff-*` ID, saving the form updates that employee in place. No new invitation is needed. The saved profile is restored on restart only when the Telegram user and configured staff ID still match. Use `/cancel` to discard an unfinished form. The `/stop` and `/start` commands also end an unfinished form and apply the requested DM preference.
