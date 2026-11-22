/**
 * Runs the reference Action + Memory Engine HTTP API (backed by the local mocks)
 * so the harness's HTTP adapters can be exercised without the real engines.
 *   npm run engines:mock            # port 4001, DB server/data/engines.db
 */
import { createLocalServices } from "../server/src/bootstrap";
import { config } from "../server/src/config";
import { createReferenceEngineApp } from "../server/src/adapters/http/referenceServer";
import { openDatabase } from "../server/src/local/db";

const port = Number(process.env.ENGINES_PORT ?? 4001);
const db = openDatabase(process.env.ENGINES_DB_PATH ?? "server/data/engines.db");
const { services } = createLocalServices(config, db, () => new Date());
createReferenceEngineApp(services, { apiKey: config.adapters.apiKey || undefined }).listen(port, () => {
  console.log(`Reference engines listening on http://localhost:${port}/v1/companies/{companyId}/...`);
});
