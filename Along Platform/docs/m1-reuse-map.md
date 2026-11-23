# M1 reuse map

Where each Milestone 1 building block lives, so Milestone T (tickets) extends it instead of
re-creating it. Paths are relative to the repo root. Line numbers are as of commit `12fd4e6`.

## Pending prompts

| What                                                                                                                                                                | Where                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Table `pending_prompts` (`user_id`, `kind`, `request_id`, `question`, `summary`, `options`, `payload`, `outbound_message_id`, `status`, `expires_at`, `resolution`) | `packages/db/src/schema.ts:280`                                          |
| Enums `PROMPT_KINDS` (`coverage_offer`, `manager_approval`, `disambiguation`), `PROMPT_STATUSES`                                                                    | `packages/core/src/domain.ts:32-36`                                      |
| Payload schema (zod, validated on every read) `promptPayloadSchema`, options `promptOptionSchema`                                                                   | `packages/core/src/domain.ts:79-96`                                      |
| Answer schema `answerSchema` (`yes`, `no`, `number`)                                                                                                                | `packages/core/src/domain.ts:70`                                         |
| Entity `PendingPrompt`, input `NewPrompt`                                                                                                                           | `domain.ts:168`, `ports.ts:58`                                           |
| Store: `listOpenPrompts`, `listLapsedPrompts`, `getPrompt`, `createPrompt`, `updatePromptStatus` (compare-and-set), `linkPromptOutbound`                            | `packages/core/src/ports.ts:129-142`, `packages/db/src/store.ts:282-374` |
| Actions (audited): `createPrompt`, `resolvePrompt` (checks status and expiry), `closePrompt` (`expired`/`cancelled`)                                                | `packages/core/src/actions.ts:139-214`                                   |
| `Turn.ask()`: create the prompt, queue the question, link the outbound id (for reply-to threading)                                                                  | `packages/core/src/pipeline/turn.ts:99`                                  |
| TTLs `PROMPT_TTL_MS`                                                                                                                                                | `packages/core/src/pipeline/turn.ts:16`                                  |
| Prompt follow-ups `answerPrompt` → `onCoverageOffer` / `onManagerApproval`                                                                                          | `packages/core/src/pipeline/prompt-handlers.ts:39`                       |

## Fast path

| What                                                                                                                                                                                 | Where                                             |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------- |
| Tier-0 parsers: `parseFastReply` (yes/no/number/tapbacks), `parseConsentKeyword` (STOP/START/HELP, whole message only), `promptAccepts`                                              | `packages/core/src/fast-path.ts`                  |
| Matcher `runFastPath`: lazy expiry of lapsed prompts → reply-to id → single prompt → filter by `promptAccepts` → `disambiguation` prompt with numbered list; `resolveDisambiguation` | `packages/core/src/pipeline/fast-path-step.ts`    |
| Pipeline order (identity → consent → opt-in gate → fast path → router → intent)                                                                                                      | `packages/core/src/pipeline/processor.ts:102-173` |

## Router interface

| What                                                                                        | Where                                              |
| ------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `IntentRouter` port, `RouterInput`, `INTENTS`, `routerResultSchema` (zod, always validated) | `packages/core/src/router.ts:6-43`                 |
| `RuleBasedRouter` (keyword `PATTERNS` + chrono-node in tenant tz)                           | `packages/core/src/router.ts:71`                   |
| Validation call site and confidence threshold                                               | `processor.ts:164-172`, `intent-handlers.ts:29`    |
| Intent dispatch `handleIntent` (manager free text → `manager_unsupported`)                  | `packages/core/src/pipeline/intent-handlers.ts:17` |

## Permission checks

| What                                                                                           | Where                                    |
| ---------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `Actor` (`user` / `system` with reason), `isManager`, `auditActor`                             | `packages/core/src/permissions.ts:8-16`  |
| `assertCanActFor`, `assertCanTransition`, `assertCanResolvePrompt`                             | `packages/core/src/permissions.ts:25-55` |
| Error types `PermissionError`, `InvalidTransitionError`, `ConflictError`, `NotFoundError`      | `packages/core/src/errors.ts`            |
| Action context `ActionContext { store, actor, now }`, `Turn.asSender`, `Turn.asSystem(reason)` | `actions.ts:28`, `turn.ts:41-49`         |

## Audit logging

| What                                                                                                                                                           | Where                                         |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| Table `audit_log` (append-only for `along_app`: UPDATE/DELETE revoked)                                                                                         | `schema.ts:341`, `migrations/0001_rls.sql:27` |
| `AuditEntry`, `AuditActor`                                                                                                                                     | `domain.ts:228-237`                           |
| `TenantStore.writeAudit`                                                                                                                                       | `ports.ts:168`, `store.ts:495`                |
| Pattern: every action writes `audit_log` in the caller's transaction (`request.created`, `request.transition`, `prompt.*`, `user.consent`, `approval.created`) | `packages/core/src/actions.ts`                |
| Tests: audit trail per flow and "latest audit row matches current state"                                                                                       | `test/audit.test.ts`                          |

## Outbound sending and idempotency

