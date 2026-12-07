/**
 * TRUE real-time accuracy of the AI signals — saved in the database, survives restarts.
 *
 * Two things are scored for every candle of every market/timeframe, exactly the way trades settle:
 *  - "open":  the call made at candle open (and whether it was a ✓ strong call),
 *             win = candle closes beyond its open price in the called direction.
 *  - "shown": the signal on screen at fixed moments inside the candle (live call where one exists,
 *             otherwise the open call), win = candle closes beyond the price at that moment.
 * Ties (close exactly equal) are not counted.
 */
import { sql } from "drizzle-orm";
import { db } from "./db";

type Dir = "BUY" | "SELL";
export interface ScorerDeps {
  markets: string[];
  timeframes: { tf: string; secs: number }[];
  isOpen: (market: string) => boolean;
  getOpenCall: (market: string, tf: string, openSec: number) => { direction: Dir; strong: boolean } | null;
  getSetup?: (market: string, tf: string, openSec: number) => Promise<{ direction: Dir; strong: boolean; superFired?: boolean } | null>;
  getShown: (market: string, tf: string) => Promise<{ direction: Dir; strong: boolean } | null>;
  getPrice: (market: string) => Promise<number | null>;
  getCandle: (market: string, tf: string, openSec: number) => Promise<{ open: number; close: number } | null>;
  /** a Top setup just fired (alerts) */
  onSetup?: (market: string, tf: string, openSec: number) => void;
  /** a Top setup's candle closed and was scored (alerts) */
  onSetupScored?: (r: { market: string; tf: string; openSec: number; direction: Dir; entry: number; close: number; win: boolean }) => void;
}

interface Pending { market: string; tf: string; openSec: number; closeSec: number; kind: "open" | "shown" | "hold" | "setup" | "super"; atSec: number; direction: Dir; strong: boolean; entry: number | null }

// moments (seconds into the candle) when the on-screen signal is sampled
const SAMPLE_AT: Record<string, number[]> = { "1m": [10, 25, 40], "5m": [30, 90, 150, 210], "15m": [60, 300, 540, 780], "30m": [120, 600, 1080, 1560] };
const pending = new Map<string, Pending>();
let tableReady = false;
let started = false;
const statsCache = new Map<string, { at: number; v: any }>();

async function ensureTable() {
  if (tableReady) return;
  await db.execute(sql`CREATE TABLE IF NOT EXISTS ai_signal_outcomes (
    market text NOT NULL, tf text NOT NULL, candle_open integer NOT NULL, kind text NOT NULL, at_sec integer NOT NULL,
    direction text NOT NULL, strong boolean NOT NULL, entry double precision NOT NULL, close double precision NOT NULL,
    win boolean NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (market, tf, candle_open, kind, at_sec))`);
  tableReady = true;
}

