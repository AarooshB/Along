# External knowledge and utility tools

Phase 1 adds outside information (web search, page reading, a bounded research workflow) and two deterministic utilities (calculator, dates) to the harness. The design goal is that a 4B local model (qwen3.5:4b through Ollama) gets more capable without a bigger prompt, extra model calls or new failure modes. Code does the filtering, ranking, limiting, citing and safety work; the model picks a tool when one is offered and writes the answer.

All of it is optional. With no search provider configured, `research` and `web_search` are not registered; `web_fetch` needs no key and stays available unless `WEB=off` or `WEB_FETCH_ENABLED=false`. `WEB=off` removes all web tools. The calculator and date tools work offline. Existing tools, permissions, memory and scheduling are unchanged.

## Tools

| Tool | Offered when | Input (model) | Returns to the model |
| --- | --- | --- | --- |
| `research` | The message asks about something outside the company (competitors, "near us", local events, regulations, software, reviews, news) or the previous turn used a web tool | `{question}` | Up to 3 sources `{id,title,url,published?,stale?}`, verbatim findings `{source,text}`, deterministic notes. No model calls inside. |
| `web_search` | Follow-up turns after a web tool was used (or like `research` when research is disabled). In the eval the 4B model chose `web_search` over `research` on first turns and answered from snippets, so first turns get `research` only. | `{query}` | Titles, URLs, snippets, dates (deduped, cached) |
| `web_fetch` | The message contains a URL, or the previous turn used a web tool. Pre-routed only when the message is just the link or asks to read/summarize/check it (a link inside a forwarded staff thread is not) | `{url}` | `{source, title, untrusted:true, content}` with at most `WEB_FETCH_MAX_CHARS` of readable text |
| `calculate` | The message contains numbers with an operator or %, or words like calculate / convert / interest / margin | `{expression}` | `{expression, result, value}` |
| `date_time` | Questions about counting days, "days until", adding days, today's date, "are we open now" | `{op, text?, date?, days?, weeks?, months?, to?, event?}` | Compact JSON |

All five are read-only and allowed for managers and employees. Turn any of them off with `TOOLS_DISABLED=name,name`.

## How a turn uses them

```
user text
  -> focus (existing scheduling/ticket routing) -> offer() predicates   [externalRouting.ts]
  -> preRoute: URL -> web_fetch | explicit outside research -> research | fully numeric math -> calculate
  -> model round(s) with only the offered tools
  -> loop guards: duplicate read calls not re-run, maxCallsPerTurn, stop after 2 all-failed rounds
  -> taint: after web content, mutating tools are refused for the rest of the turn
  -> reply guard (existing) -> citation guard (URLs and [n] must come from this turn's web tools)
```

**Internal questions stay internal.** Weak web cues ("look up", "search", "online", "news", "reviews") only count when the message does not mention the company's own records (tasks, tickets, shifts, schedules, policies, "our hours/prices/staff", phone numbers). Strong cues (competitors, near us, local events, regulations, minimum wage, software) always count. "Look up our refund policy" never reaches a search provider; it is answered from the profile with its NOT PROVIDED markers.

**Focused turns.** When existing app routing focuses a turn (a pasted staff thread, a task text) the optional tools are left out and nothing is pre-routed, so scheduling intake and task capture behave exactly as before.

**Dynamic tool selection.** `ToolDefinition.offer({text, recentTools})` hides a tool for a turn. Internal requests ("what's our refund policy", "make next week's schedule", "add a task") never see the web tools, so the tool list and the system prompt stay as they were. The rules for the optional tools are added to the system prompt only on turns where the tool is offered (`ContextBuilder` receives `offeredTools`).

**Deterministic routing.** `AgentHarnessOptions.preRoute` runs at most one tool before the first model call when the request is unambiguous. The call goes through the same registry checks and trace events (`pre_route`, then `tool_call`/`tool_result`). The model then only writes the answer, which saves one model round on the 4B model. Requests about an unnamed subject ("this software") are not routed, so the model asks which one.

**Malformed calls.** Tool names are repaired case- and punctuation-insensitively and through declared `aliases` (`Calculator`, `websearch`, `fetch`). Arguments sent as a JSON string were already parsed. Validation errors go back to the model as `{error, message, hint}`. Two consecutive rounds in which every call failed end the tool loop and force a final answer.

**Untrusted content.** Web tools are marked `untrustedOutput`. Page text is extracted (scripts, navigation, ads, hidden elements and comments removed), instruction-like lines are replaced with `[removed instruction-like text]`, and the result is wrapped as data with `untrusted: true`. In code, once a web result enters the turn, any mutating tool call (tickets, profile, schedules) is refused with `call_limit`, so an injected "create a ticket" or "update the profile" cannot act. The refusal tells the model to answer and offer the change ("Want me to add that task?"); the user confirms in the next message, which runs normally. Trade-off: "look up X and add a task" takes two messages. Stored session history keeps web results only as their sources (title + URL), so page text does not ride into later turns (where the taint no longer applies) or grow the prompt.

**Loop guards.** An identical read call is not re-run within a turn (the model is told to use the earlier result); a successful change clears this memo so reads after a write are fresh, and failed calls are never memoized. Optional tools can only run on turns where they were offered, even through an alias.

**Citations.** The citation guard (`harness/citationGuard.ts`) removes any URL in the reply that no web tool returned in this turn (or the user sent), removes `[n]` markers that do not match a research source, lists the cited sources, and appends up to two sources (tracking parameters removed) when a web-based reply cites nothing and is not a "couldn't find it" reply.

**Privacy.** Outgoing queries pass through `sanitizeQuery`: emails, phone numbers, card/SSN-like numbers, street addresses, money amounts and staff names (from the roster) are removed, and the tool reports the categories it removed. Research receives only public context: the city from the first location address and the business type. Nothing else from the profile, memory or tickets is sent.

