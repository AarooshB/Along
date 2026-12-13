import { loadConfig } from '@along/config';
import { runMigrations } from '@along/db';

/** Migrates the dedicated test database once before any test file runs. */
export default async function setup(): Promise<void> {
  const config = loadConfig();
  if (!config.TEST_DATABASE_ADMIN_URL) throw new Error('TEST_DATABASE_ADMIN_URL is not set');
  await runMigrations(config.TEST_DATABASE_ADMIN_URL);
}
