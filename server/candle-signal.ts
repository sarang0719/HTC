/**
 * One signal per candle + calibrated in-candle EP/TP/SL.
 *
 * 1) Candle lock: the call is made once, at the start of a candle, from CLOSED bars,
 *    and held unchanged until that candle closes. Re-polling never flips BUY/SELL
 *    mid-candle (intra-candle wiggles are noise, not a new signal).
 * 2) 55% confirmation: BUY/SELL is shown only when the (calibrated) confidence >= 55%.
 * 3) Levels: measured on real data, a 1m trade's TP must be reachable INSIDE the candle.
 *    The old structural TP (~1.5-2 ATR) was touched only 9-17% of the time within the
 *    candle; these ATR multiples maximised out-of-sample expectancy (see candle_levels.json).
 */
import fs from "fs";
import path from "path";
import { tfToSeconds } from "./prediction-tracker";

export const MIN_CONFIRM_CONFIDENCE = 55;

// ── Candle lock store ──────────────────────────────────────────────
const locks = new Map<string, { data: any; expiresAt: number }>();
const MAX_LOCKS = 400;

export function candleWindow(tf: string, nowMs = Date.now()) {
  const tfSecs = tfToSeconds(tf);
  const nowSec = Math.floor(nowMs / 1000);
  const openSec = Math.floor(nowSec / tfSecs) * tfSecs;
  return { tfSecs, openSec, closeSec: openSec + tfSecs, elapsed: nowSec - openSec, remaining: openSec + tfSecs - nowSec };
}

export const lockKey = (market: string, tf: string, openSec: number) => `${market.toUpperCase()}|${tf.toLowerCase()}|${openSec}`;

export function getLock(key: string): any | null {
  const l = locks.get(key);
  if (!l) return null;
  if (Date.now() > l.expiresAt) { locks.delete(key); return null; }
  return l.data;
}

export function setLock(key: string, data: any, closeSec: number) {
  if (locks.size >= MAX_LOCKS) {
    const now = Date.now();
    locks.forEach((v, k) => { if (v.expiresAt < now) locks.delete(k); });
    while (locks.size >= MAX_LOCKS) { const k = locks.keys().next().value; if (!k) break; locks.delete(k); }
  }
  locks.set(key, { data, expiresAt: closeSec * 1000 + 500 });
}

/** Drop the still-forming candle so every engine predicts from closed bars only. */
export function closedBarsOnly(candles: any[], openSec: number): any[] {
  if (!Array.isArray(candles) || candles.length === 0) return candles;
  const last = candles[candles.length - 1];
  const raw = Number(last?.timestamp ?? last?.time ?? 0);
  const ts = raw > 1e11 ? Math.floor(raw / 1000) : Math.floor(raw);
  return ts >= openSec ? candles.slice(0, -1) : candles;
}

// ── Calibrated levels ──────────────────────────────────────────────
let levelsCache: any | undefined;
function levelsTable(): any {
  if (levelsCache !== undefined) return levelsCache;
  try {
    const p = path.resolve(process.cwd(), "server", "ml-models", "candle_levels.json");
    levelsCache = fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : null;
  } catch { levelsCache = null; }
  return levelsCache;
}

function atr20(bars: any[]): number {
  const tr: number[] = [];
  for (let i = Math.max(1, bars.length - 20); i < bars.length; i++) {
    const h = Number(bars[i].high), l = Number(bars[i].low), pc = Number(bars[i - 1].close);
    tr.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)));
  }
  return tr.length ? tr.reduce((a, b) => a + b, 0) / tr.length : 0;
}

function appSymbol(market: string): string {
  const m = market.toUpperCase();
  if (m.includes("XAU") || m.includes("GOLD") || m.includes("PAXG")) return "XAUUSD";
  if (m.includes("BTC")) return "BTCUSD";
  return m;
}

/**
 * Overwrite EP/TP/SL on a prediction with in-candle levels sized from ATR20 of closed bars.
 * EP = live price at the candle start; TP1 = partial take / breakeven trigger; TP2 = target;
 * SL = protective stop (never tighter than 3x spread). Unfilled → exit at candle close.
 */
