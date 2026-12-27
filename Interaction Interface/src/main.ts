import { ConfigError, readConfig } from "./config.ts";
import { InteractionEngine } from "./engine.ts";
import { HttpHarnessRelay } from "./harness.ts";
import { OllamaProvider } from "./ollama.ts";
import { PhotonConnectionError, PhotonMessagingProvider } from "./photon.ts";
import { ConversationStore } from "./store.ts";

const SHUTDOWN_GRACE_MS = 15_000;

async function main(): Promise<void> {
  const config = readConfig(process.env);
  const store = new ConversationStore(config.databasePath);
  const log = (event: string) => console.log(event);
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
  const engine = new InteractionEngine(store, mode, log);
  photon.onMessage((incoming) => engine.receive(incoming));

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
    log(`Starting Interaction Engine in ${config.mode} mode.`);
    await photon.start(listener.signal);
  } finally {
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
    engine.stopAccepting();
    engine.abortPending();
    listener.abort();
    await engine.drain();
    store.close();
  }
}

try {
  await main();
} catch (error) {
  if (error instanceof ConfigError || error instanceof PhotonConnectionError) {
    console.error(error.message);
  } else {
    console.error("Interaction Engine stopped. Check the local setup and SQLite permissions in the README.");
  }
  process.exitCode = 1;
}
