import { ConfigError, readConfig, readWhatsAppConfig } from "./config.ts";
import { InteractionEngine } from "./engine.ts";
import { GreenApiClient } from "./greenApi.ts";
import { HttpHarnessRelay } from "./harness.ts";
import type { Log, MessagingProvider } from "./messaging.ts";
import { OllamaProvider } from "./ollama.ts";
import { PhotonConnectionError, PhotonMessagingProvider } from "./photon.ts";
import { ConversationStore } from "./store.ts";
import { WhatsAppConnectionError, WhatsAppMessagingProvider } from "./whatsapp.ts";
import { WhatsAppStore } from "./whatsappStore.ts";

const SHUTDOWN_GRACE_MS = 15_000;

type ReplyMode = ConstructorParameters<typeof InteractionEngine>[1];
interface Setup { provider: MessagingProvider; mode: ReplyMode; databasePath: string; close?(): void }

function whatsappSetup(log: Log): Setup {
  const config = readWhatsAppConfig(process.env);
  const harness = new HttpHarnessRelay(config.harnessUrl, config.harnessApiKey, undefined, undefined, "harness", config.businessToken);
  const store = new WhatsAppStore(config.databasePath);
  const provider = new WhatsAppMessagingProvider(new GreenApiClient(config.credentials), store, {
    allowedPhoneNumbers: config.allowedPhoneNumbers, lids: config.lids, wakeWord: config.wakeWord, outbox: harness,
  }, log);
  return { provider, mode: { mode: "harness", harness }, databasePath: config.databasePath, close: () => store.close() };
}

function photonSetup(log: Log): Setup {
  const config = readConfig(process.env);
  const photon = new PhotonMessagingProvider(config, config.allowedPhoneNumbers, log, undefined, {
    allowGroups: config.allowGroups,
  });
  const mode = config.mode === "echo" ? { mode: "echo" as const }
    : config.mode === "harness" ? {
      mode: "harness" as const,
      harness: new HttpHarnessRelay(config.harnessUrl, config.harnessApiKey, undefined, undefined, "harness", config.businessToken),
    } : config.mode === "agenttest1" ? {
      mode: "agenttest1" as const,
      harness: new HttpHarnessRelay(config.harnessUrl, config.photonAgentApiKey, undefined, undefined, "agenttest1"),
    } : {
      mode: "ai" as const,
      ai: new OllamaProvider(config.ollamaModel),
    };
  return { provider: photon, mode, databasePath: config.databasePath };
}

async function main(): Promise<void> {
  const log = (event: string) => console.log(event);
  const { provider, mode, databasePath, close } = process.env.MESSAGING_PROVIDER?.trim() === "whatsapp" ? whatsappSetup(log) : photonSetup(log);
  const store = new ConversationStore(databasePath);
  const engine = new InteractionEngine(store, mode, log);
  provider.onMessage((incoming) => engine.receive(incoming));

  const listener = new AbortController();
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    engine.stopAccepting();
    log("Stopping the listener and draining conversation replies.");

    const deadline = setTimeout(() => {
      engine.abortPending();
      listener.abort();
    }, SHUTDOWN_GRACE_MS);
    deadline.unref();
    const finish = () => {
      clearTimeout(deadline);
      listener.abort();
    };
    void engine.drain().then(finish, finish);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  try {
    log(`Starting Interaction Engine in ${mode.mode} mode.`);
    await provider.start(listener.signal);
  } finally {
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
    engine.stopAccepting();
    engine.abortPending();
    listener.abort();
    await engine.drain();
    store.close();
    close?.();
  }
}

try {
  await main();
} catch (error) {
  if (error instanceof ConfigError || error instanceof PhotonConnectionError || error instanceof WhatsAppConnectionError) {
    console.error(error.message);
  } else {
    console.error("Interaction Engine stopped. Check the local setup and SQLite permissions in the README.");
  }
  process.exitCode = 1;
}
