/**
 * FORECAST RANGE v2 — "risk map" for the next 12 candles. Direction is NOT predicted (tested ~50%);
 * everything here is about HOW FAR price moves, which is measurable and was tested on 18 months of
 * real gold (Dukascopy spot) and BTC (Binance) candles, train 60% / test 40% by time.
 *
 *  1. Fan bands 50/80/95%: close ± q_p · σ, σ = ATR50·√12·f (f = time-of-day factor), q_p = calibrated
 *     quantiles of |z| (z = 12-candle move / σ). Test-set coverage ≈ 49/79/95%.
 * 11. Live self-calibration: every forecast is scored after 12 candles (table range_scores); once 200+
 *     live results exist, each band's width moves toward the live quantile so coverage stays honest.
 *  3. Time-of-day factor f (hour profile). Tested: it did NOT make bands tighter (ATR already adapts),
 *     so it is kept only because the squeeze model uses it.
 *  6. TP-before-SL: driftless Brownian motion with per-candle std κ·ATR50·profile, Monte Carlo.
 *     Calibration checked against real highs/lows (predicted vs real within a few points).
 *  8. Squeeze: P(next 12 candles' range > last 12 candles' range | ATR10/ATR50, f), lookup table.
 */
import fs from "fs";
import path from "path";
import { sql } from "drizzle-orm";
import { db } from "./db";

export const RANGE_N = 12;
type Bar = { time: number; open: number; high: number; low: number; close: number };
interface TfParams {
  profile: number[]; q: Record<string, number>; hist_cov: Record<string, number>; kappa: number;
  comp_edges: (number | null)[]; f_edges: number[]; squeeze: (number | null)[][];
  squeeze_hit: number | null; squeeze_per_day: number; tp_cal: number[][];
}
let params: Record<string, Record<string, TfParams>> | null = null;
function P(market: string, tf: string): TfParams | null {
  if (!params) {
    try {
      const f = path.resolve(process.cwd(), "server", "ml-models", "range_params.json");
      params = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : {};
    } catch { params = {}; }
  }
  return params?.[market]?.[tf] ?? null;
}
const BANDS = ["0.5", "0.8", "0.95"] as const;
const tfSecs = (tf: string) => (tf === "1m" ? 60 : parseInt(tf, 10) * 60);

/** Wilder ATR series end values (pandas ewm(alpha=1/n, adjust=False) seeded with the first TR). */
function wilderLast(trs: number[], n: number): number {
  let a = NaN;
  for (const t of trs) a = isNaN(a) ? t : a + (t - a) / n;
  return a;
}

export interface RangeCore { c: number; sigma: number; atr50: number; atr10: number; f: number; pastProf: number; nextProf: number[]; lastTime: number }

/** Core numbers from CLOSED bars (oldest first). */
export function rangeCore(market: string, tf: string, closed: Bar[]): RangeCore | null {
  const p = P(market, tf);
  if (!p || closed.length < 120) return null;
  const trs: number[] = [];
  for (let i = 0; i < closed.length; i++) {
    const h = closed[i].high, l = closed[i].low, pc = i > 0 ? closed[i - 1].close : NaN;
    trs.push(i > 0 ? Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)) : h - l);
  }
  const atr50 = wilderLast(trs, 50), atr10 = wilderLast(trs, 10);
  const secs = tfSecs(tf);
  const hourOf = (t: number) => new Date(t * 1000).getUTCHours();
  const last50 = closed.slice(-50);
  const pastProf = last50.reduce((s, b) => s + p.profile[hourOf(b.time)], 0) / last50.length;
  const lastTime = closed[closed.length - 1].time;
  const nextProf = Array.from({ length: RANGE_N }, (_, k) => p.profile[hourOf(lastTime + (k + 1) * secs)]);
  const fut = nextProf.reduce((s, x) => s + x, 0) / RANGE_N;
  const f = Math.min(2.5, Math.max(0.4, fut / pastProf));
  const c = closed[closed.length - 1].close;
  const sigma = atr50 * Math.sqrt(RANGE_N) * f;
  if (!(c > 0) || !(sigma > 0)) return null;
  return { c, sigma, atr50, atr10, f, pastProf, nextProf, lastTime };
}

