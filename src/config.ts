import "dotenv/config";
import path from "node:path";

import type { LogLevel } from "./logger.js";

export type TradingMode = "paper" | "dry_run" | "live";
export type StrategyProfile = "core" | "tight" | "selective";
export type OrderMode = "FOK" | "FAK";

export interface Config {
  tradingMode: TradingMode;
  logLevel: LogLevel;
  logFile: string | null;
  stateDir: string;
  pollMs: number;
  balanceRefreshMs: number;
  marketPrefetchMs: number;
  polymarketHost: string;
  polygonRpcUrl: string;
  pUsdTokenAddress: string;
  privateKey: string | null;
  polymarketApiKey: string | null;
  polymarketApiSecret: string | null;
  polymarketApiPassphrase: string | null;
  polymarketForceDeriveApiCreds: boolean;
  polymarketSignatureType: number;
  depositWalletAddress: string | null;
  polyBuilderCode: string | null;
  gammaBaseUrl: string;
  clobWsUrl: string;
  userWsUrl: string;
  rtdsWsUrl: string;
  rtdsReplicaCount: number;
  clobReplicaCount: number;
  streamWarmupMs: number;
  streamStartupStaggerMs: number;
  streamDropFirstMessage: boolean;
  streamReaperIntervalMs: number;
  streamReaperSlowestFraction: number;
  streamReaperMaxPerCycle: number;
  streamReaperMaxPerMinute: number;
  streamJitterGraceMs: number;
  clobQualityGate: boolean;
  clobQualityWindowMs: number;
  clobQualityMinTicksPerToken: number;
  clobQualityMaxJump: number;
  clobStaleGuardMaxJump: number;
  telegramBotToken: string | null;
  telegramAllowedChatId: string;
  telegramAllowedUserIds: string[];
  telegramPollMs: number;
  persistentStopLock: boolean;
  latencyDiagnostics: boolean;
  latencyDiagnosticsIntervalMs: number;
  latencyDiagnosticsTicks: boolean;
  strategyProfile: StrategyProfile;
  maxRtdLatencyMs: number;
  minSecondsFromStart: number;
  minAbsDeltaUsd: number;
  maxExecPrice: number;
  minEdge: number;
  orderSharesReference: number;
  orderType: OrderMode;
  maxMarketsPerSession: number;
  kellyFraction: number;
  maxBankrollFractionPerTrade: number;
  maxNotionalPerTrade: number;
  minNotionalPerTrade: number;
  maxDrawdownFromInitialFraction: number;
  maxOpenPositions: number;
  pUsdDecimals: number;
  expectedBankrollPusd: number | null;
  bankrollTolerancePusd: number;
  requireExpectedBankroll: boolean;
  requireClobAllowance: boolean;
  enablePassiveQuotes: boolean;
  passiveMinAbsDeltaUsd: number;
  passiveQuoteBuffer: number;
  passiveMaxBidSum: number;
  passiveSize: number;
}

