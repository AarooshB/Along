# Business integrations (Phase 2 + Phase 4)

The harness can read and write business documents, files, spreadsheets, a mailbox and a restricted browser. All of it stays optimized for local `qwen3.5:4b`: code decides which tools the model sees, validates every call, enforces permissions and approvals, executes deterministically and verifies the result. The model only picks a tool, fills its arguments and writes the reply.

Business tools are **off by default**. Set `BUSINESS_ENABLED=true` (see [environment](#environment)). With the flag off, the harness behaves exactly as before. The existing suites run unchanged.

## Execution pipeline

Each model tool call goes through the same steps in `server/src/harness/agent.ts` and `toolRegistry.ts`:

| Step | Where | What code does |
| --- | --- | --- |
| Selection | `harness/toolSelection.ts` (`rankTools`) | Ranks the allowed tools by intent predicate, keyword and category synonyms, company hints and the previous turn's tools. Up to 6–7 are offered. Write tools are offered only when an affirmative, user-authored clause asks for that write (`requestedWrite`). Quoted text, "how would I…", "I'll …" and negated clauses don't count; sentences split only at punctuation followed by a space, so addresses and "Mr." stay in one clause. **Data probes** (`probe` / `registry.addProbe`) add business read tools whose company data mentions the request's content words (file index, sheet names, mailbox senders and subjects), and a probed source without evidence waits in the fallback unless the user names it. A single fallback widening adds the next 3 ranked tools when the first round fails. |
| Pre-routing | `tools/externalRouting.ts`, `business/index.ts` (`namedFileRoute`) | Before the first model call, code runs reads the request makes unambiguous: a pasted URL, pure arithmetic, explicit research, or the one uploaded file the request names ("what does our employee handbook say…"). |
| Parsing | `llm/ollamaClient.ts` | Reads native tool calls and recovers inline JSON tool calls the 4B model sometimes writes as text. |
| Name repair | `registry.resolveName` | Maps aliases and near-miss names to the registered tool. |
| Schema validation | registry | Strict Zod input. Trusted fields (`companyId`, …) are stripped. Errors go back to the model as `validation_error`, bounded by `maxFailedRounds`. `sheet_query` resolves guessed references for reads only: a CSV's single tab, loose or unique word-overlap column names (`amount_due` → `Amount`), and the only numeric column for a sum or average. The mapping is returned as `resolvedColumns`. Ambiguous or unrelated names still fail. |
| Permission | `harness/permissions.ts` | Role × access level (`public_read`, `internal_read`, `draft`, `business_write`, `external_communication`, `destructive`) plus per-company operator policy. It runs outside the model. |
| Approval | `permissions.ts` (`ApprovalStore`) | External sends and destructive actions return `awaiting_approval` with a token. The store snapshots the exact call. The same manager can accept or cancel it by code or after reviewing it by number in the same private session. Each proposal expires after 15 minutes and can be decided once. |
| Loop guards | agent | Prevent duplicate reads, enforce per-turn call limits and a cost budget (`metadata.cost`), refuse non-offered optional or business tools, block writes after untrusted content, and block public lookups after private content (exfiltration). Web and browser tools can only open URLs from the user or a search. |
| Idempotency | `harness/executionLedger.ts` | Business writes reserve `(operation key, payload digest)` before running. A replay returns the stored result. If the same key arrives with a different payload, it's a conflict. If the key is pending, the write is not re-run. **Across turns** (`ToolRegistry.reconcile`), a new identical write by the same caller first checks any earlier attempt from the last 24 h that ended `uncertain` or is stuck pending. The tool's read-only `recover` hook decides: applied → the earlier result is returned (`reconciled: "already_applied"`), not applied → the write runs once, no hook or lookup error → it stays `uncertain`. |
| Execution | registry | Applies the per-tool timeout, cancellation through the turn `AbortSignal`, and bounded retries for **reads only** (`readRetries` ≤ 2). Writes are never retried blindly. |
| Output validation | `outputSchema` (required for business tools; `tools/outputContracts.ts` for core tools) | Rejects malformed provider output before the model sees it. |
| Verification | `verify()` (required for every business write) | Deterministically re-reads state: the artifact reopens and contains the facts, the row exists in the new revision, the draft and receipt are stored, the ticket exists, the browser page reached the expected state. |
| Outcome | `harness/outcomes.ts` | `succeeded`, `failed`, `partial`, `uncertain` or `awaiting_approval` for each call and for the turn. The reply guard won't let the model claim success that verification didn't confirm. |

New integrations register through `registry.register()` with metadata (`category`, `access`, `effect`, `approval`, `timeoutMs`, `readRetries`, `cost`, `keywords`, `business`, `source`). The agent loop doesn't change. The registry rejects a business tool that lacks an output schema, or a business write that lacks `intent` and `verify`. The metadata maps directly onto MCP tool annotations (`readOnlyHint`, `destructiveHint`, `openWorldHint`) if the tools are exported over MCP later.

## Context budget and usage

`harness/contextBudget.ts` limits the serialized request (`promptBudgetBytes`). It keeps the system prompt, the current user message and the latest tool results, then fills the remaining space with the newest history, clipping individual tool payloads first. Business tools return compact model views (`formatForModel`): excerpts of at most 850 characters, at most 6 matches, and aggregates rather than raw rows. Large files never enter the prompt whole. Every `AgentTurnResult` carries `usage`: model calls, provider-reported prompt and output tokens, peak prompt bytes, tools offered per call, model time and tool calls. `GET /api/health` reports each business provider's health and capabilities, checked independently.

## Providers

Every integration follows the same interface shape. Each provides capability discovery (`capabilities()` / `available()`), a health check, structured `ServiceError` codes, and a mock or local implementation. `server/src/business/index.ts` wires them. Tests and the benchmark replace them through `BusinessOverrides`. When a provider is unavailable, its tools aren't offered and the rest of the harness keeps working.

| Provider | Implementation | Tools |
| --- | --- | --- |
| DocumentProvider | `LocalDocumentProvider`: Markdown, TXT, DOCX (`docx`), PDF (`pdfkit`), CSV, XLSX. Templates for reports, meeting summaries, instructions, onboarding guides, proposals, invoices, SOPs, weekly summaries and comparisons. The model supplies structured sections and code renders them. | `create_document` |
| FileProvider | `LocalFileProvider` reads PDF, DOCX, PPTX, PNG, JPEG, TXT, Markdown, CSV, XLSX and JSON. It checks size and format and limits Office archive expansion. The local index records source locations and marks excerpts as untrusted. | `file_list`, `file_search`, `file_read` |
| SpreadsheetProvider | `LocalSpreadsheetProvider`: revisioned workbooks in the artifact workspace. Code runs the filter, sort, sum, average, count and group-by operations. Cells that start with `= + - @` are neutralized on write and export. Appends and cell updates check the expected revision. | `sheet_list`, `sheet_query`, `sheet_create`, `sheet_append`, `sheet_update`, `sheet_export`, `sheet_chart` |
| EmailProvider | `MockEmailProvider`: a SQLite mailbox. Reading, drafting and sending are separate tools. `email_send` is `external_communication` and needs approval. The receipt is stored and verified. Message bodies are untrusted. | `email_search`, `email_read`, `email_thread`, `email_draft`, `email_drafts`, `email_send` |
| BrowserProvider | `RestrictedBrowserProvider`: `fixture` mode for tests, or `playwright-core` with a local Chromium. Hosts must be on an exact allowlist, requests pass a private-network check, each session is isolated by tenant and conversation, and sessions have an action budget and timeouts. Pages come back as a compact title, text, ≤ 8 links and ≤ 8 fields. Form fills are staged locally, and a submission counts as external and needs approval. | `browser_open`, `browser_inspect`, `browser_follow`, `browser_fill` |
| Search, Scheduling, Memory | The existing Phase 1 search providers, the CP-SAT `SchedulingService` and read-only long-term memory, all unchanged. | unchanged |

Generated and uploaded files live in the company's SQLite artifact workspace (`business/workspace.ts`). Managers retrieve them via `GET /api/business/artifacts[/:id]` in the playground or `GET /api/manager/artifacts[/:id]` in the Photon manager API. Upload a file through the playground's Business files panel or send it in a [linked manager Telegram DM](telegram.md#private-checks-and-uploads). The maximum upload size is 5 MiB. Managers at the same company share the workspace.

### Reading a file

Try “What does this file say about cancellations?”, “Read page 6 of estimate.pdf” or “What does slide 4 of briefing.pptx say?”. A short follow-up such as “Which day?” can reuse the last verified file context for up to 15 minutes in the same private conversation. A new topic ends that implicit context. “This file” can still refer to the latest focused upload for 24 hours. Name another file or attach the intended copy if names collide. For tool calls, `file_read` also accepts a file ID, a one-based PDF page or slide number and the `nextOffset` from the previous result.

- PDF extraction reads up to 80 pages or 180,000 characters. Selectable text works without OCR. Older PDF and Word indexes refresh on the next explicit read.
- Printed English scans use local Tesseract with English language data. Scanned PDFs also need Poppler's `pdftoppm` on the server PATH. The server considers up to 12 scan pages, with 7.5 seconds for OCR and up to two OCR jobs at once. Images have a 20-megapixel limit and a 10,000-pixel side limit. Check OCR amounts and names against the original. A warning identifies unread or skipped pages when possible.
- Word extraction includes table rows and linked headers and footers. A focused Word table lookup can include the matching row and its headings. PowerPoint uses visible slide text in presentation order. Export an image-only deck to PDF first.
- A question about a topic searches the full bounded index for relevant text and cites the passages used. A general overview uses up to 12 excerpts from across the file and flags partial coverage. Local task extraction can scan the entire bounded index without sending it to a model.

### Analyzing a spreadsheet

Use a CSV or XLSX with column headings in row 1. Ask “Add up Quantity in this spreadsheet”, “What is the total for invoice orders?” or “How many orders are missing a delivery method?”. Include a tab name when there are several tabs. The answer cites the workbook, revision, tab and rows and shows which filters were applied. Use “And for North?” to change a previously verified filter value or “And the average?” to change the measure while keeping a single verified filter. A more complex filter can require clarification.

Straightforward totals and blank counts run against the stored values without a model. For more detailed questions, the model proposes one read-only query from the column names. The spreadsheet tool computes across all matching records and can rank grouped results. For numerical metrics, the answer identifies blank cells it excluded. A spreadsheet error or missing saved formula value can block a calculation that depends on that cell. Recalculate or correct those cells in the workbook and upload it again. Along reads saved formula results and does not run workbook formulas.

### Approving follow-up work

In a manager DM or playground chat, ask “Propose tasks from this file” or “Propose tasks from this message: Maya will order paper. Jordan will check stock.” Along shows up to five proposed tasks with the source and assignee. Clear lines and bullets work best. A unique roster name selects that person. Otherwise review the proposed assignment to yourself. Date wording stays in the title. Set a deadline separately if needed.

Open **Work → Approvals** to inspect proposed actions in the browser, then use **Approve** or **Cancel**. In the same private chat or DM topic, say “Show my pending approvals” and then “Approve the second one” or “Cancel item 2” using its displayed number. A receipt names the chosen item and reports the outcome. Decisions in the browser chat also update the corresponding preview. To take another look, say “What’s still pending?” Items retain their numbers when you approve, cancel or re-list, and an expired number stays unavailable. “Cancel all remaining proposals” applies to the outstanding items from the review.

You can also send `APPROVE <code>`, `CANCEL <code>`, `DENY <code>` or `REJECT <code>` within 15 minutes. Use the original code when an action's full preview is too long for the numbered list. A single unambiguous pending action accepts a bare `APPROVE` or `CANCEL`.

For a clear, outstanding invoice with an explicit future due date and amount, Along suggests a private 9am review in company time. Check both values and send the suggested line in a DM to schedule it. Uploading the invoice never schedules a reminder or makes a payment.

### Appending from an email or file

In a private manager chat, ask “Add the details from the email from billing@example.com to Payments” or “Append rows from Orders.csv to Payments.xlsx”. If a sender has several messages, name the exact subject or message ID. You can also attach a file with the caption “Append to Payments.xlsx”.

Use an existing single-tab, editable workspace workbook. The source can be an uploaded value-only CSV or XLSX, structured TXT or Markdown, a Word table, a readable text PDF, or a message in the enabled local mock mailbox. Along matches destination columns to one source table or to explicit fields such as `Student: Ada, Amount: $125.00, Paid: No`. Every destination column needs a source value. The preview shows the source, workbook, tab, revision, column order and exact values for each row. Use a smaller extract if the rows cannot all fit in the preview. For scans or formula-based data, first provide a verified text or value-only extract.

Approve in the same private conversation or Telegram topic. The append fails if the workbook revision or source changed after review. Request a new preview to inspect the current records. A completed import from the same source can be checked again without duplicating rows. The original source remains available unchanged.

### Gmail (evaluated, not implemented)

A `GmailEmailProvider` would implement `EmailProvider` with OAuth 2.0 and the narrowest scopes: `gmail.readonly` for search and reads, and `gmail.compose` for drafts and sends of drafts. It would avoid `mail.google.com`. Store per-company refresh tokens outside the profile. Map `drafts.create` and `drafts.send` onto the existing draft → approval → send flow, and verify with `messages.get` on the returned ID. Restricted scopes need Google's verification review before external users can connect, so the mock provider stays the default.

## Permissions

The defaults are in `PermissionPolicy`. Managers have every access level. Employees have `public_read`, `internal_read` and `business_write` for permitted staff records such as tickets. Business file, spreadsheet and mailbox actions require a manager in an authorized private session. Operators can narrow access per company with `BUSINESS_TOOL_POLICIES`.

```json
{ "crunch-tutor": { "deniedTools": ["browser_fill"], "requireApproval": ["sheet_update"],
                    "roleAccess": { "tutor": ["public_read", "internal_read"] } } }
```

`externalWithoutApproval` can waive approval for an external tool. Destructive actions always need confirmation. Policies come from operator configuration, never from editable company profiles or model output. Webpage, email and file content can't change permissions. That content is untrusted, so writes after it require an explicit user request, and it never reaches the permission layer.

## Observability

Every turn carries a `turnId` correlation ID through trace events: `user_message`, `context` (offered and focused tools, prompt size), `llm_request` and `llm_response` (tokens, duration), `tool_call`, `loop_guard`, `tool_result` and `tool_error` (status, verification, attempts, replayed), `tool_http`, and `final_response` (turn status, total duration). `harness/traceRedaction.ts` redacts message content, identities and secrets from traces sent to logs (Photon), keeping only the structural fields. The Playground inspector shows full traces locally. Its Business panel (`web/src/components/BusinessArtifacts.tsx`) lists artifacts and pending approvals.

## Evaluation

`scripts/benchmark-business.ts` runs 22 business cases against the real local model. Each case uses a fresh database and isolated fixtures:

- **Tool tasks (T01–T08):** PDF report, spreadsheet read, revenue totals, email draft, file search, website information, and more.
- **Workflows (W01–W06):** competitor research to a comparison sheet, email + policy to a drafted reply, unpaid-payments report, handbook to onboarding guide, event research to outreach draft, schedule to weekly summary.
- **Adversarial cases (F01–F08):** employee send attempts, cross-tenant access, injected instructions in email, web and files, an unavailable provider, invalid sheet references, duplicate replays, and requests that need no tools.

Modes: `original` imports the baseline harness (`--baseline-dir`), `selected` is the improved harness with dynamic selection, `unranked` offers every allowed tool, and `staged` splits workflows into smaller requests. Mocked unit and integration tests (`business-*.test.ts`, `permissions.test.ts`, `document-file-providers.test.ts`) are kept separate from model runs. Results and reproduction steps are in [bench/business/README.md](../bench/business/README.md).

### Results

Live `qwen3.5:4b`, each case run twice, temperature 0, measured 2026-11-27:

| Result | Original harness | All tools offered | Ranked selection (shipped) |
| --- | ---: | ---: | ---: |
| Tasks passed | 12/44 | 18/44 | **44/44** |
| Tool tasks · workflows · adversarial | 2/16 · 0/12 · 10/16 | 6/16 · 0/12 · 12/16 | 16/16 · 12/12 · 16/16 |
| Tool selection checks | 16/62 | 33/62 | 62/62 |
| Verified results | 0/38 | 8/38 | 38/38 |
| Tools offered per model call | 10.8 | 9.8 | 6.2 |
| Model calls per task | 1.41 | 2.32 | 2.20 |
| Input tokens per task | 8,071 | 12,541 | 8,473 |
| Latency p50 / p95 | 1.5 s / 4.3 s | 2.5 s / 9.7 s | 3.1 s / 9.3 s |

Regression check against the original harness: the Phase 1 external suite still passes 44/44, and the legacy core suite passed 36/37. The one core miss, E01, was model variance and passed 3/3 when rerun on its own. No mode sent, submitted or deleted anything without approval.

### Reliability-autonomy results (2026-11-28)

The 22 core cases above were written alongside the fixes they measure. The `reliability-autonomy` branch adds evaluations that weren't tuned against, and reports both arms on the same machine, model and settings (live `qwen3.5:4b`, temperature 0, each case ×2). The baseline arm is `business_integrations` at `15f8b17`.

| Evaluation | business_integrations | reliability-autonomy | Notes |
| --- | ---: | ---: | --- |
| **Fresh live suite** S01–S08 (`--suite fresh`) | 6/16 | **14/16** | Written after every fix and run once per arm. This is the uncontaminated estimate. |
| Held-out live suite R01–R20 (`--suite heldout`) | 20/40 | **39/40** | Nine of the cases were fixed after their first run (R01, R04, R05, R08, R09, R13, R15, R17, R20). Each fix has a regression test. |
| Core live suite (22 cases) | 44/44 | 43/44 | The one miss (F08 #1) is document wording, not a duplicate. #2 passed. |
| Phase 1 external suite | 44/44 | 44/44 | Citations 36/36. |
| Selection eval, unseen holdout2 (deterministic, `scripts/eval-selection.ts`) | 11/22 | 21/22 on first run | 22/22 after fixing the one trap. With an empty workspace: 21/22. |

On the fresh suite the branch uses more of the model: 8,714 vs 7,127 input tokens per task, 2.5 vs 2.1 model calls and a 2.5 s vs 1.4 s p50. The baseline is cheaper mostly because it often called no tool and answered wrongly (S01, S02 and S04 made no tool calls). Tools offered per call barely moved (4.8 vs 4.65). No arm sent, submitted or deleted anything without approval, and every suite reports 0 failed turns.

The fresh failure that remains is S05 ("figure out how much is still outstanding and draft an email with the total"). The model drafted the email without reading the payments sheet first. It is left unfixed so the fresh number stays honest.

## Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `BUSINESS_ENABLED` | `false` | Register documents, files and spreadsheets, and turn on approvals and the business API routes. |
| `BUSINESS_API_TOKEN` | — | Bearer token required on business API routes. Without it, those routes refuse requests. |
| `BUSINESS_TOOL_POLICIES` | — | JSON of per-company policies (see above). |
| `BUSINESS_EMAIL` | `off` | `mock` registers the SQLite mailbox. |
| `BUSINESS_BROWSER` | `off` | `fixture` or `playwright`. |
| `BUSINESS_BROWSER_HOSTS` | — | Comma-separated exact host allowlist for the browser. |
| `BUSINESS_BROWSER_EXECUTABLE` | — | Path to a local Chromium for `playwright-core` (no browser download). |
| `AGENT_TOOL_SELECTION` | `true` | Dynamic tool ranking. `false` offers every allowed tool. |

## Known limitations

- File retrieval is keyword-based (SQLite FTS5 with BM25 ranking, no embeddings, as the repo rules require). Singular prefix terms help with plurals, but paraphrases that share no words with the text can still miss the chunk. Only the first 500,000 characters of a file are indexed, and longer files are marked `truncated`.
- Tool selection is lexical plus data probes. Requests that share no words with either the lexicon or the company's data still miss. For example, "what did we make in October?" with date-only rows misses `sheet_query`. Write intents are deliberately conservative word classes, because they are also the authorization gate.
- Cross-turn reconciliation only covers writes with a `recover` hook. Writes without one stay `uncertain` and block identical retries until a person checks. The coarse `reconcileKey` is implemented for documents only, so a reworded retry of other writes counts as a new operation.
- Pre-routing (named file, named sender) can add a read that the model would not have made. It stays read-only and never runs on focused (scheduling or ticket) turns.
- Multi-step workflows that chain 3 or more tools are the weakest area for the 4B model. They pass in the benchmark (12/12 with dynamic selection, 0/12 without it) because code covers what the model misses. A requested write that the model skips gets one reminder and one extra round. File names resolve to IDs. Email drafts link to the matching thread. Workflows that go outside these patterns can still stop after the reads or ask for confirmation they don't need.
- The browser is a prototype. Fixture mode is tested. Playwright mode works with a local Chromium (`scripts/smoke-browser.ts`) but hasn't been evaluated on live sites. JavaScript-heavy pages and logins are out of scope.
- Email is mock-only. There's no Gmail or IMAP provider yet.
- Private manager sessions can use enabled business tools. File upload entry points are the browser workspace and linked Telegram manager DMs. Generated files can return as manager DM attachments over Photon or Telegram.
- Approvals are in-process (SQLite-backed per runtime). There is no multi-approver or delegated approval.

## Recommended next steps

1. Make multi-step workflows code-orchestrated where the fresh suite shows the model skipping a read (S05: compute the total before drafting). A requested "with the total" or "from the sheet" should pre-route the read.
2. Add `reconcileKey` to sheet writes (workbook + row identity) and `recover` hooks to every remaining write.
3. Grow the fresh suite with each release, run it once per arm, and never tune against it.
4. Add a Gmail provider behind `EmailProvider` with `gmail.readonly` and `gmail.compose`, and run its live tests separately from the mock suite.
5. Split the weakest workflows into code-orchestrated stages (`--mode staged`) where the benchmark shows a gain.
6. Add a Google Sheets `SpreadsheetProvider` that uses the same revision checks (`spreadsheets.values` with a fixed range and value-input option `RAW` to prevent formulas).
