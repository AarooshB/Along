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
  if (mode !== "echo" && mode !== "ai" && mode !== "harness") {
    throw new ConfigError("Set MODE to echo, ai or harness.");
  }

  // MODE=harness relays every text to the Agent Harness, which resolves the sender's phone to a
  // team member, files tickets, collects availability and builds schedules.
  const harnessUrl = (env.HARNESS_URL?.trim() || "http://127.0.0.1:3001").replace(/\/$/, "");
  if (mode === "harness" && !/^https?:\/\/[^\s/]+/.test(harnessUrl)) {
    throw new ConfigError("Set HARNESS_URL to the Agent Harness base URL, such as http://127.0.0.1:3001.");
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
    harnessUrl,
    harnessApiKey: env.HARNESS_API_KEY?.trim() || undefined,
    /** Group chats only reach the harness, which stays silent unless the assistant is addressed. */
    allowGroups: mode === "harness",
    databasePath: join(".data", `${projectId}.sqlite`),
  };
}
