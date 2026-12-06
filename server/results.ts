/**
 * RESULTS & BACKTEST: one place for every feature's numbers.
 *  - tested: walk-forward results from research on data the models never trained on
 *  - live:   real results on this site (ai_signal_outcomes), P&L per $10 trade at 85% payout
 *  - replay: the gold 15m reversal rule re-run on the most recent spot candles (trade list + equity)
 */
import { sql } from "drizzle-orm";
import { db } from "./db";
import { goldReversalSetup } from "./setups";
import { getSpotGoldKlines, spotGoldReadyFor } from "./spot-gold";

const PAYOUT = 0.85, STAKE = 10;
const pnl = (wins: number, n: number) => Number((wins * STAKE * PAYOUT - (n - wins) * STAKE).toFixed(2));
const ev = (p: number) => Number((STAKE * (p / 100 * PAYOUT - (1 - p / 100))).toFixed(2));

export const TESTED: Record<string, any[]> = {
  BTCUSD: [
    { name: "AI call, every 1m candle", tf: "1m", period: "Jun 2025 – Dec 2026", n: 739909, hit: 52.9, per_day: 1350 },
    { name: "✓ strong call (edge ≥ 8%)", tf: "1m", period: "Jun 2025 – Dec 2026", n: 34060, hit: 60.8, per_day: 62 },
    { name: "🎯 Super signal (top 2%)", tf: "1m", period: "Mar – Dec 2026", n: 7394, hit: 64.4, per_day: 27 },
    { name: "🎯 Top setup (super or edge ≥ 12%)", tf: "1m", period: "Mar – Dec 2026", n: 7660, hit: 64.3, per_day: 28 },
    { name: "AI call in QUIET market mode", tf: "1m", period: "Mar – Dec 2026", n: null, hit: 55.2, per_day: null },
    { name: "AI call in VOLATILE market mode", tf: "1m", period: "Mar – Dec 2026", n: null, hit: 52.1, per_day: null },
    { name: "AI call, 15m", tf: "15m", period: "Mar – Dec 2026", n: 26355, hit: 52.6, per_day: 96 },
  ],
  XAUUSD: [
    { name: "AI call, every 1m candle (spot)", tf: "1m", period: "Mar – Dec 2026", n: 214950, hit: 51.0, per_day: 800 },
    { name: "AI call, 15m (spot)", tf: "15m", period: "Mar – Dec 2026", n: 14238, hit: 50.7, per_day: 54 },
    { name: "🎯 Big-candle reversal", tf: "15m", period: "Jun 2025 – Dec 2026", n: 2070, hit: 56.2, per_day: 5.5 },
    { name: "🎯 Big-candle reversal, unseen 2–4 Dec", tf: "15m", period: "2–4 Dec 2026", n: 19, hit: 36.8, per_day: 6 },
  ],
  RISK: [
    { name: "Price ended inside 50% zone", hit_gold: "46–50%", hit_btc: "50%" },
    { name: "Price ended inside 80% zone", hit_gold: "77–80%", hit_btc: "79–81%" },
    { name: "Price ended inside 95% zone", hit_gold: "94–95%", hit_btc: "95–96%" },
    { name: "🔋 'Bigger move likely' was right", hit_gold: "65–82%", hit_btc: "68–76%" },
  ],
};

