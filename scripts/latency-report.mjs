import fs from "node:fs";

const file = process.argv[2] || "logs/bot.jsonl";

if (!fs.existsSync(file)) {
  console.error(`Missing log file: ${file}`);
  process.exit(1);
}

const rows = fs
  .readFileSync(file, "utf8")
  .trim()
  .split(/\n+/)
  .map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      return null;
    }
  })
  .filter(Boolean);

const ticks = rows.filter((row) => row.message === "RTDS tick latency diagnostic");
const decisions = rows.filter((row) => row.message === "Decision latency diagnostic");
const noTrade = rows.filter((row) => row.message === "No trade decision");

function quantile(values, q) {
  const filtered = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!filtered.length) return null;
  return filtered[Math.min(filtered.length - 1, Math.floor((filtered.length - 1) * q))];
}

function stats(name, values) {
  const filtered = values.filter(Number.isFinite);
  return {
    name,
    n: filtered.length,
    min: quantile(filtered, 0),
    p50: quantile(filtered, 0.5),
    p75: quantile(filtered, 0.75),
    p90: quantile(filtered, 0.9),
    p95: quantile(filtered, 0.95),
    p99: quantile(filtered, 0.99),
    max: quantile(filtered, 1),
  };
}

function normalizeReason(reason) {
  return String(reason || "").replace(/^stale_chainlink_\d+ms$/, "stale_chainlink");
}

const reasons = noTrade.reduce((acc, row) => {
  const reason = normalizeReason(row.reason);
  acc[reason] = (acc[reason] || 0) + 1;
  return acc;
}, {});

const report = {
  file,
  rows: rows.length,
  ticks: ticks.length,
  decisions: decisions.length,
  noTrade: noTrade.length,
  tickStats: [
    stats("sourceAgeAtReceiveMs", ticks.map((row) => row.sourceAgeAtReceiveMs)),
    stats("polymarketInternalLatencyMs", ticks.map((row) => row.polymarketInternalLatencyMs)),
    stats("rtdsTransitMs", ticks.map((row) => row.rtdsTransitMs)),
  ],
  decisionStats: [
    stats("sourceAgeAtDecisionMs", decisions.map((row) => row.sourceAgeAtDecisionMs)),
    stats("receiveToDecisionMs", decisions.map((row) => row.receiveToDecisionMs)),
    stats("upBookAgeMs", decisions.map((row) => row.upBookAgeMs)),
    stats("downBookAgeMs", decisions.map((row) => row.downBookAgeMs)),
  ],
  noTradeReasons: Object.fromEntries(Object.entries(reasons).sort((a, b) => b[1] - a[1])),
};

console.log(JSON.stringify(report, null, 2));
