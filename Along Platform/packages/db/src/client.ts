import type { Database, TenantStore } from '@along/core';
import { sql } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { z } from 'zod';
import * as schema from './schema';
import { DrizzleTenantStore } from './store';

export type AppDb = PostgresJsDatabase<typeof schema>;
export type Tx = Parameters<Parameters<AppDb['transaction']>[0]>[0];

const tenantIdSchema = z.uuid();

const lineRowSchema = z.object({ tenant_id: z.uuid(), channel_line_id: z.uuid() });
const tenantRowSchema = z.object({ tenant_id: z.uuid() });

export interface DbHandle {
  db: Database;
  /** Closes the connection pool. */
  close: () => Promise<void>;
}

/**
 * Connects as the runtime role. The returned Database exposes tenant data only through
 * withTenant(); the raw drizzle client is deliberately not exported.
 */
export function createDatabase(url: string, opts: { max?: number } = {}): DbHandle {
  const client = postgres(url, { max: opts.max ?? 10, onnotice: () => {} });
  const drz = drizzle(client, { schema });

  const db: Database = {
    async withTenant<T>(tenantId: string, fn: (store: TenantStore) => Promise<T>): Promise<T> {
      const id = tenantIdSchema.parse(tenantId);
      return drz.transaction(async (tx) => {
        // `true` = transaction-local, so the setting can never leak to another
        // request through a pooled connection.
        await tx.execute(sql`select set_config('app.tenant_id', ${id}, true)`);
        return fn(new DrizzleTenantStore(tx, id));
      });
    },

    async resolveChannelLine(provider, address) {
      const rows = await drz.execute(
        sql`select tenant_id, channel_line_id from resolve_channel_line(${provider}, ${address})`,
      );
      const row = rows[0];
      if (!row) return null;
      const parsed = lineRowSchema.parse(row);
      return { tenantId: parsed.tenant_id, channelLineId: parsed.channel_line_id };
    },

    async tenantsWithDueOutbound(now) {
      const rows = await drz.execute(
        sql`select t as tenant_id from tenants_with_due_outbound(${now.toISOString()}::timestamptz) t`,
      );
      return rows.map((r) => tenantRowSchema.parse(r).tenant_id);
    },

    async tenantsWithOpenTickets() {
      const rows = await drz.execute(sql`select t as tenant_id from tenants_with_open_tickets() t`);
      return rows.map((r) => tenantRowSchema.parse(r).tenant_id);
    },
  };

  return { db, close: () => client.end({ timeout: 5 }) };
}
