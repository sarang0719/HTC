/**
 * Real spot gold (XAU/USD) feed from TwelveData — used for XAUUSD when TWELVEDATA_API_KEY is set.
 *
 * Replaces PAXG (a thin Binance token, ~15 trades/min → jumpy candles) for the XAUUSD chart data,
 * AI candles, EP/TP/SL and trade settlement, so every number comes from the same spot market.
 *
 * - ONE websocket (TwelveData allows one): XAU/USD + other forex symbols, with the required
 *   10s heartbeat and reconnect/backoff. Other symbols are handed to registered listeners.
 * - 1m candles are built in memory from ticks; on start (and after a feed gap) history is loaded
 *   once via REST (1 credit per load; free plan = 8/min, 800/day).
 * - No API key → disabled, and the site keeps using PAXG exactly as before.
 */
import WebSocket from "ws";

const KEY = () => process.env.TWELVEDATA_API_KEY || "";
export const spotGoldEnabled = () => Boolean(KEY());

export interface SpotBar { time: number; open: number; high: number; low: number; close: number; volume: number; trades: number }

const MAX_BARS = 5000;
const bars: SpotBar[] = []; // chronological 1m bars (time = open, seconds UTC)
let lastTick: { price: number; ts: number } | null = null;
let ws: WebSocket | null = null;
let heartbeat: ReturnType<typeof setInterval> | null = null;
let reconnectDelay = 5000;
let lastHistoryLoad = 0;
let started = false;

type TickListener = (symbol: string, price: number) => void;
const listeners: TickListener[] = [];
export function onTwelveDataTick(fn: TickListener) { listeners.push(fn); }

const OTHER_SYMBOLS = ["XAG/USD", "EUR/USD", "GBP/USD", "USD/JPY"];

function upsertTick(price: number, tsSec: number) {
  const open = Math.floor(tsSec / 60) * 60;
  const last = bars[bars.length - 1];
  if (last && last.time === open) {
    last.high = Math.max(last.high, price);
    last.low = Math.min(last.low, price);
    last.close = price;
    last.volume += 1;
    last.trades += 1;
  } else if (!last || open > last.time) {
    // Carry flat bars across short silent minutes so candles stay continuous
    if (last && open - last.time > 60 && open - last.time <= 15 * 60) {
      for (let t = last.time + 60; t < open; t += 60) {
        bars.push({ time: t, open: last.close, high: last.close, low: last.close, close: last.close, volume: 0, trades: 0 });
      }
    }
    const o = last ? last.close : price;
    bars.push({ time: open, open: o, high: Math.max(o, price), low: Math.min(o, price), close: price, volume: 1, trades: 1 });
    if (bars.length > MAX_BARS) bars.splice(0, bars.length - MAX_BARS);
  }
}

