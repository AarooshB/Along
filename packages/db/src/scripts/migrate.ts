import { loadConfig } from '@along/config';
import { runMigrations } from '../admin';

const config = loadConfig();
await runMigrations(config.DATABASE_ADMIN_URL);
console.log('Migrations applied.');
