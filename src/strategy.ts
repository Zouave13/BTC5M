import type { Config } from "./config.js";
import type { Btc5mMarket } from "./market.js";
import type { MarketBooks } from "./orderbook.js";
import type { NormalizedPrice } from "./rtds.js";

export interface StrategyInput {
  market: Btc5mMarket;
  books: MarketBooks;
  price: NormalizedPrice | null;
  targetPrice: number | null;
  bankroll: number;
  initialBankroll: number;
  secondsFromStart: number;
  openPositions: number;
  realizedPnl: number;
}

export interface TradeSignal {
  action: "BUY";
  outcome: "Up" | "Down";
  tokenId: string;
  reason: string;
  delta: number;
  absDelta: number;
  probability: number;
  executablePrice: number;
  feePerShare: number;
  breakeven: number;
  edge: number;
  shares: number;
  notional: number;
  worstPrice: number;
}

export interface NoTradeDecision {
  action: "NONE";
  reason: string;
}

type StrategyDecision = TradeSignal | NoTradeDecision;

const CALIBRATION: Array<{ start: number; end: number; minAbs: number; maxAbs: number; q: number; n: number }> = [
  { start: 30, end: 59, minAbs: 10, maxAbs: 20, q: 0.6749, n: 1827 },
  { start: 60, end: 89, minAbs: 10, maxAbs: 20, q: 0.6952, n: 1680 },
  { start: 90, end: 119, minAbs: 10, maxAbs: 20, q: 0.6589, n: 1422 },
  { start: 150, end: 179, minAbs: 5, maxAbs: 10, q: 0.7005, n: 728 },
  { start: 150, end: 179, minAbs: 20, maxAbs: 50, q: 0.8395, n: 2667 },
  { start: 180, end: 209, minAbs: 20, maxAbs: 50, q: 0.8854, n: 2549 },
  { start: 210, end: 239, minAbs: 20, maxAbs: 50, q: 0.8914, n: 2616 },
  { start: 240, end: 269, minAbs: 20, maxAbs: 50, q: 0.9467, n: 2362 },
  { start: 270, end: 299, minAbs: 10, maxAbs: 20, q: 0.8442, n: 937 },
  { start: 270, end: 299, minAbs: 20, maxAbs: 50, q: 0.944, n: 1446 },
];

export function evaluateStrategy(input: StrategyInput, config: Config): StrategyDecision {
  const dryRunNoRiskStop = config.tradingMode === "dry_run";
  if (input.openPositions >= config.maxOpenPositions) return { action: "NONE", reason: "max_open_positions" };
  if (input.bankroll <= 0 && !dryRunNoRiskStop) return { action: "NONE", reason: "bankroll_unavailable" };
  if (
    !dryRunNoRiskStop &&
    input.initialBankroll > 0 &&
    config.maxDrawdownFromInitialFraction > 0 &&
    input.realizedPnl <= -input.initialBankroll * config.maxDrawdownFromInitialFraction
  ) {
    return { action: "NONE", reason: "initial_bankroll_drawdown_stop" };
  }
  if (!input.targetPrice) return { action: "NONE", reason: "target_not_set" };
  if (!input.price) return { action: "NONE", reason: "chainlink_missing" };
  const latencyMs = Date.now() - input.price.sourceTimestamp;
  if (latencyMs > config.maxRtdLatencyMs) return { action: "NONE", reason: `stale_chainlink_${latencyMs}ms` };
  if (input.secondsFromStart < config.minSecondsFromStart) return { action: "NONE", reason: "too_early" };
  if (input.secondsFromStart > 285) return { action: "NONE", reason: "too_late" };

  const delta = input.price.value - input.targetPrice;
  if (delta === 0) return { action: "NONE", reason: "zero_delta" };
  const outcome: "Up" | "Down" = delta > 0 ? "Up" : "Down";
  const absDelta = Math.abs(delta);
  if (absDelta < config.minAbsDeltaUsd) return { action: "NONE", reason: "delta_below_threshold" };

  const book = input.books.byOutcome(outcome);
  const quote = book.executableBuy(config.orderSharesReference);
  if (!quote.fullyFilled || quote.averagePrice === null) return { action: "NONE", reason: "insufficient_depth" };
  if (quote.averagePrice > config.maxExecPrice) return { action: "NONE", reason: "price_above_cap" };

  const probability = calibratedProbability(input.secondsFromStart, absDelta, config);
  const feePerShare = input.market.feeRate * quote.averagePrice * (1 - quote.averagePrice);
  const breakeven = quote.averagePrice + feePerShare;
  const edge = probability - breakeven;
  if (edge < config.minEdge) return { action: "NONE", reason: "edge_below_threshold" };

  const kelly = Math.max(0, (probability - breakeven) / Math.max(1e-9, 1 - breakeven));
  const fraction = Math.min(config.maxBankrollFractionPerTrade, kelly * config.kellyFraction);
  const sizingBankroll = input.bankroll > 0 ? input.bankroll : Math.max(input.initialBankroll, config.minNotionalPerTrade);
  const bankrollScaledNotional = sizingBankroll * fraction;
  const desiredNotional = Math.min(config.maxNotionalPerTrade, bankrollScaledNotional);
  if (desiredNotional < config.minNotionalPerTrade) return { action: "NONE", reason: "notional_below_min" };

  const shares = Math.max(input.market.minOrderSize, desiredNotional / quote.averagePrice);
  const depthForSizedOrder = book.executableBuy(shares);
  if (!depthForSizedOrder.fullyFilled || depthForSizedOrder.averagePrice === null) return { action: "NONE", reason: "sized_depth_unavailable" };
  if (depthForSizedOrder.averagePrice > config.maxExecPrice) return { action: "NONE", reason: "sized_price_above_cap" };

  return {
    action: "BUY",
    outcome,
    tokenId: outcome === "Up" ? input.market.outcomes.Up.tokenId : input.market.outcomes.Down.tokenId,
    reason: `${config.strategyProfile}: leader_chainlink_delta`,
    delta,
    absDelta,
    probability,
    executablePrice: depthForSizedOrder.averagePrice,
    feePerShare,
    breakeven,
    edge,
    shares,
    notional: shares * depthForSizedOrder.averagePrice,
    worstPrice: Math.min(config.maxExecPrice, roundUpToTick(depthForSizedOrder.averagePrice + 0.01, input.market.tickSize)),
  };
}

function calibratedProbability(secondsFromStart: number, absDelta: number, config: Config): number {
  if (config.strategyProfile === "tight") return 0.5984;
  if (config.strategyProfile === "selective") return 0.7917;

  const bucket = CALIBRATION.find((row) => {
    return secondsFromStart >= row.start && secondsFromStart <= row.end && absDelta >= row.minAbs && absDelta < row.maxAbs;
  });
  return bucket?.q ?? 0.6916;
}

function roundUpToTick(price: number, tickSize: string): number {
  const tick = Number(tickSize || "0.01");
  if (!Number.isFinite(tick) || tick <= 0) return Math.ceil(price * 100) / 100;
  return Math.ceil(price / tick) * tick;
}