export async function loadSpotGoldHistory(force = false): Promise<boolean> {
  if (!spotGoldEnabled()) return false;
  if (!force && Date.now() - lastHistoryLoad < 5 * 60_000) return bars.length > 0;
  lastHistoryLoad = Date.now();
  try {
    const url = `https://api.twelvedata.com/time_series?symbol=XAU/USD&interval=1min&outputsize=${MAX_BARS}&timezone=UTC&order=asc&apikey=${KEY()}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
    const j: any = await res.json();
    if (!Array.isArray(j?.values)) {
      console.warn("[SpotGold] history load failed:", j?.message || res.status);
      return false;
    }
    const hist: SpotBar[] = j.values.map((v: any) => ({
      time: Math.floor(Date.parse(String(v.datetime).replace(" ", "T") + "Z") / 1000),
      open: +v.open, high: +v.high, low: +v.low, close: +v.close, volume: 0, trades: 0,
    })).filter((b: SpotBar) => b.time > 0 && b.close > 0);
    // Keep any newer tick-built bars beyond the history's last bar
    const lastHist = hist.length ? hist[hist.length - 1].time : 0;
    const newer = bars.filter(b => b.time > lastHist);
    bars.length = 0;
    bars.push(...hist, ...newer);
    if (bars.length > MAX_BARS) bars.splice(0, bars.length - MAX_BARS);
    if (!lastTick && hist.length) lastTick = { price: hist[hist.length - 1].close, ts: hist[hist.length - 1].time * 1000 };
    console.log(`[SpotGold] loaded ${hist.length} 1m XAU/USD bars (last ${new Date(lastHist * 1000).toISOString()})`);
    return true;
  } catch (e: any) {
    console.warn("[SpotGold] history load error:", e?.message || e);
    return false;
  }
}

// Optional HTTPS proxy support (only when HTTPS_PROXY is set, e.g. sandboxes; Render connects directly)
let proxyAgent: any = undefined;
async function resolveProxyAgent() {
  const proxy = process.env.HTTPS_PROXY || process.env.https_proxy;
  if (!proxy || proxyAgent !== undefined) return;
  try {
    const mod: any = await import("https-proxy-agent");
    proxyAgent = new mod.HttpsProxyAgent(proxy);
  } catch { proxyAgent = null; }
}

async function connect() {
  if (!spotGoldEnabled()) return;
  await resolveProxyAgent();
  try {
    ws = new WebSocket(`wss://ws.twelvedata.com/v1/quotes/price?apikey=${KEY()}`, proxyAgent ? { agent: proxyAgent } : undefined);
  } catch (e) {
    setTimeout(connect, reconnectDelay);
    return;
  }
  ws.on("open", () => {
    reconnectDelay = 5000;
    ws?.send(JSON.stringify({ action: "subscribe", params: { symbols: ["XAU/USD", ...OTHER_SYMBOLS].join(",") } }));
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = setInterval(() => { try { ws?.send(JSON.stringify({ action: "heartbeat" })); } catch {} }, 10_000);
    console.log("[SpotGold] TwelveData stream connected (XAU/USD + forex)");
  });
  ws.on("message", (raw: WebSocket.RawData) => {
    try {
      const msg = JSON.parse(String(raw));
      if (msg.event !== "price" || !msg.symbol) return;
      const price = Number(msg.price);
      if (!isFinite(price) || price <= 0) return;
      const tsSec = Number(msg.timestamp) || Math.floor(Date.now() / 1000);
      if (msg.symbol === "XAU/USD") {
        upsertTick(price, tsSec);
        lastTick = { price, ts: Date.now() };
      }
      for (const fn of listeners) { try { fn(String(msg.symbol), price); } catch {} }
    } catch {}
  });
  ws.on("close", () => {
    if (heartbeat) { clearInterval(heartbeat); heartbeat = null; }
    ws = null;
    setTimeout(connect, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 120_000);
  });
  ws.on("error", (e: any) => { console.warn("[SpotGold] stream error:", e?.message || e); });
}

export function startSpotGoldFeed() {
  if (started || !spotGoldEnabled()) return;
  started = true;
  loadSpotGoldHistory(true).finally(connect);
  // Fill gaps after a dropped stream (e.g. reconnect) — at most once per 5 min
  setInterval(() => {
    if (lastTick && Date.now() - lastTick.ts > 3 * 60_000 && isFxOpen()) loadSpotGoldHistory();
  }, 60_000);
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

export function spotGoldReady(): boolean {
  return spotGoldEnabled() && bars.length >= 60;
}

/** Latest spot price if the stream is fresh (or the market is closed and it's the last price). */
export function getSpotGoldPrice(maxAgeMs = 15_000): number | undefined {
  if (!lastTick) return undefined;
  if (Date.now() - lastTick.ts <= maxAgeMs || !isFxOpen()) return lastTick.price;
  return undefined;
}

const TF_SECS: Record<string, number> = { "1m": 60, "3m": 180, "5m": 300, "15m": 900, "30m": 1800, "1h": 3600, "4h": 14400, "1d": 86400 };

/**
 * Spot gold candles in the same shape fetchBinanceKlinesFast returns
 * ({time, open, high, low, close, volume, taker_buy_vol, trades}), aggregated from 1m.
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
  (out as any).source = "twelvedata";
  return out;
}
