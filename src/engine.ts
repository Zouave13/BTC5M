import type { Config } from "./config.js";
import { ClobMarketStream } from "./clob-stream.js";
import type { Logger } from "./logger.js";
import { discoverBtc5mMarket, type Btc5mMarket } from "./market.js";
import { PolymarketTrader } from "./polymarket-client.js";
import { RtdsPriceStream, type NormalizedPrice } from "./rtds.js";
import { BotState, type TradeRecord } from "./state.js";
import { TelegramBot } from "./telegram.js";
import { currentMarketStartMs, iso, MARKET_INTERVAL_MS, secondsFromStart, sleep } from "./time.js";
import { evaluateStrategy, type TradeSignal } from "./strategy.js";

interface PreparedMarket {
  market: Btc5mMarket;
  stream: ClobMarketStream | null;
}

export class TradingEngine {
  private abortController = new AbortController();
  private running = false;
  private marketsProcessed = 0;
  private activeMarket: Btc5mMarket | null = null;
  private lastDecision = "boot";
  private lastBalanceRefreshAt = 0;
  private balanceRefreshInFlight: Promise<void> | null = null;
  private prefetchedMarket: { startMs: number; promise: Promise<PreparedMarket> } | null = null;

  constructor(
    private readonly config: Config,
    private readonly state: BotState,
    private readonly logger: Logger,
    private readonly telegram: TelegramBot,
    private readonly rtds: RtdsPriceStream,
    private readonly trader: PolymarketTrader,
  ) {}

  async start(): Promise<void> {
    this.running = true;
    this.state.markStarted();

    this.telegram.start({
      stop: async () => {
        if (this.config.persistentStopLock) {
          this.state.setStopped("telegram /stop", true);
        } else {
          this.state.clearStopped();
        }
        await this.stopTrading("telegram /stop");
        return this.config.persistentStopLock
          ? "STOP persistant actif. Le moteur de trading est arrêté et ne repartira pas après redémarrage Docker tant que le lock state existe."
          : "STOP non persistant reçu. Le process courant est arrêté; aucun lock ne bloquera le prochain démarrage Docker.";
      },
      status: () => this.statusText(),
      report: () => this.reportText(),
      balance: () => this.balanceText(),
    });

    const startupState = this.state.snapshot();
    if (startupState.stopped && !this.config.persistentStopLock) {
      this.logger.info("Ignoring stale persistent stop lock because PERSISTENT_STOP_LOCK=false", { stopReason: startupState.stopReason });
      this.state.clearStopped();
    }

    if (this.config.persistentStopLock && this.state.snapshot().stopped && !this.state.isPersistentStopActive()) {
      this.logger.info("Ignoring legacy stop lock without current persistent marker", { stopReason: this.state.snapshot().stopReason });
      this.state.clearStopped();
    }

    if (this.config.persistentStopLock && this.state.isPersistentStopActive()) {
      this.lastDecision = "persistent_stop_lock";
      this.running = false;
      if (this.state.claimStopNotification()) {
        await this.telegram.send(`Trading désactivé par stop persistant: ${this.state.snapshot().stopReason || "unknown"}`);
      }
      await this.idleUntilStopped();
      return;
    }

    this.rtds.start();
    await this.trader.init();
    const initialBankroll = this.state.setInitialBankroll(this.trader.balance().balance);
    this.logger.info("Risk baseline initialized", {
      initialBankroll,
      maxDrawdownFromInitialFraction: this.config.maxDrawdownFromInitialFraction,
      stopLossPusd: initialBankroll * this.config.maxDrawdownFromInitialFraction,
    });
    await this.verifyExpectedBankroll();
    await this.telegram.send(
      [
        `BTC5M bot prêt. Mode=${this.config.tradingMode}. Profile=${this.config.strategyProfile}.`,
        ...(this.config.tradingMode === "dry_run" ? ["DRY-RUN actif: ordre signé mais jamais envoyé au CLOB."] : []),
        `pUSD on-chain: ${this.trader.balance().balance.toFixed(4)}`,
        `Risk stop: ${(this.config.maxDrawdownFromInitialFraction * 100).toFixed(1)}% sous bankroll initiale ${initialBankroll.toFixed(2)} pUSD`,
        "Commandes: /status /balance /report /stop",
      ].join("\n"),
    );

    try {
      while (!this.abortController.signal.aborted) {
        if (this.config.maxMarketsPerSession > 0 && this.marketsProcessed >= this.config.maxMarketsPerSession) {
          this.logger.info("Max markets reached", { maxMarkets: this.config.maxMarketsPerSession });
          break;
        }

        const startMs = selectStartMs();
        try {
          const prepared = await this.discoverMarket(startMs);
          this.activeMarket = prepared.market;
          await this.runMarket(prepared.market, prepared.stream);
          this.marketsProcessed += 1;
        } catch (error) {
          this.logger.warn("Market loop failed", { error: (error as Error).message, startTime: iso(startMs) });
          await sleep(1000, this.abortController.signal).catch(() => undefined);
        }
      }
    } finally {
      this.running = false;
      this.rtds.close();
      this.closePrefetchedStream();
    }
  }

