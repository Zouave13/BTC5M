import type { Config } from "./config.js";
import type { Btc5mMarket } from "./market.js";
import { MarketBooks } from "./orderbook.js";
import type { Logger } from "./logger.js";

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
  lastEventTimestamp: number | null;
  jitterEmaMs: number;
  acceptedMessages: number;
}

export interface ClobQualityGateStatus {
  ok: boolean;
  pending: boolean;
  reason: string;
  counts: Record<"Up" | "Down", number>;
  maxJump: Record<"Up" | "Down", number>;
  startedEarlyEnough: boolean;
}

export class ClobMarketStream {
  private static readonly DEDUP_LIMIT = 12000;

  private closed = false;
  private connectTimers: NodeJS.Timeout[] = [];
  private reaperTimer: NodeJS.Timeout | null = null;
  private replicas = new Map<number, ReplicaState>();
  private suppressReconnect = new Set<number>();
  private seenMessages = new Map<string, number>();
  private respawnedAt: number[] = [];
  private readonly updateListeners = new Set<() => void>();
  private readonly latestTimestampByToken = new Map<string, number>();
  private readonly warmupMidByToken = new Map<string, number>();
  private readonly qualityLastMidByToken = new Map<string, number>();
  private readonly qualityCountsByToken = new Map<string, number>();
  private readonly qualityMaxJumpByToken = new Map<string, number>();
  private firstReplicaStartedAt: number | null = null;
  private lastStaleRejectLogAt = 0;
  private staleRejectsSuppressed = 0;

