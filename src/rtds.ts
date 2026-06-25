import type { Config } from "./config.js";
import type { Logger } from "./logger.js";

export interface NormalizedPrice {
  source: "polymarket_rtds_chainlink" | "polymarket_rtds_binance";
  symbol: string;
  value: number;
  sourceTimestamp: number;
  rtdsMessageTimestamp: number | null;
  sourceAgeAtReceiveMs: number;
  polymarketInternalLatencyMs: number | null;
  rtdsTransitMs: number | null;
  receivedAt: number;
  receivedAtIso: string;
}

interface ReplicaState {
  id: number;
  ws: WebSocket | null;
  openedAt: number | null;
  connected: boolean;
  reconnectAttempt: number;
  firstDataSkipped: boolean;
  pingTimer: NodeJS.Timeout | null;
  lastMessageAt: number | null;
  lastAcceptedAt: number | null;
  lastSourceTimestamp: number | null;
  lastLatencyMs: number | null;
  jitterEmaMs: number;
  acceptedMessages: number;
}

export class RtdsPriceStream {
  private static readonly HISTORY_LIMIT = 1200;
  private static readonly DEDUP_LIMIT = 8000;

  private closed = false;
  private connectTimers: NodeJS.Timeout[] = [];
  private reaperTimer: NodeJS.Timeout | null = null;
  private listeners = new Set<(price: NormalizedPrice, raw: unknown) => void>();
  private chainlinkHistory: NormalizedPrice[] = [];
  private replicas = new Map<number, ReplicaState>();
  private suppressReconnect = new Set<number>();
  private seenTicks = new Map<string, number>();
  private respawnedAt: number[] = [];

  latestChainlink: NormalizedPrice | null = null;
  latestBinance: NormalizedPrice | null = null;

  status = {
    connected: false,
    activeReplicas: 0,
    targetReplicas: 0,
    connectionCount: 0,
    lastOpenAt: null as string | null,
    lastCloseAt: null as string | null,
    lastError: null as string | null,
    lastMessageAt: null as string | null,
    lastReapedReplica: null as number | null,
  };

  constructor(
    private readonly config: Config,
    private readonly logger: Logger,
  ) {
    this.status.targetReplicas = config.rtdsReplicaCount;
  }

  start(): void {
    this.closed = false;
    const count = Math.max(1, this.config.rtdsReplicaCount);
    for (let id = 0; id < count; id += 1) {
      this.scheduleConnect(id, staggerDelay(id, count, this.config.streamStartupStaggerMs));
    }
    this.startReaper();
  }

  onPrice(listener: (price: NormalizedPrice, raw: unknown) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  firstChainlinkAtOrAfter(sourceTimestamp: number): NormalizedPrice | null {
    return this.chainlinkHistory.find((price) => price.sourceTimestamp >= sourceTimestamp) || null;
  }

  close(): void {
    this.closed = true;
    for (const timer of this.connectTimers) clearTimeout(timer);
    this.connectTimers = [];
    if (this.reaperTimer) clearInterval(this.reaperTimer);
    this.reaperTimer = null;
    for (const replica of this.replicas.values()) this.closeReplica(replica);
    this.updateStatus();
  }

  private scheduleConnect(id: number, delayMs: number): void {
    const timer = setTimeout(() => this.connect(id), Math.max(0, delayMs));
    timer.unref();
    this.connectTimers.push(timer);
  }

  private connect(id: number): void {
    if (this.closed) return;
    const replica = freshReplica(id);
    this.replicas.set(id, replica);
    const ws = new WebSocket(this.config.rtdsWsUrl);
    replica.ws = ws;

    ws.addEventListener("open", () => {
      replica.connected = true;
      replica.openedAt = Date.now();
      replica.reconnectAttempt = 0;
      this.status.connectionCount += 1;
      this.status.lastOpenAt = new Date(replica.openedAt).toISOString();
      this.subscribe(ws);
      this.startPing(replica);
      this.updateStatus();
      this.logger.debug("RTDS replica connected", { replica: id });
    });

    ws.addEventListener("message", (event) => {
      replica.lastMessageAt = Date.now();
      this.status.lastMessageAt = new Date(replica.lastMessageAt).toISOString();
      this.handleMessage(replica, event.data);
    });

    ws.addEventListener("error", () => {
      this.status.lastError = "RTDS websocket error";
    });

    ws.addEventListener("close", () => {
      replica.connected = false;
      this.status.lastCloseAt = new Date().toISOString();
      this.stopPing(replica);
      this.updateStatus();
      if (!this.closed && !this.suppressReconnect.delete(replica.id)) this.scheduleReconnect(replica);
    });
  }

  private subscribe(ws: WebSocket): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    ws.send(
      JSON.stringify({
        action: "subscribe",
        subscriptions: [
          { topic: "crypto_prices_chainlink", type: "*", filters: "{\"symbol\":\"btc/usd\"}" },
          { topic: "crypto_prices", type: "update", filters: "{\"symbol\":\"btcusdt\"}" },
        ],
      }),
    );
  }

