# along-evals

Standalone model evaluation harness for Along, an SMS/iMessage scheduling assistant for small businesses with hourly staff. This repo only tests which LLMs to use for intent routing and entity extraction. It does not build the app.

## Fixed facts from the main project
- Intents: call_out, time_off, late, availability, question, unknown.
- Router output: { intent, entities, confidence (0-1) }, defined in zod. This schema and prompts/router.md will be copied into the main app, so keep them portable.
- Models are called through OpenRouter with the Vercel AI SDK. Model choice is config, never hardcoded.
- Tenant timezone for test data: America/Los_Angeles.
- Candidate models: Kimi K2.6 (non-thinking) plus 3-4 cheap, fast small models.

## Rules
- Do not build app features (database, messaging, workflows). Out of scope.
- Dataset labels are unreviewed until I approve them by hand.
- Cache API responses. Respect the spend cap.
