/**
 * Real spot gold (OANDA XAU/USD via Finnhub) for XAUUSD — active when FINNHUB_API_KEY is set
 * and enough history exists.
 *
 * - Live ticks arrive on the server's existing Finnhub websocket (free plan: one socket per key)
 *   and are fed in with ingestSpotGoldTick(); 1m candles are built in memory.
 * - Closed 1m candles are saved to the database, so history survives restarts and deploys
 *   (Finnhub's free plan has no candle history). A first-ever start needs ~1h of ticks before
 *   gold switches over, and ~5h before the AI model has enough bars.
 * - Everything switches together via spotGoldReady(): chart symbol, AI candles, EP/TP/SL,
 *   instrument price and settlement. Until then XAUUSD stays on PAXG exactly as before.
 *
 * (TwelveData was evaluated and rejected: its free 1m gold data contains synthetic weekend prices
 *  and is 61–67% predictable minute-to-minute, which real markets are not.)
 */
import { sql } from "drizzle-orm";
import { db } from "./db";
import { fetchDukaMinuteBars } from "./dukascopy";

const KEY = () => process.env.FINNHUB_API_KEY || "";
export const spotGoldEnabled = () => Boolean(KEY());
export const FINNHUB_GOLD_SYMBOL = "OANDA:XAU_USD";

export interface SpotBar { time: number; open: number; high: number; low: number; close: number; volume: number; trades: number }

// ~7 trading days of 1m bars: the 30m spot model needs 150 closed 30m candles (~3.1 trading days)
const MAX_BARS = 20000;
const KEEP_DAYS = 14;
// Bars needed before XAUUSD switches to spot (override only for testing)
// Switch only when the 1m spot AI model can run (it needs 260 closed bars) — never fall back to
// the ~50% rule engine. Override only for testing.
const READY_BARS = Math.max(2, Number(process.env.SPOT_GOLD_READY_BARS) || 270);
// History must survive restarts, otherwise gold would keep flipping between feeds
const persistentDb = () => {
  const url = process.env.DATABASE_URL || "";
  return (url && !url.includes("localhost")) || process.env.SPOT_GOLD_ALLOW_EPHEMERAL === "true";
};
const bars: SpotBar[] = []; // chronological 1m bars (time = open, seconds UTC)
let lastTick: { price: number; ts: number } | null = null;
let started = false;
let lastSavedTime = 0;
let tableReady = false;
let lastDbError: string | null = null;
let restoredCount = 0;

/** Feed one real OANDA gold tick (price, epoch ms). */
export function ingestSpotGoldTick(price: number, tsMs: number) {
  if (!isFinite(price) || price <= 0) return;
  const tsSec = Math.floor((isFinite(tsMs) && tsMs > 0 ? tsMs : Date.now()) / 1000);
  const open = Math.floor(tsSec / 60) * 60;
  const last = bars[bars.length - 1];
  if (last && last.time === open) {
    last.high = Math.max(last.high, price);
    last.low = Math.min(last.low, price);
    last.close = price;
    last.volume += 1;
    last.trades += 1;
  } else if (!last || open > last.time) {
    // Short silent gaps (quiet minutes): carry flat candles so the series stays continuous
    if (last && open - last.time > 60 && open - last.time <= 15 * 60) {
      for (let t = last.time + 60; t < open; t += 60) {
        bars.push({ time: t, open: last.close, high: last.close, low: last.close, close: last.close, volume: 0, trades: 0 });
      }
    }
    const o = last && open - last.time <= 15 * 60 ? last.close : price;
    bars.push({ time: open, open: o, high: Math.max(o, price), low: Math.min(o, price), close: price, volume: 1, trades: 1 });
    if (bars.length > MAX_BARS) bars.splice(0, bars.length - MAX_BARS);
  }
  lastTick = { price, ts: Date.now() };
}

async function ensureTable() {
  if (tableReady) return;
  await db.execute(sql`CREATE TABLE IF NOT EXISTS spot_gold_bars (
    time integer PRIMARY KEY, open double precision NOT NULL, high double precision NOT NULL,
    low double precision NOT NULL, close double precision NOT NULL, ticks integer NOT NULL DEFAULT 0)`);
  tableReady = true;
}

