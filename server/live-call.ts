/**
 * LIVE (intra-candle) AI call — updated continuously while the candle forms.
 *
 * Question it answers at any moment: "from the price RIGHT NOW, will this candle close higher or lower?"
 * That is exactly how a trade placed mid-candle settles (strike = live price, expiry = candle close).
 *
 * Models (server/ml-models/*_live_lgbm.json) were trained on 2 years of 1m data, sampling every minute
 * inside each 5m/15m candle, with walk-forward out-of-sample testing. Inputs: the recent 1m bars,
 * the candle so far (how far it moved, where price sits in its range, buyer share), and the
 * previous closed candles at that timeframe.
 *
 * Switching rule: the direction changes only when the model's probability for the other side
 * reaches 50% + SWITCH_MARGIN, so tiny wiggles around 50/50 don't make it flicker.
 */
import { computeMlFeatures, loadMlModel, predictProbUp, type MlBar } from "./ml-candle-model";

const SWITCH_MARGIN = 0.01;

export interface LiveCall {
  direction: "BUY" | "SELL";
  prob_up: number;
  edge: number;
  strong: boolean;               // band tested >= 55% out of sample
  band_hit_rate_pct: number;
  minute_in_candle: number;      // minutes completed (1..K-1) used by the model
  candle_open: number;           // sec
  candle_close: number;          // sec
  updated_at: number;            // ms
  switches: number;              // direction changes so far in this candle
  model: string;
}

/** Features at "now": bars1m chronological, last element = the bar treated as just-closed (price now). */
export function computeIntraFeatures(
  bars1m: MlBar[], other1m: (MlBar | undefined)[], htfClosed: MlBar[], K: number, candleOpenMs: number
): Record<string, number> {
  const f = computeMlFeatures(bars1m, other1m);
  const n = bars1m.length, i = n - 1;
  const inCandle = bars1m.filter(b => b.ts >= candleOpenMs);
  const k = inCandle.length;
  const cOpen = inCandle.length ? inCandle[0].open : NaN;
  let hi = -Infinity, lo = Infinity, tb = 0, vv = 0;
  for (const b of inCandle) { hi = Math.max(hi, b.high); lo = Math.min(lo, b.low); tb += b.takerBuy; vv += b.volume; }
  let s = 0;
  for (let j = Math.max(0, n - 60); j < n; j++) s += bars1m[j].high - bars1m[j].low;
  const atr = n >= 60 ? s / 60 : NaN;
  const c = bars1m[i].close;
  f.k_frac = k / K;
  f.p_move = (c - cOpen) / atr;
  f.p_pos = hi - lo !== 0 ? (c - lo) / (hi - lo) : NaN;
  f.p_rng = (hi - lo) / atr;
  f.p_tbr = vv !== 0 ? (2 * tb) / vv - 1 : NaN;
  const h = computeMlFeatures(htfClosed, htfClosed.map(() => undefined));
  for (const [key, val] of Object.entries(h)) f[`H_${key}`] = val;
  for (const key of Object.keys(f)) if (!isFinite(f[key])) f[key] = NaN;
  return f;
}

const state = new Map<string, { candleOpen: number; dir: "BUY" | "SELL"; switches: number; frozen?: LiveCall }>();

/**
 * bars1m: recent 1m bars (forming bar may be last). htfBars: bars at timeframe K (forming may be last).
 * Returns null when there is no live model or not enough history.
 */