  async stopTrading(reason: string): Promise<void> {
    this.lastDecision = `stopped: ${reason}`;
    this.abortController.abort();
    this.rtds.close();
    this.closePrefetchedStream();
    this.running = false;
  }

  private async idleUntilStopped(): Promise<void> {
    if (this.abortController.signal.aborted) return;
    await new Promise<void>((resolve) => {
      this.abortController.signal.addEventListener("abort", () => resolve(), { once: true });
    });
  }

  statusText(): string {
    const state = this.state.snapshot();
    const uptimeSec = state.startedAt ? Math.floor((Date.now() - state.startedAt) / 1000) : 0;
    const initialBankroll = this.state.initialBankroll();
    const realizedPnl = this.state.realizedPnlTotal();
    return [
      `Mode: ${this.config.tradingMode}`,
      `Running: ${this.running && !state.stopped}`,
      `Uptime: ${uptimeSec}s`,
      `Market: ${this.activeMarket?.slug || "none"}`,
      `Processed: ${this.marketsProcessed}`,
      `Last decision: ${this.lastDecision}`,
      `RTDS: ${this.rtds.status.connected ? "connected" : "down"} (${this.rtds.status.activeReplicas}/${this.rtds.status.targetReplicas})`,
      `pUSD on-chain: ${this.trader.balance().balance.toFixed(2)}`,
      `CLOB cache balance: ${formatNullable(this.trader.balance().clobBalance)}`,
      `CLOB allowance: ${this.trader.balance().allowance.toFixed(2)}`,
      `Initial bankroll: ${initialBankroll === null ? "unknown" : initialBankroll.toFixed(2)}`,
      `Realized PnL total: ${realizedPnl.toFixed(4)} pUSD`,
      `Dry-run equity: ${initialBankroll === null ? "unknown" : (initialBankroll + realizedPnl).toFixed(4)} pUSD`,
      `Persistent stop lock: ${this.config.persistentStopLock ? "enabled" : "disabled"}`,
      `Risk stop threshold: ${
        this.config.tradingMode === "dry_run"
          ? "disabled in dry_run"
          : initialBankroll === null
            ? "unknown"
            : (-initialBankroll * this.config.maxDrawdownFromInitialFraction).toFixed(4)
      }`,
      `Stopped lock: ${state.stopped ? "yes" : "no"}`,
    ].join("\n");
  }

  async balanceText(): Promise<string> {
    const balance = await this.trader.refreshBalance();
    return [
      "Balance",
      `Wallet: ${balance.onChain?.walletAddress || this.config.depositWalletAddress || "unknown"}`,
      `pUSD on-chain: ${balance.balance.toFixed(4)}`,
      `CLOB cache balance: ${formatNullable(balance.clobBalance)}`,
      `CLOB allowance max: ${balance.allowance.toFixed(4)}`,
      `Block: ${balance.onChain?.blockNumber || "unknown"}`,
      `Source: ${balance.onChain?.source || "paper"}`,
    ].join("\n");
  }

  reportText(): string {
    const pnl = this.state.pnlLast24h();
    const realizedPnl = this.state.realizedPnlTotal();
    const initialBankroll = this.state.initialBankroll();
    const state = this.state.snapshot();
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    const trades24 = state.trades.filter((trade) => trade.ts >= cutoff);
    return [
      "Report 24h",
      `Trades: ${trades24.length}`,
      `Realized PnL: ${pnl.toFixed(4)} pUSD`,
      `Realized PnL total: ${realizedPnl.toFixed(4)} pUSD`,
      `Initial bankroll: ${initialBankroll === null ? "unknown" : initialBankroll.toFixed(2)} pUSD`,
      `Dry-run equity: ${initialBankroll === null ? "unknown" : (initialBankroll + realizedPnl).toFixed(4)} pUSD`,
      `Risk stop: ${
        this.config.tradingMode === "dry_run"
          ? "disabled in dry_run"
          : initialBankroll === null
            ? "unknown"
            : `${(-initialBankroll * this.config.maxDrawdownFromInitialFraction).toFixed(4)} pUSD`
      }`,
      `Last trade: ${trades24.at(-1)?.marketSlug || "none"}`,
    ].join("\n");
  }

