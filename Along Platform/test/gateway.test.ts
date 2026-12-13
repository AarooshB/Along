import { FakeAdapter } from '@along/channels';
import { processInbound, receiveWebhook } from '@along/core';
import { sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createHarness } from './harness';

const h = createHarness();
beforeEach(() => h.reset());
afterAll(() => h.close());

const inboundCount = async () => {
  const [r] = await h.admin.db.execute(
    sql`select count(*)::int as n from messages where direction = 'inbound'`,
  );
  return Number(r?.n);
};

describe('gateway', () => {
  it('processes a duplicate webhook once and sends one reply', async () => {
    const wh = h.webhook('maria', 'yes');
    const res = await h.deliver(wh, wh);
    expect(res.outcomes).toEqual(['coverage_accepted']);
    expect(h.inbox('maria')).toHaveLength(1);
    expect(h.inbox('dana')).toHaveLength(1);
    expect(await inboundCount()).toBe(1);

    // A late retry, after everything has been sent, still changes nothing.
    const again = await h.deliver(wh);
    expect(again.outcomes).toEqual([]);
    expect(again.sent).toEqual([]);
  });

  it('processes a stored message at most once even if the job runs twice', async () => {
    const res = await receiveWebhook(h.deps, 'fake', h.webhook('maria', 'yes'));
    const job = res.jobs[0]!;
    const [a, b] = await Promise.all([processInbound(h.deps, job), processInbound(h.deps, job)]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
    await h.dispatch();
    expect(h.inbox('maria')).toHaveLength(1);
  });

  it('rejects bad signatures without storing anything', async () => {
    const wh = h.webhook('maria', 'yes');
    const res = await h.deliver({ ...wh, headers: { 'x-fake-signature': 'deadbeef' } });
    expect(res.status).toBe(401);
    expect(await inboundCount()).toBe(0);
  });

  it('returns 404 for an unknown provider and ignores messages to unknown lines', async () => {
    expect((await receiveWebhook(h.deps, 'nope', h.webhook('maria', 'yes'))).status).toBe(404);
    const wh = h.adapter.webhook({ from: h.phone('maria'), to: '+19995550000', text: 'yes' });
    const res = await receiveWebhook(h.deps, 'fake', wh);
    expect(res).toEqual({ status: 200, jobs: [] });
  });

  it('handles duplicated, out-of-order deliveries of different messages', async () => {
    const w1 = h.webhook('sam', 'HELP');
    const w2 = h.webhook('jordan', 'running 10 late');
    const res = await h.deliver(
      ...FakeAdapter.deliveryOrder([w1, w2], { duplicate: true, reverse: true }),
    );
    expect(res.outcomes).toEqual(['late_recorded', 'consent_help']);
    expect(h.inbox('sam')).toHaveLength(1);
    expect(h.inbox('jordan')).toHaveLength(1);
    expect(h.inbox('dana')).toHaveLength(1);
  });
});
