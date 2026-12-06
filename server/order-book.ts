/**
 * BTC ORDER WALLS — where large buy/sell orders are waiting (Binance BTCUSDT order book, top 1,000
 * levels each side ≈ ±1% around the price). Information, NOT a prediction: walls can be fake
 * (placed and pulled = "spoofing"), and order-book pressure is known to matter for seconds, not
 * candles. Every minute a snapshot is stored (orderbook_snapshots, 14 days) so its value can be
 * tested on real data before it is ever used in a signal.
 */
import { sql } from "drizzle-orm";
import { db } from "./db";
import { fetchBinanceJson } from "./routes/market-data.routes";

interface Level { price: number; btc: number }
interface Bucket { k: number; price: number; low: number; high: number; btc: number; usd: number }
interface Wall extends Bucket { side: "buy" | "sell"; strength: number; since: number; isWall: boolean }
interface Pulled { side: "buy" | "sell"; price: number; btc: number; at: number; lived_sec: number }

const WINDOW = 0.01;          // ±1% of mid
const BIN = 0.0005;           // 0.05% price buckets (~$22 at $44k)
const NEAR = 0.0025;          // pressure measured within ±0.25%
let snap: any = null;
let prevWalls = new Map<string, Wall>();
const pulled: Pulled[] = [];
let started = false, tableReady = false, lastSaved = 0;

function bucketize(levels: Level[], mid: number, side: "buy" | "sell"): Bucket[] {
  const step = mid * BIN, out = new Map<number, Bucket>();
  for (const l of levels) {
    if (Math.abs(l.price - mid) / mid > WINDOW) continue;
    const k = side === "buy" ? Math.floor(l.price / step) : Math.ceil(l.price / step);
    const b = out.get(k) || { k, price: 0, low: k * step - (side === "sell" ? step : 0), high: k * step + (side === "buy" ? step : 0), btc: 0, usd: 0 };
    b.btc += l.btc; b.usd += l.btc * l.price; out.set(k, b);
  }
  const arr = Array.from(out.values()).map(b => ({ ...b, price: b.usd / b.btc }));
  return arr.sort((a, b) => side === "buy" ? b.price - a.price : a.price - b.price);
}