  private async runMarket(market: Btc5mMarket, prewarmedStream: ClobMarketStream | null): Promise<void> {
    const logger = this.logger.child({ market: market.slug });
    logger.info("Starting market session", {
      startTime: market.startTime,
      endTime: market.endTime,
      conditionId: market.conditionId,
    });

    const stream = prewarmedStream ?? new ClobMarketStream(this.config, market, logger);
    if (prewarmedStream) {
      logger.info("Using prewarmed CLOB market stream", {
        activeReplicas: stream.status.activeReplicas,
        targetReplicas: stream.status.targetReplicas,
      });
    } else {
      stream.start();
    }
    void this.trader.prepareMarket(market).catch((error) => logger.warn("Market prewarm failed", { error: error.message }));

    let target: NormalizedPrice | null = this.rtds.firstChainlinkAtOrAfter(market.startMs);
    let finalTick: NormalizedPrice | null = this.rtds.firstChainlinkAtOrAfter(market.endMs);
    let traded = false;
    let skipTrading = false;
    let nextPrefetchStarted = false;
    let qualityGateChecked = false;
    let lastDecisionLogAt = 0;
    let lastDecisionLogReason = "";
    let lastLatencyDiagnosticAt = 0;
    let wakeSeq = 0;
    let wakeResolver: (() => void) | null = null;
    const seenTradeIds = new Set<string>();
    const wakeLoop = () => {
      wakeSeq += 1;
      const resolve = wakeResolver;
      if (!resolve) return;
      wakeResolver = null;
      resolve();
    };
    const waitForNextCycle = (timeoutMs: number, observedWakeSeq: number) =>
      new Promise<void>((resolve) => {
        if (this.abortController.signal.aborted || wakeSeq !== observedWakeSeq) {
          resolve();
          return;
        }
        let settled = false;
        let timer: NodeJS.Timeout;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (wakeResolver === finish) wakeResolver = null;
          this.abortController.signal.removeEventListener("abort", finish);
          resolve();
        };
        timer = setTimeout(finish, timeoutMs);
        timer.unref();
        wakeResolver = finish;
        this.abortController.signal.addEventListener("abort", finish, { once: true });
      });
    if (target) logger.info("Recovered market target from RTDS history", { target: target.value, sourceTimestamp: target.sourceTimestamp });
    if (finalTick) logger.info("Recovered market final from RTDS history", { final: finalTick.value, sourceTimestamp: finalTick.sourceTimestamp });

    const offBook = stream.onUpdate(wakeLoop);
    const offPrice = this.rtds.onPrice((price) => {
      if (price.source !== "polymarket_rtds_chainlink") return;
      if (this.config.latencyDiagnostics && this.config.latencyDiagnosticsTicks) {
        logger.info("RTDS tick latency diagnostic", latencyDiagnosticFields(Date.now(), price));
      }
      if (!target && price.sourceTimestamp >= market.startMs) {
        target = price;
        logger.info("Captured market target", { target: price.value, sourceTimestamp: price.sourceTimestamp });
      }
      if (!finalTick && price.sourceTimestamp >= market.endMs) {
        finalTick = price;
        logger.info("Captured market final", { final: price.value, sourceTimestamp: price.sourceTimestamp });
      }
      wakeLoop();
    });

