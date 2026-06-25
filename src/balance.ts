import { createPublicClient, formatUnits, http, isAddress, parseAbi } from "viem";
import { polygon } from "viem/chains";

import type { Config } from "./config.js";
import type { Logger } from "./logger.js";

export const POLYMARKET_PUSD_ADDRESS = "0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB";

const ERC20_BALANCE_ABI = parseAbi(["function balanceOf(address account) view returns (uint256)"]);

export interface OnChainBalanceSnapshot {
  walletAddress: string;
  tokenAddress: string;
  pUsdBalance: number;
  rawBalance: string;
  blockNumber: number;
  asOf: number;
  source: string;
}

export class OnChainBalanceReader {
  private readonly client;

  constructor(
    private readonly config: Config,
    private readonly logger: Logger,
  ) {
    this.client = createPublicClient({
      chain: polygon,
      transport: http(config.polygonRpcUrl),
    });
  }

  async getPusdBalance(): Promise<OnChainBalanceSnapshot> {
    const walletAddress = this.config.depositWalletAddress;
    if (!walletAddress || !isAddress(walletAddress)) {
      throw new Error("Invalid or missing DEPOSIT_WALLET_ADDRESS/EXECUTOR_FUNDER_ADDRESS for pUSD balance reader");
    }
    const tokenAddress = this.config.pUsdTokenAddress;
    if (!isAddress(tokenAddress)) {
      throw new Error(`Invalid PUSD_TOKEN_ADDRESS: ${tokenAddress}`);
    }

    const [rawBalance, blockNumber] = await Promise.all([
      this.withRetry("pUSD balanceOf", () =>
        this.client.readContract({
          address: tokenAddress,
          abi: ERC20_BALANCE_ABI,
          functionName: "balanceOf",
          args: [walletAddress],
        }),
      ),
      this.withRetry("getBlockNumber", () => this.client.getBlockNumber()),
    ]);

    const pUsdBalance = Number(formatUnits(rawBalance, this.config.pUsdDecimals));
    const snapshot = {
      walletAddress,
      tokenAddress,
      pUsdBalance,
      rawBalance: rawBalance.toString(),
      blockNumber: Number(blockNumber),
      asOf: Date.now(),
      source: "on-chain pUSD.balanceOf(DEPOSIT_WALLET_ADDRESS)",
    };
    this.logger.debug("On-chain pUSD balance read", {
      walletAddress,
      pUsdBalance,
      blockNumber: snapshot.blockNumber,
    });
    return snapshot;
  }

  private async withRetry<T>(label: string, fn: () => Promise<T>): Promise<T> {
    let lastError: unknown;
    const delays = [0, 200, 500, 1000];
    for (const delay of delays) {
      if (delay > 0) await sleep(delay);
      try {
        return await fn();
      } catch (error) {
        lastError = error;
        if (!isRetryableNetworkError(error)) break;
        this.logger.warn("Retryable RPC error", { label, error: (error as Error).message, retryDelayMs: delay });
      }
    }
    throw lastError;
  }
}

function isRetryableNetworkError(error: unknown): boolean {
  const message = (error as Error).message?.toLowerCase() || "";
  return [
    "timeout",
    "timed out",
    "econnreset",
    "econnrefused",
    "enotfound",
    "eai_again",
    "fetch failed",
    "failed to fetch",
    "network error",
    "429",
    "503",
    "502",
    "504",
    "rate limit",
  ].some((needle) => message.includes(needle));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