export async function getResults(market: string) {
  const m = market.toUpperCase() === "GOLD" ? "XAUUSD" : market.toUpperCase();
  const tested = (TESTED[m] || []).map(r => ({ ...r, ev_per_10: ev(r.hit), breakeven: 54.05 }));
  // ---- live record
  let live: any[] = [], trades: any[] = [], equity: { t: number; v: number }[] = [];
  try {
    const res: any = await db.execute(sql`SELECT tf, kind, strong, count(*)::int AS n, sum(CASE WHEN win THEN 1 ELSE 0 END)::int AS w, min(created_at) AS since
      FROM ai_signal_outcomes WHERE market = ${m} AND kind IN ('open','setup','super') GROUP BY tf, kind, strong`);
    const rows: any[] = res?.rows ?? res ?? [];
    const add = (label: string, rs: any[]) => {
      const n = rs.reduce((s, r) => s + r.n, 0), w = rs.reduce((s, r) => s + r.w, 0);
      if (n) live.push({ name: label, n, wins: w, hit: Number(((w / n) * 100).toFixed(1)), pnl_10: pnl(w, n) });
    };
    for (const tf of ["1m", "5m", "15m", "30m"]) add(`AI call at candle open · ${tf}`, rows.filter(r => r.tf === tf && r.kind === "open"));
    add("✓ strong calls (all timeframes)", rows.filter(r => r.kind === "open" && r.strong));
    add("🎯 Top setup", rows.filter(r => r.kind === "setup"));
    add("🎯 Super signal", rows.filter(r => r.kind === "super"));
    const tr: any = await db.execute(sql`SELECT tf, kind, candle_open, direction, entry, close, win FROM ai_signal_outcomes
      WHERE market = ${m} AND (kind IN ('setup','super') OR (kind = 'open' AND strong)) ORDER BY candle_open ASC LIMIT 2000`);
    const all: any[] = (tr?.rows ?? tr ?? []);
    let cum = 0;
    for (const x of all.filter(x => x.kind === "setup")) { cum += x.win ? STAKE * PAYOUT : -STAKE; equity.push({ t: Number(x.candle_open), v: Number(cum.toFixed(2)) }); }
    trades = all.slice(-25).reverse().map(x => ({ tf: x.tf, kind: x.kind === "open" ? "✓ strong" : x.kind === "super" ? "🎯 super" : "🎯 setup", time: Number(x.candle_open),
      direction: x.direction, entry: Number(x.entry), close: Number(x.close), win: Boolean(x.win) }));
  } catch { /* live part unavailable */ }
  // ---- replay on recent candles (gold reversal rule; uses only data before each candle)
  let replay: any = null;
  if (m === "XAUUSD" && spotGoldReadyFor("15m")) {
    const k: any[] | null = getSpotGoldKlines("15m", 1400);
    if (k && k.length > 260) {
      const bars = k.map((b: any) => ({ time: +b.time, open: +b.open, high: +b.high, low: +b.low, close: +b.close }));
      const out: any[] = []; let cum = 0; const eq: { t: number; v: number }[] = [];
      for (let i = 202; i < bars.length - 1; i++) {
        const nxt = bars[i];
        if (Date.now() / 1000 < nxt.time + 900) break;                  // candle not closed yet
        const st = goldReversalSetup(bars.slice(0, i), nxt.time);
        if (!st || nxt.close === nxt.open) continue;
        const win = st.direction === "BUY" ? nxt.close > nxt.open : nxt.close < nxt.open;
        cum += win ? STAKE * PAYOUT : -STAKE;
        out.push({ time: nxt.time, direction: st.direction, entry: nxt.open, close: nxt.close, win });
        eq.push({ t: nxt.time, v: Number(cum.toFixed(2)) });
      }
      const w = out.filter(x => x.win).length;
      const CUT = Date.UTC(2026, 11, 2) / 1000;          // rule designed on data up to 1 Dec 2026
      const part = (xs: any[]) => ({ n: xs.length, wins: xs.filter(x => x.win).length, hit: xs.length ? Number(((xs.filter(x => x.win).length / xs.length) * 100).toFixed(1)) : null });
      replay = { name: "🎯 Gold big-candle reversal, re-run on recent spot candles", tf: "15m", from: out[0]?.time ?? null, to: out[out.length - 1]?.time ?? null,
        n: out.length, wins: w, hit: out.length ? Number(((w / out.length) * 100).toFixed(1)) : null, pnl_10: pnl(w, out.length),
        trades: out.slice(-25).reverse(), equity: eq,
        split: { research_period: part(out.filter(x => x.time < CUT)), unseen: part(out.filter(x => x.time >= CUT)) },
        note: "Each trade uses only candles available before it. Days after 1 Dec 2026 were never used to design the rule." };
    }
  }
  return { market: m, stake: STAKE, payout_pct: PAYOUT * 100, breakeven_pct: 54.05, tested, risk_tested: TESTED.RISK, live, live_trades: trades, live_equity: equity, replay };
}
