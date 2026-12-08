/**
 * BROKER BOT FEED (e.g. a Vantage MT5 demo account running the HTC Expert Advisor).
 *  - GET  /api/bot/signal  → the Top setup that is active for the current candle (gold 15m by default)
 *  - POST /api/bot/report  → the robot reports each trade it opened/closed, for comparison with the site's record
 * Protected by BOT_FEED_KEY (server environment; sent by the robot in the X-Bot-Key header). Without it the feed is off.
 * Backtest that justified gold only: 449 setups over 60 days, +$3,538 on 10 oz at a $0.15/oz round-trip cost
 * (+$2,864 at $0.30), positive in both halves; BTC lost money after CFD costs, so it is not offered by default.
 */
import { timingSafeEqual } from "crypto";
import { sql } from "drizzle-orm";
import { db } from "./db";

const rows = (r: any): any[] => r?.rows ?? r ?? [];
let ready: Promise<void> | null = null;
function ensure() {
  if (!ready) ready = (async () => {
    await db.execute(sql`CREATE TABLE IF NOT EXISTS bot_trades (
      id serial PRIMARY KEY, setup_id text NOT NULL, account text, symbol text, direction text, lots double precision,
      entry double precision, exit double precision, profit double precision, ticket text,
      opened_at timestamptz, closed_at timestamptz, note text, created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (setup_id, account))`);
  })().catch(e => { ready = null; throw e; });
  return ready;
}

export function botKeyOk(sent: unknown): boolean {
  const key = process.env.BOT_FEED_KEY || "";
  if (key.length < 16 || typeof sent !== "string") return false;
  const a = Buffer.from(key), b = Buffer.from(sent);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function saveBotReport(r: any) {
  await ensure();
  const num = (v: any) => (v == null || v === "" || !isFinite(Number(v)) ? null : Number(v));
  const ts = (v: any) => (num(v) ? new Date(Number(v) * 1000).toISOString() : null);
  const s = (v: any, n = 64) => (v == null ? null : String(v).slice(0, n));
  await db.execute(sql`INSERT INTO bot_trades (setup_id, account, symbol, direction, lots, entry, exit, profit, ticket, opened_at, closed_at, note)
    VALUES (${s(r.setup_id, 80)}, ${s(r.account)}, ${s(r.symbol, 24)}, ${s(r.direction, 8)}, ${num(r.lots)}, ${num(r.entry)}, ${num(r.exit)}, ${num(r.profit)},
            ${s(r.ticket)}, ${ts(r.opened_at)}, ${ts(r.closed_at)}, ${s(r.note, 300)})
    ON CONFLICT (setup_id, account) DO UPDATE SET exit = COALESCE(EXCLUDED.exit, bot_trades.exit), profit = COALESCE(EXCLUDED.profit, bot_trades.profit),
      closed_at = COALESCE(EXCLUDED.closed_at, bot_trades.closed_at), entry = COALESCE(EXCLUDED.entry, bot_trades.entry),
      ticket = COALESCE(EXCLUDED.ticket, bot_trades.ticket), note = COALESCE(EXCLUDED.note, bot_trades.note)`);
}

export async function botTradesSummary() {
  await ensure();
  const list = rows(await db.execute(sql`SELECT setup_id, account, symbol, direction, lots, entry, exit, profit, ticket, opened_at, closed_at, note
    FROM bot_trades ORDER BY id DESC LIMIT 500`));
  const closed = list.filter((t: any) => t.profit != null);
  const wins = closed.filter((t: any) => Number(t.profit) > 0).length;
  const profit = closed.reduce((s: number, t: any) => s + Number(t.profit), 0);
  return { configured: (process.env.BOT_FEED_KEY || "").length >= 16, trades: list, closed: closed.length, wins, losses: closed.length - wins, profit: Number(profit.toFixed(2)) };
}
