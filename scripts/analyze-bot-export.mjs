import fs from "node:fs";
import path from "node:path";

const root = process.argv[2] || "imports/hetzner-v1";
const stateFile = findFile(root, "bot-state.json");
const logFiles = findFiles(root, (file) => file.endsWith(".jsonl") || file.endsWith(".log"));

if (!stateFile) {
  console.error(`No bot-state.json found under ${root}`);
  process.exit(1);
}

const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
const logs = readJsonlFiles(logFiles);
const tradeLogs = logs.filter((row) => row.message === "Trade submitted");
const noTradeLogs = logs.filter((row) => row.message === "No trade decision");
const sessions = logs.filter((row) => row.message === "Starting market session");

const tradesByCondition = groupBy(state.trades || [], (trade) => trade.conditionId);
const tradeLogByMarket = new Map();
for (const row of tradeLogs) {
  if (!tradeLogByMarket.has(row.market)) tradeLogByMarket.set(row.market, row);
}

const settled = [];
for (const pnl of state.pnl || []) {
  const trades = tradesByCondition.get(pnl.conditionId) || [];
  const buys = trades.filter((trade) => trade.side === "BUY");
  if (!buys.length) continue;
  const firstBuy = buys[0];
  const log = tradeLogByMarket.get(pnl.marketSlug) || null;
  const startMs = marketStartMs(pnl.marketSlug);
  settled.push({
    marketSlug: pnl.marketSlug,
    conditionId: pnl.conditionId,
    ts: pnl.ts,
    startMs,
    mode: firstBuy.mode,
    predicted: firstBuy.outcome,
    actual: pnl.outcome,
    win: firstBuy.outcome === pnl.outcome,
    pnl: Number(pnl.realizedPnl),
    notional: Number(firstBuy.notional),
    fee: Number(firstBuy.fee || 0),
    shares: Number(firstBuy.shares),
    avgPrice: Number(firstBuy.avgPrice),
    edge: Number(log?.edge),
    submittedAt: firstBuy.ts,
    secondsFromStart: startMs === null ? null : (firstBuy.ts - startMs) / 1000,
  });
}

const unmatchedTrades = (state.trades || []).filter((trade) => !state.pnl?.some((pnl) => pnl.conditionId === trade.conditionId));
const summary = {
  source: {
    root,
    stateFile,
    logFiles,
    firstLogTs: logs[0]?.ts || null,
    lastLogTs: logs.at(-1)?.ts || null,
  },
  counts: {
    sessions: sessions.length,
    stateTrades: state.trades?.length || 0,
    statePnl: state.pnl?.length || 0,
    settledTrades: settled.length,
    tradeLogs: tradeLogs.length,
    noTradeLogs: noTradeLogs.length,
    unmatchedTrades: unmatchedTrades.length,
  },
  state: {
    startedAt: state.startedAt ? new Date(state.startedAt).toISOString() : null,
    initialBankrollPusd: state.initialBankrollPusd ?? null,
    stopped: state.stopped,
    stopReason: state.stopReason,
  },
  allSettled: summarizeGroup(settled),
  byMode: summarizeBy(settled, (row) => row.mode),
  byPredictedOutcome: summarizeBy(settled, (row) => row.predicted),
  byActualOutcome: summarizeBy(settled, (row) => row.actual),
  byAvgPriceBucket: summarizeBy(settled, (row) => bucket(row.avgPrice, [0.4, 0.5, 0.6, 0.7, 0.8])),
  byEdgeBucket: summarizeBy(settled.filter((row) => Number.isFinite(row.edge)), (row) => bucket(row.edge, [0.03, 0.05, 0.1, 0.2, 0.4])),
  bySecondsFromStartBucket: summarizeBy(settled.filter((row) => Number.isFinite(row.secondsFromStart)), (row) =>
    bucket(row.secondsFromStart, [60, 90, 120, 150, 180, 210, 240, 270]),
  ),
  byDayUtc: summarizeBy(settled, (row) => new Date(row.ts).toISOString().slice(0, 10)),
  diagnostics: diagnosticFilters(settled),
  chronological: chronologicalStats(settled),
  noTradeReasons: topReasons(noTradeLogs),
  largestWins: settled.toSorted((a, b) => b.pnl - a.pnl).slice(0, 10).map(compactTrade),
  largestLosses: settled.toSorted((a, b) => a.pnl - b.pnl).slice(0, 10).map(compactTrade),
  unmatchedTrades: unmatchedTrades.slice(-10).map((trade) => ({
    marketSlug: trade.marketSlug,
    mode: trade.mode,
    outcome: trade.outcome,
    ts: new Date(trade.ts).toISOString(),
    notional: trade.notional,
    avgPrice: trade.avgPrice,
  })),
};

console.log(JSON.stringify(summary, null, 2));

