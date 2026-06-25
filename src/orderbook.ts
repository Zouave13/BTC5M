export interface Level {
  price: string;
  size: string;
  priceNum?: number;
  sizeNum?: number;
}

export interface ExecutionQuote {
  requestedSize: number;
  filledSize: number;
  unfilledSize: number;
  fullyFilled: boolean;
  averagePrice: number | null;
  notional: number;
  bestPrice: number | null;
  worstPrice: number | null;
  slippageAbs: number | null;
  levelsConsumed: number;
}

export interface BookSnapshot {
  tokenId: string;
  outcome: "Up" | "Down";
  bestBid: number | null;
  bestAsk: number | null;
  spread: number | null;
  tickSize: string;
  updatedAt: number | null;
  bids: Level[];
  asks: Level[];
}

function decimal(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

type ParsedLevel = Required<Pick<Level, "price" | "size" | "priceNum" | "sizeNum">>;

function sortedLevels(levels: Map<string, string>, direction: "asc" | "desc"): ParsedLevel[] {
  return [...levels.entries()]
    .map(([price, size]) => ({ price, size, priceNum: Number(price), sizeNum: Number(size) }))
    .filter((level) => Number.isFinite(level.priceNum) && Number.isFinite(level.sizeNum) && level.sizeNum > 0)
    .sort((a, b) => (direction === "asc" ? a.priceNum - b.priceNum : b.priceNum - a.priceNum));
}

export function calculateExecution(levels: Level[], requestedSize: number, direction: "buy" | "sell"): ExecutionQuote {
  let bestPrice: number | null = null;
  let remaining = requestedSize;
  let filledSize = 0;
  let notional = 0;
  let worstPrice: number | null = null;
  let levelsConsumed = 0;

  for (const level of levels) {
    if (remaining <= 0) break;
    const priceNum = level.priceNum ?? Number(level.price);
    const sizeNum = level.sizeNum ?? Number(level.size);
    if (!Number.isFinite(priceNum) || !Number.isFinite(sizeNum) || sizeNum <= 0) continue;
    if (bestPrice === null) bestPrice = priceNum;

    const fillSize = Math.min(remaining, sizeNum);
    filledSize += fillSize;
    notional += fillSize * priceNum;
    remaining -= fillSize;
    worstPrice = priceNum;
    levelsConsumed += 1;
  }

  const averagePrice = filledSize > 0 ? notional / filledSize : null;
  const slippageAbs =
    bestPrice !== null && averagePrice !== null
      ? direction === "buy"
        ? averagePrice - bestPrice
        : bestPrice - averagePrice
      : null;

  return {
    requestedSize,
    filledSize,
    unfilledSize: Math.max(0, requestedSize - filledSize),
    fullyFilled: filledSize >= requestedSize,
    averagePrice,
    notional,
    bestPrice,
    worstPrice,
    slippageAbs,
    levelsConsumed,
  };
}

export class AssetBook {
  private bids = new Map<string, string>();
  private asks = new Map<string, string>();
  private bestBid: number | null = null;
  private bestAsk: number | null = null;
  private tickSize = "0.01";
  private updatedAt: number | null = null;
  private snapshotCache: BookSnapshot | null = null;

  constructor(
    readonly tokenId: string,
    readonly outcome: "Up" | "Down",
  ) {}

  apply(message: any): boolean {
    if (message.event_type === "book") {
      if (String(message.asset_id) !== this.tokenId) return false;
      return this.applyBook(message);
    }
    if (message.event_type === "price_change") {
      let changed = false;
      const timestamp = Number(message.timestamp || Date.now());
      for (const change of message.price_changes || []) {
        if (this.applyPriceChangeUpdate(change, timestamp)) changed = true;
      }
      return changed;
    }
    if (message.event_type === "best_bid_ask" && String(message.asset_id) === this.tokenId) {
      return this.applyBestBidAsk(message);
    }
    if (message.event_type === "tick_size_change" && String(message.asset_id) === this.tokenId) {
      const nextTickSize = String(message.new_tick_size || this.tickSize);
      if (nextTickSize === this.tickSize) return false;
      this.snapshotCache = null;
      this.tickSize = nextTickSize;
      this.updatedAt = Number(message.timestamp || Date.now());
      return true;
    }
    return false;
  }

  snapshot(): BookSnapshot {
    if (this.snapshotCache) return this.snapshotCache;
    const bids = sortedLevels(this.bids, "desc");
    const asks = sortedLevels(this.asks, "asc");
    const bestBid = bids[0]?.priceNum ?? this.bestBid;
    const bestAsk = asks[0]?.priceNum ?? this.bestAsk;
    this.snapshotCache = {
      tokenId: this.tokenId,
      outcome: this.outcome,
      bestBid,
      bestAsk,
      spread: bestBid !== null && bestAsk !== null ? bestAsk - bestBid : null,
      tickSize: this.tickSize,
      updatedAt: this.updatedAt,
      bids,
      asks,
    };
    return this.snapshotCache;
  }

  executableBuy(shares: number): ExecutionQuote {
    return calculateExecution(this.snapshot().asks, shares, "buy");
  }

  executableSell(shares: number): ExecutionQuote {
    return calculateExecution(this.snapshot().bids, shares, "sell");
  }

  applyPriceChangeUpdate(change: any, timestamp: number): boolean {
    if (String(change.asset_id) !== this.tokenId) return false;
    return this.applyPriceChange(change, timestamp);
  }

  private applyBook(message: any): boolean {
    const nextBids = new Map<string, string>();
    const nextAsks = new Map<string, string>();
    for (const level of message.bids || []) if (decimal(level.size) !== 0) nextBids.set(String(level.price), String(level.size));
    for (const level of message.asks || []) if (decimal(level.size) !== 0) nextAsks.set(String(level.price), String(level.size));
    const nextTickSize = String(message.tick_size || this.tickSize);
    if (nextTickSize === this.tickSize && mapsEqual(this.bids, nextBids) && mapsEqual(this.asks, nextAsks)) return false;

    this.snapshotCache = null;
    this.bids = nextBids;
    this.asks = nextAsks;
    this.tickSize = nextTickSize;
    this.updatedAt = Number(message.timestamp || Date.now());
    this.bestBid = bestMapPrice(this.bids, "bid");
    this.bestAsk = bestMapPrice(this.asks, "ask");
    return true;
  }

  private applyPriceChange(change: any, timestamp: number): boolean {
    let changed = false;
    const side = String(change.side || "").toUpperCase();
    const target = side === "BUY" ? this.bids : side === "SELL" ? this.asks : null;
    if (target && change.price !== undefined) {
      const price = String(change.price);
      const size = String(change.size ?? "0");
      if (decimal(size) === 0) {
        if (target.delete(price)) changed = true;
      } else if (target.get(price) !== size) {
        target.set(price, size);
        changed = true;
      }
    }
    const nextBestBid = change.best_bid === undefined ? this.bestBid : decimal(change.best_bid);
    const nextBestAsk = change.best_ask === undefined ? this.bestAsk : decimal(change.best_ask);
    if (nextBestBid !== this.bestBid) changed = true;
    if (nextBestAsk !== this.bestAsk) changed = true;
    if (!changed) return false;

    this.snapshotCache = null;
    this.bestBid = nextBestBid;
    this.bestAsk = nextBestAsk;
    this.updatedAt = timestamp;
    if (this.bestBid === null || this.bestAsk === null) this.recomputeBest();
    return true;
  }

  private applyBestBidAsk(message: any): boolean {
    const nextBestBid = decimal(message.best_bid);
    const nextBestAsk = decimal(message.best_ask);
    if (nextBestBid === this.bestBid && nextBestAsk === this.bestAsk) return false;
    this.snapshotCache = null;
    this.bestBid = nextBestBid;
    this.bestAsk = nextBestAsk;
    this.updatedAt = Number(message.timestamp || Date.now());
    return true;
  }

  private recomputeBest(): void {
    this.bestBid = sortedLevels(this.bids, "desc")[0]?.priceNum ?? this.bestBid;
    this.bestAsk = sortedLevels(this.asks, "asc")[0]?.priceNum ?? this.bestAsk;
  }
}

function mapsEqual(a: Map<string, string>, b: Map<string, string>): boolean {
  if (a.size !== b.size) return false;
  for (const [key, value] of a) if (b.get(key) !== value) return false;
  return true;
}

function bestMapPrice(levels: Map<string, string>, side: "bid" | "ask"): number | null {
  const prices = [...levels.keys()].map(Number).filter(Number.isFinite);
  if (!prices.length) return null;
  return side === "bid" ? Math.max(...prices) : Math.min(...prices);
}

export class MarketBooks {
  private readonly booksByToken = new Map<string, AssetBook>();
  private readonly booksByOutcome: Record<"Up" | "Down", AssetBook>;

  constructor(tokens: { Up: string; Down: string }) {
    this.booksByOutcome = {
      Up: new AssetBook(tokens.Up, "Up"),
      Down: new AssetBook(tokens.Down, "Down"),
    };
    this.booksByToken.set(tokens.Up, this.booksByOutcome.Up);
    this.booksByToken.set(tokens.Down, this.booksByOutcome.Down);
  }

  apply(message: any): boolean {
    if (message.event_type === "price_change") {
      const timestamp = Number(message.timestamp || Date.now());
      let changed = false;
      for (const change of message.price_changes || []) {
        if (this.booksByToken.get(String(change.asset_id))?.applyPriceChangeUpdate(change, timestamp)) changed = true;
      }
      return changed;
    }
    const assetId = String(message.asset_id || "");
    return this.booksByToken.get(assetId)?.apply(message) ?? false;
  }

  byOutcome(outcome: "Up" | "Down"): AssetBook {
    return this.booksByOutcome[outcome];
  }

  snapshot(): Record<"Up" | "Down", BookSnapshot> {
    return {
      Up: this.byOutcome("Up").snapshot(),
      Down: this.byOutcome("Down").snapshot(),
    };
  }
}