  readonly books: MarketBooks;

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
    resolvedOutcome: null as string | null,
    staleRejected: 0,
    duplicateRejected: 0,
    firstMessagesSkipped: 0,
  };

  constructor(
    private readonly config: Config,
    private readonly market: Btc5mMarket,
    private readonly logger: Logger,
  ) {
    this.status.targetReplicas = config.clobReplicaCount;
    this.books = new MarketBooks({
      Up: market.outcomes.Up.tokenId,
      Down: market.outcomes.Down.tokenId,
    });
  }

  start(): void {
    if (this.firstReplicaStartedAt === null) this.firstReplicaStartedAt = Date.now();
    this.closed = false;
    const count = Math.max(1, this.config.clobReplicaCount);
    for (let id = 0; id < count; id += 1) {
      this.scheduleConnect(id, staggerDelay(id, count, this.config.streamStartupStaggerMs));
    }
    this.startReaper();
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

  onUpdate(listener: () => void): () => void {
    this.updateListeners.add(listener);
    return () => this.updateListeners.delete(listener);
  }

  qualityGateStatus(now = Date.now()): ClobQualityGateStatus {
    const counts = {
      Up: this.qualityCountsByToken.get(this.market.outcomes.Up.tokenId) || 0,
      Down: this.qualityCountsByToken.get(this.market.outcomes.Down.tokenId) || 0,
    };
    const maxJump = {
      Up: this.qualityMaxJumpByToken.get(this.market.outcomes.Up.tokenId) || 0,
      Down: this.qualityMaxJumpByToken.get(this.market.outcomes.Down.tokenId) || 0,
    };
    if (!this.config.clobQualityGate) {
      return { ok: true, pending: false, reason: "disabled", counts, maxJump, startedEarlyEnough: true };
    }
    if (now < this.market.startMs) {
      return { ok: false, pending: true, reason: "pending", counts, maxJump, startedEarlyEnough: this.startedEarlyEnough() };
    }
    const startedEarlyEnough = this.startedEarlyEnough();
    if (!startedEarlyEnough) {
      return { ok: false, pending: false, reason: "insufficient_warmup", counts, maxJump, startedEarlyEnough };
    }
    if (counts.Up < this.config.clobQualityMinTicksPerToken || counts.Down < this.config.clobQualityMinTicksPerToken) {
      return { ok: false, pending: false, reason: "insufficient_warmup_ticks", counts, maxJump, startedEarlyEnough };
    }
    if (maxJump.Up > this.config.clobQualityMaxJump || maxJump.Down > this.config.clobQualityMaxJump) {
      return { ok: false, pending: false, reason: "warmup_jump_too_large", counts, maxJump, startedEarlyEnough };
    }
    return { ok: true, pending: false, reason: "ok", counts, maxJump, startedEarlyEnough };
  }

  private startedEarlyEnough(): boolean {
    return this.firstReplicaStartedAt !== null && this.firstReplicaStartedAt <= this.market.startMs - this.config.streamWarmupMs;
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
    const ws = new WebSocket(this.config.clobWsUrl);
    replica.ws = ws;

    ws.addEventListener("open", () => {
      replica.connected = true;
      replica.openedAt = Date.now();
      replica.reconnectAttempt = 0;
      this.status.connectionCount += 1;
      this.status.lastOpenAt = new Date(replica.openedAt).toISOString();
      ws.send(
        JSON.stringify({
          type: "market",
          assets_ids: [this.market.outcomes.Up.tokenId, this.market.outcomes.Down.tokenId],
          custom_feature_enabled: true,
        }),
      );
      this.startPing(replica);
      this.updateStatus();
      this.logger.debug("CLOB market replica connected", { slug: this.market.slug, replica: id });
    });

    ws.addEventListener("message", (event) => {
      replica.lastMessageAt = Date.now();
      this.status.lastMessageAt = new Date(replica.lastMessageAt).toISOString();
      this.handleMessage(replica, event.data);
    });

    ws.addEventListener("error", () => {
      this.status.lastError = "CLOB market websocket error";
    });

    ws.addEventListener("close", () => {
      replica.connected = false;
      this.status.lastCloseAt = new Date().toISOString();
      this.stopPing(replica);
      this.updateStatus();
      if (!this.closed && !this.suppressReconnect.delete(replica.id)) this.scheduleReconnect(replica);
    });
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
    let parsed: any;
    try {
      parsed = JSON.parse(data);
    } catch {
      return;
    }
    const messages = Array.isArray(parsed) ? parsed : [parsed];
    if (!messages.length) return;
    if (this.config.streamDropFirstMessage && !replica.firstDataSkipped) {
      replica.firstDataSkipped = true;
      this.status.firstMessagesSkipped += 1;
      this.logger.debug("CLOB first data message skipped", { replica: replica.id, slug: this.market.slug });
      return;
    }
    replica.firstDataSkipped = true;

    let changed = false;
    for (const message of messages) {
      if (message.event_type === "market_resolved") {
        this.status.resolvedOutcome = message.winning_outcome || null;
        changed = true;
        continue;
      }

      const now = Date.now();
      const key = messageKey(message);
      if (this.seenMessages.has(key)) {
        this.status.duplicateRejected += 1;
        continue;
      }
      this.rememberMessage(key, now);
      if (this.rejectStaleMessage(message, now)) continue;

      const affectedTokens = touchedTokenIds(message, this.market);
      const eventTimestamp = eventTimestampMs(message);
      if (this.books.apply(message)) {
        changed = true;
        this.recordReplicaAccept(replica, eventTimestamp, now);
        for (const tokenId of affectedTokens) {
          if (eventTimestamp !== null) this.latestTimestampByToken.set(tokenId, eventTimestamp);
          this.recordAcceptedTokenUpdate(tokenId, now);
        }
      }
    }
    if (changed) {
      for (const listener of this.updateListeners) listener();
    }
  }

  private rememberMessage(key: string, now: number): void {
    this.seenMessages.set(key, now);
    if (this.seenMessages.size <= ClobMarketStream.DEDUP_LIMIT) return;
    const cutoff = now - 60_000;
    for (const [seenKey, seenAt] of this.seenMessages) {
      if (seenAt < cutoff || this.seenMessages.size > ClobMarketStream.DEDUP_LIMIT) this.seenMessages.delete(seenKey);
      if (this.seenMessages.size <= ClobMarketStream.DEDUP_LIMIT) break;
    }
  }

  private rejectStaleMessage(message: any, now: number): boolean {
    const eventTimestamp = eventTimestampMs(message);
    for (const tokenId of touchedTokenIds(message, this.market)) {
      const latest = this.latestTimestampByToken.get(tokenId);
      if (eventTimestamp !== null && latest !== undefined && eventTimestamp < latest) {
        this.logStaleRejected("older_event_timestamp", { tokenId, eventTimestamp, latest });
        return true;
      }

      const candidateMid = messageMidForToken(message, tokenId);
      const warmupMid = this.warmupMidByToken.get(tokenId);
      if (
        candidateMid !== null &&
        warmupMid !== undefined &&
        now >= this.market.startMs &&
        this.config.clobStaleGuardMaxJump > 0 &&
        (message.event_type === "book" || message.event_type === "best_bid_ask") &&
        Math.abs(candidateMid - warmupMid) > this.config.clobStaleGuardMaxJump
      ) {
        this.logStaleRejected("jump_from_warmup_reference", {
          tokenId,
          candidateMid,
          warmupMid,
          jump: Math.abs(candidateMid - warmupMid),
        });
        return true;
      }
    }
    return false;
  }

  private logStaleRejected(reason: string, data: Record<string, unknown>): void {
    this.status.staleRejected += 1;
    const now = Date.now();
    if (now - this.lastStaleRejectLogAt < 1000) {
      this.staleRejectsSuppressed += 1;
      return;
    }
    const suppressed = this.staleRejectsSuppressed;
    this.staleRejectsSuppressed = 0;
    this.lastStaleRejectLogAt = now;
    this.logger.info("STALE TICK REJECTED", { reason, suppressed, ...data });
  }

  private recordReplicaAccept(replica: ReplicaState, eventTimestamp: number | null, receivedAt: number): void {
    if (eventTimestamp !== null && replica.lastAcceptedAt !== null && replica.lastEventTimestamp !== null) {
      const observedInterval = receivedAt - replica.lastAcceptedAt;
      const eventInterval = eventTimestamp - replica.lastEventTimestamp;
      const jitter = Math.abs(observedInterval - eventInterval);
      replica.jitterEmaMs = replica.jitterEmaMs === 0 ? jitter : replica.jitterEmaMs * 0.8 + jitter * 0.2;
    }
    replica.lastAcceptedAt = receivedAt;
    replica.lastEventTimestamp = eventTimestamp;
    replica.acceptedMessages += 1;
  }

  private recordAcceptedTokenUpdate(tokenId: string, now: number): void {
    const mid = this.currentMid(tokenId);
    if (mid === null) return;
    if (now < this.market.startMs) this.warmupMidByToken.set(tokenId, mid);
    if (now < this.market.startMs - this.config.clobQualityWindowMs || now > this.market.startMs) return;

    this.qualityCountsByToken.set(tokenId, (this.qualityCountsByToken.get(tokenId) || 0) + 1);
    const lastMid = this.qualityLastMidByToken.get(tokenId);
    if (lastMid !== undefined) {
      const jump = Math.abs(mid - lastMid);
      this.qualityMaxJumpByToken.set(tokenId, Math.max(this.qualityMaxJumpByToken.get(tokenId) || 0, jump));
    }
    this.qualityLastMidByToken.set(tokenId, mid);
  }

  private currentMid(tokenId: string): number | null {
    const snapshot =
      tokenId === this.market.outcomes.Up.tokenId
        ? this.books.byOutcome("Up").snapshot()
        : tokenId === this.market.outcomes.Down.tokenId
          ? this.books.byOutcome("Down").snapshot()
          : null;
    if (!snapshot || snapshot.bestBid === null || snapshot.bestAsk === null) return null;
    return (snapshot.bestBid + snapshot.bestAsk) / 2;
  }

  private startReaper(): void {
    if (this.config.clobReplicaCount <= 1 || this.config.streamReaperIntervalMs <= 0) return;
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
      this.logger.debug("CLOB replica reaped", { replica: replica.id, score, jitterEmaMs: replica.jitterEmaMs });
      this.suppressReconnect.add(replica.id);
      this.closeReplica(replica);
      this.scheduleConnect(replica.id, staggerDelay(replica.id, this.config.clobReplicaCount, this.config.streamStartupStaggerMs));
    }
  }

  private replicaScore(replica: ReplicaState, now: number): number {
    const idlePenalty = replica.lastMessageAt === null ? 10_000 : Math.max(0, now - replica.lastMessageAt - 2000);
    return replica.jitterEmaMs * 2 + idlePenalty;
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
    lastEventTimestamp: null,
    jitterEmaMs: 0,
    acceptedMessages: 0,
  };
}

