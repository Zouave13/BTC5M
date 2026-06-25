import { assertLiveConfig, loadConfig } from "./config.js";
import { Logger } from "./logger.js";
import { discoverBtc5mMarket } from "./market.js";
import { PolymarketTrader } from "./polymarket-client.js";
import { BotState } from "./state.js";
import { TelegramBot } from "./telegram.js";
import { currentMarketStartMs } from "./time.js";
import { installConsoleRedaction } from "./redact.js";

async function main(): Promise<void> {
  const config = loadConfig();
  installConsoleRedaction();
  Logger.configureFile(config.logFile);
  const logger = new Logger(config.logLevel).child({ component: "verify" });
  const state = new BotState(config.stateDir);
  const telegram = new TelegramBot(config, state, logger.child({ component: "telegram" }));

  logger.info("Starting verification", {
    tradingMode: config.tradingMode,
    signatureType: config.polymarketSignatureType,
    hasPrivateKey: Boolean(config.privateKey),
    hasDepositWallet: Boolean(config.depositWalletAddress),
    hasApiCreds: Boolean(config.polymarketApiKey && config.polymarketApiSecret && config.polymarketApiPassphrase),
    telegramEnabled: telegram.enabled,
  });

  assertLiveConfig(config);

  const trader = new PolymarketTrader(config, logger.child({ component: "trader" }));
  await trader.init();
  const balance = await trader.refreshBalance();
  logger.info("Polymarket auth and pUSD balance OK", {
    onChainBalance: balance.balance,
    clobBalance: balance.clobBalance,
    allowance: balance.allowance,
    walletAddress: balance.onChain?.walletAddress,
    blockNumber: balance.onChain?.blockNumber,
  });

  const market = await discoverBtc5mMarket(currentMarketStartMs(), config);
  logger.info("BTC5M market discovery OK", {
    slug: market.slug,
    conditionId: market.conditionId,
    upToken: market.outcomes.Up.tokenId,
    downToken: market.outcomes.Down.tokenId,
    tickSize: market.tickSize,
    minOrderSize: market.minOrderSize,
  });
  const orderShape = await trader.diagnoseBuyOrderShape(market);
  if (orderShape) {
    logger.info("Signed order shape OK", {
      maker: orderShape.maker,
      signer: orderShape.signer,
      signatureType: orderShape.signatureType,
      tokenId: orderShape.tokenId,
    });
  }

  let dryRunOrderStatus: string | null = null;
  if (config.tradingMode === "dry_run") {
    const dryRunOrder = await trader.buy(
      {
        action: "BUY",
        outcome: "Up",
        tokenId: market.outcomes.Up.tokenId,
        reason: "verify_dry_run_not_posted",
        delta: 0,
        absDelta: 0,
        probability: 0,
        executablePrice: Number(market.tickSize),
        feePerShare: 0,
        breakeven: Number(market.tickSize),
        edge: 0,
        shares: Math.max(market.minOrderSize, 5),
        notional: Math.max(market.minOrderSize, 5),
        worstPrice: Number(market.tickSize),
      },
      market,
    );
    dryRunOrderStatus = dryRunOrder.status;
    if (dryRunOrder.status !== "dry_run_not_posted") throw new Error(`Dry-run order safety failed: ${dryRunOrder.status || "unknown"}`);
    logger.info("Dry-run order safety OK: signed locally and not posted", {
      status: dryRunOrder.status,
      orderId: dryRunOrder.orderId,
    });
  }

  if (telegram.enabled) {
    await telegram.send(`BTC5M verify OK. pUSD=${balance.balance.toFixed(2)}. Market=${market.slug}`);
    logger.info("Telegram test message sent");
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        balancePusd: balance.balance,
        allowancePusd: balance.allowance,
        market: market.slug,
        conditionId: market.conditionId,
        orderShape,
        dryRunOrderStatus,
      },
      null,
      2,
    ),
  );
}

main().catch((error) => {
  console.error(
    JSON.stringify({
      ok: false,
      ts: new Date().toISOString(),
      error: error.message,
    }),
  );
  process.exit(1);
});