async function poll() {
  const r = await fetchBinanceJson(`/api/v3/depth?symbol=BTCUSDT&limit=1000`, {}, 4000).catch(() => null);
  const d = r?.data;
  if (!d?.bids?.length || !d?.asks?.length) return;
  const bids: Level[] = d.bids.map((x: any) => ({ price: +x[0], btc: +x[1] }));
  const asks: Level[] = d.asks.map((x: any) => ({ price: +x[0], btc: +x[1] }));
  const mid = (bids[0].price + asks[0].price) / 2;
  const bb = bucketize(bids, mid, "buy"), ab = bucketize(asks, mid, "sell");
  const all = bb.concat(ab).map(b => b.btc).sort((a, b) => a - b);
  const med = all[Math.floor(all.length / 2)] || 1;
  const now = Math.floor(Date.now() / 1000);
  // biggest orders: top 3 buckets per side; a "wall" is at least 2.5x the median bucket
  const pick = (bs: Bucket[], side: "buy" | "sell"): Wall[] => bs.slice().sort((a, b) => b.btc - a.btc).slice(0, 3)
    .map(b => ({ ...b, side, strength: Number((b.btc / med).toFixed(1)), isWall: b.btc >= 2.5 * med, since: prevWalls.get(`${side}|${b.k}`)?.since ?? now }))
    .sort((a, b) => side === "buy" ? b.price - a.price : a.price - b.price);
  const buyWalls = pick(bb, "buy"), sellWalls = pick(ab, "sell");
  // pulled walls: a real wall whose size dropped by more than 60% while price never reached it (possible spoofing)
  const size = new Map<string, number>();
  for (const x of bb) size.set(`buy|${x.k}`, x.btc);
  for (const x of ab) size.set(`sell|${x.k}`, x.btc);
  prevWalls.forEach((w, key) => {
    if (!w.isWall) return;
    const nowBtc = size.get(key) ?? 0;
    const reached = w.side === "buy" ? bids[0].price <= w.high : asks[0].price >= w.low;
    if (!reached && nowBtc < 0.4 * w.btc && now - w.since >= 30)
      pulled.unshift({ side: w.side, price: Number(w.price.toFixed(2)), btc: Number(w.btc.toFixed(2)), at: now, lived_sec: now - w.since });
  });
  while (pulled.length && now - pulled[pulled.length - 1].at > 900) pulled.pop();
  if (pulled.length > 20) pulled.length = 20;
  const cur = new Map<string, Wall>();
  for (const w of buyWalls.concat(sellWalls)) cur.set(`${w.side}|${w.k}`, w);
  prevWalls = cur;
  const near = (ls: Level[]) => ls.filter(l => Math.abs(l.price - mid) / mid <= NEAR).reduce((s, l) => s + l.btc, 0);
  const nb = near(bids), na = near(asks);
  const r2 = (x: number) => Number(x.toFixed(2));
  const fmtB = (b: Bucket) => ({ price: r2(b.price), low: r2(b.low), high: r2(b.high), btc: r2(b.btc), usd: Math.round(b.usd) });
  snap = {
    symbol: "BTCUSD", source: "Binance BTCUSDT order book (top 1,000 levels)", updated_at: now,
    mid: r2(mid), best_bid: bids[0].price, best_ask: asks[0].price, bucket_usd: r2(mid * BIN), window_pct: WINDOW * 100,
    bids: bb.slice(0, 40).map(fmtB), asks: ab.slice(0, 40).map(fmtB),
    walls: { buy: buyWalls.map(w => ({ ...fmtB(w), strength: w.strength, is_wall: w.isWall, age_sec: now - w.since })), sell: sellWalls.map(w => ({ ...fmtB(w), strength: w.strength, is_wall: w.isWall, age_sec: now - w.since })) },
    pressure: { buy_pct: nb + na > 0 ? Number(((nb / (nb + na)) * 100).toFixed(1)) : 50, bid_btc: r2(nb), ask_btc: r2(na), window_pct: NEAR * 100 },
    total: { bid_btc: r2(bb.reduce((s, b) => s + b.btc, 0)), ask_btc: r2(ab.reduce((s, b) => s + b.btc, 0)) },
    pulled: pulled.slice(0, 8),
    note: "Information, not a prediction. Walls can be fake (placed and pulled). Order-book pressure matters for seconds, not whole candles.",
  };
  // store one snapshot a minute for later testing
  if (now - lastSaved >= 60) {
    lastSaved = now;
    try {
      if (!tableReady) {
        await db.execute(sql`CREATE TABLE IF NOT EXISTS orderbook_snapshots (market text NOT NULL, ts integer NOT NULL, mid double precision NOT NULL,
          buy_pct double precision NOT NULL, bid_btc double precision NOT NULL, ask_btc double precision NOT NULL, walls text NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (market, ts))`);
        tableReady = true;
      }
      await db.execute(sql`INSERT INTO orderbook_snapshots (market, ts, mid, buy_pct, bid_btc, ask_btc, walls)
        VALUES ('BTCUSD', ${now}, ${snap.mid}, ${snap.pressure.buy_pct}, ${snap.total.bid_btc}, ${snap.total.ask_btc}, ${JSON.stringify(snap.walls)}) ON CONFLICT DO NOTHING`);
    } catch { /* recording is best-effort */ }
  }
}

export function startOrderBookPoller() {
  if (started) return; started = true;
  poll().catch(() => {});
  setInterval(() => { poll().catch(() => {}); }, 15_000);
  setInterval(() => { db.execute(sql`DELETE FROM orderbook_snapshots WHERE created_at < now() - interval '14 days'`).catch(() => {}); }, 6 * 3600_000);
  console.log("[OrderBook] BTC order walls polling started (15s)");
}

export function getOrderBook() {
  if (!snap) return null;
  return { ...snap, age_sec: Math.floor(Date.now() / 1000) - snap.updated_at };
}