export function runLiveCall(
  appSymbol: string, tf: string, bars1m: MlBar[], other1m: MlBar[], htfBars: MlBar[], nowMs = Date.now()
): LiveCall | null {
  const model = loadMlModel(appSymbol, `${tf}_live`);
  if (!model) return null;
  const K = Number((model as any).candle_minutes) || parseInt(tf, 10);
  const kMs = K * 60_000;
  const candleOpenMs = Math.floor(nowMs / kMs) * kMs;
  let win = bars1m;
  const last = win[win.length - 1];
  if (last && last.ts + 60_000 > nowMs) {
    // forming 1m bar: use it as "price now" while it still leaves at least one full minute to the close;
    // in the candle's last minute keep the call from the last minute boundary (that is what was tested)
    const completed = win.filter(b => b.ts >= candleOpenMs && b.ts + 60_000 <= nowMs).length;
    if (completed + 1 > K - 1) win = win.slice(0, -1);
  }
  win = win.slice(-400);
  if (win.length < 260 || !win.some(b => b.ts >= candleOpenMs)) return null;
  const htfClosed = htfBars.filter(b => b.ts < candleOpenMs).slice(-400);
  if (htfClosed.length < 80) return null;
  const oMap = new Map(other1m.map(b => [b.ts, b]));
  const feats = computeIntraFeatures(win, win.map(b => oMap.get(b.ts)), htfClosed, K, candleOpenMs);
  const p = predictProbUp(model, feats);
  const key = `${appSymbol}:${tf}`;
  let st = state.get(key);
  if (!st || st.candleOpen !== candleOpenMs) {
    st = { candleOpen: candleOpenMs, dir: p >= 0.5 ? "BUY" : "SELL", switches: 0 };
    state.set(key, st);
  } else if (st.dir === "BUY" && p <= 0.5 - SWITCH_MARGIN) { st.dir = "SELL"; st.switches++; }
  else if (st.dir === "SELL" && p >= 0.5 + SWITCH_MARGIN) { st.dir = "BUY"; st.switches++; }
  const edge = Math.abs(p - 0.5);
  const band = model.calibration.find(r => edge >= r.edge_min && edge < r.edge_max) || model.calibration[0];
  const agrees = (st.dir === "BUY") === (p >= 0.5);
  return {
    direction: st.dir,
    prob_up: Number(p.toFixed(4)),
    edge: Number(edge.toFixed(4)),
    strong: agrees && band.oos_hit_rate >= 55,
    band_hit_rate_pct: band.oos_hit_rate,
    minute_in_candle: win.filter(b => b.ts >= candleOpenMs).length,
    candle_open: candleOpenMs / 1000,
    candle_close: (candleOpenMs + kMs) / 1000,
    updated_at: nowMs,
    switches: st.switches,
    model: model.name,
  };
}

// ── 1m live call from 1-second bars (BTC) ───────────────────────────────────────────
// Tested (20 days out of sample, every 5s inside each minute): 53.1% overall vs 50.5% for holding
// the candle-open call; ~57% on its strong calls. The call is frozen from second 50: by the time a
// later call reaches the screen (~2–3s) there would be no time left to act on it.
export const LIVE_1M_FREEZE_SEC = 50;

/** Fill missing seconds (no trades) the way training did: flat bar at the previous close, zero volume. */
export function fillSeconds(secs: MlBar[], fromMs: number, toMs: number): MlBar[] {
  const byTs = new Map(secs.map(b => [b.ts, b]));
  const out: MlBar[] = [];
  let prev = secs.filter(b => b.ts < fromMs).pop()?.close ?? secs[0]?.open;
  for (let t = fromMs; t <= toMs; t += 1000) {
    const b = byTs.get(t);
    if (b) { out.push(b); prev = b.close; }
    else if (prev !== undefined) out.push({ ts: t, open: prev, high: prev, low: prev, close: prev, volume: 0, trades: 0, takerBuy: 0 });
  }
  return out;
}

