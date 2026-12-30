/** Launch preflight. Use the exact staff configuration, with no persistent writes, jobs or network calls. */
import { createRuntime, StaffContactError } from "../server/src/bootstrap";
import { config } from "../server/src/config";

try {
  const demo = config.staffChannel === "telegram" && process.env.TELEGRAM_OPEN_DEMO === "true";
  if (!config.staffChannel || !config.imessage.contactsOnly || (!demo && !config.imessage.contacts.trim())) {
    throw new StaffContactError("Map staff contacts for this channel before launching.");
  }
  if (config.business.enabled && !config.business.apiToken?.trim()) {
    throw new StaffContactError("Set BUSINESS_API_TOKEN or disable BUSINESS_ENABLED on the staff server.");
  }
  if (config.llm.provider === "anthropic" && !config.llm.anthropic.apiKey?.trim()) {
    throw new StaffContactError("Set ANTHROPIC_API_KEY or select the local model.");
  }
  const runtime = createRuntime({ ...config, traceLog: false, dbPath: ":memory:" }, { memoryAutoConsolidate: false });
  runtime.db.close();
} catch (error) {
  console.error(error instanceof StaffContactError ? error.message : "Check the company roster, access levels, model and tool configuration.");
  process.exitCode = 1;
}