// ---------- 11: live self-calibration ----------
let tableReady = false;
async function ensureTable() {
  if (tableReady) return;
  await db.execute(sql`CREATE TABLE IF NOT EXISTS range_scores (
    market text NOT NULL, tf text NOT NULL, from_sec integer NOT NULL, z double precision NOT NULL,
    q50 double precision NOT NULL, q80 double precision NOT NULL, q95 double precision NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (market, tf, from_sec))`);
  tableReady = true;
}
const liveCache = new Map<string, { at: number; v: LiveCal }>();
interface LiveCal { n: number; q: Record<string, number>; cov: Record<string, number | null> }
async function liveCal(market: string, tf: string): Promise<LiveCal> {
  const k = `${market}|${tf}`;
  const hit = liveCache.get(k);
  if (hit && Date.now() - hit.at < 60_000) return hit.v;
  const p = P(market, tf)!;
  let v: LiveCal = { n: 0, q: { ...p.q }, cov: { "0.5": null, "0.8": null, "0.95": null } };
  try {
    await ensureTable();
    const res: any = await db.execute(sql`SELECT z, q50, q80, q95 FROM range_scores WHERE market = ${market} AND tf = ${tf}
      ORDER BY from_sec DESC LIMIT 500`);
    const rows: any[] = res?.rows ?? res ?? [];
    const n = rows.length;
    if (n > 0) {
      const az = rows.map(r => Math.abs(Number(r.z))).sort((a, b) => a - b);
      const quant = (pp: number) => az[Math.min(n - 1, Math.floor(pp * n))];
      const w = n >= 200 ? Math.min(1, n / 500) : 0;           // start adjusting after 200 live results
      const q: Record<string, number> = {};
      for (const b of BANDS) {
        const adj = Math.min(1.5, Math.max(0.7, quant(Number(b)) / p.q[b]));
        q[b] = p.q[b] * (1 + w * (adj - 1));
      }
      const cov = {
        "0.5": rows.filter(r => Math.abs(Number(r.z)) <= Number(r.q50)).length / n,
        "0.8": rows.filter(r => Math.abs(Number(r.z)) <= Number(r.q80)).length / n,
        "0.95": rows.filter(r => Math.abs(Number(r.z)) <= Number(r.q95)).length / n,
      };
      v = { n, q, cov };
    }
  } catch { /* fall back to tested quantiles */ }
  liveCache.set(k, { at: Date.now(), v });
  return v;
}

// ---------- 8: squeeze ----------
function squeezeP(p: TfParams, comp: number, f: number): number | null {
  const e = p.comp_edges;
  let ci = 9;
  for (let i = 1; i < e.length; i++) { const hi = e[i] == null ? Infinity : e[i]!; if (comp <= hi) { ci = i - 1; break; } }
  const fi = f <= p.f_edges[0] ? 0 : f <= p.f_edges[1] ? 1 : 2;
  return p.squeeze[ci]?.[fi] ?? null;
}
const SQUEEZE_ALERT = 0.65;

export async function buildForecastRange(market: string, tf: string, closed: Bar[]) {
  const p = P(market, tf);
  const core = rangeCore(market, tf, closed);
  if (!p || !core) return null;
  const cal = await liveCal(market, tf);
  const dp = core.c > 1000 ? 2 : 4;
  const r = (x: number) => Number(x.toFixed(dp));
  const bands = BANDS.map(b => ({
    level: Math.round(Number(b) * 100),
    low: r(core.c - cal.q[b] * core.sigma), high: r(core.c + cal.q[b] * core.sigma),
    tested_pct: Number((p.hist_cov[b] * 100).toFixed(1)),
    live_pct: cal.cov[b] == null ? null : Number((cal.cov[b]! * 100).toFixed(1)),
  }));
  const sp = squeezeP(p, core.atr10 / core.atr50, core.f);
  const secs = tfSecs(tf);
  return {
    candles: RANGE_N, from: core.lastTime + secs, until: core.lastTime + secs * (RANGE_N + 1), center: r(core.c),
    bands, live_n: cal.n, self_calibrating: cal.n >= 200,
    // legacy fields (80% band) for older clients
    low: bands[1].low, high: bands[1].high, width: r(bands[1].high - core.c), tested_inside_pct: bands[1].tested_pct,
    squeeze: sp == null ? null : {
      p: Number((sp * 100).toFixed(1)), alert: sp >= SQUEEZE_ALERT,
      tested_hit_pct: p.squeeze_hit == null ? null : Number((p.squeeze_hit * 100).toFixed(1)),
      note: "Chance the next 12 candles move MORE than the last 12 (size only, no direction).",
    },
    note: "Likely price zones after 12 candles. Not a direction call.",
  };
}

