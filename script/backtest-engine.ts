/**
 * Walk-forward backtest of the live Node QuantEdge candle engine.
 *
 *   npx tsx script/backtest-engine.ts PAXGUSDT 1m 5000
 *   npx tsx script/backtest-engine.ts BTCUSDT 5m 3000
 *   npx tsx script/backtest-engine.ts BTCUSDT 1m 0 --file=./klines.json   (offline: Binance kline array JSON)
 *
 * For every historical bar it feeds ONLY the past 120 closed bars to the same
 * evalCandleWindowDir() used in production and checks whether the NEXT candle
 * closed in the predicted colour. Live-only inputs (L2 order book, EUR/USD
 * lead) are not historically available, so this measures the candle/flow core.
 *
 * Use it before changing any engine weight: a change that does not beat the
 * current hit rate on several thousand bars of BOTH assets should not ship.
 */
import fs from "fs";
import { evalCandleWindowDir } from "../server/routes/ai.routes";

const [symbol = "PAXGUSDT", tf = "1m", limitArg = "3000"] = process.argv.slice(2).filter(a => !a.startsWith("--"));
const fileArg = process.argv.find(a => a.startsWith("--file="))?.slice(7);
const WINDOW = 120;
const BREAKEVEN_85 = 54.05;

type Bar = { timestamp: number; open: number; high: number; low: number; close: number; volume: number; taker_buy_vol?: number };

const parseKlines = (rows: any[]): Bar[] =>
  rows.map((k: any) => ({
    timestamp: Math.floor(Number(k[0]) / 1000),
    open: parseFloat(k[1]), high: parseFloat(k[2]), low: parseFloat(k[3]), close: parseFloat(k[4]),
    volume: parseFloat(k[5]), taker_buy_vol: k.length > 9 ? parseFloat(k[9]) : undefined,
  }));

async function fetchKlines(sym: string, interval: string, total: number): Promise<Bar[]> {
  const hosts = ["https://data-api.binance.vision", "https://api.binance.com"];
  let out: any[] = [];
  let endTime: number | undefined;
  while (out.length < total) {
    const lim = Math.min(1000, total - out.length);
    let page: any[] | null = null;
    for (const h of hosts) {
      try {
        const url = `${h}/api/v3/klines?symbol=${sym}&interval=${interval}&limit=${lim}${endTime ? `&endTime=${endTime}` : ""}`;
        const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
        if (r.ok) { page = await r.json(); break; }
      } catch { /* try next host */ }
    }
    if (!page || page.length === 0) break;
    out = [...page, ...out];
    endTime = Number(page[0][0]) - 1;
    if (page.length < lim) break;
  }
  return parseKlines(out);
}

function pct(w: number, n: number) { return n > 0 ? ((w / n) * 100).toFixed(2) : "—"; }

async function main() {
  const bars: Bar[] = fileArg
    ? parseKlines(JSON.parse(fs.readFileSync(fileArg, "utf8")))
    : await fetchKlines(symbol, tf, Math.max(WINDOW + 50, parseInt(limitArg, 10) || 3000));
  if (bars.length < WINDOW + 20) {
    console.error(`Not enough bars (${bars.length}). Check network access to Binance or pass --file=`);
    process.exit(1);
  }

  const buckets: Record<string, { n: number; w: number }> = { "<60": { n: 0, w: 0 }, "60-70": { n: 0, w: 0 }, "70+": { n: 0, w: 0 } };
  let n = 0, w = 0, buyN = 0, buyW = 0, sellN = 0, sellW = 0, skippedDoji = 0;
  let pnlUnits = 0; // binary contract, 85% payout, 1 unit stake, only conf >= 60

  for (let i = WINDOW; i < bars.length - 1; i++) {
    const hist = bars.slice(i - WINDOW, i + 1); // bar i = just-closed bar
    const next = bars[i + 1];
    if (next.close === next.open) { skippedDoji++; continue; }
    const ev = evalCandleWindowDir(hist, undefined, tf);
    const win = ev.signal === "BUY" ? next.close > next.open : next.close < next.open;
    n++; if (win) w++;
    if (ev.signal === "BUY") { buyN++; if (win) buyW++; } else { sellN++; if (win) sellW++; }
    const b = ev.conf >= 70 ? "70+" : ev.conf >= 60 ? "60-70" : "<60";
    buckets[b].n++; if (win) buckets[b].w++;
    if (ev.conf >= 60) pnlUnits += win ? 0.85 : -1;
  }

  const first = new Date(bars[WINDOW].timestamp * 1000).toISOString();
  const last = new Date(bars[bars.length - 1].timestamp * 1000).toISOString();
  console.log(`\nQuantEdge Node engine backtest — ${symbol} ${tf}`);
  console.log(`Bars: ${bars.length}  (${first} → ${last})  scored: ${n}  doji skipped: ${skippedDoji}`);
  console.log(`Next-candle hit rate (all):  ${pct(w, n)}%   [break-even @85% payout: ${BREAKEVEN_85}%]`);
  console.log(`  BUY calls:  ${pct(buyW, buyN)}%  (n=${buyN})`);
  console.log(`  SELL calls: ${pct(sellW, sellN)}%  (n=${sellN})`);
  for (const [k, v] of Object.entries(buckets)) console.log(`  conf ${k.padEnd(6)} ${pct(v.w, v.n)}%  (n=${v.n})`);
  console.log(`Binary P&L if trading only conf>=60 (1 unit stake, 85% payout): ${pnlUnits.toFixed(1)} units\n`);
}

main().then(() => process.exit(0)).catch(err => { console.error(err); process.exit(1); });
