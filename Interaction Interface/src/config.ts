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

  // MODE=manager is the documented name for the one-manager Agent Harness connection.
  // MODE=agenttest1 is its original name and keeps working (same receipts folder).
  const requested = env.MODE?.trim() || "echo";
  const mode = requested === "manager" ? "agenttest1" : requested;
  if (mode !== "echo" && mode !== "ai" && mode !== "harness" && mode !== "agenttest1") {
    throw new ConfigError("Set MODE to echo, ai, harness or manager.");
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

  const common = {
    projectId,
    projectSecret,
    allowedPhoneNumbers: new Set(phoneNumbers),
    ollamaModel,
    harnessUrl,
    harnessApiKey: env.HARNESS_API_KEY?.trim() || undefined,
    // When the harness runs with business tools enabled, its /api is gated by a playground token the
    // channel presents as x-along-business-token. Unset otherwise, and unused in manager mode.
    businessToken: env.BUSINESS_API_TOKEN?.trim() || undefined,
  };

  if (mode === "agenttest1") {
    if (phoneNumbers.length !== 1) {
      throw new ConfigError("MODE=manager needs one manager phone number in ALLOWED_PHONE_NUMBERS.");
    }
    const photonAgentApiKey = env.PHOTON_AGENT_API_KEY?.trim();
    if (!photonAgentApiKey) throw new ConfigError("Set PHOTON_AGENT_API_KEY for MODE=manager.");
    const url = URL.parse(harnessUrl);
    if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || /[?#]/.test(harnessUrl)) {
      throw new ConfigError("Set HARNESS_URL to the Agent Harness base URL, such as http://127.0.0.1:3001.");
    }
    return {
      ...common,
      mode,
      harnessUrl: url.href.replace(/\/+$/, ""),
      photonAgentApiKey,
      allowGroups: false,
      databasePath: join(".data", "agenttest1", `${projectId}.sqlite`),
    } as const;
  }

  return {
    ...common,
    mode,
    /** Group chats only reach the harness, which stays silent unless the assistant is addressed. */
    allowGroups: mode === "harness",
    databasePath: join(".data", `${projectId}.sqlite`),
  } as const;
}
