import { loadConfig } from '@along/config';
import { createAdminDb, truncateAll } from '../admin';
import { seedDemo } from '../seed';

const config = loadConfig();
const { db, close } = createAdminDb(config.DATABASE_ADMIN_URL);
try {
  await truncateAll(db);
  const seeded = await seedDemo(db, new Date());
  console.log(`Seeded ${Object.keys(seeded.people).length} people for tenant ${seeded.tenantId}.`);
  for (const p of Object.values(seeded.people))
    console.log(`  ${p.name.padEnd(8)} ${p.role.padEnd(9)} ${p.phone}`);
  console.log(`  Business line: ${seeded.lineAddress}`);
  console.log(`Also seeded ${seeded.neighbor.lineAddress} (second tenant, for isolation checks).`);
} finally {
  await close();
}
