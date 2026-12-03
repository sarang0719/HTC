/**
 * LightGBM next-candle model — pure TypeScript inference (no Python needed on Render).
 *
 * Trained offline on 180 days of Binance 1m klines with an expanding walk-forward
 * (14-day out-of-sample blocks). Features below are an exact port of the Python
 * training code (see python-ai/ml_lgbm/features.py); a parity test checks both agree.
 *
 * Predicts P(next 1m candle closes GREEN) from CLOSED bars only. The calibration
 * table in each model file holds the measured out-of-sample hit rate per edge band,
 * so the confidence shown to users is a real historical win rate, not a score.
 */
import fs from "fs";
import path from "path";

export interface MlBar {
  ts: number; // open time, ms
  open: number; high: number; low: number; close: number;
  volume: number; trades: number; takerBuy: number;
}

interface CalRow { edge_min: number; edge_max: number; oos_hit_rate: number; n: number }
interface MlModel {
  name: string; symbol: string; binance_symbol: string; other_binance_symbol: string; timeframe: string;
  features: string[]; trees: any[]; calibration: CalRow[]; min_edge_actionable: number; trained_until: string; min_bars?: number;
}

// Gold's 0.06–0.08 band tested at only ~54.8% (break-even 54.05%) → require a bigger edge there
// Per model (app[_tf]): only edge bands that tested >= ~55% out-of-sample are "confirmed"
const MIN_EDGE_OVERRIDE: Record<string, number> = {
  // 1m: bands that won >= 60% out-of-sample (BTC 60.8% ~62/day, gold 60.1% ~3.5/day)
  BTCUSD: 0.08, XAUUSD: 0.08, XAUUSD_SPOT: 0.10,
  // 5m/15m: 60% where reachable (gold 5m 60.7%), else the best tested band (~56-57%)
  XAUUSD_5m: 0.08, XAUUSD_15m: 0.12, XAUUSD_30m: 0.12,
  BTCUSD_5m: 0.08, BTCUSD_15m: 0.08, BTCUSD_30m: 0.12,
};
const TF_MS: Record<string, number> = { "1m": 60_000, "5m": 300_000, "15m": 900_000, "30m": 1_800_000 };
export const ML_MIN_BARS = 260;

const modelCache = new Map<string, MlModel | null>();

export function loadMlModel(appSymbol: string, tf: string): MlModel | null {
  const key = `${appSymbol}_${tf}`;
  if (modelCache.has(key)) return modelCache.get(key)!;
  let m: MlModel | null = null;
  try {
    const p = path.resolve(process.cwd(), "server", "ml-models", `${appSymbol}_${tf}_lgbm.json`);
    if (fs.existsSync(p)) m = JSON.parse(fs.readFileSync(p, "utf8"));
  } catch (e) {
    console.error("[ML] failed to load model", key, e);
  }
  modelCache.set(key, m);
  return m;
}

// ── rolling helpers mirroring pandas (NaN until the window is full, sample std ddof=1) ──
const NaNArr = (n: number) => new Array<number>(n).fill(NaN);
function rollMean(x: number[], w: number): number[] {
  const out = NaNArr(x.length);
  for (let i = w - 1; i < x.length; i++) {
    let s = 0, ok = true;
    for (let j = i - w + 1; j <= i; j++) { if (!isFinite(x[j])) { ok = false; break; } s += x[j]; }
    if (ok) out[i] = s / w;
  }
  return out;
}
function rollSum(x: number[], w: number): number[] {
  return rollMean(x, w).map(v => v * w);
}
function rollStd(x: number[], w: number): number[] {
  const out = NaNArr(x.length);
  for (let i = w - 1; i < x.length; i++) {
    let s = 0, ok = true;
    for (let j = i - w + 1; j <= i; j++) { if (!isFinite(x[j])) { ok = false; break; } s += x[j]; }
    if (!ok) continue;
    const m = s / w; let v = 0;
    for (let j = i - w + 1; j <= i; j++) v += (x[j] - m) ** 2;
    out[i] = Math.sqrt(v / (w - 1));
  }
  return out;
}
function rollMax(x: number[], w: number): number[] {
  const out = NaNArr(x.length);
  for (let i = w - 1; i < x.length; i++) { let m = -Infinity; for (let j = i - w + 1; j <= i; j++) m = Math.max(m, x[j]); out[i] = m; }
  return out;
}
function rollMin(x: number[], w: number): number[] {
  const out = NaNArr(x.length);
  for (let i = w - 1; i < x.length; i++) { let m = Infinity; for (let j = i - w + 1; j <= i; j++) m = Math.min(m, x[j]); out[i] = m; }
  return out;
}
/** pandas ewm(adjust=False): first valid value seeds, NaNs carry the previous value forward. */
function ewm(x: number[], alpha: number): number[] {
  const out = NaNArr(x.length);
  let prev = NaN;
  for (let i = 0; i < x.length; i++) {
    if (!isFinite(x[i])) { out[i] = prev; continue; }
    prev = isFinite(prev) ? alpha * x[i] + (1 - alpha) * prev : x[i];
    out[i] = prev;
  }
  return out;
}
const div = (a: number, b: number) => (b === 0 || !isFinite(b) ? NaN : a / b);