export function applyCandleLevels(pred: any, market: string, tf: string, closedBars: any[]): any {
  const dir = pred?.constant_direction === "SELL" ? "SELL" : (pred?.constant_direction === "BUY" ? "BUY" : null);
  const entry = Number(pred?.entry_price);
  const atr = atr20(closedBars);
  if (!dir || !isFinite(entry) || entry <= 0 || !(atr > 0)) return pred;

  const table = levelsTable();
  const mult = table?.multipliers || { tp1_atr: 0.35, tp2_atr: 1.0, sl_atr: 0.6 };
  const stats = tf.toLowerCase() === "1m" ? table?.[appSymbol(market)] : undefined;
  const spread = Number(pred?.spread) || 0;
  const s = dir === "BUY" ? 1 : -1;
  const dec = entry >= 10 ? 2 : 5;
  const r = (x: number) => Number(x.toFixed(dec));

  const tp1D = mult.tp1_atr * atr;
  const tp2D = mult.tp2_atr * atr;
  const slD = Math.max(mult.sl_atr * atr, 3 * spread);
  const tp1 = r(entry + s * tp1D), tp2 = r(entry + s * tp2D), sl = r(entry - s * slD);

  // Expected shape of the candle (medians of the measured excursions)
  const fav = (stats?.median_favourable_atr ?? 0.35) * atr;
  const adv = (stats?.median_adverse_atr ?? 0.23) * atr;
  const cls = (stats?.median_close_atr ?? 0.1) * atr;
  const predicted_candle = {
    open: r(entry),
    high: r(dir === "BUY" ? entry + fav : entry + adv),
    low: r(dir === "BUY" ? entry - adv : entry - fav),
    close: r(entry + s * cls),
  };

  Object.assign(pred, {
    entry_price: r(entry),
    optimal_entry_price: r(entry),
    tp_scalp_price: tp1,
    tp1_price: tp1,
    tp2_price: tp2,
    target_price: tp2,
    stop_loss: sl,
    breakeven_trigger: tp1,
    risk_reward_ratio: Number((tp2D / slD).toFixed(2)),
    predicted_candle,
    levels: {
      basis: "ATR20 of closed bars, from entry at candle open; exit at TP2, SL or candle close",
      atr: r(atr),
      tp1_atr: mult.tp1_atr, tp2_atr: mult.tp2_atr, sl_atr: Number((slD / atr).toFixed(2)),
      ...(stats ? {
        tp1_touch_pct: stats.tp1_touch_pct,
        tp2_touch_pct: stats.tp2_touch_pct,
        sl_touch_pct: stats.sl_touch_pct,
        expectancy_atr: stats.expectancy_atr,
        sample_signals: stats.n,
      } : {}),
    },
  });
  if (pred.upcoming_candle && typeof pred.upcoming_candle === "object") {
    Object.assign(pred.upcoming_candle, {
      target_price: tp2, tp_scalp_price: tp1, tp1_price: tp1, tp2_price: tp2,
      invalidation_price: sl, breakeven_trigger: tp1, expected_range_atr: r(atr),
      risk_reward_ratio: Number((tp2D / slD).toFixed(2)),
    });
  }
  return pred;
}

/** BUY/SELL only when confidence clears 55%; otherwise WAIT (lean kept for display). */
export function applyConfirmationGate(pred: any): any {
  const conf = Number(pred?.confidence);
  if ((pred?.signal === "BUY" || pred?.signal === "SELL") && isFinite(conf) && conf < MIN_CONFIRM_CONFIDENCE) {
    pred.signal = "NO TRADE";
    pred.direction = "NO TRADE";
    pred.isConfirmed = false;
    pred.signal_quality = "LOW_EDGE_WAIT";
    pred.strength = "LOW EDGE WAIT";
    const msg = `Confidence ${conf.toFixed(1)}% below ${MIN_CONFIRM_CONFIDENCE}% confirmation — wait`;
    if (Array.isArray(pred.reason)) pred.reason = [msg, ...pred.reason];
    if (Array.isArray(pred.explanation)) pred.explanation = [msg, ...pred.explanation];
  }
  return pred;
}