export function loadConfig(): Config {
  const funderAddress = clean(process.env.DEPOSIT_WALLET_ADDRESS) || clean(process.env.EXECUTOR_FUNDER_ADDRESS);
  const config: Config = {
    tradingMode: enumEnv("TRADING_MODE", ["paper", "dry_run", "live"], "paper"),
    logLevel: enumEnv("LOG_LEVEL", ["debug", "info", "warn", "error"], "info"),
    logFile: clean(process.env.LOG_FILE),
    stateDir: path.resolve(process.env.STATE_DIR || "./state"),
    pollMs: intEnv("POLL_MS", 100),
    balanceRefreshMs: intEnv("BALANCE_REFRESH_MS", 15000),
    marketPrefetchMs: intEnv("MARKET_PREFETCH_MS", 20000),
    polymarketHost: process.env.POLYMARKET_HOST || "https://clob.polymarket.com",
    polygonRpcUrl: process.env.POLYGON_RPC_URL || "https://polygon-rpc.com",
    pUsdTokenAddress: clean(process.env.PUSD_TOKEN_ADDRESS) || "0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB",
    privateKey: clean(process.env.PRIVATE_KEY),
    polymarketApiKey: clean(process.env.POLYMARKET_API_KEY),
    polymarketApiSecret: clean(process.env.POLYMARKET_API_SECRET),
    polymarketApiPassphrase: clean(process.env.POLYMARKET_API_PASSPHRASE),
    polymarketForceDeriveApiCreds: boolEnv("POLYMARKET_FORCE_DERIVE_API_CREDS", true),
    polymarketSignatureType: intEnv("POLYMARKET_SIGNATURE_TYPE", 1),
    depositWalletAddress: funderAddress,
    polyBuilderCode: clean(process.env.POLY_BUILDER_CODE),
    gammaBaseUrl: process.env.GAMMA_BASE_URL || "https://gamma-api.polymarket.com",
    clobWsUrl: process.env.CLOB_WS_URL || "wss://ws-subscriptions-clob.polymarket.com/ws/market",
    userWsUrl: process.env.USER_WS_URL || "wss://ws-subscriptions-clob.polymarket.com/ws/user",
    rtdsWsUrl: process.env.RTDS_WS_URL || "wss://ws-live-data.polymarket.com",
    rtdsReplicaCount: boundedIntEnv("RTDS_REPLICA_COUNT", 1, 1, 64),
    clobReplicaCount: boundedIntEnv("CLOB_REPLICA_COUNT", 8, 1, 64),
    streamWarmupMs: intEnv("STREAM_WARMUP_MS", 15000),
    streamStartupStaggerMs: intEnv("STREAM_STARTUP_STAGGER_MS", 1000),
    streamDropFirstMessage: boolEnv("STREAM_DROP_FIRST_MESSAGE", true),
    streamReaperIntervalMs: intEnv("STREAM_REAPER_INTERVAL_MS", 4000),
    streamReaperSlowestFraction: numEnv("STREAM_REAPER_SLOWEST_FRACTION", 0.1),
    streamReaperMaxPerCycle: intEnv("STREAM_REAPER_MAX_PER_CYCLE", 2),
    streamReaperMaxPerMinute: intEnv("STREAM_REAPER_MAX_PER_MINUTE", 20),
    streamJitterGraceMs: intEnv("STREAM_JITTER_GRACE_MS", 8000),
    clobQualityGate: boolEnv("CLOB_QUALITY_GATE", true),
    clobQualityWindowMs: intEnv("CLOB_QUALITY_WINDOW_MS", 5000),
    clobQualityMinTicksPerToken: intEnv("CLOB_QUALITY_MIN_TICKS_PER_TOKEN", 3),
    clobQualityMaxJump: numEnv("CLOB_QUALITY_MAX_JUMP", 0.05),
    clobStaleGuardMaxJump: numEnv("CLOB_STALE_GUARD_MAX_JUMP", 0.15),
    telegramBotToken: clean(process.env.TELEGRAM_BOT_TOKEN),
    telegramAllowedChatId: process.env.TELEGRAM_ALLOWED_CHAT_ID || "8756361545",
    telegramAllowedUserIds: listEnv("ALLOWED_TELEGRAM_IDS", process.env.TELEGRAM_ALLOWED_USER_IDS || process.env.TELEGRAM_ALLOWED_CHAT_ID || "8756361545"),
    telegramPollMs: intEnv("TELEGRAM_POLL_MS", 1000),
    persistentStopLock: boolEnv("PERSISTENT_STOP_LOCK", true),
    latencyDiagnostics: boolEnv("LATENCY_DIAGNOSTICS", false),
    latencyDiagnosticsIntervalMs: intEnv("LATENCY_DIAGNOSTICS_INTERVAL_MS", 5000),
    latencyDiagnosticsTicks: boolEnv("LATENCY_DIAGNOSTICS_TICKS", false),
    strategyProfile: enumEnv("STRATEGY_PROFILE", ["core", "tight", "selective"], "core"),
    maxRtdLatencyMs: intEnv("MAX_RTD_LATENCY_MS", 1500),
    minSecondsFromStart: intEnv("MIN_SECONDS_FROM_START", 60),
    minAbsDeltaUsd: numEnv("MIN_ABS_DELTA_USD", 10),
    maxExecPrice: numEnv("MAX_EXEC_PRICE", 0.7),
    minEdge: numEnv("MIN_EDGE", 0.025),
    orderSharesReference: numEnv("ORDER_SHARES_REFERENCE", 100),
    orderType: enumEnv("ORDER_TYPE", ["FOK", "FAK"], "FOK"),
    maxMarketsPerSession: intEnv("MAX_MARKETS_PER_SESSION", 0),
    kellyFraction: numEnv("KELLY_FRACTION", 0.1),
    maxBankrollFractionPerTrade: numEnv("MAX_BANKROLL_FRACTION_PER_TRADE", 0.01),
    maxNotionalPerTrade: numEnv("MAX_NOTIONAL_PER_TRADE", 250),
    minNotionalPerTrade: numEnv("MIN_NOTIONAL_PER_TRADE", 5),
    maxDrawdownFromInitialFraction: numEnv("MAX_DRAWDOWN_FROM_INITIAL_FRACTION", 0.25),
    maxOpenPositions: intEnv("MAX_OPEN_POSITIONS", 1),
    pUsdDecimals: intEnv("PUSD_DECIMALS", 6),
    expectedBankrollPusd: optionalNumEnv("EXPECTED_BANKROLL_PUSD"),
    bankrollTolerancePusd: numEnv("BANKROLL_TOLERANCE_PUSD", 2),
    requireExpectedBankroll: boolEnv("REQUIRE_EXPECTED_BANKROLL", false),
    requireClobAllowance: boolEnv("REQUIRE_CLOB_ALLOWANCE", true),
    enablePassiveQuotes: boolEnv("ENABLE_PASSIVE_QUOTES", false),
    passiveMinAbsDeltaUsd: numEnv("PASSIVE_MIN_ABS_DELTA_USD", 15),
    passiveQuoteBuffer: numEnv("PASSIVE_QUOTE_BUFFER", 0.015),
    passiveMaxBidSum: numEnv("PASSIVE_MAX_BID_SUM", 0.98),
    passiveSize: numEnv("PASSIVE_SIZE", 5),
  };

  if (config.strategyProfile === "tight") {
    config.maxExecPrice = envWasSet("MAX_EXEC_PRICE") ? config.maxExecPrice : 0.55;
  }
  if (config.strategyProfile === "selective") {
    config.minSecondsFromStart = envWasSet("MIN_SECONDS_FROM_START") ? config.minSecondsFromStart : 30;
    config.minAbsDeltaUsd = envWasSet("MIN_ABS_DELTA_USD") ? config.minAbsDeltaUsd : 30;
    config.maxExecPrice = envWasSet("MAX_EXEC_PRICE") ? config.maxExecPrice : 0.55;
  }

  return config;
}

