import { join } from "node:path";

const E164 = /^\+[1-9]\d{1,14}$/;

export class ConfigError extends Error {}

/** MESSAGING_PROVIDER=whatsapp: GREEN-API instead of Photon, always relaying to the Agent Harness. */
export function readWhatsAppConfig(env: NodeJS.ProcessEnv) {
  const apiUrl = env.GREEN_API_URL?.trim().replace(/\/+$/, "") ?? "";
  const instanceId = env.GREEN_API_INSTANCE_ID?.trim() ?? "";
  const token = env.GREEN_API_TOKEN?.trim() ?? "";
  if (!apiUrl || !instanceId || !token) throw new ConfigError("Set GREEN_API_URL, GREEN_API_INSTANCE_ID and GREEN_API_TOKEN.");
  const mediaUrl = env.GREEN_API_MEDIA_URL?.trim().replace(/\/+$/, "") ||
    // https://7103.api.greenapi.com → https://7103.media.greenapi.com; otherwise the shared upload host.
    (/^https:\/\/(?:\d+\.)?api\./.test(apiUrl) ? apiUrl.replace(/(^https:\/\/(?:\d+\.)?)api\./, "$1media.") : "https://media.green-api.com");
  for (const [name, value] of [["GREEN_API_URL", apiUrl], ["GREEN_API_MEDIA_URL", mediaUrl]]) {
    if (!/^https:\/\/[\w.-]+$/.test(value)) throw new ConfigError(`${name} must be just the address, such as https://api.green-api.com.`);
  }
  if (!/^\d+$/.test(instanceId)) throw new ConfigError("GREEN_API_INSTANCE_ID is the number called idInstance in the console.");
  if (!/^\w+$/.test(token)) throw new ConfigError("Check GREEN_API_TOKEN: it should be only letters and numbers.");
  const phones = (env.ALLOWED_PHONE_NUMBERS ?? "").split(",").map((number) => number.trim()).filter(Boolean);
  if (!phones.length || phones.some((number) => !E164.test(number))) {
    throw new ConfigError("Set the testers' phone numbers with the country code, such as +13105550101.");
  }
  const lids = new Map((env.WHATSAPP_LIDS ?? "").split(",").map((pair) => pair.trim()).filter(Boolean).map((pair) => {
    const match = /^(\d+@lid)\s*=\s*(\+[1-9]\d{6,14})$/.exec(pair);
    if (!match) throw new ConfigError("WHATSAPP_LIDS must look like 120650379300963@lid=+13105550101.");
    return [match[1], match[2]] as const;
  }));
  return {
    credentials: { apiUrl, mediaUrl, instanceId, token },
    allowedPhoneNumbers: new Set(phones),
    lids,
    wakeWord: env.IMESSAGE_WAKE_WORD?.trim() || "along",
    harnessUrl: (env.HARNESS_URL?.trim() || "http://127.0.0.1:3001").replace(/\/$/, ""),
    harnessApiKey: env.HARNESS_API_KEY?.trim() || undefined,
    businessToken: env.BUSINESS_API_TOKEN?.trim() || undefined,
    databasePath: join(".data", `whatsapp-${instanceId}.sqlite`),
  };
}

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
