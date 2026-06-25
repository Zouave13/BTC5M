import type { Config } from "./config.js";
import { fetchJson, numberOrNull, parseJsonField } from "./http.js";
import { MARKET_INTERVAL_MS, iso, marketSlugFromStartMs, sleep } from "./time.js";

export interface OutcomeToken {
  outcome: string;
  tokenId: string;
}

export interface Btc5mMarket {
  slug: string;
  eventId: string | null;
  marketId: string | null;
  conditionId: string;
  question: string | null;
  startMs: number;
  endMs: number;
  startTime: string;
  endTime: string;
  outcomes: {
    Up: OutcomeToken;
    Down: OutcomeToken;
  };
  tickSize: string;
  minOrderSize: number;
  negRisk: boolean;
  feeRate: number;
  acceptingOrders: boolean;
}

interface GammaBundle {
  slug: string;
  event: Record<string, any> | null;
  market: Record<string, any> | null;
}

export async function discoverBtc5mMarket(startMs: number, config: Config, signal?: AbortSignal): Promise<Btc5mMarket> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 18; attempt += 1) {
    try {
      const bundle = await fetchMarketBundle(startMs, config, signal);
      const normalized = normalizeMarket(bundle, startMs);
      if (normalized) return normalized;
    } catch (error) {
      lastError = error;
    }
    await sleep(Math.min(2500, 250 + attempt * 250), signal);
  }
  throw new Error(`BTC5M market not discovered for ${iso(startMs)}: ${String((lastError as Error)?.message || lastError)}`);
}

async function fetchMarketBundle(startMs: number, config: Config, signal?: AbortSignal): Promise<GammaBundle> {
  const slug = marketSlugFromStartMs(startMs);
  const [event, market] = await Promise.all([
    fetchJson<Record<string, any> | null>(`${config.gammaBaseUrl}/events/slug/${encodeURIComponent(slug)}`, {
      timeoutMs: 4500,
      signal,
    }).catch(() => null),
    fetchJson<Record<string, any> | null>(`${config.gammaBaseUrl}/markets/slug/${encodeURIComponent(slug)}`, {
      timeoutMs: 4500,
      signal,
    }).catch(() => null),
  ]);

  return {
    slug,
    event,
    market: market || event?.markets?.[0] || null,
  };
}

function normalizeMarket(bundle: GammaBundle, configuredStartMs: number): Btc5mMarket | null {
  const event = bundle.event || {};
  const market = bundle.market || event.markets?.[0] || {};
  if (!market || !market.conditionId) return null;

  const outcomes = parseJsonField<string[]>(market.outcomes, []);
  const tokenIds = parseJsonField<string[]>(market.clobTokenIds, []);
  const upIndex = outcomes.findIndex((outcome) => outcome.toLowerCase() === "up");
  const downIndex = outcomes.findIndex((outcome) => outcome.toLowerCase() === "down");
  const upToken = tokenIds[upIndex];
  const downToken = tokenIds[downIndex];
  if (!upToken || !downToken) return null;

  const startMs =
    Date.parse(event.startTime || market.eventStartTime || market.startTime || "") || configuredStartMs;
  const endMs = Date.parse(event.endDate || market.endDate || "") || startMs + MARKET_INTERVAL_MS;
  const feeRate = Number(market.feeSchedule?.rate ?? market.feeSchedule?.r ?? 0.07);

  return {
    slug: market.slug || event.slug || bundle.slug,
    eventId: String(event.id || market.events?.[0]?.id || "") || null,
    marketId: String(market.id || "") || null,
    conditionId: String(market.conditionId),
    question: market.question || event.title || null,
    startMs,
    endMs,
    startTime: iso(startMs),
    endTime: iso(endMs),
    outcomes: {
      Up: { outcome: "Up", tokenId: String(upToken) },
      Down: { outcome: "Down", tokenId: String(downToken) },
    },
    tickSize: String(market.orderPriceMinTickSize ?? market.minimum_tick_size ?? "0.01"),
    minOrderSize: numberOrNull(market.orderMinSize) ?? 5,
    negRisk: Boolean(market.negRisk || market.neg_risk),
    feeRate: Number.isFinite(feeRate) ? feeRate : 0.07,
    acceptingOrders: market.acceptingOrders !== false,
  };
}