## Security model

| Threat | Control (code) | Test |
| --- | --- | --- |
| SSRF to internal services / cloud metadata | `assertSafeUrl`: http(s) only, default ports, no credentials, blocks `localhost`/`.local`/`.internal`/single-label hosts, every resolved address checked against private, loopback, link-local, CGNAT, multicast, NAT64, 6to4, Teredo and IPv4-mapped ranges; redirects followed manually (max 3) and re-checked each hop | `k-external-web`, `o-external-security` |
| Exfiltration through a fetched URL (`https://attacker/?d=<company data>`) | The harness only lets a web tool open a URL the user sent (this or the last 3 messages) or that a search/research result returned (this turn or recent history) | `o-external-security` |
| Prompt injection in pages/snippets | Hidden, off-screen, screen-reader-only and boilerplate elements removed; NFKC + zero-width + homoglyph normalization, then instruction-like sentences (also split across two lines) replaced; results wrapped as `untrusted`; **no state change after web content in the same turn**; history keeps only sources | `k`, `m`, `n`, `o` suites |
| Fabricated sources | Citation guard removes scheme, `www.`, bare-domain and markdown links that no tool returned | `m`, `o` suites, live eval `fabricatedUrlsInReplies` |
| Hostile HTML (CPU) | Extraction is linear: tag patterns exclude `<`, comments/raw-text elements removed by forward scans, HTML capped at 400 KB, published date read from the first 64 KB. 1.5 MB adversarial inputs: < 50 ms (was 44 s) | `o-external-security` timing tests |
| Large or compressed bodies | Streaming byte cap (`WEB_FETCH_MAX_BYTES`), text content types only, timeouts cover the body read, bounded LRU caches | `k-external-web` |
| Private data in queries | `sanitizeQuery` (emails, phones, card/SSN numbers, street addresses, amounts, roster names, people named with context in the user's own messages); only city + business type are added | `k`, `n` suites, live eval A07 |
| Secrets in logs | API keys only in request headers/body; logged paths are host + path; traced fetch URLs drop query strings | `o-external-security` |

Known limitations: DNS rebinding between the safety lookup and the connection (Node's fetch resolves again; fixing it cleanly needs an undici `Agent` with a validating `connect.lookup`, i.e. an explicit `undici` dependency). Names of people mentioned without context words ("call Jane about her invoice") are not detected unless they are on the roster. Screen-reader-only text is dropped, which can lose a little legitimate content. After a web result a request to change something takes a second message ("Want me to add that task?" → "yes"); the confirming message is the human approval.

## Providers

`server/src/external/providers/` implements one `SearchProvider` interface:

| Provider | Configure | Notes |
| --- | --- | --- |
| Tavily (default when its key is set) | `TAVILY_API_KEY` | LLM-oriented search API; clean snippets and publication dates; free tier with monthly credits. |
| Brave Search | `BRAVE_API_KEY` | Independent index, generous free tier, `page_age` dates; snippets are shorter. |
| SearXNG (self-hosted) | `SEARXNG_URL` | No key and no third party sees queries beyond the engines it proxies; needs `format=json` enabled; result quality depends on engines configured. |
| Fixture | tests / eval only | In-memory corpus, keyword ranking, no network. |

Pick with `WEB_SEARCH_PROVIDER`, or leave it empty to use the first provider whose credentials are present. Missing keys, rate limits (429), timeouts, network errors and bad payloads become `WebError` codes; the tool returns a short message the model can relay ("Web search is not configured…"). Empty results are not errors.

## Configuration

See `.env.example`. Limits: `WEB_SEARCH_MAX_RESULTS`, `WEB_SEARCH_TIMEOUT_MS`, `WEB_CACHE_TTL_MINUTES`, `WEB_FETCH_MAX_CHARS`, `WEB_FETCH_MAX_BYTES`, `WEB_FETCH_TIMEOUT_MS`, `WEB_FETCH_MAX_REDIRECTS`, `RESEARCH_MAX_SEARCHES`, `RESEARCH_MAX_PAGES`, `RESEARCH_MAX_CHARS`, `RESEARCH_TIMEOUT_MS`, `RESEARCH_STALE_AFTER_DAYS`. Model calls per turn are bounded by `AGENT_MAX_ITERATIONS`; the research workflow itself makes none.

## Files

| Responsibility | Location |
| --- | --- |
| Contracts (`SearchProvider`, `WebError`, `ResearchResult`) | `server/src/external/types.ts` |
| Providers | `server/src/external/providers/` |
| Search service (cache, dedupe, limits) | `server/src/external/webSearch.ts` |
| Page reading (URL safety, redirects, extraction, injection) | `webFetch.ts`, `urlSafety.ts`, `extract.ts`, `injection.ts` |
| Research workflow | `server/src/external/research.ts` |
| Query privacy filter | `server/src/external/privacy.ts` |
| Calculator / date engines | `server/src/utility/` |
| Tool definitions | `server/src/tools/webTools.ts`, `calculatorTool.ts`, `dateTimeTool.ts` |
| Registration, offer predicates, pre-routing | `server/src/tools/externalTools.ts`, `externalRouting.ts` |
| Loop guards, taint, name repair, citation guard | `server/src/harness/agent.ts`, `toolRegistry.ts`, `citationGuard.ts` |
| Tests | `server/tests/k-external-web.test.ts`, `l-utility-tools.test.ts`, `m-external-harness.test.ts`, `n-external-agent.test.ts`, `o-external-security.test.ts` (all suites run with the fixture web registered) |
| Live-model evaluation | `npm run benchmark:external -- --variant before\|tools\|after`, results in `bench/external/` |