function summarizeGroup(rows) {
  const pnls = rows.map((row) => row.pnl).filter(Number.isFinite);
  const notionals = rows.map((row) => row.notional).filter(Number.isFinite);
  const rois = rows.map((row) => (row.notional > 0 ? row.pnl / row.notional : NaN)).filter(Number.isFinite);
  const wins = rows.filter((row) => row.win).length;
  const totalPnl = sum(pnls);
  const tPnl = tTest(pnls);
  const tRoi = tTest(rois);
  return {
    n: rows.length,
    wins,
    losses: rows.length - wins,
    winRate: rows.length ? wins / rows.length : null,
    totalPnl,
    totalNotional: sum(notionals),
    avgNotional: mean(notionals),
    pnl: stats(pnls),
    roi: stats(rois),
    tStatPnl: tPnl.t,
    pValueTwoSidedNormalApproxPnl: tPnl.p,
    ci95MeanPnl: tPnl.ci95,
    tStatRoi: tRoi.t,
    pValueTwoSidedNormalApproxRoi: tRoi.p,
    ci95MeanRoi: tRoi.ci95,
    maxDrawdownPnl: maxDrawdown(pnls),
    profitFactor: profitFactor(pnls),
  };
}

function summarizeBy(rows, keyFn) {
  const groups = groupBy(rows, keyFn);
  return Object.fromEntries([...groups.entries()].sort(([a], [b]) => String(a).localeCompare(String(b))).map(([key, values]) => [key, summarizeGroup(values)]));
}

function chronologicalStats(rows) {
  const sorted = rows.toSorted((a, b) => a.ts - b.ts);
  const firstHalf = sorted.slice(0, Math.floor(sorted.length / 2));
  const secondHalf = sorted.slice(Math.floor(sorted.length / 2));
  const thirds = [
    sorted.slice(0, Math.floor(sorted.length / 3)),
    sorted.slice(Math.floor(sorted.length / 3), Math.floor((2 * sorted.length) / 3)),
    sorted.slice(Math.floor((2 * sorted.length) / 3)),
  ];
  return {
    firstTradeAt: sorted[0]?.ts ? new Date(sorted[0].ts).toISOString() : null,
    lastTradeAt: sorted.at(-1)?.ts ? new Date(sorted.at(-1).ts).toISOString() : null,
    firstHalf: summarizeGroup(firstHalf),
    secondHalf: summarizeGroup(secondHalf),
    thirds: thirds.map(summarizeGroup),
    cumulativePnlEnd: sum(sorted.map((row) => row.pnl)),
  };
}

function diagnosticFilters(rows) {
  const withEdge = rows.filter((row) => Number.isFinite(row.edge));
  const withTime = rows.filter((row) => Number.isFinite(row.secondsFromStart));
  const edgeBand = (min, max) => (row) => row.edge >= min && row.edge < max;
  const timeBand = (min, max) => (row) => row.secondsFromStart >= min && row.secondsFromStart < max;

  const namedFilters = {
    dryRunOnly: (row) => row.mode === "dry_run",
    liveOnly: (row) => row.mode === "live",
    predictedDown: (row) => row.predicted === "Down",
    predictedUp: (row) => row.predicted === "Up",
    edge_0_10_to_0_20: edgeBand(0.1, 0.2),
    edge_under_0_10: (row) => row.edge < 0.1,
    edge_0_20_plus: (row) => row.edge >= 0.2,
    seconds_60_to_90: timeBand(60, 90),
    seconds_90_to_120: timeBand(90, 120),
    seconds_120_to_180: timeBand(120, 180),
    seconds_180_plus: (row) => row.secondsFromStart >= 180,
    edge_0_10_to_0_20_seconds_90_to_120: (row) => edgeBand(0.1, 0.2)(row) && timeBand(90, 120)(row),
    edge_0_10_to_0_20_seconds_60_to_120: (row) => edgeBand(0.1, 0.2)(row) && timeBand(60, 120)(row),
    predictedDown_edge_0_10_to_0_20: (row) => row.predicted === "Down" && edgeBand(0.1, 0.2)(row),
    predictedUp_edge_0_10_to_0_20: (row) => row.predicted === "Up" && edgeBand(0.1, 0.2)(row),
  };

  return {
    named: Object.fromEntries(Object.entries(namedFilters).map(([name, fn]) => [name, summarizeGroup(rows.filter(fn))])),
    edgeByTime: summarizeBy(
      withEdge.filter((row) => Number.isFinite(row.secondsFromStart)),
      (row) => `${bucket(row.edge, [0.05, 0.1, 0.2, 0.4])}|${bucket(row.secondsFromStart, [90, 120, 180, 240])}`,
    ),
    edgeByPredicted: summarizeBy(withEdge, (row) => `${bucket(row.edge, [0.05, 0.1, 0.2, 0.4])}|${row.predicted}`),
    timeByPredicted: summarizeBy(withTime, (row) => `${bucket(row.secondsFromStart, [90, 120, 180, 240])}|${row.predicted}`),
  };
}

