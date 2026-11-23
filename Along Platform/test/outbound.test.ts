import { dispatchDue, enqueueOutbound } from '@along/core';
import { sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createHarness } from './harness';

const h = createHarness();
beforeEach(() => h.reset());
afterAll(() => h.close());

const enqueue = (key: string, body = 'hello') =>
  h.tenant(async (s) => {
    const maria = (await s.getUser(h.demo.people.maria!.id))!;
    return enqueueOutbound(
      s,
      await s.getTenant(),
      {
        to: maria,
        body,
        purpose: 'request_update',
        urgency: 'urgent',
        idempotencyKey: key,
        channelLineId: h.demo.channelLineId,
      },
      h.clock.now(),
    );
  });

describe('outbound idempotency', () => {
  it('enqueuing the same key twice stores and sends one message', async () => {
    const a = await enqueue('same-key', 'first');
    const b = await enqueue('same-key', 'second');
    expect(b.id).toBe(a.id);
    await h.dispatch();
    await h.dispatch();
    expect(h.inbox('maria')).toEqual(['first']);
  });

  it('concurrent dispatchers send each message once', async () => {
    await enqueue('k1');
    await enqueue('k2');
    await Promise.all([dispatchDue(h.deps), dispatchDue(h.deps), dispatchDue(h.deps)]);
    expect(h.inbox('maria')).toHaveLength(2);
    expect(h.adapter.sendAttempts).toBe(2);
  });

  it('retrying after a failed send delivers exactly once', async () => {
    await enqueue('flaky');
    h.adapter.failNextSends(2);
    expect((await h.dispatch()).retried).toBe(1);
    expect(h.inbox('maria')).toEqual([]);

    // Backoff: not due yet.
    await h.dispatch();
    expect(h.adapter.sendAttempts).toBe(1);

    h.clock.advance(60_000);
    expect((await h.dispatch()).retried).toBe(1);
    h.clock.advance(60_000);
    expect((await h.dispatch()).sent).toBe(1);
    h.clock.advance(60_000);
    await h.dispatch();

    expect(h.inbox('maria')).toEqual(['hello']);
    const [row] = await h.admin.db.execute(
      sql`select status, attempts from outbound_messages where idempotency_key = 'flaky'`,
    );
    expect(row).toMatchObject({ status: 'sent', attempts: 3 });
  });

  it('gives up after max attempts and never re-sends a message stuck in sending', async () => {
    await enqueue('dead');
    h.adapter.failNextSends(1, 'invalid number', false);
    expect((await h.dispatch()).failed).toBe(1);

    await enqueue('stuck');
    await h.admin.db.execute(
      sql`update outbound_messages set status = 'sending' where idempotency_key = 'stuck'`,
    );
    h.clock.advance(3600_000);
    await h.dispatch();
    expect(h.inbox('maria')).toEqual([]);
  });

  it('a sent message is recorded in the conversation history', async () => {
    await enqueue('hist', 'see you tuesday');
    await h.dispatch();
    const rows = await h.admin.db.execute(
      sql`select body, direction from messages where direction = 'outbound' and body = 'see you tuesday'`,
    );
    expect(rows).toHaveLength(1);
  });
});