/** Compute the feature vector for the LAST bar in `bars` (all bars must be closed). */
export function computeMlFeatures(bars: MlBar[], other: (MlBar | undefined)[], eth?: (MlBar | undefined)[]): Record<string, number> {
  const n = bars.length;
  const o = bars.map(b => b.open), h = bars.map(b => b.high), l = bars.map(b => b.low), c = bars.map(b => b.close);
  const v = bars.map(b => b.volume), nt = bars.map(b => b.trades), tbv = bars.map(b => b.takerBuy);
  const lr = c.map((x, i) => (i === 0 ? NaN : Math.log(x) - Math.log(c[i - 1])));
  const tr = c.map((_, i) => (i === 0 ? h[i] - l[i] : Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1]))));
  const atr = rollMean(tr, 20);
  const vol = rollStd(lr, 30).map(x => x + 1e-12);
  const i = n - 1;
  const rng = h[i] - l[i];
  const f: Record<string, number> = {};
  for (const k of [1, 2, 3, 5, 10]) f[`r${k}`] = lr[i - (k - 1)] / vol[i];
  for (const k of [15, 30, 60]) f[`R${k}`] = Math.log(c[i] / c[i - k]) / (vol[i] * Math.sqrt(k));
  f.body = div(c[i] - o[i], rng);
  f.uw = div(h[i] - Math.max(o[i], c[i]), rng);
  f.lw = div(Math.min(o[i], c[i]) - l[i], rng);
  f.clv = div(2 * c[i] - h[i] - l[i], rng);
  f.body1 = div(c[i - 1] - o[i - 1], h[i - 1] - l[i - 1]);
  f.rng_atr = (h[i] - l[i]) / atr[i];
  f.atr_ratio = rollMean(tr, 5)[i] / atr[i];
  f.vol_ratio = rollStd(lr, 10)[i] / rollStd(lr, 60)[i];
  const delta = v.map((x, j) => 2 * div(tbv[j], x) - 1);
  f.tbr = delta[i];
  f.tbr1 = delta[i - 1];
  f.tbr5 = rollMean(delta, 5)[i];
  f.tbr20 = rollMean(delta, 20)[i];
  const dv = delta.map((d, j) => d * v[j]);
  f.cvd5 = rollSum(dv, 5)[i] / rollSum(v, 5)[i];
  f.cvd20 = rollSum(dv, 20)[i] / rollSum(v, 20)[i];
  f.vz = v[i] / rollMean(v, 20)[i];
  f.vz60 = v[i] / rollMean(v, 60)[i];
  f.nz = nt[i] / rollMean(nt, 20)[i];
  f.vpa = Math.sign(c[i] - o[i]) * f.vz;
  for (const p of [9, 20, 50]) f[`ema${p}`] = (c[i] - ewm(c, 2 / (p + 1))[i]) / atr[i];
  const e20 = ewm(c, 2 / 21);
  f.ema_slope20 = (e20[i] - e20[i - 3]) / atr[i];
  const g = ewm(lr.map(x => (isFinite(x) ? Math.max(x, 0) : NaN)), 1 / 14)[i];
  const ls = ewm(lr.map(x => (isFinite(x) ? -Math.min(x, 0) : NaN)), 1 / 14)[i];
  f.rsi = 100 - 100 / (1 + g / (ls + 1e-12));
  for (const p of [20, 60]) {
    const hh = rollMax(h, p)[i], ll = rollMin(l, p)[i];
    f[`pos${p}`] = div(c[i] - ll, hh - ll);
  }
  const col = c.map((x, j) => Math.sign(x - o[j]));
  let streak = 1;
  for (let j = i - 1; j >= 0 && col[j] === col[i]; j--) streak++;
  f.streak = streak * col[i];
  const dt = new Date(bars[i].ts);
  const mins = dt.getUTCHours() * 60 + dt.getUTCMinutes();
  f.tod_s = Math.sin((2 * Math.PI * mins) / 1440);
  f.tod_c = Math.cos((2 * Math.PI * mins) / 1440);
  f.dow = (dt.getUTCDay() + 6) % 7; // pandas: Monday=0
  f.minute_mod = dt.getUTCMinutes() % 15;
  // cross-asset (other bars aligned to the same open times)
  const oc = other.map(b => (b ? b.close : NaN));
  const olr = oc.map((x, j) => (j === 0 ? NaN : Math.log(x) - Math.log(oc[j - 1])));
  const ovol = rollStd(olr, 30).map(x => x + 1e-12);
  f.o_r1 = olr[i] / ovol[i];
  f.o_r5 = Math.log(oc[i] / oc[i - 5]) / (ovol[i] * Math.sqrt(5));
  const ob = other[i];
  f.o_tbr = ob ? 2 * div(ob.takerBuy, ob.volume) - 1 : NaN;
  // v2 inputs (BTC model): ETH cross-asset, 4h trend, 60-bar flow, BTC-vs-ETH spread
  if (eth) {
    const ec = eth.map(b => (b ? b.close : NaN));
    const elr = ec.map((x, j) => (j === 0 ? NaN : Math.log(x) - Math.log(ec[j - 1])));
    const evol = rollStd(elr, 30).map(x => x + 1e-12);
    f.e_r1 = elr[i] / evol[i];
    f.e_r5 = Math.log(ec[i] / ec[i - 5]) / (evol[i] * Math.sqrt(5));
    const eb = eth[i];
    f.e_tbr = eb ? 2 * div(eb.takerBuy, eb.volume) - 1 : NaN;
    f.btc_eth_spread = f.r1 - f.e_r1;
  }
  f.R240 = i >= 240 ? Math.log(c[i] / c[i - 240]) / (vol[i] * Math.sqrt(240)) : NaN;
  f.cvd60 = rollSum(dv, 60)[i] / rollSum(v, 60)[i];
  for (const k of Object.keys(f)) if (!isFinite(f[k])) f[k] = NaN;
  return f;
}