  private startPing(replica: ReplicaState): void {
    this.stopPing(replica);
    replica.pingTimer = setInterval(() => {
      if (replica.ws?.readyState === WebSocket.OPEN) replica.ws.send("PING");
    }, 5000);
    replica.pingTimer.unref();
  }

  private stopPing(replica: ReplicaState): void {
    if (replica.pingTimer) clearInterval(replica.pingTimer);
    replica.pingTimer = null;
  }

  private scheduleReconnect(replica: ReplicaState): void {
    replica.reconnectAttempt += 1;
    const delayMs = Math.min(10_000, 500 * 2 ** replica.reconnectAttempt);
    this.scheduleConnect(replica.id, delayMs);
  }

  private handleMessage(replica: ReplicaState, data: unknown): void {
    if (typeof data !== "string" || data === "PONG" || data === "ping" || data === "pong") return;
    let message: any;
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }
    if (!message.payload) return;
    if (this.config.streamDropFirstMessage && !replica.firstDataSkipped) {
      replica.firstDataSkipped = true;
      this.logger.debug("RTDS first data message skipped", { replica: replica.id });
      return;
    }
    replica.firstDataSkipped = true;

    const price = normalizePrice(message);
    if (!price) return;
    const key = `${price.source}:${price.symbol}:${price.sourceTimestamp}:${price.value}`;
    if (this.seenTicks.has(key)) return;
    this.rememberTick(key, price.receivedAt);
    this.recordReplicaAccept(replica, price);

