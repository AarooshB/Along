/** Check settings before switching services. No message polling, sends or webhook changes here. */
import { ConfigError, readConfig, readTelegramConfig, readWhatsAppConfig } from "../src/config.ts";
import { TelegramApi, TelegramError } from "../src/telegramApi.ts";

try {
  if (process.env.MESSAGING_PROVIDER === "telegram") {
    const config = readTelegramConfig(process.env);
    const bot = await new TelegramApi(config.token).connect(AbortSignal.timeout(15_000));
    if (config.groupIds.size && !bot.seesGroups) {
      console.log("Telegram privacy mode is on. Use /along@" + bot.username + " in groups. Ambient questions may be hidden.");
    }
  } else if (process.env.MESSAGING_PROVIDER === "whatsapp") {
    readWhatsAppConfig(process.env);
  } else {
    readConfig(process.env);
  }
} catch (error) {
  console.error(error instanceof ConfigError || error instanceof TelegramError ? error.message : "Check the messaging provider settings.");
  process.exitCode = 1;
}