export function startSignalScorer(deps: ScorerDeps) {
  if (started) return;
  started = true;
  ensureTable().catch(e => console.warn("[Scorer] table:", e?.message || e));
  const recorded = new Set<string>();

  setInterval(async () => {
    const now = Math.floor(Date.now() / 1000);
    for (const market of deps.markets) {
      if (!deps.isOpen(market)) continue;
      for (const { tf, secs } of deps.timeframes) {
        const open = Math.floor(now / secs) * secs, el = now - open;
        // candle-open call (locked in the first seconds of the candle)
        const ok = `${market}|${tf}|${open}|open`;
        if (!recorded.has(ok) && el >= 3 && el <= 40) {
          const c = deps.getOpenCall(market, tf, open);
          if (c) { recorded.add(ok); pending.set(ok, { market, tf, openSec: open, closeSec: open + secs, kind: "open", atSec: 0, direction: c.direction, strong: c.strong, entry: null }); }
        }
        // TOP SETUP (rare filtered call), entered at candle open
        const tk = `${market}|${tf}|${open}|setup`;
        if (deps.getSetup && !recorded.has(tk) && el >= 3 && el <= 40) {
          try {
            const st = await deps.getSetup(market, tf, open);
            if (st) {
              recorded.add(tk); pending.set(tk, { market, tf, openSec: open, closeSec: open + secs, kind: "setup", atSec: 0, direction: st.direction, strong: true, entry: null });
              try { deps.onSetup?.(market, tf, open); } catch { /* alerts are best effort */ }
              // super-signal trades are also tracked on their own (safety switch: see getSuperLive)
              if (st.superFired) pending.set(`${tk}|super`, { market, tf, openSec: open, closeSec: open + secs, kind: "super", atSec: 0, direction: st.direction, strong: true, entry: null });
            }
          } catch { /* retry next tick */ }
        }
        // on-screen signal samples
        for (const at of SAMPLE_AT[tf] || []) {
          const sk = `${market}|${tf}|${open}|shown|${at}`;
          if (recorded.has(sk) || el < at || el > at + 6) continue;
          recorded.add(sk);
          try {
            const [s, px] = await Promise.all([deps.getShown(market, tf), deps.getPrice(market)]);
            if (s && px) pending.set(sk, { market, tf, openSec: open, closeSec: open + secs, kind: "shown", atSec: at, direction: s.direction, strong: s.strong, entry: px });
            // ("hold" rows are no longer written: the shown signal IS the candle-open call now)
          } catch { /* skip this sample */ }
        }
      }
    }
    if (recorded.size > 20000) recorded.clear();

    // score candles that have closed
    const due = new Map<string, Pending[]>();
    pending.forEach((p, k) => {
      if (now < p.closeSec + 3) return;
      if (now > p.closeSec + 600) { pending.delete(k); return; }
      const ck = `${p.market}|${p.tf}|${p.openSec}`;
      (due.get(ck) || due.set(ck, []).get(ck)!).push(p);
      pending.delete(k);
    });
    for (const list of Array.from(due.values())) {
      const p0 = list[0];
      try {
        const bar = await deps.getCandle(p0.market, p0.tf, p0.openSec);
        if (!bar) continue;
        await ensureTable();
        for (const p of list) {
          const entry = p.kind === "open" || p.kind === "setup" || p.kind === "super" ? bar.open : p.entry!;
          if (!(entry > 0) || bar.close === entry) continue;
          const win = p.direction === "BUY" ? bar.close > entry : bar.close < entry;
          const ins: any = await db.execute(sql`INSERT INTO ai_signal_outcomes (market, tf, candle_open, kind, at_sec, direction, strong, entry, close, win)
            VALUES (${p.market}, ${p.tf}, ${p.openSec}, ${p.kind}, ${p.atSec}, ${p.direction}, ${p.strong}, ${entry}, ${bar.close}, ${win})
            ON CONFLICT DO NOTHING RETURNING candle_open`);
          if (p.kind === "setup" && (ins?.rows ?? ins ?? []).length) {
            try { deps.onSetupScored?.({ market: p.market, tf: p.tf, openSec: p.openSec, direction: p.direction, entry, close: bar.close, win }); } catch { /* best effort */ }
          }
        }
      } catch (e: any) { console.warn("[Scorer] scoring failed:", e?.message || e); }
    }
  }, 2000);

  // keep 30 days of the high-volume rows; Top setup trades are kept forever (public track record)
  setInterval(() => { db.execute(sql`DELETE FROM ai_signal_outcomes WHERE created_at < now() - interval '30 days' AND kind NOT IN ('setup', 'super')`).catch(() => {}); }, 6 * 3600_000);
  console.log("[Scorer] real-time signal accuracy tracking started");
}

/** Accuracy per timeframe: all time (30d), last 24h, last 100, ✓ strong calls, on-screen signal. */
export async function getRealAccuracy(market: string) {
  const m = market.toUpperCase();
  const hit = statsCache.get(m);
  if (hit && Date.now() - hit.at < 15_000) return hit.v;
  await ensureTable();
  const res: any = await db.execute(sql`
    SELECT tf, kind, strong,
      count(*)::int AS n, sum(CASE WHEN win THEN 1 ELSE 0 END)::int AS w,
      count(*) FILTER (WHERE created_at > now() - interval '24 hours')::int AS n24,
      sum(CASE WHEN win AND created_at > now() - interval '24 hours' THEN 1 ELSE 0 END)::int AS w24,
      min(created_at) AS since
    FROM ai_signal_outcomes WHERE market = ${m} GROUP BY tf, kind, strong`);
  const rows: any[] = res?.rows ?? res ?? [];
  const recent: any = await db.execute(sql`
    SELECT tf, count(*)::int AS n, sum(CASE WHEN win THEN 1 ELSE 0 END)::int AS w FROM (
      SELECT tf, win, row_number() OVER (PARTITION BY tf ORDER BY candle_open DESC) AS rn
      FROM ai_signal_outcomes WHERE market = ${m} AND kind = 'shown') t WHERE rn <= 100 GROUP BY tf`);
  const pct = (w: number, n: number) => (n > 0 ? Number(((w / n) * 100).toFixed(1)) : null);
  const out: Record<string, any> = {};
  for (const tf of ["1m", "5m", "15m", "30m"]) {
    const sel = (kind: string, strong?: boolean) => rows.filter(r => r.tf === tf && r.kind === kind && (strong === undefined || r.strong === strong));
    const agg = (rs: any[]) => rs.reduce((a, r) => ({ n: a.n + r.n, w: a.w + r.w, n24: a.n24 + r.n24, w24: a.w24 + r.w24 }), { n: 0, w: 0, n24: 0, w24: 0 });
    const setup = agg(sel("setup"));
    const shown = agg(sel("shown")), open = agg(sel("open")), strong = agg(sel("open", true)), hold = agg(sel("hold"));
    const rc = (recent?.rows ?? recent ?? []).find((r: any) => r.tf === tf) || { n: 0, w: 0 };
    const since = sel("shown").concat(sel("open")).map(r => r.since).filter(Boolean).sort()[0] || null;
    out[tf] = {
      shown: { n: shown.n, hit_pct: pct(shown.w, shown.n), n_24h: shown.n24, hit_pct_24h: pct(shown.w24, shown.n24), last100_n: rc.n, last100_hit_pct: pct(rc.w, rc.n) },
      open_call: { n: open.n, hit_pct: pct(open.w, open.n) },
      hold_open_call_midcandle: { n: hold.n, hit_pct: pct(hold.w, hold.n) },
      top_setup: { n: setup.n, hit_pct: pct(setup.w, setup.n), n_24h: setup.n24, hit_pct_24h: pct(setup.w24, setup.n24) },
      strong_calls: { n: strong.n, hit_pct: pct(strong.w, strong.n), n_24h: strong.n24, hit_pct_24h: pct(strong.w24, strong.n24) },
      since,
    };
  }
  // overall (all timeframes together), exact counts
  const tot = (rs: any[]) => rs.reduce((x, r) => ({ n: x.n + r.n, w: x.w + r.w, n24: x.n24 + r.n24, w24: x.w24 + r.w24 }), { n: 0, w: 0, n24: 0, w24: 0 });
  const allSetup = tot(rows.filter(r => r.kind === "setup"));
  const allShown = tot(rows.filter(r => r.kind === "shown")), allStrong = tot(rows.filter(r => r.kind === "open" && r.strong));
  const overall = { shown: { n: allShown.n, hit_pct: pct(allShown.w, allShown.n), n_24h: allShown.n24, hit_pct_24h: pct(allShown.w24, allShown.n24) },
    strong_calls: { n: allStrong.n, hit_pct: pct(allStrong.w, allStrong.n) },
    top_setup: { n: allSetup.n, hit_pct: pct(allSetup.w, allSetup.n) } };
  const v = { market: m, breakeven_pct: 54.05, source: "real-time only (live candles on this site, no backtest)", overall, note: "Scored against real candle closes exactly like trades settle; ties excluded; stored in the database (30 days).", timeframes: out };
  statsCache.set(m, { at: Date.now(), v });
  return v;
}

