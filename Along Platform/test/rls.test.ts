import { loadConfig } from '@along/config';
import { createAdminDb, createDatabase, schema, truncateAll } from '@along/db';
import { TENANT_TABLES } from '@along/db/schema';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

const config = loadConfig();
const admin = createAdminDb(config.TEST_DATABASE_ADMIN_URL!);
const app = createDatabase(config.TEST_DATABASE_URL!);
const raw = postgres(config.TEST_DATABASE_URL!, { max: 1, onnotice: () => {} });

let tenantA: string;
let tenantB: string;

beforeEach(async () => {
  await truncateAll(admin.db);
  const [a, b] = await admin.db
    .insert(schema.tenants)
    .values([
      { name: 'Alpha Tutoring', timezone: 'America/Los_Angeles' },
      { name: 'Beta Bakery', timezone: 'America/New_York' },
    ])
    .returning();
  tenantA = a!.id;
  tenantB = b!.id;
  await admin.db.insert(schema.users).values([
    { tenantId: tenantA, name: 'Alice', phone: '+13105550001', role: 'owner' },
    { tenantId: tenantB, name: 'Bob', phone: '+12125550001', role: 'owner' },
  ]);
  await admin.db.insert(schema.channelLines).values([
    { tenantId: tenantA, provider: 'fake', address: '+13105550000' },
    { tenantId: tenantB, provider: 'fake', address: '+12125550000' },
  ]);
});

afterAll(async () => {
  await raw.end();
  await app.close();
  await admin.close();
});

describe('row-level security', () => {
  it("tenant A's context sees only tenant A's rows", async () => {
    const seen = await app.db.withTenant(tenantA, async (s) => ({
      users: await s.listUsers(),
      tenant: await s.getTenant(),
      // Looking up tenant B's user by its exact phone still finds nothing.
      bob: await s.findUserByPhone('+12125550001'),
    }));
    expect(seen.users.map((u) => u.name)).toEqual(['Alice']);
    expect(seen.tenant.name).toBe('Alpha Tutoring');
    expect(seen.bob).toBeNull();
  });

  it('RLS holds even for raw SQL without tenant filters', async () => {
    const rows = await raw.begin(async (tx) => {
      await tx`select set_config('app.tenant_id', ${tenantA}, true)`;
      return tx`select name from users`;
    });
    expect(rows.map((r) => r.name as string)).toEqual(['Alice']);

    const tenantsSeen = await raw.begin(async (tx) => {
      await tx`select set_config('app.tenant_id', ${tenantA}, true)`;
      return tx`select name from tenants`;
    });
    expect(tenantsSeen).toHaveLength(1);
  });

  it('no tenant context means no rows at all', async () => {
    const users = await raw`select * from users`;
    const tenants = await raw`select * from tenants`;
    expect(users).toHaveLength(0);
    expect(tenants).toHaveLength(0);
  });

  it("tenant A's context cannot write rows into tenant B", async () => {
    await expect(
      raw.begin(async (tx) => {
        await tx`select set_config('app.tenant_id', ${tenantA}, true)`;
        await tx`insert into users (tenant_id, name, phone, role) values (${tenantB}, 'Mallory', '+15555550000', 'employee')`;
      }),
    ).rejects.toThrow(/row-level security/);
  });

  it("tenant A's context cannot update or delete tenant B's rows", async () => {
    const result = await raw.begin(async (tx) => {
      await tx`select set_config('app.tenant_id', ${tenantA}, true)`;
      const upd = await tx`update users set name = 'pwned' where phone = '+12125550001'`;
      const del = await tx`delete from users where phone = '+12125550001'`;
      return { upd: upd.count, del: del.count };
    });
    expect(result).toEqual({ upd: 0, del: 0 });
    const [bob] = await admin.db.execute(sql`select name from users where phone = '+12125550001'`);
    expect(bob).toMatchObject({ name: 'Bob' });
  });

  it('the tenant setting does not leak to the next transaction on a pooled connection', async () => {
    await raw.begin(async (tx) => {
      await tx`select set_config('app.tenant_id', ${tenantA}, true)`;
    });
    const users = await raw`select * from users`;
    expect(users).toHaveLength(0);
  });

  it('the app role cannot modify the audit log or create tenants', async () => {
    await expect(
      raw.begin(async (tx) => {
        await tx`select set_config('app.tenant_id', ${tenantA}, true)`;
        await tx`delete from audit_log`;
      }),
    ).rejects.toThrow(/permission denied/);
    await expect(raw`insert into tenants (name, timezone) values ('x', 'UTC')`).rejects.toThrow(
      /permission denied/,
    );
  });

  it('resolveChannelLine finds the owning tenant without exposing its data', async () => {
    expect(await app.db.resolveChannelLine('fake', '+12125550000')).toEqual({
      tenantId: tenantB,
      channelLineId: expect.any(String) as string,
    });
    expect(await app.db.resolveChannelLine('fake', '+19999999999')).toBeNull();
  });

  it('every table with a tenant_id column has forced RLS and a policy', async () => {
    const rows = await admin.db.execute(sql`
      select c.relname as table, c.relrowsecurity as rls, c.relforcerowsecurity as forced,
             exists (select 1 from pg_policy p where p.polrelid = c.oid) as has_policy
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r'
        and (exists (select 1 from information_schema.columns col
                     where col.table_schema = 'public' and col.table_name = c.relname
                       and col.column_name = 'tenant_id')
             or c.relname = 'tenants')
    `);
    expect(rows.length).toBe(TENANT_TABLES.length + 1);
    for (const r of rows)
      expect(r, String(r.table)).toMatchObject({ rls: true, forced: true, has_policy: true });
  });

  it('withTenant rejects non-uuid tenant ids', async () => {
    await expect(app.db.withTenant("x' or 1=1 --", () => Promise.resolve(1))).rejects.toThrow();
  });
});