export function assertLiveConfig(config: Config): void {
  if (config.tradingMode === "paper") return;
  const missing: string[] = [];
  if (!config.privateKey) missing.push("PRIVATE_KEY");
  if (!config.depositWalletAddress) {
    missing.push("DEPOSIT_WALLET_ADDRESS");
  }
  if (missing.length) {
    throw new Error(`${config.tradingMode} Polymarket mode refused: missing ${missing.join(", ")}`);
  }
  if (![0, 1, 2, 3].includes(config.polymarketSignatureType)) {
    throw new Error(`${config.tradingMode} Polymarket mode refused: POLYMARKET_SIGNATURE_TYPE must be 0, 1, 2, or 3`);
  }
}

function clean(value: string | undefined): string | null {
  if (!value || value === "0x..." || value === "...") return null;
  return value;
}

function envWasSet(name: string): boolean {
  return process.env[name] !== undefined && process.env[name] !== "";
}

function intEnv(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] || "", 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function boundedIntEnv(name: string, fallback: number, min: number, max: number): number {
  const parsed = intEnv(name, fallback);
  return Math.max(min, Math.min(max, parsed));
}

function numEnv(name: string, fallback: number): number {
  const parsed = Number(process.env[name] || "");
  return Number.isFinite(parsed) ? parsed : fallback;
}

function optionalNumEnv(name: string): number | null {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function boolEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  return ["1", "true", "yes", "y", "on"].includes(raw.toLowerCase());
}

function listEnv(name: string, fallback: string): string[] {
  const raw = process.env[name] || fallback;
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function enumEnv<const T extends readonly string[]>(name: string, values: T, fallback: T[number]): T[number] {
  const raw = process.env[name];
  return raw && values.includes(raw) ? raw : fallback;
}