// ---------- 6: TP before SL ----------
function mulberry32(seed: number) {
  return () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
export function tpSlOdds(market: string, tf: string, closed: Bar[], side: "BUY" | "SELL", tp: number, sl: number, entry?: number, paths = 4000) {
  const p = P(market, tf);
  const core = rangeCore(market, tf, closed);
  if (!p || !core) return null;
  // start from the trade's entry price when given (must be near the market: within one 12-candle sigma)
  const useEntry = typeof entry === "number" && isFinite(entry) && entry > 0 && Math.abs(entry - core.c) <= core.sigma;
  const start = useEntry ? entry! : core.c;
  const up = side === "BUY" ? tp - start : sl - start;          // distance to upper barrier
  const dn = side === "BUY" ? start - sl : start - tp;          // distance to lower barrier
  if (!(up > 0) || !(dn > 0)) return { error: side === "BUY" ? "For BUY, TP must be above and SL below the entry." : "For SELL, TP must be below and SL above the entry." };
  const SUB = 10;
  const sds: number[] = [];
  for (const hp of core.nextProf) { const s = (p.kappa * core.atr50 * hp / core.pastProf) / Math.sqrt(SUB); for (let j = 0; j < SUB; j++) sds.push(s); }
  const rnd = mulberry32(12345);
  const gauss = () => { let u = 0, v = 0; while (u === 0) u = rnd(); v = rnd(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
  let hu = 0, hd = 0, minNoise: number[] = [], maxNoise: number[] = [];
  for (let i = 0; i < paths; i++) {
    let x = 0, done = false, lo = 0, hi = 0;
    for (const s of sds) {
      x += gauss() * s; if (x < lo) lo = x; if (x > hi) hi = x;
      if (!done) { if (x >= up) { hu++; done = true; } else if (x <= -dn) { hd++; done = true; } }
    }
    minNoise.push(-lo); maxNoise.push(hi);
  }
  // raw random-walk odds, then mapped through the measured calibration (model predicted vs real
  // highs/lows on the test period): the random walk over-estimates touches, real "neither" is commoner
  const calMap = (x: number) => {
    const pts = p.tp_cal.filter(r => r[2] >= 50).map(r => [r[0], r[1]]).sort((a, b) => a[0] - b[0]);
    if (!pts.length) return x;
    if (x <= pts[0][0]) return x * (pts[0][1] / pts[0][0]);
    for (let i = 1; i < pts.length; i++) if (x <= pts[i][0]) {
      const [x0, y0] = pts[i - 1], [x1, y1] = pts[i];
      return y0 + (y1 - y0) * (x - x0) / (x1 - x0);
    }
    const [xl, yl] = pts[pts.length - 1];
    return Math.min(1, yl + (x - xl) * ((1 - yl) / Math.max(1e-6, 1 - xl)));
  };
  const pTp = calMap((side === "BUY" ? hu : hd) / paths), pSl = calMap((side === "BUY" ? hd : hu) / paths);
  const tpDist = Math.abs(tp - start), slDist = Math.abs(sl - start);
  const ev = (pTp * tpDist - pSl * slDist) / slDist;              // per $1 risked, ignoring "neither"
  // tightest stop that random noise only touches 10% of the time within 12 candles
  const q90 = (a: number[]) => a.sort((x, y) => x - y)[Math.floor(0.9 * a.length)];
  const dp = start > 1000 ? 2 : 4;
  const safeSl = side === "BUY" ? start - q90(minNoise) : start + q90(maxNoise);
  return {
    price: Number(start.toFixed(dp)), entry: Number(start.toFixed(dp)), entry_source: useEntry ? "entry" : "last close", side, tp, sl, candles: RANGE_N,
    p_tp_first: Number((pTp * 100).toFixed(1)), p_sl_first: Number((pSl * 100).toFixed(1)),
    p_neither: Number((Math.max(0, 1 - pTp - pSl) * 100).toFixed(1)),
    ev_per_dollar_risked: Number(ev.toFixed(2)),
    safe_sl: Number(safeSl.toFixed(dp)),
    calibration: p.tp_cal.map(([pred, real, n]) => ({ predicted: pred, real, n })),
    note: "Random-walk model calibrated on real highs/lows (no direction edge assumed).",
  };
}

// ---------- 11: record & score every forecast ----------
interface Pend { market: string; tf: string; from: number; c: number; sigma: number; q: Record<string, number>; target: number; due: number }
const pend = new Map<string, Pend>();
let started = false;
export function startRangeScorer(deps: {
  markets: string[]; tfs: string[]; isOpen: (m: string) => boolean;
  getClosed: (m: string, tf: string) => Promise<Bar[] | null>;
}) {
  if (started) return; started = true;
  ensureTable().catch(() => {});
  const lastFrom = new Map<string, number>();
  setInterval(async () => {
    const now = Date.now() / 1000;
    for (const m of deps.markets) {
      if (!deps.isOpen(m)) continue;
      for (const tf of deps.tfs) {
        const secs = tfSecs(tf), open = Math.floor(now / secs) * secs, el = now - open;
        const key = `${m}|${tf}`;
        if (el < 3 || el > 40 || lastFrom.get(key) === open) continue;
        try {
          const closed = await deps.getClosed(m, tf);
          const core = closed && rangeCore(m, tf, closed);
          if (!core || core.lastTime + secs !== open) continue;
          lastFrom.set(key, open);
          const cal = await liveCal(m, tf);
          pend.set(`${key}|${open}`, { market: m, tf, from: open, c: core.c, sigma: core.sigma, q: cal.q,
            target: core.lastTime + RANGE_N * secs, due: open + RANGE_N * secs + 3 });
        } catch { /* next tick */ }
      }
    }
    // score forecasts whose 12th candle has closed
    const byMt = new Map<string, Pend[]>();
    pend.forEach((p, k) => {
      if (now < p.due) return;
      if (now > p.due + 900) { pend.delete(k); return; }
      const mk = `${p.market}|${p.tf}`; (byMt.get(mk) || byMt.set(mk, []).get(mk)!).push(p); pend.delete(k);
    });
    for (const list of Array.from(byMt.values())) {
      try {
        const closed = await deps.getClosed(list[0].market, list[0].tf);
        if (!closed) continue;
        await ensureTable();
        for (const p of list) {
          const bar = closed.find(b => b.time === p.target);
          if (!bar) continue;
          const z = (bar.close - p.c) / p.sigma;
          await db.execute(sql`INSERT INTO range_scores (market, tf, from_sec, z, q50, q80, q95)
            VALUES (${p.market}, ${p.tf}, ${p.from}, ${z}, ${p.q["0.5"]}, ${p.q["0.8"]}, ${p.q["0.95"]}) ON CONFLICT DO NOTHING`);
        }
        liveCache.delete(`${list[0].market}|${list[0].tf}`);
      } catch (e: any) { console.warn("[Range] scoring failed:", e?.message || e); }
    }
  }, 2000);
  setInterval(() => { db.execute(sql`DELETE FROM range_scores WHERE created_at < now() - interval '30 days'`).catch(() => {}); }, 6 * 3600_000);
  console.log("[Range] forecast-range live scoring started");
}

/** Squeeze probability (0-1) for given closed bars, for other models that use it as an input. */
export function squeezeFor(market: string, tf: string, core: RangeCore): number | null {
  const p = P(market, tf);
  return p ? squeezeP(p, core.atr10 / core.atr50, core.f) : null;
}
