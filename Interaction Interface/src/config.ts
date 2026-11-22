import { join } from "node:path";

const E164 = /^\+[1-9]\d{1,14}$/;

export class ConfigError extends Error {}

export function readConfig(env: NodeJS.ProcessEnv) {
  const projectId = env.SPECTRUM_PROJECT_ID?.trim();
  const projectSecret = env.SPECTRUM_PROJECT_SECRET?.trim();
  if (!projectId || !projectSecret) {
    throw new ConfigError("Set SPECTRUM_PROJECT_ID and SPECTRUM_PROJECT_SECRET in .env.");
  }
  if (projectId.startsWith("pho_prj_") || projectSecret.startsWith("pho_sk_")) {
    throw new ConfigError("Use the project ID and secret from the Photon Stable dashboard at app.photon.codes.");
  }
  if (!/^[a-zA-Z0-9_-]+$/.test(projectId)) {
    throw new ConfigError("Check the Spectrum project ID in .env.");
  }

  const phoneNumbers = env.ALLOWED_PHONE_NUMBERS?.split(",").map((number) => number.trim());
  if (!phoneNumbers?.length || phoneNumbers.some((number) => !E164.test(number))) {
    throw new ConfigError("Set ALLOWED_PHONE_NUMBERS to a comma-separated list of E.164 phone numbers.");
  }

  const mode = env.MODE?.trim() || "echo";
  if (mode !== "echo" && mode !== "ai") {
    throw new ConfigError("Set MODE to echo or ai.");
  }

  const ollamaModel = env.OLLAMA_MODEL?.trim() || "qwen3.5:4b";
  if (mode === "ai" && /(?:[:-]cloud)(?:$|[-:])/i.test(ollamaModel)) {
    throw new ConfigError("Select a locally installed model in OLLAMA_MODEL.");
  }

  return {
    projectId,
    projectSecret,
    allowedPhoneNumbers: new Set(phoneNumbers),
    mode,
    ollamaModel,
    databasePath: join(".data", `${projectId}.sqlite`),
  };
}
