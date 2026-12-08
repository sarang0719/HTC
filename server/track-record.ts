/**
 * PUBLIC TRACK RECORD: every Top setup trade the site has made, scored on the real candle close
 * (entry = candle open, win = the candle closed beyond its open in the called direction).
 * Settled candles only; nothing about the current candle is exposed. Setup rows are kept forever.
 * Also shows the standard AI call's live record next to it, so the comparison stays honest.
 */
import { sql } from "drizzle-orm";
import { db } from "./db";

const PAYOUT = 0.85, STAKE = 10, BE = 54.05;
const rows = (r: any): any[] => r?.rows ?? r ?? [];
const margin = (w: number, n: number) => (n ? Number((1.96 * Math.sqrt((w / n) * (1 - w / n) / n) * 100).toFixed(1)) : null);
const pnl = (w: number, n: number) => Number((w * STAKE * PAYOUT - (n - w) * STAKE).toFixed(2));
const TESTED: Record<string, { tf: string; hit: number; n: number; note: string }> = {
  XAUUSD: { tf: "15m", hit: 58.8, n: 449, note: "Big-candle reversal + breakout pullback (with trend filters) together, 60 days of spot gold (Oct–Dec 2026); breakout pullback alone 62.6%" },
  BTCUSD: { tf: "1m & 15m", hit: 55.8, n: 525, note: "15m breakout pullback 55.8% (61 days to Dec 2026); 1m top setup 64.3% on unseen data, Mar–Dec 2026" },
};

let cache: { at: number; v: any } | null = null;

function summarize(list: any[]) {
  const n = list.length, w = list.filter(x => x.win).length;
  const day = Date.now() / 1000 - 86400, wk = Date.now() / 1000 - 7 * 86400;
  const d = list.filter(x => x.time >= day), k = list.filter(x => x.time >= wk);
  const part = (xs: any[]) => { const nn = xs.length, ww = xs.filter(x => x.win).length; return { n: nn, wins: ww, hit: nn ? Number(((ww / nn) * 100).toFixed(1)) : null, pnl_10: pnl(ww, nn) }; };
  return {
    n, wins: w, losses: n - w, hit: n ? Number(((w / n) * 100).toFixed(1)) : null, margin: margin(w, n), pnl_10: pnl(w, n),
    proven: n >= 30 && (w / n) * 100 - (margin(w, n) ?? 100) > BE,
    last_24h: part(d), last_7d: part(k),
    first: list.length ? list[list.length - 1].time : null, last: list.length ? list[0].time : null,
  };
}

export async function getTrackRecord() {
  if (cache && Date.now() - cache.at < 60_000) return cache.v;
  const nowSec = Math.floor(Date.now() / 1000);
  const setupRows = rows(await db.execute(sql`SELECT market, tf, candle_open, direction, entry, close, win
    FROM ai_signal_outcomes WHERE kind = 'setup' ORDER BY candle_open DESC LIMIT 5000`));
  const trades = setupRows.map((r: any) => ({
    market: String(r.market), tf: String(r.tf), time: Number(r.candle_open), direction: String(r.direction),
    entry: Number(r.entry), close: Number(r.close), win: Boolean(r.win),
  })).filter(t => t.time + 60 <= nowSec);
  const std = rows(await db.execute(sql`SELECT market, count(*)::int AS n, sum(CASE WHEN win THEN 1 ELSE 0 END)::int AS w, min(candle_open) AS since
    FROM ai_signal_outcomes WHERE kind = 'open' GROUP BY market`));
  const markets: Record<string, any> = {};
  for (const m of ["XAUUSD", "BTCUSD"]) {
    const list = trades.filter(t => t.market === m);
    const s = std.find((x: any) => x.market === m);
    let cum = 0;
    const equity = [...list].reverse().map(t => { cum += t.win ? STAKE * PAYOUT : -STAKE; return { t: t.time, v: Number(cum.toFixed(2)) }; });
    markets[m] = {
      name: m === "XAUUSD" ? "Gold" : "Bitcoin", tf: TESTED[m].tf, tested: TESTED[m],
      setups: summarize(list), equity,
      standard: s ? { n: Number(s.n), wins: Number(s.w), hit: Number(s.n) ? Number(((Number(s.w) / Number(s.n)) * 100).toFixed(1)) : null, margin: margin(Number(s.w), Number(s.n)), pnl_10: pnl(Number(s.w), Number(s.n)), since: Number(s.since) } : null,
    };
  }
  const v = {
    generated_at: Date.now(), stake: STAKE, payout_pct: PAYOUT * 100, breakeven_pct: BE,
    overall: summarize(trades), markets, trades: trades.slice(0, 1000),
    method: "Each trade is entered at the open of the candle the setup was called for and settled at that candle's close. Scored automatically by the server and stored; nothing is edited or removed.",
  };
  cache = { at: Date.now(), v };
  return v;
}
