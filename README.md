# Along

Along is a text-message assistant for small businesses. Staff and owners text it like a coworker. It handles shifts, time off, schedules and tasks. This repository holds four separate projects. Each folder has its own README, dependencies and tests.

| Folder | What it is | Start here |
| --- | --- | --- |
| [Agent Harness](Agent%20Harness/README.md) | The company-scoped assistant. It uses local Qwen through Ollama and a CP-SAT scheduling solver, and it handles tickets and company profiles. Staff texts reach it through the iMessage channel, which files and closes tasks from DMs and group chats. It remembers conversations over time with dated, privacy-scoped long-term memory. The testing dashboard includes an iMessage studio. | `npm run dev:imessage` |
| [Interaction Interface](Interaction%20Interface/README.md) | Connects Photon iMessage to a local Ollama model, or relays texts to the Agent Harness with `MODE=harness`. | `npm start` |
| [Along Platform](Along%20Platform/README.md) | A pnpm monorepo with Postgres and row-level security, shift and ticket flows, Inngest reminders and a text simulator. Its tutoring business is the first vertical. | `pnpm sim` |
| [Router Evals](Router%20Evals/README.md) | Compares AI models on classifying staff texts (call-out, time off, late, availability, question) and extracting their details. | `pnpm eval` |

The projects don't share code or dependencies. Run each one's commands from inside its own folder.
