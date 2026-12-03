/**
 * Real spot gold history from Dukascopy's public datafeed (no account or key).
 * Used to fill the spot-gold candle store at startup, so every timeframe can run on real spot
 * immediately instead of waiting days for live ticks. The AI's spot models were trained on this
 * same Dukascopy data. Prices are mid (bid+ask)/2, matching the OANDA mid feed within cents.
 */
import { lzmaDecompress } from "./lzma";

export interface DukaBar { time: number; open: number; high: number; low: number; close: number; volume: number; trades: number }

const BASE = "https://datafeed.dukascopy.com/datafeed";

async function fetchBi5(path: string): Promise<Uint8Array | null> {
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      const r = await fetch(`${BASE}/${path}`, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(30_000) });
      if (r.status === 404) return null;
      if (r.ok) {
        const buf = new Uint8Array(await r.arrayBuffer());
        return buf.length ? lzmaDecompress(buf) : new Uint8Array(0);
      }
    } catch { /* retry */ }
    await new Promise(res => setTimeout(res, 2500 * (attempt + 1)));   // Dukascopy throttles bursts (503)
  }
  return null;
}

const ymd = (d: Date) => `${d.getUTCFullYear()}/${String(d.getUTCMonth()).padStart(2, "0")}/${String(d.getUTCDate()).padStart(2, "0")}`;

/** One UTC day of 1m candles (mid of BID and ASK). */
async function dayBars(symbol: string, day: Date, div: number): Promise<DukaBar[]> {
  const [bid, ask] = await Promise.all([
    fetchBi5(`${symbol}/${ymd(day)}/BID_candles_min_1.bi5`),
    fetchBi5(`${symbol}/${ymd(day)}/ASK_candles_min_1.bi5`),
  ]);
  if (!bid || !ask || bid.length !== ask.length) return [];
  const base = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate()) / 1000;
  const vb = new DataView(bid.buffer, bid.byteOffset, bid.length), va = new DataView(ask.buffer, ask.byteOffset, ask.length);
  const out: DukaBar[] = [];
  for (let off = 0; off + 24 <= bid.length; off += 24) {
    // record: time-offset, open, close, low, high (uint32 /div), volume (float32)
    const f = (v: DataView, k: number) => v.getUint32(off + 4 * k) / div;
    const o = (f(vb, 1) + f(va, 1)) / 2, c = (f(vb, 2) + f(va, 2)) / 2;
    const l = (f(vb, 3) + f(va, 3)) / 2, h = (f(vb, 4) + f(va, 4)) / 2;
    const vol = vb.getFloat32(off + 20);
    if (vb.getUint32(off + 8) === vb.getUint32(off + 16) && vol === 0) continue; // market closed (flat, no ticks)
    out.push({ time: base + vb.getUint32(off), open: o, high: Math.max(h, o, c), low: Math.min(l, o, c), close: c, volume: 0, trades: 0 });
  }
  return out;
}

/** One UTC hour of ticks → 1m mid candles (trades = tick count). */
async function hourBars(symbol: string, day: Date, hour: number, div: number): Promise<DukaBar[]> {
  const raw = await fetchBi5(`${symbol}/${ymd(day)}/${String(hour).padStart(2, "0")}h_ticks.bi5`);
  if (!raw || !raw.length) return [];
  const base = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), hour) / 1000;
  const v = new DataView(raw.buffer, raw.byteOffset, raw.length);
  const bars = new Map<number, DukaBar>();
  for (let off = 0; off + 20 <= raw.length; off += 20) {
    const t = base + Math.floor(v.getUint32(off) / 1000);
    const mid = (v.getUint32(off + 4) + v.getUint32(off + 8)) / 2 / div;
    const m = Math.floor(t / 60) * 60;
    const b = bars.get(m);
    if (!b) bars.set(m, { time: m, open: mid, high: mid, low: mid, close: mid, volume: 1, trades: 1 });
    else { b.high = Math.max(b.high, mid); b.low = Math.min(b.low, mid); b.close = mid; b.volume++; b.trades++; }
  }
  return Array.from(bars.values()).sort((a, b) => a.time - b.time);
}

/**
 * Last `days` days of 1m spot candles up to the last completed hour.
 * Past days come from daily candle files (2 requests/day); today from hourly tick files.
 */
export async function fetchDukaMinuteBars(symbol = "XAUUSD", days = 14, div = 1000, skipDay?: (dayStartSec: number) => boolean): Promise<DukaBar[]> {
  const now = new Date();
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const out: DukaBar[] = [];
  for (let i = days; i >= 1; i--) {
    const d = new Date(today.getTime() - i * 86400_000);
    if (d.getUTCDay() === 6) continue;              // Saturday: market closed all day
    if (skipDay?.(d.getTime() / 1000)) continue;     // already have this day
    out.push(...await dayBars(symbol, d, div));
    await new Promise(res => setTimeout(res, 800)); // be gentle: bursts get 503s
  }
  for (let h = 0; h < now.getUTCHours(); h++) out.push(...await hourBars(symbol, today, h, div));
  return out;
}
