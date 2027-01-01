import { createApp } from "./app";
import { createRuntime } from "./bootstrap";
import { config } from "./config";
import { OllamaClient } from "./llm/ollamaClient";

const runtime = createRuntime(config);
const app = createApp(runtime);
runtime.startMemoryJobs();

app.listen(config.port, config.host, async () => {
  console.log(`Agent harness API listening on http://localhost:${config.port}`);
  console.log(`Tools: ${runtime.registry.names().join(", ")}`);
  console.log(`SQLite: ${config.dbPath}`);
  if (runtime.llm instanceof OllamaClient) {
    const h = await runtime.llm.health();
    console.log(`LLM: ${runtime.llm.name} -> ${h.ok ? "OK" : "NOT READY"} (${h.message})`);
  } else console.log(`LLM: ${runtime.llm.name}`);
});