/** Latest scored results (for auditing every number on screen). */
export async function getRecentOutcomes(market: string, limit = 50) {
  await ensureTable();
  const res: any = await db.execute(sql`SELECT market, tf, candle_open, kind, at_sec, direction, strong, entry, close, win, created_at
    FROM ai_signal_outcomes WHERE market = ${market.toUpperCase()} ORDER BY candle_open DESC, at_sec DESC LIMIT ${Math.min(500, Math.max(1, limit))}`);
  return res?.rows ?? res ?? [];
}

/** Live paper test: $100 start, fixed $2 per trade, 85% payout, every TOP SETUP traded automatically. */
export async function getPaperTest(market: string, start = 100, stake = 2, payout = 0.85) {
  await ensureTable();
  const res: any = await db.execute(sql`SELECT tf, candle_open, direction, entry, close, win FROM ai_signal_outcomes
    WHERE market = ${market.toUpperCase()} AND kind = 'setup' ORDER BY candle_open ASC LIMIT 5000`);
  const rows: any[] = res?.rows ?? res ?? [];
  let bal = start, wins = 0, peak = start, maxDd = 0;
  const trades = rows.map(r => {
    bal += r.win ? stake * payout : -stake; if (r.win) wins++;
    peak = Math.max(peak, bal); maxDd = Math.max(maxDd, peak - bal);
    return { tf: r.tf, candle_open: Number(r.candle_open), direction: r.direction, entry: Number(r.entry), close: Number(r.close), win: Boolean(r.win), balance: Number(bal.toFixed(2)) };
  });
  return { market: market.toUpperCase(), start, stake, payout_pct: payout * 100, trades: trades.length, wins,
    hit_pct: trades.length ? Number(((wins / trades.length) * 100).toFixed(1)) : null,
    balance: Number(bal.toFixed(2)), max_drawdown: Number(maxDd.toFixed(2)), recent: trades.slice(-20).reverse(),
    note: "Real live candles only. Every top setup is taken automatically at the candle open and settled at its close." };
}

/** Live record of BTC 1m super-signal trades (for the automatic safety switch). */
let superLiveCache: { at: number; v: { n: number; wins: number; hit_pct: number | null } } | null = null;
export async function getSuperLive() {
  if (superLiveCache && Date.now() - superLiveCache.at < 300_000) return superLiveCache.v;
  let v = { n: 0, wins: 0, hit_pct: null as number | null };
  try {
    await ensureTable();
    const res: any = await db.execute(sql`SELECT count(*)::int AS n, sum(CASE WHEN win THEN 1 ELSE 0 END)::int AS w
      FROM ai_signal_outcomes WHERE market = 'BTCUSD' AND tf = '1m' AND kind = 'super'`);
    const r = (res?.rows ?? res ?? [])[0] || { n: 0, w: 0 };
    v = { n: Number(r.n) || 0, wins: Number(r.w) || 0, hit_pct: Number(r.n) ? Number(((Number(r.w) / Number(r.n)) * 100).toFixed(1)) : null };
  } catch { /* keep defaults */ }
  superLiveCache = { at: Date.now(), v };
  return v;
}