    try {
      while (Date.now() < market.endMs + 45_000 && !this.abortController.signal.aborted) {
        const now = Date.now();
        const sec = secondsFromStart(market.startMs, now);

        if (!target && now > market.startMs + 5000) {
          skipTrading = true;
          this.lastDecision = "skip_current_market_target_not_captured";
        }

        const streamPrefetchLeadMs = Math.max(this.config.marketPrefetchMs, this.config.streamWarmupMs + this.config.clobQualityWindowMs);
        if (!nextPrefetchStarted && market.endMs - now <= streamPrefetchLeadMs) {
          nextPrefetchStarted = true;
          this.prefetchMarket(market.startMs + MARKET_INTERVAL_MS, logger);
        }

        if (!qualityGateChecked && sec >= 0) {
          qualityGateChecked = true;
          const quality = stream.qualityGateStatus(now);
          if (!quality.ok) {
            skipTrading = true;
            this.lastDecision = `skip_current_market_clob_quality_${quality.reason}`;
            logger.warn("CLOB quality gate failed; skipping market", { ...quality });
          } else {
            logger.info("CLOB quality gate OK", { ...quality });
          }
        }

        if (!traded && !skipTrading && sec >= 0 && sec <= 285) {
          this.refreshBalanceIfDue(logger);

          const latestPrice = this.rtds.latestChainlink;
          const signal = evaluateStrategy(
            {
              market,
              books: stream.books,
              price: latestPrice,
              targetPrice: target ? (target as NormalizedPrice).value : null,
              bankroll: this.trader.balance().balance,
              initialBankroll: this.state.initialBankroll() ?? this.trader.balance().balance,
              secondsFromStart: sec,
              openPositions: traded ? 1 : 0,
              realizedPnl: this.state.realizedPnlTotal(),
            },
            this.config,
          );

          const nextDecision = signal.action === "BUY" ? `BUY ${signal.outcome} edge=${signal.edge.toFixed(4)}` : signal.reason;
          if (signal.action === "NONE" && shouldLogNoTradeDecision(now, signal.reason, lastDecisionLogAt, lastDecisionLogReason)) {
            const targetValue = target ? (target as NormalizedPrice).value : null;
            logger.info("No trade decision", {
              reason: signal.reason,
              secondsFromStart: sec,
              btc: latestPrice?.value ?? null,
              target: targetValue,
              delta: latestPrice && targetValue !== null ? latestPrice.value - targetValue : null,
              realizedPnl: this.state.realizedPnlTotal(),
            });
            lastDecisionLogAt = now;
            lastDecisionLogReason = normalizeDecisionReason(signal.reason);
          }
          if (
            this.config.latencyDiagnostics &&
            (this.config.latencyDiagnosticsTicks || now - lastLatencyDiagnosticAt >= this.config.latencyDiagnosticsIntervalMs)
          ) {
            const targetValue = target ? (target as NormalizedPrice).value : null;
            const snapshot = stream.books.snapshot();
            logger.info("Decision latency diagnostic", {
              decision: signal.action === "BUY" ? `BUY_${signal.outcome}` : signal.reason,
              secondsFromStart: sec,
              btc: latestPrice?.value ?? null,
              target: targetValue,
              delta: latestPrice && targetValue !== null ? latestPrice.value - targetValue : null,
              ...latencyDiagnosticFields(now, latestPrice),
              upBookAgeMs: snapshot.Up.updatedAt === null ? null : now - snapshot.Up.updatedAt,
              downBookAgeMs: snapshot.Down.updatedAt === null ? null : now - snapshot.Down.updatedAt,
              wakeSeq,
            });
            lastLatencyDiagnosticAt = now;
          }
          if (signal.action === "NONE" && signal.reason === "initial_bankroll_drawdown_stop" && this.lastDecision !== nextDecision) {
            const initialBankroll = this.state.initialBankroll() ?? this.trader.balance().balance;
            logger.warn("Trading gated by initial bankroll drawdown stop", {
              realizedPnl: this.state.realizedPnlTotal(),
              initialBankroll,
              stopLossPusd: initialBankroll * this.config.maxDrawdownFromInitialFraction,
            });
          }
          this.lastDecision = nextDecision;
          if (signal.action === "BUY") {
            traded = true;
            await this.executeSignal(signal, market, seenTradeIds);
          }
        }

        if (finalTick) break;
        await waitForNextCycle(this.config.pollMs, wakeSeq);
      }

      if (target && finalTick) {
        const capturedTarget = target as NormalizedPrice;
        const capturedFinal = finalTick as NormalizedPrice;
        const outcome = capturedFinal.value >= capturedTarget.value ? "Up" : "Down";
        this.settleLocalMarket(market, outcome);
      }
    } finally {
      offPrice();
      offBook();
      stream.close();
      await this.trader.cancelMarketOrders(market.conditionId).catch(() => undefined);
      logger.info("Market session ended");
    }
  }

  private async discoverMarket(startMs: number): Promise<PreparedMarket> {
    const prefetched = this.prefetchedMarket;
    if (prefetched?.startMs === startMs) {
      this.prefetchedMarket = null;
      return prefetched.promise;
    }
    const market = await discoverBtc5mMarket(startMs, this.config, this.abortController.signal);
    return { market, stream: null };
  }

  private prefetchMarket(startMs: number, logger: Logger): void {
    if (this.prefetchedMarket?.startMs === startMs) return;
    const promise = discoverBtc5mMarket(startMs, this.config, this.abortController.signal).then(async (market) => {
      await this.trader.prepareMarket(market).catch((error) => logger.warn("Next market prewarm failed", { error: error.message, slug: market.slug }));
      const stream = new ClobMarketStream(this.config, market, logger.child({ market: market.slug }));
      stream.start();
      return { market, stream };
    });
    this.prefetchedMarket = { startMs, promise };
    promise
      .then(({ market, stream }) =>
        logger.info("Prefetched next BTC5M market and started CLOB warmup", {
          slug: market.slug,
          startTime: market.startTime,
          targetReplicas: stream.status.targetReplicas,
        }),
      )
      .catch((error) => logger.warn("Next market prefetch failed", { error: error.message, startTime: iso(startMs) }));
  }

  private closePrefetchedStream(): void {
    const prefetched = this.prefetchedMarket;
    this.prefetchedMarket = null;
    void prefetched?.promise.then(({ stream }) => stream?.close()).catch(() => undefined);
  }

  private refreshBalanceIfDue(logger: Logger): void {
    const now = Date.now();
    if (this.balanceRefreshInFlight || now - this.lastBalanceRefreshAt < this.config.balanceRefreshMs) return;
    this.lastBalanceRefreshAt = now;
    this.balanceRefreshInFlight = this.trader
      .refreshOnChainBalance()
      .then(() => undefined)
      .catch((error) => logger.warn("Background on-chain balance refresh failed", { error: error.message }))
      .finally(() => {
        this.balanceRefreshInFlight = null;
      });
  }

  private async verifyExpectedBankroll(): Promise<void> {
    if (this.config.expectedBankrollPusd === null) return;
    const balance = this.trader.balance().balance;
    const diff = Math.abs(balance - this.config.expectedBankrollPusd);
    if (diff <= this.config.bankrollTolerancePusd) {
      this.logger.info("Expected bankroll check OK", {
        balance,
        expected: this.config.expectedBankrollPusd,
        tolerance: this.config.bankrollTolerancePusd,
      });
      return;
    }

    const message = `Bankroll pUSD inattendue: ${balance.toFixed(2)} pUSD, attendu ${this.config.expectedBankrollPusd.toFixed(2)} +/- ${this.config.bankrollTolerancePusd.toFixed(2)}`;
    this.logger.warn(message);
    if (this.config.requireExpectedBankroll) {
      await this.telegram.send(message);
      this.state.setStopped("expected bankroll mismatch");
      await this.stopTrading("expected bankroll mismatch");
    }
  }

  private async executeSignal(signal: TradeSignal, market: Btc5mMarket, seenTradeIds: Set<string>): Promise<void> {
    const logger = this.logger.child({ market: market.slug });
    try {
      const balance = this.trader.balance();
      if (this.config.requireClobAllowance && balance.allowance < signal.notional && this.config.tradingMode === "live") {
        throw new Error(`Insufficient pUSD allowance ${balance.allowance.toFixed(4)} < ${signal.notional.toFixed(4)}`);
      }
      if (!this.config.requireClobAllowance && balance.allowance > 0 && balance.allowance < signal.notional && this.config.tradingMode === "live") {
        logger.warn("CLOB allowance below signal notional; continuing because REQUIRE_CLOB_ALLOWANCE=false", {
          allowance: balance.allowance,
          notional: signal.notional,
        });
      }
      if (balance.balance < signal.notional && this.config.tradingMode === "live") {
        throw new Error(`Insufficient pUSD balance ${balance.balance.toFixed(4)} < ${signal.notional.toFixed(4)}`);
      }

      const result = await this.trader.buy(signal, market);
      const tradeIds = result.tradeIds.filter((id) => !seenTradeIds.has(id));
      for (const id of tradeIds) seenTradeIds.add(id);

      const fee = signal.feePerShare * signal.shares;
      const record: TradeRecord = {
        id: result.orderId || `local-${Date.now()}`,
        ts: Date.now(),
        mode: this.config.tradingMode,
        marketSlug: market.slug,
        conditionId: market.conditionId,
        outcome: signal.outcome,
        tokenId: signal.tokenId,
        side: "BUY",
        shares: signal.shares,
        avgPrice: signal.executablePrice,
        notional: signal.notional,
        fee,
        orderId: result.orderId || undefined,
        tradeIds,
      };
      this.state.addTrade(record);
      logger.info("Trade submitted", {
        status: result.status,
        outcome: signal.outcome,
        notional: signal.notional,
        shares: signal.shares,
        edge: signal.edge,
      });
      await this.telegram.send(
        [
          `TRADE ${this.config.tradingMode.toUpperCase()} ${signal.outcome}`,
          `Market: ${market.slug}`,
          `Status: ${result.status || "unknown"}`,
          `Shares est.: ${signal.shares.toFixed(2)}`,
          `Avg est.: ${signal.executablePrice.toFixed(4)}`,
          `Notional: ${signal.notional.toFixed(2)} pUSD`,
          `Edge: ${(signal.edge * 100).toFixed(2)}%`,
          `Delta BTC: ${signal.delta.toFixed(2)}`,
        ].join("\n"),
      );
    } catch (error) {
      tradedFailureLog(logger, error);
      await this.telegram.send(`ORDER FAILED ${market.slug}: ${(error as Error).message}`);
    }
  }

  private settleLocalMarket(market: Btc5mMarket, outcome: "Up" | "Down"): void {
    const trades = this.state.tradesForMarket(market.conditionId).filter((trade) => trade.side === "BUY");
    if (!trades.length) return;
    if (this.state.hasPnlForMarket(market.conditionId)) return;
    const realizedPnl = trades.reduce((sum, trade) => {
      const payout = trade.outcome === outcome ? trade.shares : 0;
      return sum + payout - trade.notional - trade.fee;
    }, 0);
    this.state.addPnl({
      id: `${market.conditionId}-${Date.now()}`,
      ts: Date.now(),
      marketSlug: market.slug,
      conditionId: market.conditionId,
      outcome,
      realizedPnl,
      reason: "captured_chainlink_resolution",
    });
    void this.telegram.send(`SETTLEMENT ${market.slug}: ${outcome}. Local realized PnL: ${realizedPnl.toFixed(4)} pUSD`);
  }
}

