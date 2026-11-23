import { serve } from '@hono/node-server';
import { AdapterRegistry, FakeAdapter } from '@along/channels';
import { loadConfig } from '@along/config';
import {
  InboundQueue,
  KeywordOverlapDetector,
  RuleBasedRouter,
  RuleBasedTicketExtractor,
  pollingScheduler,
  consoleLogger,
  dispatchDue,
  processInbound,
  runTicketSweep,
  systemClock,
  type PipelineDeps,
} from '@along/core';
import { createDatabase } from '@along/db';
import { serve as inngestServe } from 'inngest/hono';
import { createApp } from './app';
import { InngestTicketScheduler, createInngest, ticketFunctions } from './inngest';

const config = loadConfig();
const logger = consoleLogger(config.LOG_LEVEL);
const { db, close } = createDatabase(config.DATABASE_URL);

// Milestone 1 has only the fake channel. Its "sends" are printed here.
const fake = new FakeAdapter(
  config.FAKE_WEBHOOK_SECRET,
  () => new Date(),
  (r) => logger.info('fake send', { to: r.message.to, text: r.message.text }),
);
const adapters = new AdapterRegistry([fake]);

// Ticket reminders: Inngest by default (run `pnpm inngest:dev` alongside), or an in-process
// sweep with TICKET_SCHEDULER=poll when no Inngest dev server is around.
const inngest = createInngest({ isDev: config.NODE_ENV !== 'production' });
const useInngest = config.TICKET_SCHEDULER === 'inngest';

const deps: PipelineDeps = {
  db,
  adapters,
  router: new RuleBasedRouter(),
  clock: systemClock,
  logger,
  routerConfidenceThreshold: config.ROUTER_CONFIDENCE_THRESHOLD,
  ticketExtractor: new RuleBasedTicketExtractor(),
  duplicateDetector: new KeywordOverlapDetector(),
  ticketScheduler: useInngest ? new InngestTicketScheduler(inngest) : pollingScheduler,
};

let dispatching = false;
async function dispatch(): Promise<void> {
  if (dispatching) return;
  dispatching = true;
  try {
    if (!useInngest) await runTicketSweep(deps);
    await dispatchDue(deps);
  } catch (err) {
    logger.error('dispatch failed', { error: err instanceof Error ? err.message : String(err) });
  } finally {
    dispatching = false;
  }
}

const queue = new InboundQueue(async (job) => {
  await processInbound(deps, job);
  await dispatch();
}, logger);

const app = createApp({
  db,
  adapters,
  logger,
  enqueue: (job) => queue.push(job),
  ...(useInngest
    ? {
        inngest: inngestServe({
          client: inngest,
          functions: ticketFunctions(inngest, { db, clock: systemClock, logger, adapters }),
        }),
      }
    : {}),
});
// Deferred (quiet hours) and retried messages (and, in poll mode, ticket timers).
const ticker = setInterval(() => void dispatch(), 5_000);

const server = serve({ fetch: app.fetch, port: config.PORT }, (info) =>
  logger.info('along server listening', { port: info.port }),
);

async function shutdown(): Promise<void> {
  clearInterval(ticker);
  server.close();
  await queue.drain();
  await close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
