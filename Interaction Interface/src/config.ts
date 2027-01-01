import { join } from "node:path";

const E164 = /^\+[1-9]\d{1,14}$/;

export class ConfigError extends Error {}

export function telegramToken(env: NodeJS.ProcessEnv) {
  const token = env.TELEGRAM_BOT_TOKEN?.trim() ?? "";
  if (!/^[1-9]\d{0,15}:[0-9A-Za-z_-]{20,100}$/.test(token)) throw new ConfigError("Set TELEGRAM_BOT_TOKEN from BotFather.");
  return token;
}

/** Numeric account IDs are operator-provisioned. No usernames, phone sharing or self-enrolment. */
export function readTelegramConfig(env: NodeJS.ProcessEnv) {
  const token = telegramToken(env);
  const botId = token.split(":")[0];
  const contacts = new Map<string, string>();
  const targets = new Set<string>();
  for (const pair of (env.TELEGRAM_CONTACTS ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const match = /^([1-9]\d{0,15})\s*=\s*([\w.-]+(?:\/[\w.-]+)?)$/.exec(pair);
    if (!match || !Number.isSafeInteger(Number(match[1])) || match[1] === botId) {
      throw new ConfigError("TELEGRAM_CONTACTS needs numeric user IDs mapped to roster accounts, such as 123456789=crunch-manager.");
    }
    if (contacts.has(match[1]) || targets.has(match[2])) throw new ConfigError("Each Telegram user and roster account must appear only once.");
    contacts.set(match[1], match[2]);
    targets.add(match[2]);
  }
  const openDemo = env.TELEGRAM_OPEN_DEMO === "true";
  if (!contacts.size && !openDemo) throw new ConfigError("Map at least one staff user in TELEGRAM_CONTACTS.");
  const groupIds = new Set((env.TELEGRAM_GROUP_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean));
  if ([...groupIds].some((id) => !/^-[1-9]\d{0,15}$/.test(id) || !Number.isSafeInteger(Number(id)))) {
    throw new ConfigError("TELEGRAM_GROUP_IDS must be a comma-separated list of negative group chat IDs.");
  }
  const harnessApiKey = env.HARNESS_API_KEY?.trim();
  if (!harnessApiKey) throw new ConfigError("Telegram requires HARNESS_API_KEY for the staff server.");
  return {
    token, botId, contacts, groupIds, openDemo, wakeWord: env.IMESSAGE_WAKE_WORD?.trim() || "along",
    harnessUrl: harnessAddress(env), harnessApiKey, businessToken: env.BUSINESS_API_TOKEN?.trim() || undefined,
    databasePath: join(".data", `telegram-${botId}.sqlite`),
  };
}

function harnessAddress(env: NodeJS.ProcessEnv): string {
  const raw = env.HARNESS_URL?.trim() || "http://127.0.0.1:3001";
  const url = URL.parse(raw);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || /[?#]/.test(raw)) {
    throw new ConfigError("Set HARNESS_URL to the Agent Harness base URL, such as http://127.0.0.1:3001.");
  }
  return url.href.replace(/\/+$/, "");
}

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
  const lids = new Map<string, string>();
  for (const pair of (env.WHATSAPP_LIDS ?? "").split(",").map((pair) => pair.trim()).filter(Boolean)) {
    const match = /^(\d+@lid)\s*=\s*(\+[1-9]\d{6,14})$/.exec(pair);
    if (!match) throw new ConfigError("WHATSAPP_LIDS must look like 120650379300963@lid=+13105550101.");
    if (lids.has(match[1]) || !phones.includes(match[2])) throw new ConfigError("Each WHATSAPP_LIDS id must map to one allowed phone.");
    lids.set(match[1], match[2]);
  }
  return {
    credentials: { apiUrl, mediaUrl, instanceId, token },
    allowedPhoneNumbers: new Set(phones),
    lids,
    wakeWord: env.IMESSAGE_WAKE_WORD?.trim() || "along",
    harnessUrl: harnessAddress(env),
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
  const harnessUrl = mode === "harness" || mode === "agenttest1" ? harnessAddress(env) : "";
  const instantRelay = mode === "harness" && env.IMESSAGE_RELAY?.trim() === "instant";
  if (instantRelay && !env.HARNESS_API_KEY?.trim()) throw new ConfigError("IMESSAGE_RELAY=instant requires HARNESS_API_KEY.");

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
    instantRelay,
    wakeWord: env.IMESSAGE_WAKE_WORD?.trim() || "along",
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
    return {
      ...common,
      mode,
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
