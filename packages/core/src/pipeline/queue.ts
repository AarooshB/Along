import type { Logger } from '../ports';
import type { InboundJob } from './processor';

/**
 * Minimal in-process work queue for Milestone 1: runs jobs one at a time, in arrival order,
 * so two messages from the same person can't race on the same pending prompt. Replaced by
 * Inngest (with a per-user concurrency key) in a later milestone.
 */
export class InboundQueue {
  private tail: Promise<void> = Promise.resolve();

  constructor(
    private readonly handle: (job: InboundJob) => Promise<void>,
    private readonly logger: Logger,
  ) {}

  push(job: InboundJob): void {
    this.tail = this.tail.then(() =>
      this.handle(job).catch((err: unknown) => {
        this.logger.error('inbound job failed', {
          messageId: job.messageId,
          error: err instanceof Error ? err.message : String(err),
        });
      }),
    );
  }

  /** Resolves once every job pushed so far has finished. */
  drain(): Promise<void> {
    return this.tail;
  }
}
