# Live channel run (multi-number, off Photon)

Drives the real Ollama model through the **iMessage channel gateway** as several different people (by
phone), on a throwaway database shared across the run. It proves, without touching the iPhone thread:

- every mapped sender is recognised as their persona (never refused);
- a **manager** can create a file over the channel and it comes back as an attachment;
- an **employee** asking for the same business file gets no file (permission is enforced at execution);
- memory is **per-person**: one tutor's private availability is recalled for her and the manager, but
  not for another tutor.

```sh
# Ollama up (ollama serve) with qwen3.5:4b, and Agent Harness/.env with BUSINESS_ENABLED=true:
cd "Agent Harness"
npx tsx scripts/live-channel.ts bench/live-channel/conversations.json
```

Exits non-zero if any check fails and writes a readable `transcript.md` under `bench/live-channel/<timestamp>/`.
Seeded crunch-tutor numbers: `+13105550401` = manager (Alex), `+13105550403` = tutor (Maya),
`+13105550404` = another tutor (Jordan). For the real Photon test the owner's numbers override these
(see LAUNCH.md).
