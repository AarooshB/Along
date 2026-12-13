import { AdapterRegistry, FakeAdapter, type RawWebhook, type SentRecord } from '@along/channels';
import { loadConfig } from '@along/config';
import {
  KeywordOverlapDetector,
  ManualClock,
  RuleBasedRouter,
  RuleBasedTicketExtractor,
  advanceClock,
  dispatchDue,
  pollingScheduler,
  processInbound,
  receiveWebhook,
  runTicketSweep,
  silentLogger,
  type PipelineDeps,
  type TenantStore,
} from '@along/core';
import { createAdminDb, createDatabase, seedDemo, truncateAll, type DemoSeed } from '@along/db';
import { sql } from 'drizzle-orm';

/** Monday 2026-11-23, noon in Los Angeles. Outside quiet hours. */
export const MONDAY_NOON = new Date('2026-11-23T12:00:00-08:00');

export type PersonKey = 'dana' | 'maria' | 'sam' | 'jordan' | 'alex' | 'morgan';
/** A seeded person, or a raw phone number. */
type Who = PersonKey | (string & Record<never, never>);

export interface TextResult {
  status: number;
  outcomes: (string | null)[];
  /** Messages that reached any phone as a result of this text. */
  sent: SentRecord[];
}

/**
 * Full pipeline against real Postgres (as the RLS-restricted app role) and the FakeAdapter.
 * Call reset() before each test.
 */
export function createHarness() {
  const config = loadConfig();
  const admin = createAdminDb(config.TEST_DATABASE_ADMIN_URL!);
  const app = createDatabase(config.TEST_DATABASE_URL!);
  const clock = new ManualClock(MONDAY_NOON);
  const adapter = new FakeAdapter(config.FAKE_WEBHOOK_SECRET, () => clock.now());
  const adapters = new AdapterRegistry([adapter]);
  const deps: PipelineDeps = {
    db: app.db,
    adapters,
    router: new RuleBasedRouter(),
    clock,
    logger: silentLogger,
    routerConfidenceThreshold: config.ROUTER_CONFIDENCE_THRESHOLD,
    ticketExtractor: new RuleBasedTicketExtractor(),
    duplicateDetector: new KeywordOverlapDetector(),
    // Tests drive timers with the sweep (via advance), as the simulator does.
    ticketScheduler: pollingScheduler,
  };
  let seed: DemoSeed | undefined;

  const demo = (): DemoSeed => {
    if (!seed) throw new Error('call reset() first');
    return seed;
  };
  const phoneOf = (who: Who) => demo().people[who]?.phone ?? who;

  const h = {
    deps,
    clock,
    adapter,
    admin,
    get demo() {
      return demo();
    },

    async reset(now: Date = MONDAY_NOON): Promise<DemoSeed> {
      clock.set(now);
      adapter.reset();
      await truncateAll(admin.db);
      seed = await seedDemo(admin.db, now);
      return seed;
    },

    phone: phoneOf,

    webhook(from: Who, text: string, opts: { messageId?: string; replyTo?: string } = {}) {
      return adapter.webhook({ from: phoneOf(from), to: demo().lineAddress, text, ...opts });
    },

    /** Delivers webhooks in order, processes each, then runs the dispatcher. */
    async deliver(...webhooks: RawWebhook[]): Promise<TextResult> {
      const before = adapter.sent.length;
      const outcomes: (string | null)[] = [];
      let status = 200;
      for (const wh of webhooks) {
        const res = await receiveWebhook(deps, adapter.provider, wh);
        status = res.status;
        for (const job of res.jobs) {
          outcomes.push((await processInbound(deps, job))?.outcome ?? null);
        }
      }
      await dispatchDue(deps);
      return { status, outcomes, sent: adapter.sent.slice(before) };
    },

    text(from: Who, text: string, opts: { messageId?: string; replyTo?: string } = {}) {
      return h.deliver(h.webhook(from, text, opts));
    },

    dispatch: () => dispatchDue(deps),

    /**
     * Moves the clock forward, firing every ticket timer, digest and deferred message at its
     * own time on the way. Returns what reached any phone meanwhile.
     */
    async advance(ms: number): Promise<SentRecord[]> {
      const before = adapter.sent.length;
      await advanceClock({ ...deps }, clock, ms, [demo().tenantId, demo().neighbor.tenantId]);
      return adapter.sent.slice(before);
    },

    /** Runs the ticket sweep (timers + digests) and the dispatcher at the current time. */
    async sweep(): Promise<SentRecord[]> {
      const before = adapter.sent.length;
      await runTicketSweep(deps);
      await dispatchDue(deps);
      return adapter.sent.slice(before);
    },

    /** Messages a person has received, as plain text. */
    inbox(who: Who): string[] {
      return adapter.inbox(phoneOf(who)).map((r) => r.message.text);
    },

    tenant<T>(fn: (s: TenantStore) => Promise<T>): Promise<T> {
      return app.db.withTenant(demo().tenantId, fn);
    },

    async auditActions(): Promise<string[]> {
      const rows = await admin.db.execute(sql`select action from audit_log order by id`);
      return rows.map((r) => String(r.action));
    },

    async close(): Promise<void> {
      await app.close();
      await admin.close();
    },
  };
  return h;
}

export type Harness = ReturnType<typeof createHarness>;
