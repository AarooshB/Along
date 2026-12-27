import type { config as appConfig } from "../config";
import type { LLMClient } from "../harness/types";
import { AnthropicClient, type Effort } from "./anthropicClient";
import { OllamaClient } from "./ollamaClient";

type LLMConfig = Pick<typeof appConfig, "llm" | "ollama">;

/** The one place that picks the model. `precise` is for parsing: the same text should read the same way. */
export function createLLM(config: LLMConfig, opts: { precise?: boolean } = {}): LLMClient {
  const { provider, anthropic } = config.llm;
  if (provider === "anthropic") {
    if (!anthropic.apiKey) throw new Error("LLM_PROVIDER=anthropic needs ANTHROPIC_API_KEY.");
    return new AnthropicClient({ ...anthropic, apiKey: anthropic.apiKey, effort: anthropic.effort as Effort });
  }
  if (provider !== "ollama") throw new Error(`Unknown LLM_PROVIDER "${provider}". Use ollama or anthropic.`);
  return new OllamaClient({ ...config.ollama, ...(opts.precise ? { think: false, temperature: 0 } : {}) });
}
