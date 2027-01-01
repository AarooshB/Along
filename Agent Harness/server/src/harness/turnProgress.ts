import type { AgentTurnResult } from "./types";

/** Coarse stages emitted by the harness, without model text, parameters or trace data. */
export type TurnStage = "thinking" | "reading" | "working" | "retrying" | "checking";

type Observer = (stage: TurnStage) => void;

export interface RunningAgentTurn {
  result: Promise<AgentTurnResult>;
  subscribe(observer: Observer): () => void;
}

export class TurnProgress {
  private readonly observers = new Set<Observer>();
  private stage?: TurnStage;
  private closed = false;

  readonly subscribe = (observer: Observer): (() => void) => {
    if (this.closed) return () => {};
    this.observers.add(observer);
    if (this.stage) this.notify(observer, this.stage);
    return () => { this.observers.delete(observer); };
  };

  readonly report = (stage: TurnStage): void => {
    if (this.stage === stage) return;
    this.stage = stage;
    for (const observer of this.observers) this.notify(observer, stage);
  };

  close(): void {
    this.closed = true;
    this.observers.clear();
  }

  private notify(observer: Observer, stage: TurnStage): void {
    try {
      observer(stage);
    } catch {
      // An observer has no authority over execution or its receipt.
      this.observers.delete(observer);
    }
  }
}
