export interface ChatTurn {
  readonly role: "user" | "assistant";
  readonly content: string;
}

export interface AiProvider {
  generate(history: readonly ChatTurn[], signal: AbortSignal): Promise<string>;
}

const SYSTEM_PROMPT = "You are a helpful AI assistant for a small business. Respond clearly and conversationally. You do not currently have access to business schedules, employee records, or external tools. Never claim to have performed an action.";
const OLLAMA_TIMEOUT_MS = 45_000;
const MAX_REPLY_TOKENS = 160;

export class OllamaProvider implements AiProvider {
  private readonly model: string;
  private readonly request: typeof fetch;
  private readonly timeoutMs: number;

  constructor(model: string, request: typeof fetch = fetch, timeoutMs = OLLAMA_TIMEOUT_MS) {
    this.model = model;
    this.request = request;
    this.timeoutMs = timeoutMs;
  }

  async generate(history: readonly ChatTurn[], signal: AbortSignal): Promise<string> {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]);
    const response = await this.request("http://127.0.0.1:11434/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      redirect: "error",
      signal: deadline,
      body: JSON.stringify({
        model: this.model,
        messages: [{ role: "system", content: SYSTEM_PROMPT }, ...history],
        stream: false,
        think: false,
        options: { num_predict: MAX_REPLY_TOKENS },
      }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Ollama rejected the chat request.");
    }

    const data = await response.json() as { message?: { content?: unknown } } | null;
    const answer = data?.message?.content;
    if (typeof answer !== "string" || !answer.trim()) {
      throw new Error("Ollama returned an empty response.");
    }
    return answer.trim();
  }
}
