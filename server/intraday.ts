/**
 * INTRADAY "TODAY" BOX: today's open/high/low/change (UTC day), how much of the average daily range
 * (last 10 full days) is already used, and the trading sessions (UTC):
 *   Asia 00:00–07:00 · London 07:00–16:00 · New York 13:00–22:00 (London/NY overlap 13:00–16:00).
 * Gold trades Sun 22:00/23:00 – Fri 21:00/22:00 UTC; BTC trades 24/7.
 */
import { fetchBinanceKlinesFast } from "./routes/market-data.routes";
import { getSpotGoldKlines, isFxOpen, spotGoldReadyFor } from "./spot-gold";

const SESSIONS = [
  { name: "Asia", start: 0, end: 7 },
  { name: "London", start: 7, end: 16 },
  { name: "New York", start: 13, end: 22 },
];
const cache = new Map<string, { at: number; v: any }>();

function sessionsNow(now: Date) {
  const h = now.getUTCHours() + now.getUTCMinutes() / 60;
  const active = SESSIONS.filter(s => h >= s.start && h < s.end).map(s => s.name);
  // next session start (today or tomorrow)
  const starts = SESSIONS.map(s => ({ name: s.name, at: s.start > h ? s.start - h : s.start + 24 - h })).sort((a, b) => a.at - b.at);
  const next = starts[0];
  return { active: active.length ? active : ["Off-hours"], overlap: active.includes("London") && active.includes("New York"),
    next: { name: next.name, in_min: Math.round(next.at * 60) } };
}

export async function getIntraday(market: string) {
  const m = market.toUpperCase() === "GOLD" ? "XAUUSD" : market.toUpperCase();
  const hit = cache.get(m);
  if (hit && Date.now() - hit.at < 60_000) return hit.v;
  let bars: any[] | null = null;
  if (m === "BTCUSD") bars = await fetchBinanceKlinesFast("BTCUSDT", "15m", 1000, 60_000);
  else if (m === "XAUUSD" && spotGoldReadyFor("15m")) bars = getSpotGoldKlines("15m", 1100);
  if (!bars || bars.length < 100) return null;
  const B = bars.map((b: any) => ({ t: Number(b.time), o: +b.open, h: +b.high, l: +b.low, c: +b.close })).filter(b => b.h >= b.l && b.c > 0);
  const day = (t: number) => Math.floor(t / 86400);
  const today = day(Math.floor(Date.now() / 1000));
  const byDay = new Map<number, typeof B>();
  for (const b of B) { const d = day(b.t); (byDay.get(d) || byDay.set(d, []).get(d)!).push(b); }
  const full = Array.from(byDay.entries()).filter(([d, v]) => d < today && v.length >= (m === "BTCUSD" ? 90 : 60)).sort((a, b) => a[0] - b[0]).slice(-10);
  const ranges = full.map(([, v]) => Math.max(...v.map(x => x.h)) - Math.min(...v.map(x => x.l)));
  const adr = ranges.length ? ranges.reduce((s, x) => s + x, 0) / ranges.length : NaN;
  const td = byDay.get(today) || [];
  const last = B[B.length - 1];
  const dp = last.c > 1000 ? 2 : 4;
  const r = (x: number) => Number(x.toFixed(dp));
  const now = new Date();
  let v: any;
  if (!td.length) {
    v = { market: m, open_market: m === "BTCUSD" || isFxOpen(now), today: null, adr_10d: isFinite(adr) ? r(adr) : null, sessions: sessionsNow(now) };
  } else {
    const o = td[0].o, hi = Math.max(...td.map(x => x.h)), lo = Math.min(...td.map(x => x.l));
    const range = hi - lo;
    const used = isFinite(adr) && adr > 0 ? Math.round((range / adr) * 100) : null;
    v = {
      market: m, open_market: m === "BTCUSD" || isFxOpen(now), day_start_utc: today * 86400,
      today: { open: r(o), high: r(hi), low: r(lo), last: r(last.c), change: r(last.c - o), change_pct: Number((((last.c - o) / o) * 100).toFixed(2)),
        range: r(range), pos_in_range_pct: range > 0 ? Math.round(((last.c - lo) / range) * 100) : 50 },
      adr_10d: isFinite(adr) ? r(adr) : null, adr_used_pct: used,
      room: isFinite(adr) ? { up_to: r(lo + adr), down_to: r(hi - adr) } : null,
      sessions: sessionsNow(now),
      note: used == null ? "" : used >= 100 ? "Today's range already matches a normal full day: big extra moves are less common (not impossible)."
        : used <= 40 ? "Quiet so far today: most of a normal day's range is still unused." : "Normal day so far.",
    };
  }
  cache.set(m, { at: Date.now(), v });
  return v;
}