function touchedTokenIds(message: any, market: Btc5mMarket): string[] {
  if (message.event_type === "price_change") {
    return Array.from(new Set<string>((message.price_changes || []).map((change: any) => String(change.asset_id)))).filter(Boolean);
  }
  const assetId = String(message.asset_id || "");
  if (assetId) return [assetId];
  return [market.outcomes.Up.tokenId, market.outcomes.Down.tokenId];
}

function messageMidForToken(message: any, tokenId: string): number | null {
  if (String(message.asset_id || "") !== tokenId) return null;
  if (message.event_type === "book") {
    const bestBid = bestLevel(message.bids, "bid");
    const bestAsk = bestLevel(message.asks, "ask");
    return bestBid === null || bestAsk === null ? null : (bestBid + bestAsk) / 2;
  }
  if (message.event_type === "best_bid_ask") {
    const bestBid = Number(message.best_bid);
    const bestAsk = Number(message.best_ask);
    return Number.isFinite(bestBid) && Number.isFinite(bestAsk) ? (bestBid + bestAsk) / 2 : null;
  }
  return null;
}

function bestLevel(levels: any[], side: "bid" | "ask"): number | null {
  const prices = (levels || []).map((level) => Number(level.price)).filter(Number.isFinite);
  if (!prices.length) return null;
  return side === "bid" ? Math.max(...prices) : Math.min(...prices);
}

