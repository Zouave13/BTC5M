export const MARKET_INTERVAL_MS = 5 * 60 * 1000;

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new Error("aborted"));
      },
      { once: true },
    );
  });
}

export function currentMarketStartMs(now = Date.now()): number {
  return Math.floor(now / MARKET_INTERVAL_MS) * MARKET_INTERVAL_MS;
}

export function marketSlugFromStartMs(startMs: number): string {
  return `btc-updown-5m-${Math.floor(startMs / 1000)}`;
}

export function iso(ms: number): string {
  return new Date(ms).toISOString();
}

export function secondsFromStart(startMs: number, now = Date.now()): number {
  return (now - startMs) / 1000;
}