async function loadSavedBars() {
  try {
    await ensureTable();
    const cutoff = Math.floor(Date.now() / 1000) - KEEP_DAYS * 86400;
    const res: any = await db.execute(sql`SELECT time, open, high, low, close, ticks FROM spot_gold_bars WHERE time >= ${cutoff} ORDER BY time DESC LIMIT ${MAX_BARS}`);
    const rows: any[] = (res?.rows ?? res ?? []).slice().reverse();
    const saved: SpotBar[] = rows.map(r => ({
      time: Number(r.time), open: Number(r.open), high: Number(r.high), low: Number(r.low), close: Number(r.close),
      volume: Number(r.ticks), trades: Number(r.ticks),
    }));
    const firstLive = bars.length ? bars[0].time : Infinity;
    const older = saved.filter(b => b.time < firstLive);
    bars.unshift(...older);
    if (bars.length > MAX_BARS) bars.splice(0, bars.length - MAX_BARS);
    lastSavedTime = saved.length ? saved[saved.length - 1].time : 0;
    restoredCount = older.length;
    console.log(`[SpotGold] restored ${older.length} saved 1m OANDA gold bars from the database`);
  } catch (e: any) {
    lastDbError = `restore: ${e?.message || e}`;
    console.warn("[SpotGold] could not restore saved bars:", e?.message || e);
  }
}

/** Persist closed candles (everything except the forming one) and prune > 7 days. */
async function saveClosedBars() {
  try {
    await ensureTable();
    const nowOpen = Math.floor(Date.now() / 60000) * 60;
    const toSave = bars.filter(b => b.time > lastSavedTime && b.time < nowOpen);
    for (const b of toSave) {
      await db.execute(sql`INSERT INTO spot_gold_bars (time, open, high, low, close, ticks)
        VALUES (${b.time}, ${b.open}, ${b.high}, ${b.low}, ${b.close}, ${b.trades})
        ON CONFLICT (time) DO UPDATE SET open = EXCLUDED.open, high = EXCLUDED.high, low = EXCLUDED.low, close = EXCLUDED.close, ticks = EXCLUDED.ticks`);
      lastSavedTime = b.time;
    }
    if (toSave.length && Math.random() < 0.02) {
      await db.execute(sql`DELETE FROM spot_gold_bars WHERE time < ${Math.floor(Date.now() / 1000) - KEEP_DAYS * 86400}`);
    }
  } catch (e: any) {
    lastDbError = `save: ${e?.message || e}`;
    console.warn("[SpotGold] save failed:", e?.message || e);
  }
}

// History backfill from Dukascopy (real spot gold, the same data the spot models were trained on):
// fills the last 13 days up to the last completed hour, never overwriting live OANDA candles.
const backfill = { running: false, last_run: null as string | null, added: 0, fetched: 0, error: null as string | null };
async function backfillFromDukascopy() {
  if (backfill.running) return;
  backfill.running = true;
  try {
    // skip days already well covered (>= 1000 bars), so retries only fetch what is missing
    const perDay = new Map<number, number>();
    for (const b of bars) { const d = Math.floor(b.time / 86400) * 86400; perDay.set(d, (perDay.get(d) || 0) + 1); }
    const hist = await fetchDukaMinuteBars("XAUUSD", KEEP_DAYS - 1, 1000, d => (perDay.get(d) || 0) >= 1000);
    const nowOpen = Math.floor(Date.now() / 60_000) * 60;
    const cutoff = Math.floor(Date.now() / 1000) - KEEP_DAYS * 86400;
    const have = new Set(bars.map(b => b.time));
    const add = hist.filter(b => !have.has(b.time) && b.time < nowOpen && b.time >= cutoff);
    if (add.length) {
      bars.push(...add);
      bars.sort((a, b) => a.time - b.time);
      if (bars.length > MAX_BARS) bars.splice(0, bars.length - MAX_BARS);
      htfCountCache.clear();
      try {
        await ensureTable();
        for (let i = 0; i < add.length; i += 500) {
          const chunk = add.slice(i, i + 500);
          await db.execute(sql`INSERT INTO spot_gold_bars (time, open, high, low, close, ticks) VALUES ${sql.join(
            chunk.map(b => sql`(${b.time}, ${b.open}, ${b.high}, ${b.low}, ${b.close}, ${b.trades})`), sql`, `)} ON CONFLICT (time) DO NOTHING`);
        }
      } catch (e: any) { lastDbError = `backfill save: ${e?.message || e}`; }
    }
    backfill.added += add.length; backfill.fetched = hist.length; backfill.error = null;
    console.log(`[SpotGold] Dukascopy backfill: fetched ${hist.length} 1m bars, added ${add.length}`);
  } catch (e: any) {
    backfill.error = String(e?.message || e);
    console.warn("[SpotGold] Dukascopy backfill failed:", backfill.error);
  } finally {
    backfill.running = false;
    backfill.last_run = new Date().toISOString();
  }
}

