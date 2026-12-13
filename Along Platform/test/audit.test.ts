import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createHarness } from './harness';
import { secondCoverageOfferToMaria } from './helpers';

const h = createHarness();
beforeEach(() => h.reset());
afterAll(() => h.close());

const auditRowSchema = z.object({
  action: z.string(),
  entity_type: z.string(),
  entity_id: z.string(),
  actor_type: z.string(),
  after: z
    .object({ state: z.string(), status: z.string(), consentStatus: z.string() })
    .partial()
    .nullable(),
});
type AuditRow = z.infer<typeof auditRowSchema>;

const audit = async (): Promise<AuditRow[]> =>
  z.array(auditRowSchema).parse(await h.admin.db.execute(sql`select * from audit_log order by id`));

describe('audit log', () => {
  it('records every state change in a full coverage flow', async () => {
    const start = (await audit()).length;
    await h.text('maria', 'yes');
    await h.text('dana', 'yes');
    const rows = (await audit()).slice(start).map((r) => `${r.action}:${r.actor_type}`);
    expect(rows).toEqual([
      'prompt.resolved:user', // Maria answers the offer
      'request.transition:system', // pending_peer -> pending_manager
      'prompt.created:system', // approval prompt to Dana
      'prompt.resolved:user', // Dana answers
      'request.transition:user', // pending_manager -> approved
      'approval.created:user',
    ]);
  });

  it('the latest audit row for every entity matches its current state', async () => {
    // Exercise a broad mix of state changes.
    await secondCoverageOfferToMaria(h);
    await h.text('maria', 'yes');
    await h.text('maria', '1');
    await h.text('sam', 'Can I take Friday off?');
    await h.text('jordan', 'running 15 late');
    await h.text('jordan', 'we are almost out of markers');
    await h.text('dana', 'yes'); // 2 approval prompts open -> disambiguation
    await h.text('dana', '2');
    await h.text('alex', 'yes');
    await h.text('sam', 'STOP');
    h.clock.advance(3 * 24 * 3600_000);
    await h.text('dana', 'yes'); // expires the remaining prompt(s)

    const rows = await audit();
    const latest = new Map<string, AuditRow>();
    for (const r of rows) latest.set(`${r.entity_type}:${r.entity_id}`, r);

    const reqs = await h.admin.db.execute(sql`select id, state from requests`);
    for (const r of reqs) {
      expect(latest.get(`request:${String(r.id)}`)?.after?.state, `request ${String(r.id)}`).toBe(
        r.state,
      );
    }
    const prompts = await h.admin.db.execute(sql`select id, status from pending_prompts`);
    for (const p of prompts) {
      const a = latest.get(`pending_prompt:${String(p.id)}`);
      expect(a, `prompt ${String(p.id)}`).toBeDefined();
      if (p.status !== 'open') expect(a?.after?.status).toBe(p.status);
    }
    const users = await h.admin.db.execute(sql`select id, consent_status from users`);
    const changed = users.filter((u) => latest.has(`user:${String(u.id)}`));
    expect(changed).toHaveLength(2); // Alex opted in, Sam opted out
    for (const u of changed) {
      expect(latest.get(`user:${String(u.id)}`)?.after?.consentStatus).toBe(u.consent_status);
    }
    const approvals = await h.admin.db.execute(sql`select id from approvals`);
    expect(approvals.length).toBeGreaterThan(0);
    for (const a of approvals) expect(latest.has(`approval:${String(a.id)}`)).toBe(true);
  });
});
