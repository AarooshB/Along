# Along Interaction Engine

Text a Photon Spectrum Cloud number from an allowlisted iPhone. Along replies in the same conversation. `MODE=manager` connects one manager's direct conversation to the full Agent Harness. Echo, local AI, and the staff-oriented relay are also available.

## Install

Run the commands from `Interaction Interface`. For a fresh macOS setup with Homebrew, install Node.js 24 LTS and put it on your shell's `PATH`.

```sh
brew install node@24
export PATH="$(brew --prefix node@24)/bin:$PATH"
```

If Node was installed in this checkout, use `export PATH="$PWD/.data/node/bin:$PATH"` in each terminal that runs Node or npm.

```sh
node --version
npm ci --ignore-scripts
umask 077
cp -n .env.example .env
```

## Set up Photon Free

1. Sign in to Photon Stable and create a Free project with iMessage enabled. [Photon Stable dashboard](https://app.photon.codes)
2. Open the project's **Settings** and put the project ID and secret into `SPECTRUM_PROJECT_ID` and `SPECTRUM_PROJECT_SECRET` in your local `.env`. The Stable dashboard supplies a project secret. A `pho_prj_` project ID identifies the separate Photon 2.0 Beta setup. [Spectrum getting started](https://photon.codes/docs/spectrum-ts/getting-started)
3. In the project's **Users** tab, add the phone number that your iPhone uses for iMessage. Leave the onboarding invitation off so you can send the first text yourself. Copy the Photon number assigned to that user from the dashboard. The Free plan uses a shared pool and supports up to ten registered users. [Photon pricing](https://photon.codes/pricing) · [Photon setup reference](https://github.com/photon-hq/skills/blob/main/skills/photon-cli/spectrum.md)
4. Replace the example `ALLOWED_PHONE_NUMBERS` value in `.env` with your actual iPhone number in E.164 format, such as `+14155550123`. Use commas between numbers if you register more testers.

## Verify echo first

Keep `MODE=echo` in `.env` and start the listener.

```sh
npm start
```

Once the Spectrum project authenticates, send `Hello` from Messages on your registered iPhone to its assigned Photon number. Expect `Echo: Hello` in that thread. Press Ctrl-C to stop the listener when switching modes.

## Run local AI

For a fresh install, run `brew install ollama`, then start Ollama in a dedicated terminal.

```sh
OLLAMA_NO_CLOUD=1 OLLAMA_HOST=127.0.0.1:11434 ollama serve
```

If this checkout already has Ollama at `.data/ollama/runtime/ollama`, use the command below to start it with the workspace model cache.

```sh
export OLLAMA_MODELS="$PWD/.data/ollama/models"
OLLAMA_NO_CLOUD=1 OLLAMA_HOST=127.0.0.1:11434 .data/ollama/runtime/ollama serve
```

In a second terminal, pull the model once. Use `.data/ollama/runtime/ollama pull qwen3.5:4b` for a workspace install. The default model is `qwen3.5:4b`, and `OLLAMA_MODEL` selects a different locally installed model. [Ollama model page](https://ollama.com/library/qwen3.5:4b) · [Ollama local-only mode](https://docs.ollama.com/faq#how-do-i-disable-ollamas-cloud-features)

```sh
ollama pull qwen3.5:4b
MODE=ai npm start
```

Text the same Photon number with `My demo word is maple.` After the AI replies, ask `What is my demo word?` Stop and restart the listener with `MODE=ai npm start`, then ask again in the same thread. The follow-up exercises history saved in `.data/<project-id>.sqlite`.

## Connect to the Agent Harness

### One manager (`MODE=manager`)

1. Start the [dedicated manager API and scheduler](../Agent%20Harness/README.md#run-the-photon-manager-api).
2. Set `SPECTRUM_PROJECT_ID` and `SPECTRUM_PROJECT_SECRET` in this folder's `.env`. Set `ALLOWED_PHONE_NUMBERS` to the one registered manager's E.164 number. It must match `PHOTON_MANAGER_PHONE` in the Harness.
3. Set `MODE=manager` (the older name `agenttest1` still works), `HARNESS_URL=http://127.0.0.1:3001`, and the same `PHOTON_AGENT_API_KEY` as the manager API. Run `npm start` under Node 24 from this folder.
4. Open the existing direct thread with the project's assigned Photon number in Messages. For the Crunch Tutor run (`npm run start:crunch` in the Harness), try “Add a task to follow up on unpaid invoices by Friday”, “What tasks do I have?”, “Make next week's schedule” (then the `CONFIRM` code), “Who's working Saturday?” and “How much is test prep?”.

The first authenticated direct thread binds to the configured manager and company. Subsequent turns use the same thread and persisted history. Tasks are added and updated right away. For a staffing draft or a company profile change, review the details and reply with the displayed `CONFIRM` code. A confirmation applies once. To withdraw a pending change, send `CANCEL` and the same code.

The Harness keeps conversation history, company facts and action results. This listener stores transport receipts in `.data/agenttest1/<project-id>.sqlite`. If a send might have reached the phone, it is kept as uncertain. If a business operation was interrupted, check the current ticket or draft before making a new request. Messages handles the chat display and delivery indicators.

If the Harness reports that a turn is busy, the listener retries the original receipt within its existing deadline. If the connection closes before a send starts, a redelivery of the same Spectrum event can deliver the saved reply on the replacement connection. The receipt distinguishes a send that never started from an uncertain provider acknowledgment.

### Staff-oriented Harness relay

`MODE=harness` relays every text, including group-chat texts, to the [Agent Harness](../Agent%20Harness/docs/imessage-channel.md) instead of answering with Ollama directly. The harness identifies the sender by phone number. It files tickets, stores availability texts for the manager, and builds schedules with the solver.

1. In the harness `.env`, set `CHANNEL_API_KEY` and map each tester's number with `IMESSAGE_CONTACTS`, for example `+14155550123=cafe-manager`. Start the harness with `npm run dev`.
2. In this `.env`, set `MODE=harness`, `HARNESS_URL=http://127.0.0.1:3001` and `HARNESS_API_KEY` to the same key. List every tester's number in `ALLOWED_PHONE_NUMBERS`.
3. Run `npm start`. Text `I can't work Saturday` from a staff number. Then text `make next week's schedule from the staff texts` from the manager's number.

In a group chat, the assistant answers when a text starts with `Along`, reports a problem, or says a task is done. It saves every group text, so it keeps the conversation's context. It stores availability texts silently. The harness [remembers conversations](../Agent%20Harness/docs/memory.md) across days and restarts. If the harness is unreachable, a DM gets a short retry message and a group chat gets no reply.

## Troubleshoot

- **Photon rejects the connection.** Check the Stable project ID and secret in `.env` and confirm that iMessage is enabled on that project. For connection errors or repeated reconnects, check the Mac's network and [Photon service status](https://status.photon.codes/).
- **The listener starts but a text gets no reply.** Check that the sender is registered in the Photon project and listed in `ALLOWED_PHONE_NUMBERS`. On the iPhone, go to **Settings → Apps → Messages → Send & Receive** and choose the registered phone number under **Start New Conversations From**. Confirm you texted the number assigned to that sender. [Apple Messages settings](https://support.apple.com/en-us/101744) · [Photon sender troubleshooting](https://photon.codes/docs/spectrum-ts/troubleshooting/imessage)
- **A send is accepted, failed, or uncertain.** An accepted send means the provider acknowledged submission. Confirm delivery on the iPhone. For failures, check user registration and the Photon line. An uncertain send may have reached the phone. Check Messages before sending a fresh test text. The original turn is deduplicated, including after a restart. [Photon delivery troubleshooting](https://photon.codes/docs/spectrum-ts/troubleshooting/imessage)
- **The AI sends the retry message.** Run `curl --fail http://127.0.0.1:11434/api/tags` and check for the configured model. Start Ollama if the connection fails and pull the model if it is missing. The first generation may be slower while Ollama loads the model. Echo mode is available while you diagnose the model connection.

## Development

```sh
npm run typecheck
npm test
```

The tests use mocked Photon events, mocked Ollama responses, and SQLite. `MessagingProvider.onMessage()` delivers normalized inbound messages with a `send()` function bound to the originating conversation. `InteractionEngine.recentContext()` returns the recent message history by provider and conversation ID. The AI adapter implements `AiProvider.generate()`.

Run one listener per test project. While the listener is running, Spectrum handles subscription reconnects and Along reopens a closed stream with backoff. Use a fresh test text after an offline period. Receipts keep message IDs and send outcomes after message bodies roll out of the 16-message history. Ollama inference and SQLite stay local, and Photon processes texts for delivery. The `.env` file, database, and workspace runtimes are gitignored.
