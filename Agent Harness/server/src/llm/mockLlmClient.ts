import type { LLMClient, LLMRequest, LLMResponse } from "../harness/types";

/** One scripted step: a fixed response, or a function of the request (to inspect tool results). */
export type ScriptStep = LLMResponse | ((req: LLMRequest) => LLMResponse);

/**
 * Deterministic LLM stand-in for tests and offline demos. Replays a script of
 * responses in order and records every request it received.
 */
export class MockLLMClient implements LLMClient {
  readonly name = "mock";
  readonly requests: LLMRequest[] = [];
  private cursor = 0;

  constructor(private readonly script: ScriptStep[]) {}

  async chat(req: LLMRequest): Promise<LLMResponse> {
    // Snapshot so later mutation by the harness doesn't change what tests see.
    this.requests.push(structuredClone(req));
    const step = this.script[this.cursor++];
    if (!step) throw new Error(`MockLLMClient script exhausted after ${this.script.length} responses`);
    return typeof step === "function" ? step(req) : step;
  }

  get callCount(): number {
    return this.cursor;
  }
}

/** Mock response: the model calls one or more tools. */
export function callTools(...calls: [name: string, args: unknown][]): LLMResponse {
  return {
    content: "",
    // Empty id => the harness assigns a unique call_<iteration>_<n> id.
    toolCalls: calls.map(([name, args]) => ({ id: "", name, arguments: args })),
  };
}

/** Mock response: the model answers in plain text. */
export function say(content: string): LLMResponse {
  return { content, toolCalls: [] };
}