    if (price.source === "polymarket_rtds_chainlink") {
      this.latestChainlink = price;
      this.chainlinkHistory.push(price);
      if (this.chainlinkHistory.length > RtdsPriceStream.HISTORY_LIMIT) {
        this.chainlinkHistory.splice(0, this.chainlinkHistory.length - RtdsPriceStream.HISTORY_LIMIT);
      }
    } else {
      this.latestBinance = price;
    }
    this.emit(price, message);
  }

  private rememberTick(key: string, receivedAt: number): void {
    this.seenTicks.set(key, receivedAt);
    if (this.seenTicks.size <= RtdsPriceStream.DEDUP_LIMIT) return;
    const cutoff = receivedAt - 60_000;
    for (const [seenKey, seenAt] of this.seenTicks) {
      if (seenAt < cutoff || this.seenTicks.size > RtdsPriceStream.DEDUP_LIMIT) this.seenTicks.delete(seenKey);
      if (this.seenTicks.size <= RtdsPriceStream.DEDUP_LIMIT) break;
    }
  }

  private recordReplicaAccept(replica: ReplicaState, price: NormalizedPrice): void {
    if (replica.lastAcceptedAt !== null && replica.lastSourceTimestamp !== null) {
      const observedInterval = price.receivedAt - replica.lastAcceptedAt;
      const sourceInterval = price.sourceTimestamp - replica.lastSourceTimestamp;
      const jitter = Math.abs(observedInterval - sourceInterval);
      replica.jitterEmaMs = replica.jitterEmaMs === 0 ? jitter : replica.jitterEmaMs * 0.8 + jitter * 0.2;
    }
    replica.lastAcceptedAt = price.receivedAt;
    replica.lastSourceTimestamp = price.sourceTimestamp;
    replica.lastLatencyMs = price.sourceAgeAtReceiveMs;
    replica.acceptedMessages += 1;
  }

  private startReaper(): void {
    if (this.config.rtdsReplicaCount <= 1 || this.config.streamReaperIntervalMs <= 0) return;
    this.reaperTimer = setInterval(() => this.reapSlowReplicas(), this.config.streamReaperIntervalMs);
    this.reaperTimer.unref();
  }

  private reapSlowReplicas(): void {
    if (this.closed) return;
    const now = Date.now();
    const connected = [...this.replicas.values()].filter((replica) => replica.connected && replica.openedAt !== null);
    if (connected.length <= 1) return;

    this.respawnedAt = this.respawnedAt.filter((ts) => now - ts < 60_000);
    const remainingBudget = Math.max(0, this.config.streamReaperMaxPerMinute - this.respawnedAt.length);
    if (remainingBudget <= 0) return;

    const eligible = connected.filter((replica) => now - (replica.openedAt || now) >= this.config.streamJitterGraceMs);
    if (!eligible.length) return;

    const reapCount = Math.min(
      remainingBudget,
      Math.max(1, Math.floor(connected.length * this.config.streamReaperSlowestFraction)),
      Math.max(1, this.config.streamReaperMaxPerCycle),
    );

    const slowest = eligible
      .map((replica) => ({ replica, score: this.replicaScore(replica, now) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, reapCount);

    for (const { replica, score } of slowest) {
      this.status.lastReapedReplica = replica.id;
      this.respawnedAt.push(now);
      this.logger.debug("RTDS replica reaped", { replica: replica.id, score, jitterEmaMs: replica.jitterEmaMs, lastLatencyMs: replica.lastLatencyMs });
      this.suppressReconnect.add(replica.id);
      this.closeReplica(replica);
      this.scheduleConnect(replica.id, staggerDelay(replica.id, this.config.rtdsReplicaCount, this.config.streamStartupStaggerMs));
    }
  }

  private replicaScore(replica: ReplicaState, now: number): number {
    const latency = replica.lastLatencyMs ?? 10_000;
    const idlePenalty = replica.lastMessageAt === null ? 10_000 : Math.max(0, now - replica.lastMessageAt - 2000);
    return latency + replica.jitterEmaMs * 2 + idlePenalty;
  }

  private closeReplica(replica: ReplicaState): void {
    this.stopPing(replica);
    try {
      replica.ws?.close();
    } catch {
      // Best-effort close.
    }
    replica.connected = false;
  }

  private updateStatus(): void {
    const active = [...this.replicas.values()].filter((replica) => replica.connected).length;
    this.status.connected = active > 0;
    this.status.activeReplicas = active;
  }

  private emit(price: NormalizedPrice, raw: unknown): void {
    for (const listener of this.listeners) listener(price, raw);
  }
}

function freshReplica(id: number): ReplicaState {
  return {
    id,
    ws: null,
    openedAt: null,
    connected: false,
    reconnectAttempt: 0,
    firstDataSkipped: false,
    pingTimer: null,
    lastMessageAt: null,
    lastAcceptedAt: null,
    lastSourceTimestamp: null,
    lastLatencyMs: null,
    jitterEmaMs: 0,
    acceptedMessages: 0,
  };
}

function normalizePrice(message: any): NormalizedPrice | null {
  const payload = message.payload;
  const latestPoint = Array.isArray(payload.data) ? payload.data.at(-1) : null;
  const value = Number(latestPoint?.value ?? payload.value);
  const sourceTimestamp = Number(latestPoint?.timestamp ?? payload.timestamp);
  const rtdsMessageTimestamp = Number(message.timestamp);
  if (!Number.isFinite(value) || !Number.isFinite(sourceTimestamp)) return null;

  const receivedAt = Date.now();
  const normalizedRtdsMessageTimestamp = Number.isFinite(rtdsMessageTimestamp) ? rtdsMessageTimestamp : null;
  const latencyFields = {
    rtdsMessageTimestamp: normalizedRtdsMessageTimestamp,
    sourceAgeAtReceiveMs: receivedAt - sourceTimestamp,
    polymarketInternalLatencyMs: normalizedRtdsMessageTimestamp === null ? null : normalizedRtdsMessageTimestamp - sourceTimestamp,
    rtdsTransitMs: normalizedRtdsMessageTimestamp === null ? null : receivedAt - normalizedRtdsMessageTimestamp,
    receivedAt,
    receivedAtIso: new Date(receivedAt).toISOString(),
  };

  if (payload.symbol === "btc/usd") {
    return {
      source: "polymarket_rtds_chainlink",
      symbol: payload.symbol,
      value,
      sourceTimestamp,
      ...latencyFields,
    };
  }
  if (payload.symbol === "btcusdt") {
    return {
      source: "polymarket_rtds_binance",
      symbol: payload.symbol,
      value,
      sourceTimestamp,
      ...latencyFields,
    };
  }
  return null;
}

function staggerDelay(id: number, count: number, spreadMs: number): number {
  if (count <= 1 || spreadMs <= 0) return 0;
  return Math.floor((id * spreadMs) / count);
}
