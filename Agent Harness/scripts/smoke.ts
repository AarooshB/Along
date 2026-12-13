/**
 * Live end-to-end check against a real Ollama model (no UI, in-memory DB).
 *   npm run smoke
 *   npm run smoke -- --user retail-employee "your own prompt" "another prompt"
 * Testing identities: tutoring-manager, tutoring-employee, cafe-manager,
 * cafe-employee, retail-manager, retail-employee.
 */
import { createRuntime } from "../server/src/bootstrap";
import { config } from "../server/src/config";
import { OllamaClient } from "../server/src/llm/ollamaClient";

const args = process.argv.slice(2);
let userId = "cafe-manager";
const userFlag = args.indexOf("--user");
if (userFlag >= 0) {
  userId = args[userFlag + 1];
  args.splice(userFlag, 2);
}
const DEFAULT_PROMPTS = [
  "Generate next week's schedule.",
  "Create a task for Maya to order inventory.",
  "What are our opening hours on Saturday, and what's the refund policy?",
  "Create a task.",
  "Show me all open tasks.",
];
const prompts = args.length ? args : DEFAULT_PROMPTS;
const rt = createRuntime({ ...config, dbPath: ":memory:", traceLog: false });

if (rt.llm instanceof OllamaClient) {
  const h = await rt.llm.health();
  console.log(`LLM ${rt.llm.name}: ${h.message}`);
  if (!h.ok) process.exit(1);
}
const actor = await rt.resolveActor(userId);
console.log(`As ${actor.displayName} (${actor.role}) @ ${actor.companyId}`);

let failures = 0;
for (const prompt of prompts) {
  console.log(`\n\x1b[1m> ${prompt}\x1b[0m`);
  const r = await rt.chat({ userId, sessionId: "smoke", message: prompt });
  for (const e of r.trace) {
    if (e.type === "tool_call") console.log(`  \x1b[33mtool\x1b[0m ${e.tool} ${JSON.stringify(e.arguments)}`);
    if (e.type === "tool_result") console.log(`  \x1b[32m  ok\x1b[0m ${JSON.stringify(e.output).slice(0, 160)}…`);
    if (e.type === "tool_error") console.log(`  \x1b[31m  ${e.errorType}\x1b[0m ${e.message}`);
    if (e.type === "reply_guard") console.log(`  \x1b[35m  guard\x1b[0m ${e.reason}`);
  }
  console.log(`  \x1b[36magent\x1b[0m ${r.reply}`);
  console.log(`  (${r.iterations} LLM call(s), ${(r.durationMs / 1000).toFixed(1)}s)`);
  if (r.failed) failures++;
}
process.exit(failures ? 1 : 0);
