import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import * as schema from './schema';

export const MIGRATIONS_FOLDER = join(import.meta.dirname, '..', 'migrations');

export type AdminDb = PostgresJsDatabase<typeof schema>;

/**
 * Owner-role connection. Bypasses RLS. Only for migrations, seeding and test setup;
 * application code must use createDatabase() instead.
 */
export function createAdminDb(url: string): { db: AdminDb; close: () => Promise<void> } {
  const client = postgres(url, { max: 2, onnotice: () => {} });
  return { db: drizzle(client, { schema }), close: () => client.end({ timeout: 5 }) };
}

export async function runMigrations(url: string): Promise<void> {
  const { db, close } = createAdminDb(url);
  try {
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  } finally {
    await close();
  }
}

/** Removes all rows from every application table (keeps schema and migrations). */
export async function truncateAll(db: AdminDb): Promise<void> {
  await db.execute(sql`
    TRUNCATE audit_log, ticket_events, ticket_routing_rules, ticket_reminder_policies,
      approvals, pending_prompts, tickets, outbound_messages, requests, shift_assignments,
      shifts, messages, conversations, autonomy_rules, users, channel_lines, tenants
      RESTART IDENTITY CASCADE
  `);
}
