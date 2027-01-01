/**
 * Operator-only setup. Read pending /id commands without sending messages, logging content,
 * acknowledging other updates, adding staff or changing an existing webhook.
 */
import { ConfigError, telegramToken } from "../src/config.ts";
import { readTelegramSetupId } from "../src/telegram.ts";
import { TelegramApi, TelegramError } from "../src/telegramApi.ts";

async function main() {
  const api = new TelegramApi(telegramToken(process.env));
  const signal = AbortSignal.timeout(70_000);
  const bot = await api.connect(signal);
  console.log("Reading pending /id commands for @" + bot.username + ". Verify each numeric ID with the teammate who sent it.");
  const found = new Set<string>();
  for (const update of await api.updates(undefined, signal)) {
    const id = readTelegramSetupId(update.message, bot);
    if (id) found.add("User ID  " + id.userId + (id.groupId ? "    Group ID  " + id.groupId : ""));
  }
  if (found.size) for (const id of found) console.log(id);
  else console.log("No /id commands found. DM /id or post /id@" + bot.username + " in a staff group, then run again.");
}

main().catch((error: unknown) => {
  console.error(error instanceof ConfigError || error instanceof TelegramError ? error.message : "Unable to read Telegram IDs.");
  process.exitCode = 1;
});
