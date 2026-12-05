/**
 * TOP SETUPS — rare, filtered calls with the best tested win rates (walk-forward, real data).
 * Shown only when they trigger; everything else is the normal AI call.
 *
 *  - BTC 1m "AI top confidence": the locked candle-open ML call with edge >= 0.12
 *    (18-month out-of-sample: 64.8%, n=4416, ~8/day).
 *  - Gold 15m "big-candle reversal": the last closed 15m spot candle had a range >= 1.5x the
 *    average of the 200 before it and a body > 60% of its range → trade the opposite way for the
 *    next candle (Jun 2025 – Dec 2026 spot gold: 56.2%, n=2070, ~5.5/day, 6 of 7 quarters above 54%).
 *
 * Every setup is scored live (kind "setup") so its real win rate is visible on screen.
 */
type Dir = "BUY" | "SELL";
export interface TopSetup {
  market: string; tf: string; candle_open: number; candle_close: number;
  direction: Dir; name: string; rule: string; tested_hit_pct: number; tested_per_day: number;
  checks?: { label: string; ok: boolean }[];
  super_fired?: boolean;
}

export const SETUP_TFS: Record<string, string> = { BTCUSD: "1m", XAUUSD: "15m" };
export const BTC_TOP_EDGE = 0.12;
const GOLD_RANGE_MULT = 1.5, GOLD_MIN_BODY = 0.6, GOLD_AVG_N = 200;

/** BTC 1m: from the locked candle-open call. */
export function btcTopSetup(lock: any, openSec: number): TopSetup | null {
  const ml = lock?.ml_model;
  if (!ml || !(Number(ml.edge) >= BTC_TOP_EDGE)) return null;
  const dir: Dir = ml.direction === "SELL" ? "SELL" : "BUY";
  return {
    market: "BTCUSD", tf: "1m", candle_open: openSec, candle_close: openSec + 60, direction: dir,
    name: "AI top-confidence call", rule: `AI edge ${(Number(ml.edge) * 100).toFixed(1)}% ≥ ${BTC_TOP_EDGE * 100}%`,
    tested_hit_pct: 64.8, tested_per_day: 8,
  };
}

/** Gold 15m: from closed 15m spot candles (oldest first), all strictly before openSec. */
export function goldReversalSetup(bars: { time: number; open: number; high: number; low: number; close: number }[], openSec: number): TopSetup | null {
  const closed = bars.filter(b => Number(b.time) < openSec && b.high > b.low);   // ignore flat no-tick candles
  if (closed.length < GOLD_AVG_N + 1) return null;
  const last = closed[closed.length - 1];
  if (Number(last.time) !== openSec - 900) return null;            // must be the candle that just closed
  const prior = closed.slice(-GOLD_AVG_N - 1, -1);
  const avg = prior.reduce((s, b) => s + (b.high - b.low), 0) / prior.length;
  const range = last.high - last.low, body = Math.abs(last.close - last.open);
  if (!(avg > 0) || range < avg * GOLD_RANGE_MULT || body <= range * GOLD_MIN_BODY || last.close === last.open) return null;
  const dir: Dir = last.close > last.open ? "SELL" : "BUY";          // fade the big candle
  return {
    market: "XAUUSD", tf: "15m", candle_open: openSec, candle_close: openSec + 900, direction: dir,
    name: "Big-candle reversal",
    rule: `last 15m candle ${(range / avg).toFixed(1)}× normal size, body ${Math.round((body / range) * 100)}% ${last.close > last.open ? "green" : "red"} → ${dir}`,
    tested_hit_pct: 56.2, tested_per_day: 5,
  };
}
