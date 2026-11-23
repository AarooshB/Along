import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createRuntime } from "../bootstrap";
import { config } from "../config";
import { loadCompanySeed } from "../local/seeds";
import { createManagerApp, type ManagerConnection } from "./app";

async function main() {
  const companyId = required("PHOTON_COMPANY_ID");
  const userId = required("PHOTON_MANAGER_USER_ID");
  const phone = required("PHOTON_MANAGER_PHONE");
  const apiKey = required("PHOTON_AGENT_API_KEY");
  const dataMode = process.env.PHOTON_DATA_MODE?.trim() || "customer";
  if (dataMode !== "fixture" && dataMode !== "customer") throw new Error("PHOTON_DATA_MODE must be customer or fixture.");
  if (/\s/.test(apiKey)) throw new Error("PHOTON_AGENT_API_KEY cannot contain whitespace.");
  const connection: ManagerConnection = { companyId, userId, phone, apiKey, dataMode };

  const seedPath = process.env.PHOTON_COMPANY_SEED?.trim();
  const seed = seedPath ? loadCompanySeed(resolve(seedPath)) : undefined;
  if (seed && (seed.profile.companyId !== companyId ||
      seed.profile.dataClassification !== (dataMode === "fixture" ? "fictional_demo" : "customer_supplied") ||
      !seed.testUsers.some((user) => user.userId === userId && user.role === "manager"))) {
    throw new Error("PHOTON_COMPANY_SEED must match the configured company, manager and data mode.");
  }
  const dbPath = resolve(process.env.PHOTON_DB_PATH || ".data/agenttest1.db");
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  closeSync(openSync(dbPath, "a", 0o600));
  const runtime = createRuntime({
    ...config,
    dbPath,
    traceLog: /^(?:1|true|yes)$/i.test(process.env.PHOTON_TRACE_LOG ?? ""),
  }, { managerOnly: true, companySeeds: seed ? [seed] : [] });
  const app = await createManagerApp(runtime, connection);
  const server = app.listen(config.port, "127.0.0.1", () => {
    const address = server.address();
    if (address && typeof address === "object") {
      console.log(`Photon manager API listening on http://127.0.0.1:${address.port}`);
    }
  });
  const stopMemoryJobs = runtime.startMemoryJobs();
  const stop = () => {
    stopMemoryJobs();
    server.close(() => runtime.db.close());
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  server.on("error", (error) => {
    stopMemoryJobs();
    runtime.db.close();
    console.error(`Could not start the Photon manager API: ${(error as NodeJS.ErrnoException).code ?? "listen error"}`);
    process.exitCode = 1;
  });
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Set ${name} for the Photon manager API.`);
  return value;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Could not start the Photon manager API.");
  process.exitCode = 1;
});
