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

/**
 * Gold 15m "breakout pullback": the 15m candle that just closed broke the high (or low) of the 20 candles before it
 * → bet on the next 15m candle going the other way. Gold tends to pull back after a range break.
 * Tested on 60 days of Dukascopy spot gold (Oct–Dec 2026): research 55.8% (n=267), unseen 59.0% (n=195),
 * all 57.1% ±4.5 (n=462), above break-even in 6 of 10 weeks; ~10 per day. Continuation lost (41–48%).
 */
export const GOLD_BREAKOUT_N = 20;
export function goldBreakoutPullbackSetup(bars: { time: number; open: number; high: number; low: number; close: number }[], openSec: number): TopSetup | null {
  const st = breakoutPullbackSetup("XAUUSD", bars, openSec, 62.6, 5);
  if (!st) return null;
  const f = goldTrendFilters(bars.filter(b => Number(b.time) < openSec && b.high > b.low), st.direction);
  if (f.secondInARow || f.withStrongTrend) return null;
  st.name = "Breakout pullback";
  st.checks = [
    ...(st.checks || []),
    { label: "Not the 2nd breakout in a row the same way (a trend run)", ok: !f.secondInARow },
    { label: `Not breaking out with a strong 4-hour trend (slope ${f.slope.toFixed(2)} ATR, limit ±1.0)`, ok: !f.withStrongTrend },
  ];
  return st;
}

/**
 * Gold breakout-pullback filters, tested on 60 days of spot gold (Oct–Dec 2026), research / unseen:
 *  A) skip the 2nd breakout in a row the same way (that situation won 51.4%, lost money in both halves)
 *  C) skip a breakout that goes with a strong 4-hour trend (EMA-96 of 15m closes moved > 1 ATR over 16 candles)
 * Rule with A+C: 62.6% (n=222, +$352 at $10) · research 60.0% / unseen 66.7% · ~5 per day (was 57.1%, n=462).
 * `closed` = closed 15m candles, oldest first, the last one being the breakout candle.
 */
export function goldTrendFilters(closed: { time: number; open: number; high: number; low: number; close: number }[], fadeDir: Dir) {
  const n = closed.length, i = n - 1;
  const breakoutSide = (k: number): Dir | null => {          // fade direction of candle k (null = no breakout)
    if (k < GOLD_BREAKOUT_N) return null;
    const prior = closed.slice(k - GOLD_BREAKOUT_N, k);
    const hi = Math.max(...prior.map(b => b.high)), lo = Math.min(...prior.map(b => b.low));
    return closed[k].close > hi ? "SELL" : closed[k].close < lo ? "BUY" : null;
  };
  const prevSide = i - 1 >= 0 && closed[i - 1].time === closed[i].time - 900 ? breakoutSide(i - 1) : null;
  const secondInARow = prevSide === fadeDir;
  // EMA(span 96) of closes, same weighting as pandas ewm(adjust=True)
  const alpha = 2 / (96 + 1);
  const ema = (k: number) => { let num = 0, den = 0, w = 1; for (let j = k; j >= 0; j--) { num += w * closed[j].close; den += w; w *= 1 - alpha; if (w < 1e-6) break; } return num / den; };
  const tr = (k: number) => Math.max(closed[k].high - closed[k].low, Math.abs(closed[k].high - closed[k - 1].close), Math.abs(closed[k].low - closed[k - 1].close));
  let atr = 0; for (let k = i - 20; k < i; k++) atr += tr(k); atr /= 20;      // 20 candles before the breakout candle
  const slope = i >= 16 && atr > 0 ? (ema(i) - ema(i - 16)) / atr : 0;
  const withStrongTrend = (fadeDir === "SELL" && slope > 1.0) || (fadeDir === "BUY" && slope < -1.0);
  return { secondInARow, withStrongTrend, slope };
}
/**
 * The same 15m breakout-pullback rule for any market. BTC (Binance BTCUSDT, 61 days to Dec 2026, binary at 85%):
 * research 56.2% (+$77), unseen 55.4% (+$94), all 55.8% (n=525, +$170), ~9 per day. A TP/SL exit instead of the
 * candle close lost money on BTC, so it stays a one-candle call.
 */
export const EXTRA_SETUP_TFS: Record<string, string[]> = { BTCUSD: ["15m"] };
export function breakoutPullbackSetup(market: string, bars: { time: number; open: number; high: number; low: number; close: number }[], openSec: number, testedHit: number, perDay: number): TopSetup | null {
  const closed = bars.filter(b => Number(b.time) < openSec && b.high > b.low);
  if (closed.length < GOLD_BREAKOUT_N + 1) return null;
  const last = closed[closed.length - 1];
  if (Number(last.time) !== openSec - 900) return null;            // must be the candle that just closed
  const prior = closed.slice(-GOLD_BREAKOUT_N - 1, -1);
  const hi = Math.max(...prior.map(b => b.high)), lo = Math.min(...prior.map(b => b.low));
  let dir: Dir | null = null, what = "";
  if (last.close > hi) { dir = "SELL"; what = `closed above the ${GOLD_BREAKOUT_N}-candle high (${hi.toFixed(2)})`; }
  else if (last.close < lo) { dir = "BUY"; what = `closed below the ${GOLD_BREAKOUT_N}-candle low (${lo.toFixed(2)})`; }
  if (!dir) return null;
  return {
    market, tf: "15m", candle_open: openSec, candle_close: openSec + 900, direction: dir,
    name: "Breakout pullback",
    rule: `last 15m candle ${what} → pullback ${dir}`,
    tested_hit_pct: testedHit, tested_per_day: perDay,
    checks: [
      { label: `Last 15m candle ${what}`, ok: true },
      { label: `Trade the opposite way for one 15m candle → ${dir}`, ok: true },
    ],
  } as TopSetup;
}