| What                                                                                                                                   | Where                              |
| -------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| Table `outbound_messages` (unique `idempotency_key`, `status`, `send_after`, `attempts`, `purpose`, `urgency`)                         | `schema.ts:244`                    |
| `OUTBOUND_PURPOSES`, `OUTBOUND_STATUSES`, `URGENCIES`                                                                                  | `domain.ts:41-66`                  |
| `enqueueOutbound(store, tenant, input, now)`: runs the guard, stores with the key (`ON CONFLICT DO NOTHING`)                           | `packages/core/src/outbound.ts:29` |
| `outboundKey(...parts)`                                                                                                                | `outbound.ts:23`                   |
| `dispatchDue`: claim → re-check consent → `adapter.send` → sent / retry with backoff / failed; at-most-once                            | `outbound.ts:95`                   |
| In-turn keys `<inbound id>:<purpose>:<recipient>:<n>`: `Turn.send`, `Turn.reply`, `Turn.notifyOwners`                                  | `turn.ts:51-96`                    |
| Inbound dedupe: `insertInboundMessage` (`ON CONFLICT (provider, provider_message_id)`), `claimInboundMessage` (`processed_at IS NULL`) | `store.ts:202-238`                 |
| Store helpers `countRecentOutbound`, `listOutbound`                                                                                    | `store.ts:586-612`                 |

## Quiet hours and consent

| What                                                                                                          | Where                            |
| ------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| Pure guard `evaluateOutbound`: consent first, then quiet hours for `normal` urgency that isn't a direct reply | `packages/core/src/guard.ts:42`  |
| `consentAllows` (re-checked at send time by `dispatchDue`)                                                    | `guard.ts:31`, `outbound.ts:108` |
| `quietHoursEnd(now, tz, start, end)`                                                                          | `packages/core/src/time.ts:13`   |
| Tenant columns `quiet_hours_start`/`quiet_hours_end` (default 21:00–08:00)                                    | `schema.ts:52`                   |
| STOP/START/HELP handling and the opt-in gate                                                                  | `processor.ts:118-154`           |

## Tenant isolation (withTenant / RLS)

| What                                                                                                            | Where                                                            |
| --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `Database.withTenant(tenantId, fn)`: one transaction, `set_config('app.tenant_id', id, true)`                   | `packages/core/src/ports.ts:187`, `packages/db/src/client.ts:32` |
| `TenantStore` (every query also filters `tenant_id` as defense in depth)                                        | `ports.ts:95`, `store.ts:115`                                    |
| RLS: `app_current_tenant()`, `ENABLE` + `FORCE` + `tenant_isolation` policy loop over tenant tables, grants     | `packages/db/migrations/0001_rls.sql`                            |
| Cross-tenant `SECURITY DEFINER` lookups returning ids only: `resolve_channel_line`, `tenants_with_due_outbound` | `0001_rls.sql:60-88`, `client.ts:42-57`                          |
| `TENANT_TABLES` list (the RLS test checks it against the catalog)                                               | `schema.ts:362`, `test/rls.test.ts:322`                          |
| Composite `(tenant_id, id)` foreign keys                                                                        | throughout `schema.ts`                                           |
| Admin connection (owner role, bypasses RLS) for migrations/seed/tests only: `createAdminDb`, `truncateAll`      | `packages/db/src/admin.ts`                                       |

## Clock

| What                                                                                              | Where                                                                |
| ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `Clock` port, `systemClock`, `ManualClock` (`set`, `advance`)                                     | `packages/core/src/ports.ts:25-43`                                   |
| Injected via `PipelineDeps.clock` and `DispatchDeps.clock`; the harness and sim use `ManualClock` | `processor.ts:13`, `test/harness.ts:39`, `apps/sim/src/index.ts:690` |

## Simulator

| What                                                                                                                                                    | Where                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| REPL over FakeAdapter + local Postgres; `as <name>: <text>`, `<name>^:` threaded, `:who`, `:requests`, `:schedule`, `:advance`, `:at`, `:dup`, `:reset` | `apps/sim/src/index.ts`     |
| Scripted tour                                                                                                                                           | `apps/sim/scripts/demo.txt` |

## Seed

| What                                                                                                              | Where                             |
| ----------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| `seedTenant(db, spec, now)`: tenant, line, people (employees get `['tutor']` qualifications)                      | `packages/db/src/seed.ts:55`      |
| `DEMO` (Brightside Tutoring, LA, line `+13105550100`, Dana owner, Maria/Sam/Jordan, Alex minor + consent pending) | `seed.ts:104`                     |
| `seedDemo`: a week of shifts from `ROTA` + an open coverage offer to Maria for Jordan's shift                     | `seed.ts:146`                     |
| Scripts `pnpm db:seed`                                                                                            | `packages/db/src/scripts/seed.ts` |

## Test harness

| What                                                                                                                                                                                     | Where                  |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| `createHarness()`: real Postgres as `along_app`, FakeAdapter, `ManualClock` at Mon 2026-11-23 noon; `reset`, `text`, `deliver`, `webhook`, `inbox`, `tenant`, `dispatch`, `auditActions` | `test/harness.ts`      |
| Global migration of `along_test`                                                                                                                                                         | `test/global-setup.ts` |
