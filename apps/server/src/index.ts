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
  systemClock,
  type PipelineDeps,
} from '@along/core';
import { createDatabase } from '@along/db';
import { createApp } from './app';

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

const deps: PipelineDeps = {
  db,
  adapters,
  router: new RuleBasedRouter(),
  clock: systemClock,
  logger,
  routerConfidenceThreshold: config.ROUTER_CONFIDENCE_THRESHOLD,
  ticketExtractor: new RuleBasedTicketExtractor(),
  duplicateDetector: new KeywordOverlapDetector(),
  ticketScheduler: pollingScheduler,
};

let dispatching = false;
async function dispatch(): Promise<void> {
  if (dispatching) return;
  dispatching = true;
  try {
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

const app = createApp({ db, adapters, logger, enqueue: (job) => queue.push(job) });
// Deferred (quiet hours) and retried messages.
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
