import { createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { polygon } from "viem/chains";

import { OnChainBalanceReader, type OnChainBalanceSnapshot } from "./balance.js";
import type { Config } from "./config.js";
import type { Btc5mMarket } from "./market.js";
import type { TradeSignal } from "./strategy.js";
import type { Logger } from "./logger.js";

export interface BalanceInfo {
  balance: number;
  allowance: number;
  clobBalance: number | null;
  onChain: OnChainBalanceSnapshot | null;
  raw: unknown;
}

export interface OrderResult {
  orderId: string | null;
  status: string | null;
  tradeIds: string[];
  raw: unknown;
}

export interface OrderShapeDiagnostics {
  maker: string | null;
  signer: string | null;
  signatureType: number | null;
  tokenId: string;
}

interface ApiCreds {
  key: string;
  secret: string;
  passphrase: string;
}

export class PolymarketTrader {
  private client: any = null;
  private sdk: any = null;
  private signer: any = null;
  private baseArgs: Record<string, unknown> = {};
  private apiCredsMode: "env" | "derived" | "none" = "none";
  private readonly balanceReader: OnChainBalanceReader;
  private cachedBalance: BalanceInfo = { balance: 0, allowance: 0, clobBalance: null, onChain: null, raw: null };

  constructor(
    private readonly config: Config,
    private readonly logger: Logger,
  ) {
    this.balanceReader = new OnChainBalanceReader(config, logger.child({ component: "balance" }));
  }

  async init(): Promise<void> {
    if (this.config.tradingMode === "paper") return;
    this.sdk = await import("@polymarket/clob-client-v2");
    const account = privateKeyToAccount(this.config.privateKey as `0x${string}`);
    const funderAddress = this.config.polymarketSignatureType === 0 ? null : this.config.depositWalletAddress;
    this.signer = createWalletClient({
      account,
      chain: polygon,
      transport: http(this.config.polygonRpcUrl),
    });

    this.baseArgs = {
      host: this.config.polymarketHost,
      chain: 137,
      signer: this.signer,
      signatureType: this.config.polymarketSignatureType,
    };
    if (funderAddress) this.baseArgs.funderAddress = funderAddress;
    if (this.config.polyBuilderCode) this.baseArgs.builderConfig = { builderCode: this.config.polyBuilderCode };

    const envCreds = this.envApiCreds();

    if (!this.config.polymarketForceDeriveApiCreds && envCreds) {
      this.configureClient(envCreds, "env", account.address, funderAddress);
    } else {
      try {
        await this.configureDerivedClient(account.address, funderAddress);
      } catch (error) {
        if (!envCreds) throw error;
        this.logger.warn("Derived Polymarket API credentials unavailable; falling back to env credentials", {
          error: (error as Error).message,
        });
        this.configureClient(envCreds, "env", account.address, funderAddress);
      }
    }

    this.cachedBalance = await this.refreshBalance();
  }

  async refreshBalance(): Promise<BalanceInfo> {
    if (this.config.tradingMode === "paper") {
      this.cachedBalance = { balance: 10_000, allowance: 10_000, clobBalance: 10_000, onChain: null, raw: null };
      return this.cachedBalance;
    }

    const onChain = await this.balanceReader.getPusdBalance();
    let raw: any;
    try {
      raw = await this.readClobBalanceAllowance();
    } catch (error) {
      if (this.apiCredsMode === "env" && isInvalidApiKeyError(error)) {
        this.logger.warn("Env Polymarket API credentials rejected; deriving credentials in memory and retrying CLOB auth");
        const account = privateKeyToAccount(this.config.privateKey as `0x${string}`);
        const funderAddress = this.config.polymarketSignatureType === 0 ? null : this.config.depositWalletAddress;
        await this.configureDerivedClient(account.address, funderAddress);
        try {
          raw = await this.readClobBalanceAllowance();
        } catch (retryError) {
          if (this.config.requireClobAllowance) throw retryError;
          this.logger.warn("Derived CLOB balance-allowance unavailable; continuing with on-chain pUSD balance", {
            error: (retryError as Error).message,
          });
          this.cachedBalance = { balance: onChain.pUsdBalance, allowance: 0, clobBalance: null, onChain, raw: { error: (retryError as Error).message } };
          return this.cachedBalance;
        }
      } else if (!this.config.requireClobAllowance) {
        this.logger.warn("CLOB balance-allowance unavailable; continuing with on-chain pUSD balance", {
          error: (error as Error).message,
        });
        this.cachedBalance = { balance: onChain.pUsdBalance, allowance: 0, clobBalance: null, onChain, raw: { error: (error as Error).message } };
        return this.cachedBalance;
      } else {
        throw error;
      }
    }
    if (raw?.error) {
      const status = raw?.status === undefined ? "unknown" : String(raw.status);
      const message = typeof raw.error === "string" ? raw.error : JSON.stringify(raw.error);
      throw new Error(`CLOB balance-allowance failed: status=${status} error=${message}`);
    }
    const rawAllowance = raw?.allowance ?? maxAllowance(raw?.allowances, this.config.pUsdDecimals);
    if (!raw || raw.balance === undefined || rawAllowance === undefined) {
      const status = raw?.status === undefined ? "unknown" : String(raw.status);
      const message = typeof raw?.error === "string" ? raw.error : JSON.stringify(raw?.error ?? raw);
      throw new Error(`CLOB balance-allowance failed: status=${status} error=${message}`);
    }
    const clobBalance = parsePusd(raw?.balance, this.config.pUsdDecimals);
    const allowance = parsePusd(rawAllowance, this.config.pUsdDecimals);
    if (this.config.requireClobAllowance && (clobBalance <= 0 || allowance <= 0)) {
      throw new Error(`CLOB balance-allowance is zero: balance=${clobBalance} allowance=${allowance}`);
    }
    this.cachedBalance = { balance: onChain.pUsdBalance, allowance, clobBalance, onChain, raw };
    return this.cachedBalance;
  }

  async refreshOnChainBalance(): Promise<BalanceInfo> {
    if (this.config.tradingMode === "paper") return this.refreshBalance();
    const onChain = await this.balanceReader.getPusdBalance();
    this.cachedBalance = {
      ...this.cachedBalance,
      balance: onChain.pUsdBalance,
      onChain,
    };
    return this.cachedBalance;
  }

  async prepareMarket(market: Btc5mMarket): Promise<void> {
    if (this.config.tradingMode === "paper") return;
    await Promise.allSettled([
      typeof this.client.resolveVersion === "function" ? this.client.resolveVersion() : Promise.resolve(),
      typeof this.client.getClobMarketInfo === "function" ? this.client.getClobMarketInfo(market.conditionId) : Promise.resolve(),
    ]);
  }

  async diagnoseBuyOrderShape(market: Btc5mMarket): Promise<OrderShapeDiagnostics | null> {
    if (this.config.tradingMode === "paper") return null;
    const { Side, OrderType } = this.sdk;
    const tokenId = market.outcomes.Up.tokenId;
    const order = await this.client.createMarketOrder(
      {
        tokenID: tokenId,
        side: Side.BUY,
        amount: Math.max(market.minOrderSize, 5),
        price: Number(market.tickSize),
        orderType: OrderType.FOK,
      },
      { tickSize: market.tickSize, negRisk: market.negRisk },
    );
    return {
      maker: typeof order?.maker === "string" ? order.maker : null,
      signer: typeof order?.signer === "string" ? order.signer : null,
      signatureType: typeof order?.signatureType === "number" ? order.signatureType : null,
      tokenId,
    };
  }

  private async readClobBalanceAllowance(): Promise<any> {
    await this.client.updateBalanceAllowance({ asset_type: this.sdk.AssetType.COLLATERAL });
    const raw = await this.client.getBalanceAllowance({ asset_type: this.sdk.AssetType.COLLATERAL });
    if (raw?.error) {
      const status = raw?.status === undefined ? "unknown" : String(raw.status);
      const message = typeof raw.error === "string" ? raw.error : JSON.stringify(raw.error);
      throw new Error(`CLOB balance-allowance failed: status=${status} error=${message}`);
    }
    return raw;
  }

  private configureClient(creds: ApiCreds, mode: "env" | "derived", signerAddress: string, funderAddress: string | null): void {
    const { ClobClient } = this.sdk;
    this.client = new ClobClient({ ...this.baseArgs, creds });
    this.apiCredsMode = mode;
    this.logger.info("Polymarket client configured", {
      apiCredsMode: mode,
      signerAddress,
      funderAddress,
      apiAuthAddress: this.apiAuthAddress(signerAddress, funderAddress),
      signatureType: this.config.polymarketSignatureType,
    });
  }

  private async configureDerivedClient(signerAddress: string, funderAddress: string | null): Promise<void> {
    const { ClobClient } = this.sdk;
    const tempClient = new ClobClient({
      host: this.config.polymarketHost,
      chain: 137,
      signer: this.signer,
    });
    const authAddress = this.apiAuthAddress(signerAddress, funderAddress);
    this.logger.info("Deriving Polymarket API credentials", {
      signerAddress,
      funderAddress,
      apiAuthAddress: authAddress,
      signatureType: this.config.polymarketSignatureType,
    });
    const derived = await this.deriveApiCreds(tempClient);
    this.configureClient(derived, "derived", signerAddress, funderAddress);
  }

  private envApiCreds(): ApiCreds | null {
    if (!this.config.polymarketApiKey || !this.config.polymarketApiSecret || !this.config.polymarketApiPassphrase) return null;
    return {
      key: this.config.polymarketApiKey,
      secret: this.config.polymarketApiSecret,
      passphrase: this.config.polymarketApiPassphrase,
    };
  }

  private apiAuthAddress(signerAddress: string, _funderAddress: string | null): string {
    return signerAddress;
  }

  private async deriveApiCreds(tempClient: any): Promise<ApiCreds> {
    const attempts: Array<[string, () => Promise<any>]> = [
      ["derive", () => tempClient.deriveApiKey()],
      ["create", () => tempClient.createApiKey()],
      ["derive_after_create", () => tempClient.deriveApiKey()],
    ];
    let lastError = "no response";
    for (const [operation, run] of attempts) {
      try {
        const creds = await run();
        if (isCompleteApiCreds(creds)) {
          this.logger.info("Polymarket API credential attempt succeeded", { operation });
          return creds;
        }
        lastError = summarizeCredentialError(creds);
        this.logger.warn("Polymarket API credential attempt returned incomplete credentials", {
          operation,
          reason: lastError,
        });
      } catch (error) {
        lastError = (error as Error).message;
        this.logger.warn("Polymarket API credential attempt failed", {
          operation,
          error: lastError,
        });
      }
    }
    throw new Error(`Polymarket API credential derivation returned an incomplete credential set: ${lastError}`);
  }

  balance(): BalanceInfo {
    return this.cachedBalance;
  }

  async buy(signal: TradeSignal, market: Btc5mMarket): Promise<OrderResult> {
    if (this.config.tradingMode === "paper") {
      return {
        orderId: `paper-${Date.now()}`,
        status: "paper_matched",
        tradeIds: [],
        raw: { signal },
      };
    }

    const { Side, OrderType } = this.sdk;
    const orderType = this.config.orderType === "FAK" ? OrderType.FAK : OrderType.FOK;
    const amount = Number(signal.notional.toFixed(6));
    const orderRequest = {
      tokenID: signal.tokenId,
      side: Side.BUY,
      amount,
      price: Number(signal.worstPrice.toFixed(pricePrecision(market.tickSize))),
      orderType,
      userUSDCBalance: this.config.tradingMode === "dry_run" ? Math.max(this.cachedBalance.balance, amount) : this.cachedBalance.balance,
      ...(this.config.polyBuilderCode ? { builderCode: this.config.polyBuilderCode } : {}),
    };
    const orderOptions = { tickSize: market.tickSize, negRisk: market.negRisk };

    if (this.config.tradingMode === "dry_run") {
      const signedOrder = await this.client.createMarketOrder(orderRequest, orderOptions);
      return {
        orderId: `dry-run-${Date.now()}`,
        status: "dry_run_not_posted",
        tradeIds: [],
        raw: { orderRequest, orderOptions, signedOrder },
      };
    }

    const response = await this.client.createAndPostMarketOrder(
      orderRequest,
      orderOptions,
      orderType,
    );
    assertOrderAccepted(response);
    return normalizeOrderResponse(response);
  }

  async sellShares(args: { tokenId: string; shares: number; worstPrice: number; market: Btc5mMarket }): Promise<OrderResult> {
    if (this.config.tradingMode === "paper") {
      return { orderId: `paper-sell-${Date.now()}`, status: "paper_matched", tradeIds: [], raw: args };
    }

    const { Side, OrderType } = this.sdk;
    const orderRequest = {
      tokenID: args.tokenId,
      side: Side.SELL,
      amount: Number(args.shares.toFixed(6)),
      price: Number(args.worstPrice.toFixed(pricePrecision(args.market.tickSize))),
      orderType: OrderType.FOK,
      ...(this.config.polyBuilderCode ? { builderCode: this.config.polyBuilderCode } : {}),
    };
    const orderOptions = { tickSize: args.market.tickSize, negRisk: args.market.negRisk };

    if (this.config.tradingMode === "dry_run") {
      const signedOrder = await this.client.createMarketOrder(orderRequest, orderOptions);
      return {
        orderId: `dry-run-sell-${Date.now()}`,
        status: "dry_run_not_posted",
        tradeIds: [],
        raw: { orderRequest, orderOptions, signedOrder },
      };
    }

    const response = await this.client.createAndPostMarketOrder(
      orderRequest,
      orderOptions,
      OrderType.FOK,
    );
    assertOrderAccepted(response);
    return normalizeOrderResponse(response);
  }

  async cancelMarketOrders(conditionId: string): Promise<void> {
    if (this.config.tradingMode !== "live") return;
    if (typeof this.client.cancelMarketOrders === "function") {
      await this.client.cancelMarketOrders({ market: conditionId });
    } else if (typeof this.client.cancelOrdersForMarket === "function") {
      await this.client.cancelOrdersForMarket(conditionId);
    }
  }
}

function normalizeOrderResponse(response: any): OrderResult {
  return {
    orderId: response?.orderID || response?.orderId || response?.id || null,
    status: response?.status || null,
    tradeIds: Array.isArray(response?.tradeIDs) ? response.tradeIDs : Array.isArray(response?.tradeIds) ? response.tradeIds : [],
    raw: response,
  };
}

function assertOrderAccepted(response: any): void {
  if (response?.error) {
    const message = typeof response.error === "string" ? response.error : JSON.stringify(response.error);
    throw new Error(`Polymarket order rejected: ${message}`);
  }
  if (response?.success === false) {
    throw new Error(`Polymarket order rejected: ${response?.errorMsg || response?.message || "success=false"}`);
  }
  const status = String(response?.status || "").toLowerCase();
  if (["failed", "failure", "canceled", "cancelled", "unmatched", "rejected"].includes(status)) {
    throw new Error(`Polymarket order not filled: status=${status}`);
  }
}

function isCompleteApiCreds(value: any): value is ApiCreds {
  return Boolean(value?.key && value?.secret && value?.passphrase);
}

function summarizeCredentialError(value: any): string {
  if (!value || typeof value !== "object") return "empty response";
  if (typeof value.error === "string") return value.error;
  if (value.status !== undefined) return `status=${String(value.status)}`;
  return "missing key, secret, or passphrase";
}

function isInvalidApiKeyError(error: unknown): boolean {
  const message = (error as Error).message?.toLowerCase() || "";
  return message.includes("401") || message.includes("invalid api key") || message.includes("unauthorized");
}

function parsePusd(value: unknown, decimals: number): number {
  if (typeof value === "number") return value;
  if (typeof value !== "string") return 0;
  if (value.includes(".")) return Number(value);
  const raw = Number(value);
  if (!Number.isFinite(raw)) return 0;
  return raw / 10 ** decimals;
}

function maxAllowance(value: unknown, decimals: number): number | undefined {
  if (!value || typeof value !== "object") return undefined;
  let max = 0;
  for (const allowance of Object.values(value as Record<string, unknown>)) {
    max = Math.max(max, parsePusd(allowance, decimals));
  }
  return max;
}

function pricePrecision(tickSize: string): number {
  const idx = tickSize.indexOf(".");
  return idx >= 0 ? tickSize.length - idx - 1 : 0;
}