export function startSpotGoldFeed() {
  if (started || !spotGoldEnabled()) return;
  started = true;
  loadSavedBars().then(() => backfillFromDukascopy());
  // retry every 20 min while history is short (throttled downloads), then every 6h
  setInterval(() => {
    const spanDays = bars.length ? (bars[bars.length - 1].time - bars[0].time) / 86400 : 0;
    const due = !backfill.last_run || Date.now() - Date.parse(backfill.last_run) > (spanDays < 11 ? 20 * 60_000 : 6 * 3600_000);
    if (due) backfillFromDukascopy();
  }, 5 * 60_000);
  setInterval(saveClosedBars, 60_000);
  console.log("[SpotGold] real OANDA gold via Finnhub enabled (waiting for history before switching XAUUSD)");
}

/** FX / spot metals trade Sun 17:00 – Fri 17:00 New York time. */
export function isFxOpen(now = new Date()): boolean {
  const ny = new Date(now.toLocaleString("en-US", { timeZone: "America/New_York" }));
  const d = ny.getDay(), h = ny.getHours();
  if (d === 6) return false;
  if (d === 5 && h >= 17) return false;
  if (d === 0 && h < 17) return false;
  return true;
}

/** True once XAUUSD should run on spot gold (key set, enough bars, live or market closed). */
export function spotGoldReady(): boolean {
  if (!spotGoldEnabled() || !persistentDb() || bars.length < READY_BARS) return false;
  if (!isFxOpen()) return true;
  return Boolean(lastTick && Date.now() - lastTick.ts < 5 * 60_000);
}

/** Latest spot price if fresh (or the last price while the market is closed). */
export function getSpotGoldPrice(maxAgeMs = 30_000): number | undefined {
  if (!lastTick) return bars.length ? bars[bars.length - 1].close : undefined;
  if (Date.now() - lastTick.ts <= maxAgeMs || !isFxOpen()) return lastTick.price;
  return undefined;
}

/** Closed spot candles needed before a 5m/15m/30m tile switches to spot (its spot AI model needs 150). */
export const SPOT_HTF_MIN_BARS = 155;
const htfCountCache = new Map<number, { key: string; n: number }>();

/** Previous session close (last bar before the most recent 17:00 New York), as on TradingView's daily change. */
export function getSpotGoldPrevClose(now = new Date()): number | undefined {
  const ny = new Date(now.toLocaleString("en-US", { timeZone: "America/New_York" }));
  const offsetMs = now.getTime() - ny.getTime();             // NY wall clock -> UTC
  const b = new Date(ny); b.setHours(17, 0, 0, 0);
  if (ny.getTime() < b.getTime()) b.setDate(b.getDate() - 1);
  const boundary = Math.floor((b.getTime() + offsetMs) / 1000);
  for (let i = bars.length - 1; i >= 0; i--) if (bars[i].time < boundary) return bars[i].close;
  return undefined;
}

/** Change vs the spot price ~24h ago (last bar at or before then), for the price header. */
export function getSpotGoldChange24h(price: number): { changeAbs: number; changePct: number } | null {
  const t = Math.floor(Date.now() / 1000) - 86400;
  let ref: SpotBar | undefined;
  for (let i = bars.length - 1; i >= 0; i--) if (bars[i].time <= t) { ref = bars[i]; break; }
  if (!ref) return null;
  const changeAbs = price - ref.close;
  return { changeAbs, changePct: (changeAbs / ref.close) * 100 };
}

