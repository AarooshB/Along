# Interaction Interface

**The staff messaging bridge for Along.** Staff can text Along over Telegram, iMessage or WhatsApp. The listener forwards the sender, chat and text to the [Agent Harness](../Agent%20Harness/README.md) and replies in the original thread. The [launcher](../LAUNCH.md) starts both pieces together. Follow the [Telegram setup guide](../Agent%20Harness/docs/telegram.md) or [WhatsApp setup guide](../Agent%20Harness/docs/whatsapp.md) for those channels. The numbered steps below cover Photon Spectrum Stable.

```mermaid
flowchart LR
    phone["iPhone"] <--> photon["Photon Spectrum"] <--> listener["Interaction Interface<br/>(this folder)"]
    whatsapp["WhatsApp"] <--> green["GREEN-API"] <--> listener
    telegram["Telegram"] <--> bot["Bot API"] <--> listener
    listener -- "MODE=ai" --> ollama["Ollama"]
    listener -- "MODE=manager / harness" --> harness["Agent Harness"]
```

## Modes

| `MODE` | Who can text | What answers | Use it to |
| --- | --- | --- | --- |
| `echo` (default) | Allowlisted numbers | `Echo: <your text>` | Check that Photon is wired up |
| `ai` | Allowlisted numbers | Local Ollama (`qwen3.5:4b`), with saved history | Try a plain chat model over iMessage |
| `manager` | One manager phone, one direct thread | The Agent Harness [Photon manager API](../Agent%20Harness/README.md#photon-manager-api) | Run the full manager assistant: tasks, schedules, company facts, memory |
| `harness` | Mapped staff accounts in DMs and approved group chats | The [staff channel](../Agent%20Harness/docs/imessage-channel.md) | Collect availability, file tasks from group chats, build schedules from staff texts |

`agenttest1` still works as an older name for `manager`.

## Requirements

- **Node.js 24 LTS** (`>=24.15 <25`). It uses Node's built-in SQLite and runs TypeScript directly.
- For iMessage, a **Photon** project with the required [line and plan](https://photon.codes/pricing). A shared line can test direct replies. Check group and proactive send support before relying on them.
- **Ollama** for `MODE=ai`, or a running Agent Harness for `manager` and `harness`

## Telegram for staff

Use a dedicated bot and run one listener per bot. Follow the [setup guide](../Agent%20Harness/docs/telegram.md) to verify each numeric user ID, map it to one roster account and allow specific group IDs. The launcher uses the [same settings](telegram.env.example) for the listener and the Harness. Keep the bot token private.

- **Direct messages.** Once the launcher reports ready, ask each teammate to DM `/start`. A first ordinary DM also enables reminders and team messages. Send `/stop` to pause proactive DMs across all private topics. After stopping or blocking the bot, DM `/start` to resume. Replies stay in the original thread.
- **Group chats.** Try `/along@YourBotName when do we open?` or reply to the bot. Replace `YourBotName` with its actual username. [Telegram privacy mode](https://core.telegram.org/bots/faq#what-messages-will-my-bot-get) can hide ordinary questions. A group reminder goes back to the same approved chat and topic. Files stay in DMs.
- **Staff changes.** Restart with updated account links. Ask newly linked or reassigned users to DM `/start` after startup. The listener skips texts queued before their account was linked, including during first-time setup. A previous `/stop` persists across restarts and role changes.
- **Removing the bot from a group.** When Telegram reports a departure, the listener retires that group’s delivery permissions, including all topics. If you add the bot back, send a fresh staff text in each topic you use and set up its reminders again. Earlier group reminders cannot post into the new conversation. Changing the bot’s administrator privileges alone keeps existing topics intact.
- **Recovery.** Keep `.data/telegram-<bot-id>.sqlite` with the bot. It holds the polling offset, unfinished messages, DM permissions and delivery receipts. On reconnect the listener processes pending subscription changes before claiming proactive messages. It honors Telegram’s [rate limits](https://core.telegram.org/bots/api#responseparameters) and avoids repeating sends whose outcome is unknown.

## 1. Install

Run everything from this folder (`Interaction Interface`).

```sh
brew install node@24                          # fresh macOS setup
export PATH="$(brew --prefix node@24)/bin:$PATH"
node --version                                # v24.x

npm ci --ignore-scripts
umask 077 && cp -n .env.example .env          # keep secrets private
```

If Node was installed inside this checkout, run `export PATH="$PWD/.data/node/bin:$PATH"` in each terminal instead.

## 2. Set up Photon

1. Sign in to the [Photon Stable dashboard](https://app.photon.codes) and create a **Free** project with iMessage enabled.
2. From **Settings**, copy the project ID and secret into `SPECTRUM_PROJECT_ID` and `SPECTRUM_PROJECT_SECRET` in `.env`. A `pho_prj_` ID belongs to the separate Photon 2.0 Beta, so use the Stable dashboard. ([getting started](https://photon.codes/docs/spectrum-ts/getting-started))
3. Under **Users**, add the phone number your iPhone uses for iMessage. Leave the onboarding invitation off so you can send the first text yourself. Note the Photon number assigned to that user. See the [setup reference](https://github.com/photon-hq/skills/blob/main/skills/photon-cli/spectrum.md).
4. Set `ALLOWED_PHONE_NUMBERS` in `.env` to your iPhone number in E.164 format, such as `+14155550123`. Separate several numbers with commas.

## 3. Check it with echo

```sh
npm start            # MODE=echo by default
```

Once the project authenticates, text `Hello` to your assigned Photon number. You should get `Echo: Hello`. Press Ctrl-C before switching modes.

## 4. Try local AI (`MODE=ai`)

Start Ollama in local-only mode in its own terminal (`brew install ollama` first if needed):

```sh
OLLAMA_NO_CLOUD=1 OLLAMA_HOST=127.0.0.1:11434 ollama serve
```

If this checkout has a workspace Ollama at `.data/ollama/runtime/ollama`, start that one instead with `OLLAMA_MODELS="$PWD/.data/ollama/models"`.

```sh
ollama pull qwen3.5:4b       # once; OLLAMA_MODEL picks another local model
MODE=ai npm start
```

Text `My demo word is maple.`, then `What is my demo word?`. Restart the listener and ask again. The answer survives because history is saved in `.data/<project-id>.sqlite`. Cloud models are rejected. ([model page](https://ollama.com/library/qwen3.5:4b) · [local-only mode](https://docs.ollama.com/faq#how-do-i-disable-ollamas-cloud-features))

## 5. Connect to the Agent Harness

### One manager (`MODE=manager`)

1. In the Harness, start the solver and the [manager API](../Agent%20Harness/README.md#photon-manager-api). For the Crunch Tutor demo, run `npm run start:crunch`.
2. In this folder's `.env`, set:

   ```dotenv
   MODE=manager
   HARNESS_URL=http://127.0.0.1:3001
   PHOTON_AGENT_API_KEY=<same secret as the Harness>
   ALLOWED_PHONE_NUMBERS=<the manager's number, same as PHOTON_MANAGER_PHONE>
   ```

3. Run `npm start`, open your direct thread with the Photon number, and try:
   - "Add a task to follow up on unpaid invoices by Friday"
   - "What tasks do I have?"
   - "Make next week's schedule"
   - "Who's working Saturday?"
   - "How much is test prep?"

**How confirmations work.** Tasks and staffing drafts are saved right away. A company profile change shows a preview and waits for `CONFIRM <code>` (valid for 15 minutes, usable once). Send `CANCEL <code>` to drop it.

**Binding and continuity.** The first authenticated direct thread is bound to the configured manager and company, and later turns reuse it. The Harness stores conversation history, company facts and results. This listener stores only transport receipts, in `.data/agenttest1/<project-id>.sqlite`.

**Delivery guarantees.** Each inbound message is deduplicated, including across restarts. If the Harness reports a turn as busy, the listener retries within the original deadline. If the connection drops before a send starts, a redelivered Spectrum event sends the saved reply on the new connection. A send that might have reached the phone is recorded as *uncertain*, not retried. If a business action was interrupted, check the current task or draft before asking again.

### Staff channel (`MODE=harness`)

For iMessage the Harness identifies staff by phone number. This mode relays eligible direct and group texts to the Harness.

1. In the **Harness** `.env`, set `CHANNEL_API_KEY` and map each tester with `IMESSAGE_CONTACTS`, for example `+14155550123=cafe-manager,+14155550124=cafe-employee`. Start it with `npm run dev`.
2. In **this** `.env`, set `MODE=harness`, `HARNESS_URL=http://127.0.0.1:3001`, `HARNESS_API_KEY=<same key>`, and list every tester in `ALLOWED_PHONE_NUMBERS`.
3. Run `npm start`. Text `I can't work Saturday` from a staff phone, then `make next week's schedule from the staff texts` from the manager's phone.

In a staff group, try `Along, when do we open on Saturday?` You can also mention Along’s number or reply to one of its messages. The listener forwards only the new text in a threaded reply. It never forwards quoted instructions as if the sender wrote them. Files stay in direct chats. The Harness controls [group routing](../Agent%20Harness/docs/imessage-channel.md) and [memory](../Agent%20Harness/docs/memory.md).

### Reminders and messages between people

- **Default Photon staff mode** uses replies. A due reminder waits for the recipient’s next text, or the next eligible text in the original group. No background sends run on that line.
- **WhatsApp and opt-in Photon** poll the authenticated outbox while the listener is running. For Photon, set `IMESSAGE_RELAY=instant` on both the Harness and listener only when the line supports proactive sends. A private relay uses a direct space for the exact allowed phone, even when the recipient last spoke in a group. A group reminder must match a group the listener has observed and the original line. After losing the listener database, receive a new staff text in the group before scheduling there.
- **Delivery receipts** persist in the listener’s SQLite database. A lost result report reuses the original receipt on the next claim. An interrupted send with no acknowledgement is uncertain and will not be sent again automatically. Provider acceptance means the message reached the provider’s [send queue](https://green-api.com/en/docs/api/sending/SendMessage/), with handset delivery still unverified.
- **GREEN-API limits** apply per instance. The [Developer plan](https://green-api.com/en/docs/about-tariffs/) allows three chats, so two direct chats and one group fit. The listener checks the [sender’s WhatsApp ID](https://green-api.com/en/docs/faq/lid-important-differences/) against known phone mappings, including after a restart. It saves accepted texts before [acknowledging the notification](https://green-api.com/en/docs/api/receiving/technology-http-api/ReceiveNotification/). GREEN-API keeps uncollected notifications for 24 hours.

### Upgrading an existing staff listener

1. Stop the old listener, then stop the Harness. Back up both SQLite databases, including any `-wal` and `-shm` files still present.
2. Update and start the Harness first. Start the matching listener with its original database and provider account. Avoid running old and new listeners side by side.
3. Keep both databases in place while due messages recover. An old WhatsApp listener can still claim a fresh message by numeric ID. Reclaiming an expired or retried message needs the upgraded listener, which checks the stored send receipt and reports the current attempt. Changing the listener database after a send can lose that protection.

If another worker is processing a staff text, the listener retries the same provider ID within its original deadline. After a timeout, an unfinished inbox item or redelivered provider event can retrieve the saved reply. An interrupted action with no saved result is never run again automatically. Check the current task, booking or draft before repeating it.

## Configuration

| Variable | Used by | Purpose |
| --- | --- | --- |
| `SPECTRUM_PROJECT_ID`, `SPECTRUM_PROJECT_SECRET` | Photon | Photon Stable project credentials |
| `MESSAGING_PROVIDER=whatsapp` | WhatsApp | Use [GREEN-API settings](whatsapp.env.example) and staff mode |
| `MESSAGING_PROVIDER=telegram` | Telegram | Use [Bot API settings](telegram.env.example) and staff mode |
| `TELEGRAM_CONTACTS` | Telegram | Comma-separated numeric user IDs mapped to roster accounts |
| `TELEGRAM_GROUP_IDS` | Telegram | Approved negative group chat IDs. Leave empty for DMs only |
| `ALLOWED_PHONE_NUMBERS` | Photon and WhatsApp | Comma-separated E.164 allowlist |
| `MODE` | Photon | `echo`, `ai`, `manager` or `harness` |
| `OLLAMA_MODEL` | `ai` | Local model (default `qwen3.5:4b`) |
| `HARNESS_URL` | `manager`, `harness` | Agent Harness base URL |
| `PHOTON_AGENT_API_KEY` | `manager` | Bearer secret shared with the manager API |
| `HARNESS_API_KEY` | `harness` | Must match the Harness `CHANNEL_API_KEY` |
| `IMESSAGE_RELAY` | Photon staff | `pending` by default. `instant` requires the channel key and a capable line |
| `IMESSAGE_WAKE_WORD` | staff | Set the same name on the Harness and listener if changing `Along` |

## Troubleshooting

| Symptom | Check |
| --- | --- |
| **Photon rejects the connection** | The Stable project ID and secret, and that iMessage is enabled. For repeated reconnects, check the network and [Photon status](https://status.photon.codes/). |
| **Listener runs but no reply** | The sender is registered in Photon *and* listed in `ALLOWED_PHONE_NUMBERS`. On the iPhone, **Settings → Apps → Messages → Send & Receive → Start New Conversations From** is the registered number, and you texted the number assigned to that sender. ([Apple](https://support.apple.com/en-us/101744) · [Photon](https://photon.codes/docs/spectrum-ts/troubleshooting/imessage)) |
| **Send accepted / failed / uncertain** | *Accepted* means the provider took it, so confirm on the phone. *Failed* usually means user registration or the Photon line. *Uncertain* may have arrived, so look in Messages before resending. |
| **AI sends the retry message** | `curl --fail http://127.0.0.1:11434/api/tags` should list your model. Start Ollama or pull the model. The first reply is slower while the model loads. |
| **Harness modes don't answer** | The Harness is running on `HARNESS_URL`, and the keys and account links match on both sides. |
| **Telegram reports a conflict** | Check for a webhook or a second listener running on the same bot. Run `telegram-ids` only while the listener is stopped. |

## Development

```sh
npm run typecheck
npm test             # node:test with simulated providers and local SQLite
```

| File | Role |
| --- | --- |
| `src/main.ts` | Entry point: loads config and starts the provider and engine |
| `src/config.ts` | Validates `.env` and the mode rules |
| `src/photon.ts` | Spectrum adapter. `MessagingProvider.onMessage()` yields normalized messages with a bound `send()`. |
| `src/engine.ts` | Turn queue and routing. `InteractionEngine.recentContext()` returns recent history per conversation. |
| `src/ollama.ts` | `AiProvider.generate()` for `MODE=ai` |
| `src/harness.ts` | Clients for the manager API and the staff channel |
| `src/store.ts` | SQLite history (the last 16 messages per conversation) and delivery receipts |
| `src/outbox.ts` | Polls for due messages by channel and remembers destinations and send outcomes |
| `src/whatsapp.ts`, `src/whatsappStore.ts`, `src/greenApi.ts` | GREEN-API polling, identity resolution, persistent inbox and sends |
| `src/telegram.ts`, `src/telegramStore.ts`, `src/telegramApi.ts` | Bot API polling, staff and group checks, topic routing and DM permissions |

Run one listener per provider account. Spectrum reconnects subscriptions itself, and the listener reopens a closed stream with backoff. After an offline period, send a fresh test text. Inference runs wherever the Harness model is configured, which can include a hosted model. `.env`, databases and workspace runtimes are gitignored.
