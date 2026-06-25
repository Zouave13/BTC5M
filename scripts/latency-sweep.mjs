import "dotenv/config";

import { loadConfig } from "../dist/config.js";
import { ClobMarketStream } from "../dist/clob-stream.js";
import { Logger } from "../dist/logger.js";
import { discoverBtc5mMarket } from "../dist/market.js";
import { RtdsPriceStream } from "../dist/rtds.js";
import { currentMarketStartMs } from "../dist/time.js";

const counts = (process.env.SWEEP_REPLICAS || "1,2,4,8,16,32")
  .split(",")
  .map((value) => Number.parseInt(value.trim(), 10))
  .filter((value) => Number.isFinite(value) && value > 0);
const seconds = Number(process.env.SWEEP_SECONDS || 30);
const target = process.env.SWEEP_TARGET || "both";
const settleMs = Number(process.env.SWEEP_SETTLE_MS || 1000);

if (!counts.length) {
  console.error("No valid replica counts in SWEEP_REPLICAS");
  process.exit(1);
}

const logger = new Logger("error");
const report = {
  startedAt: new Date().toISOString(),
  seconds,
  target,
  counts,
  rtds: [],
  clob: [],
};

for (const count of counts) {
  if (target === "both" || target === "rtds") {
    report.rtds.push(await runRtds(count));
    await sleep(settleMs);
  }
  if (target === "both" || target === "clob") {
    report.clob.push(await runClob(count));
    await sleep(settleMs);
  }
}

report.finishedAt = new Date().toISOString();
console.log(JSON.stringify(report, null, 2));

async function runRtds(count) {
  process.env.RTDS_REPLICA_COUNT = String(count);
  const config = loadConfig();
  const stream = new RtdsPriceStream(config, logger.child({ component: "rtds-sweep" }));
  const chainlinkAges = [];
  const transit = [];
  const internal = [];
  const receiveToEmit = [];

  const off = stream.onPrice((price) => {
    if (price.source !== "polymarket_rtds_chainlink") return;
    const now = Date.now();
    chainlinkAges.push(price.sourceAgeAtReceiveMs);
    if (price.rtdsTransitMs !== null) transit.push(price.rtdsTransitMs);
    if (price.polymarketInternalLatencyMs !== null) internal.push(price.polymarketInternalLatencyMs);
    receiveToEmit.push(now - price.receivedAt);
  });

  stream.start();
  await sleep(seconds * 1000);
  off();
  stream.close();

  return {
    replicas: count,
    ticks: chainlinkAges.length,
    connectionCount: stream.status.connectionCount,
    activeAtEnd: stream.status.activeReplicas,
    sourceAgeAtReceiveMs: stats(chainlinkAges),
    rtdsTransitMs: stats(transit),
    polymarketInternalLatencyMs: stats(internal),
    receiveToEmitMs: stats(receiveToEmit),
  };
}

async function runClob(count) {
  process.env.CLOB_REPLICA_COUNT = String(count);
  process.env.CLOB_QUALITY_GATE = "false";
  const config = loadConfig();
  const market = await discoverBtc5mMarket(currentMarketStartMs(), config);
  const stream = new ClobMarketStream(config, market, logger.child({ component: "clob-sweep", market: market.slug }));
  const upAges = [];
  const downAges = [];
  let updates = 0;

  const off = stream.onUpdate(() => {
    updates += 1;
    const now = Date.now();
    const snapshot = stream.books.snapshot();
    if (snapshot.Up.updatedAt !== null) upAges.push(Math.max(0, now - snapshot.Up.updatedAt));
    if (snapshot.Down.updatedAt !== null) downAges.push(Math.max(0, now - snapshot.Down.updatedAt));
  });

  stream.start();
  await sleep(seconds * 1000);
  off();
  stream.close();

  return {
    replicas: count,
    market: market.slug,
    updates,
    connectionCount: stream.status.connectionCount,
    activeAtEnd: stream.status.activeReplicas,
    staleRejected: stream.status.staleRejected,
    duplicateRejected: stream.status.duplicateRejected,
    firstMessagesSkipped: stream.status.firstMessagesSkipped,
    upBookAgeMs: stats(upAges),
    downBookAgeMs: stats(downAges),
  };
}

function stats(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) {
    return { n: 0, min: null, p50: null, p75: null, p90: null, p95: null, p99: null, max: null };
  }
  return {
    n: sorted.length,
    min: quantile(sorted, 0),
    p50: quantile(sorted, 0.5),
    p75: quantile(sorted, 0.75),
    p90: quantile(sorted, 0.9),
    p95: quantile(sorted, 0.95),
    p99: quantile(sorted, 0.99),
    max: quantile(sorted, 1),
  };
}

function quantile(sorted, q) {
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))];
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