function eventTimestampMs(message: any): number | null {
  const raw = Number(message.timestamp);
  if (!Number.isFinite(raw)) return null;
  return raw < 10_000_000_000 ? raw * 1000 : raw;
}

function messageKey(message: any): string {
  if (message.event_type === "price_change") {
    const timestamp = String(message.timestamp || "");
    const changes = (message.price_changes || [])
      .map((change: any) =>
        [
          change.asset_id,
          change.side,
          change.price,
          change.size,
          change.best_bid,
          change.best_ask,
        ].map(canonicalValue).join(":"),
      )
      .sort()
      .join("|");
    return `price_change:${timestamp}:${changes}`;
  }
  if (message.event_type === "book") {
    return [
      "book",
      canonicalValue(message.asset_id),
      canonicalValue(message.timestamp),
      canonicalValue(message.tick_size),
      canonicalLevels(message.bids),
      canonicalLevels(message.asks),
    ].join(":");
  }
  if (message.event_type === "best_bid_ask") {
    return [
      "best_bid_ask",
      canonicalValue(message.asset_id),
      canonicalValue(message.timestamp),
      canonicalValue(message.best_bid),
      canonicalValue(message.best_ask),
    ].join(":");
  }
  if (message.event_type === "tick_size_change") {
    return [
      "tick_size_change",
      canonicalValue(message.asset_id),
      canonicalValue(message.timestamp),
      canonicalValue(message.old_tick_size),
      canonicalValue(message.new_tick_size),
    ].join(":");
  }
  return JSON.stringify(message);
}

function canonicalValue(value: unknown): string {
  return value === undefined || value === null ? "" : String(value);
}

function canonicalLevels(levels: any[]): string {
  return (levels || [])
    .map((level) => `${canonicalValue(level.price)}=${canonicalValue(level.size)}`)
    .sort()
    .join(",");
}

function staggerDelay(id: number, count: number, spreadMs: number): number {
  if (count <= 1 || spreadMs <= 0) return 0;
  return Math.floor((id * spreadMs) / count);
}
