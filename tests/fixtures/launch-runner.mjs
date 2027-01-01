#!/usr/bin/env node
import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const env = process.env;
const [command, ...args] = process.argv.slice(1);
const state = (...parts) => join(env.TEST_STATE, ...parts);
const record = (event, service, values = {}) => {
  appendFileSync(state("events.jsonl"), JSON.stringify({ event, service, ...values }) + "\n");
};
const flag = name => existsSync(state(name));
const socket = port => state("socket-" + port);

function serve(service, { port, connections = [], marker, values } = {}) {
  if (flag("fail-start-" + service)) {
    console.error("Simulated startup failure. Token to keep in the private log: " + env.TELEGRAM_BOT_TOKEN);
    process.exit(1);
  }
  const active = state("active-" + service);
  assert(!existsSync(active), "another " + service + " is already running");
  const stop = () => {
    record("stop", service, { connectionsUp: connections.every(value => existsSync(socket(value))) });
    if (port) rmSync(socket(port));
    rmSync(active);
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  if (port) {
    assert(!existsSync(socket(port)), "port already bound");
    writeFileSync(socket(port), String(process.pid));
  }
  writeFileSync(active, String(process.pid));
  record("start", service, values);
  if (marker) console.log(marker);
  setInterval(() => {}, 1000);
}

function staffSettings() {
  process.loadEnvFile(".env");
  return {
    channel: env.STAFF_CHANNEL,
    port: env.PORT,
    host: env.HARNESS_HOST,
    contacts: env.IMESSAGE_CONTACTS,
    contactsOnly: env.IMESSAGE_CONTACTS_ONLY,
    relay: env.IMESSAGE_RELAY,
    database: env.DB_PATH,
    roster: env.COMPANIES_DIR,
    demo: env.TELEGRAM_OPEN_DEMO,
    business: env.BUSINESS_ENABLED,
    channelToken: env.CHANNEL_API_KEY === "fake-channel-token",
    businessToken: env.BUSINESS_API_TOKEN === "fake-business-token",
  };
}

async function listenerSettings() {
  const { readConfig, readTelegramConfig, readWhatsAppConfig } = await import(
    pathToFileURL(join(process.cwd(), "src", "config.ts")).href
  );
  const provider = env.MESSAGING_PROVIDER;
  const read = provider === "telegram" ? readTelegramConfig : provider === "whatsapp" ? readWhatsAppConfig : readConfig;
  const config = read(env);
  return {
    provider,
    url: config.harnessUrl,
    mode: env.MODE,
    phones: config.allowedPhoneNumbers && [...config.allowedPhoneNumbers],
    contacts: config.contacts && [...config.contacts],
    groups: config.groupIds && [...config.groupIds],
    roster: env.TELEGRAM_ROSTER,
    demo: config.openDemo,
    database: config.databasePath,
    relay: env.IMESSAGE_RELAY,
    channelToken: config.harnessApiKey === "fake-channel-token",
    businessToken: config.businessToken === "fake-business-token",
  };
}

switch (basename(command)) {
  case "git":
    if (args.includes("rev-parse")) console.log(join(env.TEST_REPO, ".git"));
    else if (args.includes("list")) console.log("worktree " + env.TEST_TREE + "\nbranch refs/heads/pilot");
    else assert(args.includes("show-ref"), "unexpected git command: " + args.join(" "));
    break;
  case "curl": {
    const url = new URL(args.at(-1));
    assert.equal(url.hostname, "127.0.0.1");
    process.exit(url.port === "11434" || existsSync(socket(url.port)) ? 0 : 7);
    break;
  }
  case "lsof": {
    const port = args.find(arg => arg.startsWith("-iTCP:")).split(":")[1];
    if (!existsSync(socket(port))) process.exit(1);
    console.log(readFileSync(socket(port), "utf8"));
    break;
  }
  case "sleep":
    await delay(Number(args[0]) === 1 ? 45 : Math.max(20, Number(args[0]) * 1000));
    break;
  case "npm": {
    assert.equal(args[0], "run");
    const values = staffSettings();
    serve(values.channel === "telegram" ? "telegram-agent" : "agent", { port: values.port, values });
    break;
  }
  case "tsx": {
    assert.deepEqual(args, ["scripts/check-staff.ts"]);
    const values = staffSettings();
    record("check-staff", values.channel, values);
    assert.equal(values.contactsOnly, "true");
    assert.equal(values.host, "127.0.0.1");
    assert(values.contacts);
    assert(values.channelToken);
    if (flag("fail-check-staff-" + values.channel)) process.exit(1);
    break;
  }
  case "python":
    if (args[0] === "-c") record("check", "solver");
    else {
      assert.equal(args[args.indexOf("--host") + 1], "127.0.0.1");
      serve("solver", { port: args[args.indexOf("--port") + 1] });
    }
    break;
  case "telegram-roster.ts": {
    assert.equal(args.length, 1);
    const { readTelegramConfig } = await import(pathToFileURL(join(process.cwd(), "src", "config.ts")).href);
    const { contacts, openDemo } = readTelegramConfig({ ...env, HARNESS_API_KEY: "check" });
    record("refresh", "telegram-roster", { path: args[0], contacts: [...contacts], demo: openDemo });
    break;
  }
  case "check-listener.ts": {
    const values = await listenerSettings();
    record("check-listener", values.provider, values);
    for (let i = 0; flag("hold-preflight"); i++) {
      if (i === 150) throw new Error("preflight remained on hold");
      await delay(20);
    }
    if (flag("fail-check-listener-" + values.provider)) process.exit(1);
    break;
  }
  case "main.ts": {
    const values = await listenerSettings();
    const port = new URL(values.url).port;
    assert(existsSync(socket(port)), "listener started before its harness");
    const telegram = values.provider === "telegram";
    const marker = telegram ? "Telegram connected" : values.provider === "whatsapp" ? "WhatsApp connected" : "Spectrum project authenticated";
    serve(values.provider + "-listener", { marker, connections: [port, "8001"], values });
    break;
  }
  case "telegram-ids.ts":
    record("lookup", "telegram-ids");
    break;
  default:
    throw new Error("unexpected command: " + command);
}
