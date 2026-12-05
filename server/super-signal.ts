/**
 * BTC 1m SUPER SIGNAL — a small LightGBM "meta" model that predicts whether the AI's candle-open
 * call will win, from: AI edge, squeeze probability, ATR10/ATR50, time-of-day factor, volatility,
 * the AI's own recent live accuracy (last 100 / 500 calls), stretch from the 50-candle mean in the
 * call's direction, agreement with the last candle, and hour of day.
 * Tested on the deployed BTC 1m model's walk-forward predictions (train Jun 2025 – Feb 2026,
 * test Mar – Dec 2026): top 2% of scores won 64.4% (7,394 trades, ~27/day) vs 62.5% for the AI's
 * own confidence at the same count. Only BTC 1m improved; other markets/timeframes did not.
 */
import fs from "fs";
import path from "path";
import { sql } from "drizzle-orm";
import { db } from "./db";
import { predictProbUp } from "./ml-candle-model";
import { rangeCore, squeezeFor } from "./range-model";

type Bar = { time: number; open: number; high: number; low: number; close: number };
let model: any = undefined;
function M() {
  if (model === undefined) {
    try {
      const f = path.resolve(process.cwd(), "server", "ml-models", "BTCUSD_1m_super_lgbm.json");
      model = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : null;
    } catch { model = null; }
  }
  return model;
}
export const superTested = () => M()?.tested ?? null;

/** Features exactly as in research (all from CLOSED 1m bars, oldest first). */
export function superFeatures(closed: Bar[], edge: number, dir: 1 | -1, hits: number[]): Record<string, number> | null {
  const core = rangeCore("BTCUSD", "1m", closed);
  if (!core) return null;
  const sq = squeezeFor("BTCUSD", "1m", core);
  const last = closed[closed.length - 1];
  const last50 = closed.slice(-50);
  const mean50 = last50.reduce((s, b) => s + b.close, 0) / last50.length;
  const mean = (a: number[]) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN);
  const h = new Date(last.time * 1000).getUTCHours();
  return {
    edge, sq: sq == null ? NaN : sq, comp: core.atr10 / core.atr50, f: core.f, vol: core.atr50 / core.c,
    recent100: hits.length >= 100 ? mean(hits.slice(0, 100)) : NaN,
    recent500: hits.length >= 500 ? mean(hits.slice(0, 500)) : NaN,
    stretch_dir: ((core.c - mean50) / core.atr50) * dir,
    mom_agree: Math.sign(last.close - last.open) * dir,
    hs: Math.sin((2 * Math.PI * h) / 24), hc: Math.cos((2 * Math.PI * h) / 24),
  };
}
export function superScore(feats: Record<string, number>): number | null {
  const m = M();
  return m ? predictProbUp(m, feats) : null;
}

/** AI 1m call results on this site, newest first (win = 1), before the given candle. */
let hitsCache: { at: number; before: number; v: number[] } | null = null;
export async function recentAiHits(beforeSec: number): Promise<number[]> {
  if (hitsCache && hitsCache.before === beforeSec && Date.now() - hitsCache.at < 30_000) return hitsCache.v;
  try {
    const res: any = await db.execute(sql`SELECT win FROM ai_signal_outcomes WHERE market = 'BTCUSD' AND tf = '1m' AND kind = 'open'
      AND candle_open < ${beforeSec} ORDER BY candle_open DESC LIMIT 500`);
    const v = (res?.rows ?? res ?? []).map((r: any) => (r.win ? 1 : 0));
    hitsCache = { at: Date.now(), before: beforeSec, v };
    return v;
  } catch { return []; }
}

export async function btcSuperSignal(lock: any, closed: Bar[], openSec: number) {
  const ml = lock?.ml_model; const m = M();
  if (!ml || !m || !(Number(ml.prob_up) > 0)) return null;
  const dir: 1 | -1 = ml.direction === "SELL" ? -1 : 1;
  const bars = closed.filter(b => b.time < openSec);
  if (!bars.length || bars[bars.length - 1].time !== openSec - 60) return null;
  const feats = superFeatures(bars, Math.abs(Number(ml.prob_up) - 0.5), dir, await recentAiHits(openSec));
  if (!feats) return null;
  const score = superScore(feats);
  return score == null ? null : { score, threshold: Number(m.threshold), fires: score >= Number(m.threshold), feats };
}