/** True when spot history has enough CLOSED candles at this timeframe for that tile's spot AI model. */
export function spotGoldReadyFor(interval: string, minBars = SPOT_HTF_MIN_BARS): boolean {
  if (!spotGoldReady()) return false;
  const secs = TF_SECS[String(interval).toLowerCase()] || 60;
  if (secs === 60) return true;
  if (!bars.length) return false;
  // count distinct closed candles at this timeframe (market-closed gaps don't count)
  const nowOpen = Math.floor(Date.now() / 1000 / secs) * secs;
  const key = `${secs}:${nowOpen}:${bars.length}:${bars[0].time}`;
  let n = htfCountCache.get(secs)?.key === key ? htfCountCache.get(secs)!.n : -1;
  if (n < 0) {
    n = 0; let prev = -1;
    for (const b of bars) { const t = Math.floor(b.time / secs) * secs; if (t !== prev && t < nowOpen) { n++; prev = t; } }
    htfCountCache.set(secs, { key, n });
  }
  return n >= minBars;
}

const TF_SECS: Record<string, number> = { "1m": 60, "3m": 180, "5m": 300, "15m": 900, "30m": 1800, "1h": 3600, "4h": 14400, "1d": 86400 };

/**
 * Spot gold candles in the shape fetchBinanceKlinesFast returns, aggregated from 1m.
 * volume = tick count (spot FX has no traded volume); taker_buy_vol is unavailable.
 */
export function getSpotGoldKlines(interval: string, limit: number): any[] | null {
  if (!spotGoldReady()) return null;
  const secs = TF_SECS[interval.toLowerCase()] || 60;
  let out: any[];
  if (secs === 60) {
    out = bars.slice(-limit).map(b => ({ ...b, taker_buy_vol: undefined }));
  } else {
    const agg = new Map<number, any>();
    for (const b of bars) {
      const t = Math.floor(b.time / secs) * secs;
      const a = agg.get(t);
      if (!a) agg.set(t, { time: t, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume, trades: b.trades, taker_buy_vol: undefined });
      else { a.high = Math.max(a.high, b.high); a.low = Math.min(a.low, b.low); a.close = b.close; a.volume += b.volume; a.trades += b.trades; }
    }
    out = Array.from(agg.values()).slice(-limit);
  }
  (out as any).source = "oanda";
  return out;
}

/** Optional HTTPS proxy agent for websockets (only when HTTPS_PROXY is set; Render connects directly). */
let wsProxyAgent: any = undefined;
export async function getWsProxyAgent(): Promise<any> {
  const proxy = process.env.HTTPS_PROXY || process.env.https_proxy;
  if (!proxy) return undefined;
  if (wsProxyAgent !== undefined) return wsProxyAgent || undefined;
  try { const mod: any = await import("https-proxy-agent"); wsProxyAgent = new mod.HttpsProxyAgent(proxy); }
  catch { wsProxyAgent = null; }
  return wsProxyAgent || undefined;
}

/** Database diagnostics for the spot gold history (which database, how many bars are saved). */
export async function spotGoldDbInfo() {
  const url = process.env.DATABASE_URL || "";
  const database = url && !url.includes("localhost") ? "postgres" : "pglite (temporary, wiped on restart)";
  let saved: number | null = null;
  try {
    await ensureTable();
    const res: any = await db.execute(sql`SELECT count(*)::int AS n FROM spot_gold_bars`);
    saved = Number((res?.rows ?? res)?.[0]?.n ?? 0);
  } catch (e: any) { lastDbError = `count: ${e?.message || e}`; }
  return { database, saved_bars: saved, restored_at_start: restoredCount, last_saved_bar: lastSavedTime || null, last_error: lastDbError };
}

export function spotGoldStatus() {
  return {
    enabled: spotGoldEnabled(), ready: spotGoldReady(), persistent_db: Boolean(persistentDb()),
    bars: bars.length, needed: READY_BARS,
    timeframes_on_spot: ["1m", "5m", "15m", "30m"].filter(tf => spotGoldReadyFor(tf)),
    last_tick_age_s: lastTick ? Math.round((Date.now() - lastTick.ts) / 1000) : null,
    backfill: { ...backfill },
  };
}