function selectStartMs(): number {
  const now = Date.now();
  const current = currentMarketStartMs(now);
  if (now > current + MARKET_INTERVAL_MS + 1000) return current + MARKET_INTERVAL_MS;
  return current;
}

function tradedFailureLog(logger: Logger, error: unknown): void {
  logger.error("Trade failed", { error: (error as Error).message });
}

function shouldLogNoTradeDecision(now: number, reason: string, lastLoggedAt: number, lastLoggedReason: string): boolean {
  const normalizedReason = normalizeDecisionReason(reason);
  return normalizedReason !== lastLoggedReason || now - lastLoggedAt >= 30_000;
}

function normalizeDecisionReason(reason: string): string {
  return reason.startsWith("stale_chainlink_") ? "stale_chainlink" : reason;
}

function latencyDiagnosticFields(now: number, price: NormalizedPrice | null): Record<string, number | string | null> {
  if (!price) {
    return {
      priceSourceTimestamp: null,
      priceReceivedAt: null,
      rtdsMessageTimestamp: null,
      sourceAgeAtReceiveMs: null,
      sourceAgeAtDecisionMs: null,
      receiveToDecisionMs: null,
      polymarketInternalLatencyMs: null,
      rtdsTransitMs: null,
      symbol: null,
    };
  }
  return {
    priceSourceTimestamp: price.sourceTimestamp,
    priceReceivedAt: price.receivedAt,
    rtdsMessageTimestamp: price.rtdsMessageTimestamp,
    sourceAgeAtReceiveMs: price.sourceAgeAtReceiveMs,
    sourceAgeAtDecisionMs: now - price.sourceTimestamp,
    receiveToDecisionMs: now - price.receivedAt,
    polymarketInternalLatencyMs: price.polymarketInternalLatencyMs,
    rtdsTransitMs: price.rtdsTransitMs,
    symbol: price.symbol,
  };
}

function formatNullable(value: number | null): string {
  return value === null ? "unknown" : value.toFixed(2);
}
