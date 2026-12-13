import { copy } from '@along/core';
import { sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createHarness } from './harness';

const h = createHarness();
beforeEach(() => h.reset());
afterAll(() => h.close());

const STRANGER = '+14155550199';

describe('unknown sender', () => {
  it('gets the staff-only reply and no tenant data', async () => {
    const res = await h.text(STRANGER, "hi, what's on the schedule friday?");
    expect(res.outcomes).toEqual(['unknown_sender']);
    expect(h.inbox(STRANGER)).toEqual([copy.unknownSender('Brightside Tutoring')]);

    const reply = h.inbox(STRANGER).join(' ');
    for (const p of Object.values(h.demo.people)) {
      expect(reply).not.toContain(p.name);
      expect(reply).not.toContain(p.phone);
    }
    // Nobody else was told anything, and nothing was created on the stranger's behalf.
    expect(res.sent).toHaveLength(1);
    const [r] = await h.admin.db.execute(
      sql`select count(*)::int as n from requests where type <> 'coverage'`,
    );
    expect(Number(r?.n)).toBe(0);
    const [c] = await h.admin.db.execute(sql`select count(*)::int as n from conversations`);
    expect(Number(c?.n)).toBe(0);
    expect(await h.auditActions()).toContain('inbound.unknown_sender');
  });

  it('is told only once per day', async () => {
    await h.text(STRANGER, 'hello?');
    const second = await h.text(STRANGER, 'hello??');
    expect(second.outcomes).toEqual(['unknown_sender_rate_limited']);
    expect(h.inbox(STRANGER)).toHaveLength(1);
    h.clock.advance(25 * 3600_000);
    await h.text(STRANGER, 'hello???');
    expect(h.inbox(STRANGER)).toHaveLength(2);
  });

  it("is matched only against the line's tenant", async () => {
    // Maria's phone texting a different tenant's line is a stranger there.
    const { seedTenant } = await import('@along/db');
    const other = await seedTenant(
      h.admin.db,
      {
        name: 'Other Bakery',
        timezone: 'America/New_York',
        lineAddress: '+12125550100',
        people: [{ key: 'olga', name: 'Olga', phone: '+12125550101', role: 'owner' }],
      },
      h.clock.now(),
    );
    const res = await h.deliver(
      h.adapter.webhook({ from: h.phone('maria'), to: other.lineAddress, text: 'yes' }),
    );
    expect(res.outcomes).toEqual(['unknown_sender']);
    expect(h.inbox('maria')).toEqual([copy.unknownSender('Other Bakery')]);
  });
});
