# Interaction Interface

**The iMessage bridge for Along.** You text a Photon 2.0 number from an allowlisted iPhone, and this listener replies in the same Messages thread. It can echo, answer with a local Ollama model, or hand the conversation to the [Agent Harness](../Agent%20Harness/README.md).

```mermaid
flowchart LR
    phone["iPhone"] <--> photon["Photon 2.0"] <--> listener["Interaction Interface<br/>(this folder)"]
    listener -- "MODE=ai" --> ollama["Ollama"]
    listener -- "MODE=manager / harness" --> harness["Agent Harness"]
```

## Modes

| `MODE` | Who can text | What answers | Use it to |
| --- | --- | --- | --- |
| `echo` (default) | Allowlisted numbers | `Echo: <your text>` | Check that Photon is wired up |
| `ai` | Allowlisted numbers | Local Ollama (`qwen3.5:4b`), with saved history | Try a plain chat model over iMessage |
| `manager` | One manager phone, one direct thread | The Agent Harness [Photon manager API](../Agent%20Harness/README.md#photon-manager-api) | Run the full manager assistant: tasks, schedules, company facts, memory |
| `harness` | Every mapped staff phone, DMs and group chats | The Agent Harness [iMessage channel](../Agent%20Harness/docs/imessage-channel.md) | Collect availability, file tasks from group chats, build schedules from staff texts |

`agenttest1` still works as an older name for `manager`.

## Requirements

- **Node.js 24 LTS** (`>=24.15 <25`). It uses Node's built-in SQLite and runs TypeScript directly.
- A **Photon** project with iMessage enabled (the Free plan works)
- **Ollama** for `MODE=ai`, or a running Agent Harness for `manager` and `harness`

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

1. In the [Photon 2.0 dashboard](https://app.beta.photon.codes), choose a project and enable an iMessage line. A shared line works for direct messages from assigned people, who must text first. Staff group chats require a dedicated iMessage line.
2. Set `PHOTON_PROJECT_ID`, `PHOTON_API_KEY` (project read/write), and `PHOTON_AGENT_HANDLE` (the line's number) in `.env`. Keep the project key out of Git.
3. Set `ALLOWED_PHONE_NUMBERS` to the comma-separated E.164 numbers that may contact Along. In staff mode, map the same numbers to people in the Agent Harness.
4. Start the listener; it subscribes to the versioned Photon event stream. Text the configured line from an allowlisted phone.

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

**Delivery guarantees.** Each inbound message is deduplicated, including across restarts. If the Harness reports a turn as busy, the listener retries within the original deadline. If the connection drops before a send starts, a redelivered Photon event can send a reply on the new connection if no send was attempted. A send that might have reached the phone is recorded as *uncertain*, not retried. If a business action was interrupted, check the current task or draft before asking again.

### Staff channel (`MODE=harness`)

This mode relays every text, including group-chat texts, to the Harness. The Harness identifies the sender by phone number.

1. In the **Harness** `.env`, set `CHANNEL_API_KEY` and map each tester with `IMESSAGE_CONTACTS`, for example `+14155550123=cafe-manager,+14155550124=cafe-employee`. Start it with `npm run dev`.
2. In **this** `.env`, set `MODE=harness`, `HARNESS_URL=http://127.0.0.1:3001`, `HARNESS_API_KEY=<same key>`, and list every tester in `ALLOWED_PHONE_NUMBERS`.
3. Run `npm start`. Text `I can't work Saturday` from a staff phone, then `make next week's schedule from the staff texts` from the manager's phone.

In a group chat, Along replies when a text starts with `Along`, reports a problem, or says a task is done. It keeps every group text as context and stores availability texts silently. The Harness [remembers conversations](../Agent%20Harness/docs/memory.md) across days and restarts. If the Harness is unreachable, a DM gets a short retry message and a group chat gets nothing.

## Configuration

| Variable | Used by | Purpose |
| --- | --- | --- |
| `PHOTON_PROJECT_ID`, `PHOTON_API_KEY` | all | Photon 2.0 project credentials |
| `PHOTON_AGENT_HANDLE` | all | The agent’s iMessage line in E.164 format |
| `ALLOWED_PHONE_NUMBERS` | all | Comma-separated E.164 allowlist |
| `MODE` | all | `echo`, `ai`, `manager` or `harness` |
| `OLLAMA_MODEL` | `ai` | Local model (default `qwen3.5:4b`) |
| `HARNESS_URL` | `manager`, `harness` | Agent Harness base URL |
| `PHOTON_AGENT_API_KEY` | `manager` | Bearer secret shared with the manager API |
| `HARNESS_API_KEY` | `harness` | Must match the Harness `CHANNEL_API_KEY` |

## Troubleshooting

| Symptom | Check |
| --- | --- |
| **Photon rejects the connection** | The Photon 2.0 project ID, project key permissions, and iMessage line. For repeated reconnects, check the network and [Photon status](https://status.photon.codes/). |
| **Listener runs but no reply** | The sender is registered in Photon *and* listed in `ALLOWED_PHONE_NUMBERS`. On the iPhone, **Settings → Apps → Messages → Send & Receive → Start New Conversations From** is the registered number, and you texted the number assigned to that sender. ([Apple](https://support.apple.com/en-us/101744) · [Photon](https://photon.codes/docs/beta/get-started/imessage)) |
| **Send accepted / failed / uncertain** | *Accepted* means the provider took it, so confirm on the phone. *Failed* usually means user registration or the Photon line. *Uncertain* may have arrived, so look in Messages before resending. |
| **AI sends the retry message** | `curl --fail http://127.0.0.1:11434/api/tags` should list your model. Start Ollama or pull the model. The first reply is slower while the model loads. |
| **Harness modes don't answer** | The Harness is running on `HARNESS_URL`, and the keys and phone numbers match on both sides. |

## Development

```sh
npm run typecheck
npm test             # node:test with mocked Photon, mocked Ollama and SQLite
```

| File | Role |
| --- | --- |
| `src/main.ts` | Entry point: loads config and starts the provider and engine |
| `src/config.ts` | Validates `.env` and the mode rules |
| `src/photon.ts` | Photon 2.0 adapter. `MessagingProvider.onMessage()` yields normalized messages with a bound `send()`. |
| `src/engine.ts` | Turn queue and routing. `InteractionEngine.recentContext()` returns recent history per conversation. |
| `src/ollama.ts` | `AiProvider.generate()` for `MODE=ai` |
| `src/harness.ts` | Clients for the manager API and the staff channel |
| `src/store.ts` | SQLite history (the last 16 messages per conversation) and delivery receipts |

Run one listener per Photon project. The listener reopens a closed Photon event stream with backoff and resumes from its saved cursor. Photon retains replay events for seven days. After an offline period, send a fresh test text. Inference and storage stay local, and Photon only carries the messages. `.env`, databases and workspace runtimes are gitignored.