function walkTree(node: any, x: number[]): number {
  while (node.leaf_value === undefined) {
    const val = x[node.split_feature];
    let goLeft: boolean;
    const mt = node.missing_type;
    if (!isFinite(val)) {
      if (mt === "NaN" || mt === "Zero") goLeft = node.default_left;
      else goLeft = 0 <= node.threshold; // LightGBM maps NaN→0 when missing_type is None
    } else if (mt === "Zero" && val === 0) {
      goLeft = node.default_left;
    } else {
      goLeft = val <= node.threshold;
    }
    node = goLeft ? node.left_child : node.right_child;
  }
  return node.leaf_value;
}

export function predictProbUp(model: MlModel, feats: Record<string, number>): number {
  const x = model.features.map(k => (k in feats ? feats[k] : NaN));
  let raw = 0;
  for (const t of model.trees) raw += walkTree(t, x);
  return 1 / (1 + Math.exp(-raw));
}

export interface MlPrediction {
  model: string;
  direction: "BUY" | "SELL";
  prob_up: number;
  edge: number;
  actionable: boolean;
  min_edge: number;
  historical_hit_rate_pct: number; // walk-forward OOS hit rate of this edge band
  band_samples: number;
  target_candle_open: number; // sec — the candle this prediction is for
  provisional: boolean; // true = computed from a still-forming bar seconds before close (preview)
  trained_until: string;
}

/**
 * bars: chronological 1m bars (may include the forming bar as the last element).
 * Uses closed bars only; within the last `previewSecs` of the forming bar it treats the
 * nearly-finished bar as closed and returns a provisional prediction for the NEXT candle.
 */
export function runMlPrediction(
  appSymbol: string,
  bars: MlBar[],
  otherBars: MlBar[],
  nowMs = Date.now(),
  previewSecs = 5,
  ethBars?: MlBar[],
  tf = "1m"
): MlPrediction | null {
  const model = loadMlModel(appSymbol, tf);
  const minBars = model?.min_bars ?? ML_MIN_BARS;
  if (!model || bars.length < minBars) return null;
  const tfMs = TF_MS[tf] || 60_000;
  const last = bars[bars.length - 1];
  const lastEnd = last.ts + tfMs;
  let closed = bars;
  let provisional = false;
  if (nowMs < lastEnd) {
    if (lastEnd - nowMs <= previewSecs * 1000) provisional = true; // preview from the almost-closed bar
    else closed = bars.slice(0, -1);
  }
  if (closed.length < minBars) return null;
  const window = closed.slice(-400);
  const oMap = new Map(otherBars.map(b => [b.ts, b]));
  const other = window.map(b => oMap.get(b.ts));
  const needsEth = model.features.includes("e_r1");
  if (needsEth && (!ethBars || ethBars.length < ML_MIN_BARS)) return null;
  const eMap = needsEth ? new Map(ethBars!.map(b => [b.ts, b])) : null;
  const feats = computeMlFeatures(window, other, eMap ? window.map(b => eMap.get(b.ts)) : undefined);
  const p = predictProbUp(model, feats);
  const edge = Math.abs(p - 0.5);
  const minEdge = MIN_EDGE_OVERRIDE[tf === "1m" ? appSymbol : `${appSymbol}_${tf}`] ?? model.min_edge_actionable;
  const band = model.calibration.find(r => edge >= r.edge_min && edge < r.edge_max) || model.calibration[0];
  return {
    model: model.name,
    direction: p >= 0.5 ? "BUY" : "SELL",
    prob_up: Number(p.toFixed(4)),
    edge: Number(edge.toFixed(4)),
    actionable: edge >= minEdge,
    min_edge: minEdge,
    historical_hit_rate_pct: band.oos_hit_rate,
    band_samples: band.n,
    target_candle_open: Math.floor(window[window.length - 1].ts / 1000) + tfMs / 1000,
    provisional,
    trained_until: model.trained_until,
  };
}