/** secs: filled 1s bars ending at "now" (last = current second). bars1m: closed 1m bars up to the previous minute. */
export function computeIntra1sFeatures(
  secs: MlBar[], bars1m: MlBar[], other1m: (MlBar | undefined)[], pOpen: number
): Record<string, number> {
  const f = computeMlFeatures(bars1m, other1m);
  const n1 = bars1m.length;
  let s = 0;
  for (let j = Math.max(0, n1 - 60); j < n1; j++) s += bars1m[j].high - bars1m[j].low;
  const atr = n1 >= 60 ? s / 60 : NaN;
  const now = secs[secs.length - 1];
  const minuteOpen = Math.floor(now.ts / 60_000) * 60_000;
  const inMin = secs.filter(b => b.ts >= minuteOpen);
  const c = now.close, cOpen = inMin[0].open;
  let hi = -Infinity, lo = Infinity, tb = 0, vv = 0;
  for (const b of inMin) { hi = Math.max(hi, b.high); lo = Math.min(lo, b.low); tb += b.takerBuy; vv += b.volume; }
  const N = secs.length;
  const sum = (key: "volume" | "takerBuy" | "trades", w: number) => { let t = 0; for (let j = N - w; j < N; j++) t += (secs[j] as any)[key]; return t; };
  f.s_frac = ((now.ts - minuteOpen) / 1000) / 60;
  f.p_move = (c - cOpen) / atr;
  f.p_pos = hi - lo !== 0 ? (c - lo) / (hi - lo) : NaN;
  f.p_rng = (hi - lo) / atr;
  f.p_tbr = vv !== 0 ? (2 * tb) / vv - 1 : NaN;
  for (const w of [5, 15, 30]) {
    f[`s_r${w}`] = N > w ? (c - secs[N - 1 - w].close) / atr : NaN;
    const v = sum("volume", w);
    f[`s_tbr${w}`] = v !== 0 ? (2 * sum("takerBuy", w)) / v - 1 : NaN;
  }
  const n300 = sum("trades", 300) / 30, v300 = sum("volume", 300) / 30;
  f.s_nrate = N >= 300 && n300 !== 0 ? sum("trades", 10) / n300 : NaN;
  f.s_vrate = N >= 300 && v300 !== 0 ? sum("volume", 10) / v300 : NaN;
  f.p_open = pOpen;
  for (const key of Object.keys(f)) if (!isFinite(f[key])) f[key] = NaN;
  return f;
}

/** 1m live call. secsRaw: recent 1s klines (gaps allowed). bars1m/other1m may include the forming minute. */
export function runLiveCall1m(
  appSymbol: string, secsRaw: MlBar[], bars1m: MlBar[], other1m: MlBar[], pOpen: number, nowMs = Date.now()
): LiveCall | null {
  const model = loadMlModel(appSymbol, "1m_live");
  if (!model || !secsRaw.length || !isFinite(pOpen)) return null;
  const minuteOpen = Math.floor(nowMs / 60_000) * 60_000;
  const key = `${appSymbol}:1m`;
  let st = state.get(key);
  const secIn = Math.floor((nowMs - minuteOpen) / 1000);
  if (st && st.candleOpen === minuteOpen && st.frozen) return { ...st.frozen, updated_at: nowMs, minute_in_candle: secIn };
  const lastTs = secsRaw[secsRaw.length - 1].ts;
  const upto = Math.min(lastTs, minuteOpen + LIVE_1M_FREEZE_SEC * 1000);
  if (upto < minuteOpen) return null;                       // no trade yet in this minute
  const secs = fillSeconds(secsRaw, upto - 329_000, upto);
  if (secs.length < 330) return null;
  const closed = bars1m.filter(b => b.ts < minuteOpen).slice(-400);
  if (closed.length < 260) return null;
  const oMap = new Map(other1m.map(b => [b.ts, b]));
  const feats = computeIntra1sFeatures(secs, closed, closed.map(b => oMap.get(b.ts)), pOpen);
  const p = predictProbUp(model, feats);
  if (!st || st.candleOpen !== minuteOpen) { st = { candleOpen: minuteOpen, dir: p >= 0.5 ? "BUY" : "SELL", switches: 0 }; state.set(key, st); }
  else if (secIn <= LIVE_1M_FREEZE_SEC + 2) {
    if (st.dir === "BUY" && p <= 0.5 - SWITCH_MARGIN) { st.dir = "SELL"; st.switches++; }
    else if (st.dir === "SELL" && p >= 0.5 + SWITCH_MARGIN) { st.dir = "BUY"; st.switches++; }
  }
  const edge = Math.abs(p - 0.5);
  const band = model.calibration.find(r => edge >= r.edge_min && edge < r.edge_max) || model.calibration[0];
  const out: LiveCall = {
    direction: st.dir, prob_up: Number(p.toFixed(4)), edge: Number(edge.toFixed(4)),
    strong: (st.dir === "BUY") === (p >= 0.5) && band.oos_hit_rate >= 55, band_hit_rate_pct: band.oos_hit_rate,
    minute_in_candle: secIn, candle_open: minuteOpen / 1000, candle_close: minuteOpen / 1000 + 60,
    updated_at: nowMs, switches: st.switches, model: model.name,
  };
  if (upto >= minuteOpen + LIVE_1M_FREEZE_SEC * 1000) st.frozen = out;   // hold this call to the close
  return out;
}
