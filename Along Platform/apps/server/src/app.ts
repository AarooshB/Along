import type { AdapterRegistry } from '@along/channels';
import { receiveWebhook, type Database, type InboundJob, type Logger } from '@along/core';
import { Hono, type Context } from 'hono';

export interface AppDeps {
  db: Database;
  adapters: AdapterRegistry;
  logger: Logger;
  /** Hands stored messages to the processor. Must not block the response. */
  enqueue: (job: InboundJob) => void;
  /** Inngest's serve handler (durable ticket reminders), mounted at /api/inngest. */
  inngest?: (c: Context) => Promise<Response>;
}

/** HTTP surface. Webhooks are acknowledged as soon as messages are stored. */
export function createApp(deps: AppDeps): Hono {
  const app = new Hono();

  app.get('/health', (c) => c.json({ ok: true }));

  if (deps.inngest) {
    const handler = deps.inngest;
    app.on(['GET', 'POST', 'PUT'], '/api/inngest', (c) => handler(c));
  }

  app.post('/webhooks/:provider', async (c) => {
    const headers: Record<string, string> = {};
    c.req.raw.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    const result = await receiveWebhook(deps, c.req.param('provider'), {
      headers,
      body: await c.req.text(),
      url: c.req.url,
    });
    for (const job of result.jobs) deps.enqueue(job);
    return c.json({ ok: result.status === 200, accepted: result.jobs.length }, result.status);
  });

  return app;
}
