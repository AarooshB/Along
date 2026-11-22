/**
 * Live end-to-end check against a real Ollama model (no UI, in-memory DB).
 *   npm run smoke
 *   npm run smoke -- "your own prompt" "another prompt"
 */
import { createRuntime } from "../server/src/bootstrap";
import { config } from "../server/src/config";
import { OllamaClient } from "../server/src/llm/ollamaClient";

const DEFAULT_PROMPTS = [
  "Generate next week's schedule.",
  "Create a task for the manager to order inventory.",
  "What are your opening hours on Saturday, and what's the refund policy?",
  "Create a task.",
  "Show me all open tasks.",
];

const prompts = process.argv.slice(2).length ? process.argv.slice(2) : DEFAULT_PROMPTS;
const rt = createRuntime({ ...config, dbPath: ":memory:", traceLog: false });

if (rt.llm instanceof OllamaClient) {
  const h = await rt.llm.health();
  console.log(`LLM ${rt.llm.name}: ${h.message}`);
  if (!h.ok) process.exit(1);
}

let failures = 0;
for (const prompt of prompts) {
  console.log(`\n\x1b[1m> ${prompt}\x1b[0m`);
  const started = Date.now();
  const r = await rt.harness.handleMessage("smoke", prompt);
  for (const e of r.trace) {
    if (e.type === "tool_call") console.log(`  \x1b[33mtool\x1b[0m ${e.tool} ${JSON.stringify(e.arguments)}`);
    if (e.type === "tool_result") console.log(`  \x1b[32m  ok\x1b[0m ${JSON.stringify(e.output).slice(0, 160)}…`);
    if (e.type === "tool_error") console.log(`  \x1b[31m  ${e.errorType}\x1b[0m ${e.message}`);
  }
  console.log(`  \x1b[36magent\x1b[0m ${r.reply}`);
  console.log(`  (${r.iterations} LLM call(s), ${((Date.now() - started) / 1000).toFixed(1)}s)`);
  if (r.failed) failures++;
}

const tickets = await rt.services.tickets.listTickets();
const drafts = await rt.services.scheduling.listDrafts();
console.log(`\nSaved: ${tickets.length} ticket(s), ${drafts.length} schedule draft(s).`);
process.exit(failures ? 1 : 0);
