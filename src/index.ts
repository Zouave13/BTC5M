import { assertLiveConfig, loadConfig } from "./config.js";
import { TradingEngine } from "./engine.js";
import { Logger } from "./logger.js";
import { PolymarketTrader } from "./polymarket-client.js";
import { RtdsPriceStream } from "./rtds.js";
import { BotState } from "./state.js";
import { TelegramBot } from "./telegram.js";
import { installConsoleRedaction } from "./redact.js";

async function main(): Promise<void> {
  const config = loadConfig();
  installConsoleRedaction();
  assertLiveConfig(config);
  Logger.configureFile(config.logFile);
  const logger = new Logger(config.logLevel);
  const state = new BotState(config.stateDir);
  const telegram = new TelegramBot(config, state, logger.child({ component: "telegram" }));
  const rtds = new RtdsPriceStream(config, logger.child({ component: "rtds" }));
  const trader = new PolymarketTrader(config, logger.child({ component: "trader" }));
  const engine = new TradingEngine(config, state, logger.child({ component: "engine" }), telegram, rtds, trader);

  process.on("SIGINT", () => {
    void engine.stopTrading("SIGINT").finally(() => process.exit(0));
  });
  process.on("SIGTERM", () => {
    void engine.stopTrading("SIGTERM").finally(() => process.exit(0));
  });

  await engine.start();
}

main().catch((error) => {
  console.error(
    JSON.stringify({
      ts: new Date().toISOString(),
      level: "error",
      message: "Fatal boot error",
      error: error.message,
    }),
  );
  process.exit(1);
});