function compactTrade(row) {
  return {
    marketSlug: row.marketSlug,
    mode: row.mode,
    predicted: row.predicted,
    actual: row.actual,
    win: row.win,
    pnl: row.pnl,
    notional: row.notional,
    avgPrice: row.avgPrice,
    edge: Number.isFinite(row.edge) ? row.edge : null,
    secondsFromStart: Number.isFinite(row.secondsFromStart) ? row.secondsFromStart : null,
    ts: new Date(row.ts).toISOString(),
  };
}

function topReasons(rows) {
  const counts = {};
  for (const row of rows) {
    const reason = String(row.reason || "").replace(/^stale_chainlink_\d+ms$/, "stale_chainlink");
    counts[reason] = (counts[reason] || 0) + 1;
  }
  return Object.fromEntries(Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 30));
}

function bucket(value, thresholds) {
  if (!Number.isFinite(value)) return "unknown";
  for (const threshold of thresholds) if (value < threshold) return `<${threshold}`;
  return `>=${thresholds.at(-1)}`;
}

function stats(values) {
  const xs = values.filter(Number.isFinite).sort((a, b) => a - b);
  return {
    n: xs.length,
    min: quantile(xs, 0),
    p10: quantile(xs, 0.1),
    p25: quantile(xs, 0.25),
    mean: mean(xs),
    p50: quantile(xs, 0.5),
    p75: quantile(xs, 0.75),
    p90: quantile(xs, 0.9),
    max: quantile(xs, 1),
    stdev: stdev(xs),
  };
}

function tTest(values) {
  const xs = values.filter(Number.isFinite);
  const n = xs.length;
  if (n < 2) return { t: null, p: null, ci95: [null, null] };
  const m = mean(xs);
  const sd = stdev(xs);
  const se = sd / Math.sqrt(n);
  if (!Number.isFinite(se) || se === 0) return { t: null, p: null, ci95: [m, m] };
  const t = m / se;
  const p = 2 * (1 - normalCdf(Math.abs(t)));
  return { t, p, ci95: [m - 1.96 * se, m + 1.96 * se] };
}

function normalCdf(x) {
  return 0.5 * (1 + erf(x / Math.SQRT2));
}

function erf(x) {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const a1 = 0.254829592;
  const a2 = -0.284496736;
  const a3 = 1.421413741;
  const a4 = -1.453152027;
  const a5 = 1.061405429;
  const p = 0.3275911;
  const t = 1 / (1 + p * ax);
  const y = 1 - (((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t * Math.exp(-ax * ax));
  return sign * y;
}

function profitFactor(values) {
  const gains = values.filter((value) => value > 0).reduce((acc, value) => acc + value, 0);
  const losses = -values.filter((value) => value < 0).reduce((acc, value) => acc + value, 0);
  return losses === 0 ? null : gains / losses;
}

function maxDrawdown(values) {
  let equity = 0;
  let peak = 0;
  let dd = 0;
  for (const value of values) {
    equity += value;
    peak = Math.max(peak, equity);
    dd = Math.max(dd, peak - equity);
  }
  return dd;
}

function mean(values) {
  const xs = values.filter(Number.isFinite);
  return xs.length ? sum(xs) / xs.length : null;
}

function stdev(values) {
  const xs = values.filter(Number.isFinite);
  if (xs.length < 2) return null;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((acc, value) => acc + (value - m) ** 2, 0) / (xs.length - 1));
}

function quantile(sorted, q) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))];
}

function sum(values) {
  return values.filter(Number.isFinite).reduce((acc, value) => acc + value, 0);
}

function groupBy(values, keyFn) {
  const out = new Map();
  for (const value of values) {
    const key = keyFn(value);
    if (!out.has(key)) out.set(key, []);
    out.get(key).push(value);
  }
  return out;
}

function marketStartMs(slug) {
  const match = String(slug || "").match(/-(\d{10})$/);
  return match ? Number(match[1]) * 1000 : null;
}

function findFile(rootDir, name) {
  return findFiles(rootDir, (file) => path.basename(file) === name)[0] || null;
}

function findFiles(rootDir, predicate) {
  const out = [];
  walk(rootDir, (file) => {
    if (predicate(file)) out.push(file);
  });
  return out.sort();
}

function walk(target, onFile) {
  if (!fs.existsSync(target)) return;
  const stat = fs.statSync(target);
  if (stat.isFile()) {
    onFile(target);
    return;
  }
  if (!stat.isDirectory()) return;
  for (const entry of fs.readdirSync(target)) walk(path.join(target, entry), onFile);
}

function readJsonlFiles(files) {
  const rows = [];
  const seen = new Set();
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    for (const line of text.split(/\n+/)) {
      if (!line.trim().startsWith("{")) continue;
      try {
        const row = JSON.parse(line);
        const key = JSON.stringify(row);
        if (seen.has(key)) continue;
        seen.add(key);
        rows.push(row);
      } catch {
        // Ignore non-JSON docker log lines.
      }
    }
  }
  rows.sort((a, b) => String(a.ts || "").localeCompare(String(b.ts || "")));
  return rows;
}
