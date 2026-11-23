import { AdapterRegistry, FakeAdapter } from '@along/channels';
import { silentLogger, type Database, type InboundJob } from '@along/core';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app';

const TENANT = '00000000-0000-4000-8000-000000000001';

/** Database stub: one line, accepts the first insert per provider id. */
function stubDb(): Database {
  const seen = new Set<string>();
  return {
    resolveChannelLine: (_p, address) =>
      Promise.resolve(
        address === '+13105550100' ? { tenantId: TENANT, channelLineId: 'line' } : null,
      ),
    tenantsWithDueOutbound: () => Promise.resolve([]),
    tenantsWithOpenTickets: () => Promise.resolve([]),
    withTenant: (_t, fn) =>
      fn({
        insertInboundMessage: (m: { providerMessageId: string }) => {
          if (seen.has(m.providerMessageId)) return Promise.resolve(null);
          seen.add(m.providerMessageId);
          return Promise.resolve({ id: `msg-${m.providerMessageId}` });
        },
        // Partial store: the gateway only inserts.
      } as never),
  };
}

describe('HTTP app', () => {
  const fake = new FakeAdapter('test-secret-123');
  const jobs: InboundJob[] = [];
  const app = createApp({
    db: stubDb(),
    adapters: new AdapterRegistry([fake]),
    logger: silentLogger,
    enqueue: (j) => jobs.push(j),
  });
  const post = (provider: string, wh: { headers: Record<string, string>; body: string }) =>
    app.request(`/webhooks/${provider}`, { method: 'POST', headers: wh.headers, body: wh.body });

  it('acknowledges a valid webhook and enqueues it once', async () => {
    const wh = fake.webhook({
      from: '+13105550102',
      to: '+13105550100',
      text: 'yes',
      messageId: 'a1',
    });
    expect((await post('fake', wh)).status).toBe(200);
    expect((await post('fake', wh)).status).toBe(200);
    expect(jobs).toEqual([{ tenantId: TENANT, messageId: 'msg-a1' }]);
  });

  it('rejects bad signatures and unknown providers', async () => {
    const wh = fake.webhook({ from: '+13105550102', to: '+13105550100', text: 'yes' });
    expect((await post('fake', { ...wh, headers: { 'x-fake-signature': '00' } })).status).toBe(401);
    expect((await post('twilio', wh)).status).toBe(404);
  });

  it('has a health check', async () => {
    expect(await (await app.request('/health')).json()).toEqual({ ok: true });
  });
});
