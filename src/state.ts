import fs from "node:fs";
import path from "node:path";

export interface TradeRecord {
  id: string;
  ts: number;
  mode: "paper" | "dry_run" | "live";
  marketSlug: string;
  conditionId: string;
  outcome: "Up" | "Down";
  tokenId: string;
  side: "BUY" | "SELL";
  shares: number;
  avgPrice: number;
  notional: number;
  fee: number;
  orderId?: string;
  tradeIds?: string[];
}

export interface PnlRecord {
  id: string;
  ts: number;
  marketSlug: string;
  conditionId: string;
  realizedPnl: number;
  outcome: "Up" | "Down";
  reason: string;
}

export interface BotStateData {
  stopped: boolean;
  stoppedAt: number | null;
  stopReason: string | null;
  stopLockVersion: number | null;
  stopLockPersistent: boolean | null;
  stopNotificationSentAt: number | null;
  startedAt: number | null;
  initialBankrollPusd: number | null;
  initialBankrollAt: number | null;
  lastTelegramUpdateId: number;
  trades: TradeRecord[];
  pnl: PnlRecord[];
}

const DEFAULT_STATE: BotStateData = {
  stopped: false,
  stoppedAt: null,
  stopReason: null,
  stopLockVersion: null,
  stopLockPersistent: null,
  stopNotificationSentAt: null,
  startedAt: null,
  initialBankrollPusd: null,
  initialBankrollAt: null,
  lastTelegramUpdateId: 0,
  trades: [],
  pnl: [],
};

export class BotState {
  private readonly file: string;
  private data: BotStateData;

  constructor(stateDir: string) {
    fs.mkdirSync(stateDir, { recursive: true });
    this.file = path.join(stateDir, "bot-state.json");
    this.data = this.load();
  }

  snapshot(): BotStateData {
    return structuredClone(this.data);
  }

  markStarted(): void {
    this.data.startedAt = Date.now();
    this.save();
  }

  setInitialBankroll(currentBalance: number): number {
    this.data.initialBankrollPusd = currentBalance;
    this.data.initialBankrollAt = Date.now();
    this.save();
    return currentBalance;
  }

  initialBankroll(): number | null {
    return this.data.initialBankrollPusd;
  }

  setStopped(reason: string, persistent = true): void {
    const isNewStop = !this.data.stopped || this.data.stopReason !== reason;
    this.data.stopped = true;
    this.data.stopLockVersion = 1;
    this.data.stopLockPersistent = persistent;
    if (isNewStop) {
      this.data.stoppedAt = Date.now();
      this.data.stopReason = reason;
      this.data.stopNotificationSentAt = null;
    }
    this.save();
  }

  clearStopped(): void {
    this.data.stopped = false;
    this.data.stoppedAt = null;
    this.data.stopReason = null;
    this.data.stopLockVersion = null;
    this.data.stopLockPersistent = null;
    this.data.stopNotificationSentAt = null;
    this.save();
  }

  isPersistentStopActive(): boolean {
    return this.data.stopped && this.data.stopLockVersion === 1 && this.data.stopLockPersistent === true;
  }

  claimStopNotification(): boolean {
    if (!this.data.stopped || this.data.stopNotificationSentAt !== null) return false;
    this.data.stopNotificationSentAt = Date.now();
    this.save();
    return true;
  }

  setTelegramUpdateId(updateId: number): void {
    this.data.lastTelegramUpdateId = Math.max(this.data.lastTelegramUpdateId, updateId);
    this.save();
  }

  addTrade(record: TradeRecord): void {
    this.data.trades.push(record);
    this.data.trades = this.data.trades.slice(-5000);
    this.save();
  }

  addPnl(record: PnlRecord): void {
    this.data.pnl.push(record);
    this.data.pnl = this.data.pnl.slice(-5000);
    this.save();
  }

  pnlLast24h(now = Date.now()): number {
    const cutoff = now - 24 * 60 * 60 * 1000;
    return this.data.pnl.filter((row) => row.ts >= cutoff).reduce((sum, row) => sum + row.realizedPnl, 0);
  }

  realizedPnlTotal(): number {
    return this.data.pnl.reduce((sum, row) => sum + row.realizedPnl, 0);
  }

  hasPnlForMarket(conditionId: string): boolean {
    return this.data.pnl.some((row) => row.conditionId === conditionId);
  }

  tradesForMarket(conditionId: string): TradeRecord[] {
    return this.data.trades.filter((trade) => trade.conditionId === conditionId);
  }

  openTradeCount(): number {
    const buys = this.data.trades.filter((trade) => trade.side === "BUY").length;
    const sells = this.data.trades.filter((trade) => trade.side === "SELL").length;
    return Math.max(0, buys - sells);
  }

  private load(): BotStateData {
    if (!fs.existsSync(this.file)) return structuredClone(DEFAULT_STATE);
    try {
      return { ...structuredClone(DEFAULT_STATE), ...JSON.parse(fs.readFileSync(this.file, "utf8")) };
    } catch {
      return structuredClone(DEFAULT_STATE);
    }
  }

  private save(): void {
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.file);
  }
}
