import { db } from "../db";
import { sql } from "drizzle-orm";
import { Router, type Request, type Response } from "express";
import fs from "fs";
import rateLimit from "express-rate-limit";
import path from "path";
import { storage } from "../storage";
import { isAuthenticated } from "../auth";
import { api } from "@shared/routes";
import { checkAdmin } from "./admin.routes";
import { applyLiveTrackRecord, getTrackRecord, scorePendingFromCandles } from "../prediction-tracker";
import { runLiveCall, runLiveCall1m, type LiveCall } from "../live-call";
import { notifySetup, notifyResult, startTelegramBot, linkStatus, createLinkCode, unlink as telegramUnlink } from "../telegram";
import { getTrackRecord as getPublicTrackRecord } from "../track-record";
import { botKeyOk, saveBotReport } from "../bot-feed";
import { startSignalScorer, getRealAccuracy, getRecentOutcomes, getPaperTest, getSuperLive } from "../signal-scorer";
import { btcTopSetup, goldReversalSetup, goldBreakoutPullbackSetup, breakoutPullbackSetup, EXTRA_SETUP_TFS, SETUP_TFS, type TopSetup } from "../setups";
import { buildForecastRange, tpSlOdds, startRangeScorer } from "../range-model";
import { btcSuperSignal } from "../super-signal";
import { getBtcMode } from "../market-mode";
import { getOrderBook, startOrderBookPoller } from "../order-book";
import { getGoldCot } from "../gold-cot";
import { getIntraday } from "../intraday";
import { getResults } from "../results";
import { accessStatus, openSession, heartbeat as aiHeartbeat, hasAiAccess, getSettings, PLANS as AI_ACCESS_PLANS, submitManualPayment, myPayments } from "../ai-access";

/** AI signals are only served to admins, or to users while their AI box is open (active session). */
const requireAiAccess = (req: any, res: Response, next: () => void) => {
  const authed = typeof req.isAuthenticated === "function" && req.isAuthenticated();
  if (!authed) return res.status(401).json({ locked: true, message: "Sign in to use AI signals." });
  if (hasAiAccess(req.user)) return next();
  return res.status(402).json({ locked: true, message: "Open the AI bot to view AI signals." });
};
import { loadMlModel, runMlPrediction, type MlBar, type MlPrediction } from "../ml-candle-model";
import { getSpotGoldKlines, getSpotGoldPrice, isFxOpen, spotGoldReady, spotGoldReadyFor } from "../spot-gold";

/** XAUUSD/GOLD use real spot gold ("XAUSPOT" virtual symbol) once the TwelveData feed is ready; PAXG otherwise. */
export const SPOT_GOLD_SYM = "XAUSPOT";
function goldSymFor(market: string, tf = "1m"): string {
  const m = market.toUpperCase();
  // Each timeframe moves to spot only once spot history covers it; until then that tile stays
  // entirely on PAXG (candles, prices and the validated PAXG model) — never a half-switched mix.
  return (m === "XAUUSD" || m === "GOLD") && spotGoldReadyFor(tf) ? SPOT_GOLD_SYM : "PAXGUSDT";
}
import { applyCandleLevels, applyConfirmationGate, computeMarketFlow, candleWindow, closedBarsOnly, getLock, lockKey, setLock } from "../candle-signal";

const router = Router();

// AI PREDICTION CREDITS CONFIGURATION
const FREE_LIMIT = 6;


// In-flight request deduplication map & response cache for AI predictions
interface CachedPrediction {
  data: any;
  createdAt: number;
  expiresAt: number;
}
const predictionCache = new Map<string, CachedPrediction>();
const inFlightPredictions = new Map<string, Promise<any>>();
const MAX_PREDICTION_CACHE_SIZE = 300;

function prunePredictionCache() {
  if (predictionCache.size > MAX_PREDICTION_CACHE_SIZE) {
    const now = Date.now();
    predictionCache.forEach((v, k) => {
      if (v.expiresAt <= now) {
        predictionCache.delete(k);
      }
    });
    if (predictionCache.size > MAX_PREDICTION_CACHE_SIZE) {
      let count = 0;
      predictionCache.forEach((_, k) => {
        if (count < 50) {
          predictionCache.delete(k);
          count++;
        }
      });
    }
  }
}

// ── GET AI CREDITS ──────────────────────────────────────────
router.get("/api/ai/credits", isAuthenticated, async (req: any, res: Response) => {
  try {
    const st: any = await accessStatus(req.user);
    if (st.isAdmin) return res.json({ freePredictionsUsed: 0, freePredictionsLimit: 0, paidCredits: 0, canUse: true, isFreeTier: false, isAdmin: true, unlimited: true, secondsToday: st.secondsToday });
    return res.json({ freePredictionsUsed: st.usedToday, freePredictionsLimit: st.dailyLimit, paidCredits: st.paidCredits,
      canUse: !st.blocked && (!st.requirePass || st.passActive) && (st.remainingToday > 0 || st.paidCredits > 0) && (st.secondsLeft == null || st.secondsLeft > 0), isFreeTier: st.remainingToday > 0, isAdmin: false, unlimited: false,
      daily: true, remainingToday: st.remainingToday, secondsToday: st.secondsToday, sessionActive: st.sessionActive,
      timeLimitSeconds: st.timeLimitSeconds, secondsLeft: st.secondsLeft, blocked: !!st.blocked,
      requirePass: !!st.requirePass, passActive: !!st.passActive, passUntil: st.passUntil ?? null });
  } catch (err: any) { return res.status(500).json({ message: err.message }); }
});
router.get("/api/ai/access", isAuthenticated, async (req: any, res: Response) => {
  try { res.json(await accessStatus(req.user)); } catch (err: any) { res.status(500).json({ message: err.message }); }
});
router.post("/api/ai/session/heartbeat", isAuthenticated, async (req: any, res: Response) => {
  try { res.json(await aiHeartbeat(req.user, Number(req.body?.seconds) || 0, false)); } catch (err: any) { res.status(500).json({ message: err.message }); }
});
router.post("/api/ai/session/close", isAuthenticated, async (req: any, res: Response) => {
  try { res.json(await aiHeartbeat(req.user, Number(req.body?.seconds) || 0, true)); } catch (err: any) { res.status(500).json({ message: err.message }); }
});
// Telegram alerts for Top setups (user links their own chat)
router.get("/api/telegram/status", isAuthenticated, async (req: any, res: Response) => {
  try { res.json(await linkStatus(String(req.user.id))); } catch (err: any) { res.status(500).json({ message: err.message }); }
});
router.post("/api/telegram/link", isAuthenticated, async (req: any, res: Response) => {
  try { res.json(await createLinkCode(String(req.user.id))); } catch (err: any) { res.status(400).json({ message: err.message }); }
});
router.post("/api/telegram/unlink", isAuthenticated, async (req: any, res: Response) => {
  try { await telegramUnlink(String(req.user.id)); res.json({ ok: true }); } catch (err: any) { res.status(500).json({ message: err.message }); }
});
// BROKER BOT FEED (MT5 Expert Advisor on a Vantage demo): the active setup for the current candle; key-protected
router.get("/api/bot/signal", async (req: Request, res: Response) => {
  if (!botKeyOk(req.headers["x-bot-key"])) return res.status(401).json({ message: "bad key" });
  try {
    const market = String(req.query.symbol || "XAUUSD").toUpperCase() === "BTCUSD" ? "BTCUSD" : "XAUUSD";
    const tf = String(req.query.tf || "15m").toLowerCase();
    if (!setupTfsFor(market).includes(tf)) return res.status(400).json({ message: "no setups on that timeframe" });
    const st = await getTopSetup(market, tf).catch(() => null);
    const now = Math.floor(Date.now() / 1000);
    res.setHeader("Cache-Control", "no-store");
    if (!st || now >= st.candle_close) return res.json({ active: false, server_time: now });
    res.json({ active: true, server_time: now, id: `${st.market}-${st.tf}-${st.candle_open}`, market: st.market, tf: st.tf,
      direction: st.direction, candle_open: st.candle_open, candle_close: st.candle_close, name: st.name });
  } catch (err: any) { res.status(500).json({ message: err.message }); }
});
router.post("/api/bot/report", async (req: Request, res: Response) => {
  if (!botKeyOk(req.headers["x-bot-key"])) return res.status(401).json({ message: "bad key" });
  try { if (!req.body?.setup_id) return res.status(400).json({ message: "setup_id required" }); await saveBotReport(req.body); res.json({ ok: true }); }
  catch (err: any) { res.status(400).json({ message: err.message }); }
});

// PUBLIC track record of every Top setup trade (settled candles only), no login needed
router.get("/api/public/track-record", async (_req: Request, res: Response) => {
  try { res.setHeader("Cache-Control", "public, max-age=60"); res.json(await getPublicTrackRecord()); }
  catch (err: any) { res.status(500).json({ message: err.message }); }
});

// manual UPI payments (admin verifies and approves)
router.get("/api/payments/config", isAuthenticated, async (_req: any, res: Response) => {
  const st = await getSettings();
  res.json({ upi_id: st.upi_id, upi_name: st.upi_name, daily_limit: st.ai_daily_limit,
    plans: Object.entries(AI_ACCESS_PLANS).map(([id, p]) => ({ id, ...p })),
    pass: { required: st.ai_require_pass, usd: st.ai_pass_usd, inr: st.ai_pass_price_inr, days: st.ai_pass_days },
    qr_url: "/upi-qr.png" });
});
router.post("/api/payments/manual", isAuthenticated, async (req: any, res: Response) => {
  try { res.json(await submitManualPayment(req.user, String(req.body?.planId || ""), String(req.body?.utr || ""), req.body?.note, typeof req.body?.screenshot === "string" ? req.body.screenshot : undefined)); }
  catch (err: any) { res.status(400).json({ message: err.message }); }
});
router.get("/api/payments/mine", isAuthenticated, async (req: any, res: Response) => {
  try { res.json(await myPayments(req.user)); } catch (err: any) { res.status(500).json({ message: err.message }); }
});

import { fetchBinanceKlinesFast, fetchBinanceJson, livePriceCache } from "./market-data.routes";

async function resolveLiveExecutionPrice(market: string, binSym: string, explicitPrice?: number): Promise<number | undefined> {
  if (binSym === SPOT_GOLD_SYM) return getSpotGoldPrice() ?? (explicitPrice && isFinite(explicitPrice) && explicitPrice > 0 ? explicitPrice : undefined);
  if (explicitPrice && isFinite(explicitPrice) && explicitPrice > 0) return explicitPrice;
  const cached = livePriceCache.get(market) || livePriceCache.get(binSym);
  if (cached && Date.now() - cached.timestamp < 3000 && cached.price > 0) return cached.price;
  try {
    const bt = await fetchBinanceJson(`/api/v3/ticker/bookTicker?symbol=${binSym}`, {}, 1000);
    const bid = parseFloat(bt?.data?.bidPrice);
    const ask = parseFloat(bt?.data?.askPrice);
    if (isFinite(bid) && isFinite(ask) && bid > 0 && ask > 0) {
      return (bid + ask) * 0.5;
    }
  } catch { }
  return undefined;
}

// Rule-engine walk-forward backtest (5,000 bars per market/timeframe): 49.5–52.1% next-candle hit rate
const UNVERIFIED_BACKTEST_HIT_PCT = 52;

/** App symbol with a trained LightGBM model for this market/timeframe, or null. */
function mlAppSymbol(market: string, tf = "1m"): { app: string; bin: string; other: string } | null {
  const m = market.toUpperCase();
  const t = tf.toLowerCase();
  // Real spot gold: its own models (trained on spot), on spot candles, once that timeframe has enough history
  if (["XAUUSD", "GOLD"].includes(m) && spotGoldReadyFor(t) && loadMlModel("XAUUSD_SPOT", t)) return { app: "XAUUSD_SPOT", bin: SPOT_GOLD_SYM, other: "BTCUSDT" };
  if (["XAUUSD", "GOLD", "PAXGUSD", "PAXGUSDT"].includes(m)) return { app: "XAUUSD", bin: "PAXGUSDT", other: "BTCUSDT" };
  if (["BTCUSD", "BTCUSDT"].includes(m)) return { app: "BTCUSD", bin: "BTCUSDT", other: "PAXGUSDT" };
  return null;
}

async function fetchMlBars(binSym: string, maxAgeMs = 2000, interval = "1m", minBars = 270): Promise<MlBar[] | null> {
  // limit 400 = Binance weight 2; cached 2s and shared by every viewer
  const k = await fetchBinanceKlinesFast(binSym, interval, 400, maxAgeMs);
  if (!k || k.length < minBars) return null;
  // The model was trained on Binance taker flow; backup sources lack it → no ML call
  // (spot gold is its own model trained on TwelveData spot bars, so that source is allowed for it)
  const src = (k as any).source;
  if (src && src !== "binance" && !(binSym === SPOT_GOLD_SYM && src === "oanda")) return null;
  return k.map((x: any) => ({
    ts: Number(x.time) * 1000,
    open: x.open, high: x.high, low: x.low, close: x.close, volume: x.volume,
    trades: typeof x.trades === "number" ? x.trades : NaN,
    takerBuy: typeof x.taker_buy_vol === "number" ? x.taker_buy_vol : NaN,
  }));
}

async function getMlPrediction(market: string, tf: string, candleOpenSec: number): Promise<MlPrediction | null> {
  const tfl = tf.toLowerCase();
  if (!["1m", "5m", "15m", "30m"].includes(tfl)) return null;
  let sym = mlAppSymbol(market, tfl);
  if (!sym) return null;
  // Gold trades settle on spot once spot is live: a PAXG-trained call (tested ~50% on spot candles)
  // may still show its lean while that timeframe builds spot history, but is never marked strong.
  const paxgOnSpot = sym.app === "XAUUSD" && ["XAUUSD", "GOLD"].includes(market.toUpperCase()) && spotGoldReady();
  const minBars = loadMlModel(sym.app, tfl)?.min_bars ?? 270;
  try {
    // BTC 1m v2 also uses ETH (cross-asset); the other models don't need it
    const needEth = sym.app === "BTCUSD" && tfl === "1m";
    const get = (maxAge: number) => Promise.all([
      fetchMlBars(sym!.bin, maxAge, tfl, minBars), fetchMlBars(sym!.other, maxAge, tfl, minBars),
      needEth ? fetchMlBars("ETHUSDT", maxAge, tfl) : Promise.resolve(null),
    ]);
    let [bars, other, eth] = await get(2000);
    if (!bars || !other || (needEth && !eth)) return null;
    let ml = runMlPrediction(sym.app, bars, other, Date.now(), 0, eth || undefined, tfl);
    if (ml && ml.target_candle_open < candleOpenSec) {
      // cached klines are from the previous candle → refetch once, uncached
      [bars, other, eth] = await get(0);
      if (!bars || !other || (needEth && !eth)) return null;
      ml = runMlPrediction(sym.app, bars, other, Date.now(), 0, eth || undefined, tfl);
    }
    if (ml && paxgOnSpot) ml = { ...ml, actionable: false };
    return ml && ml.target_candle_open === candleOpenSec ? ml : null;
  } catch (e) {
    console.error("[ML] prediction failed", e);
    return null;
  }
}

/**
 * Where is the market vs the locked EP/TP/SL right now? Uses the CURRENT candle's real
 * high/low/last from the shared 2s kline cache (no extra load). Lets late viewers see
 * that a level was already touched or that the entry has moved.
 */
// Intra-candle extremes of the live order-book MID (what EP and settlement use). Needed because
// thin markets like PAXG trade rarely: trade-built candles can sit frozen while the book moves.
const midExtremes = new Map<string, { hi: number; lo: number }>();

async function levelStatus(pred: any, binSym: string, bInt: string, candleOpenSec: number, market?: string) {
  try {
    const dir = pred?.constant_direction;
    const ep = Number(pred?.entry_price), tp1 = Number(pred?.tp1_price), tp2 = Number(pred?.target_price), sl = Number(pred?.stop_loss);
    if ((dir !== "BUY" && dir !== "SELL") || !(ep > 0)) return null;
    const [k, mid] = await Promise.all([
      fetchBinanceKlinesFast(binSym, bInt, 3),
      resolveLiveExecutionPrice(market || binSym, binSym),
    ]);
    const bar = Array.isArray(k) ? k.find((x: any) => Number(x.time) === candleOpenSec) : null;
    const exKey = `${binSym}|${bInt}|${candleOpenSec}`;
    let ex = midExtremes.get(exKey);
    if (mid && mid > 0) {
      ex = ex ? { hi: Math.max(ex.hi, mid), lo: Math.min(ex.lo, mid) } : { hi: Math.max(mid, ep), lo: Math.min(mid, ep) };
      if (midExtremes.size > 200) { const f = midExtremes.keys().next().value; if (f) midExtremes.delete(f); }
      midExtremes.set(exKey, ex);
    }
    if (!bar && !ex) return null;
    const hi = Math.max(bar ? Number(bar.high) : -Infinity, ex ? ex.hi : -Infinity);
    const lo = Math.min(bar ? Number(bar.low) : Infinity, ex ? ex.lo : Infinity);
    const last = mid && mid > 0 ? mid : Number(bar.close);
    const buy = dir === "BUY";
    const touched = (lvl: number, fav: boolean) => (lvl > 0 ? (buy === fav ? hi >= lvl : lo <= lvl) : false);
    const tp1Hit = touched(tp1, true), tp2Hit = touched(tp2, true), slHit = touched(sl, false);
    const atr = Number(pred?.levels?.atr) || 0;
    const moveAtr = atr > 0 ? ((last - ep) / atr) * (buy ? 1 : -1) : 0;
    let state = "OPEN";
    if (slHit && (tp1Hit || tp2Hit)) state = "BOTH_TOUCHED";
    else if (slHit) state = "SL_HIT";
    else if (tp2Hit) state = "TP2_HIT";
    else if (tp1Hit) state = "TP1_HIT";
    const dec = ep >= 10 ? 2 : 5;
    return {
      state,
      tp1_hit: tp1Hit, tp2_hit: tp2Hit, sl_hit: slHit,
      candle_high: Number(hi.toFixed(dec)), candle_low: Number(lo.toFixed(dec)), last_price: Number(last.toFixed(dec)),
      price_basis: "order-book mid + traded high/low",
      move_from_entry_atr: Number(moveAtr.toFixed(2)),
      // A fresh entry now is only sensible near EP and before any level was touched
      entry_still_valid: state === "OPEN" && Math.abs(moveAtr) <= 0.25,
    };
  } catch {
    return null;
  }
}

/** Reject if a promise takes longer than ms (a stuck upstream call must never block requests). */
function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let t: ReturnType<typeof setTimeout>;
  return Promise.race([
    p.finally(() => clearTimeout(t)),
    new Promise<T>((_, rej) => { t = setTimeout(() => rej(new Error(`${label} timed out after ${ms}ms`)), ms); }),
  ]);
}

// ── PROXY AI NEXT CANDLE PREDICTION ─────────────────────────
export const handleAiPrediction = async (req: Request, res: Response) => {
  try {
    const rawMarket = req.body?.market || req.query?.symbol || req.query?.market || "XAUUSD";
    const market = String(rawMarket).toUpperCase();
    const tf = String(req.body?.timeframe || req.query?.timeframe || req.query?.tf || "1m");
    // The locked call is SHARED by every viewer, so it is built only from the server's own exchange data:
    // client-sent candles/prices are ignored (they could differ from the exchange, or be forged).
    let candles: any = null;

    const binSym = ["XAUUSD", "PAXGUSD", "PAXGUSDT", "GOLD"].includes(market)
      ? goldSymFor(market, tf.toLowerCase() === "60m" ? "1h" : tf.toLowerCase())
      : (market === "BTCUSD" ? "BTCUSDT" : (market.endsWith("USDT") ? market : `${market}USDT`));
    const tfLower = tf.toLowerCase();
    const bInt = (tfLower === "1h" || tfLower === "60m")
      ? "1h"
      : (tfLower === "30m" ? "30m" : tfLower === "15m" ? "15m" : (tfLower === "5m" ? "5m" : (tfLower === "3m" ? "3m" : (tfLower === "4h" ? "4h" : (tfLower === "1d" ? "1d" : "1m")))));

    if (binSym === SPOT_GOLD_SYM) candles = null; // always use server-side spot candles for gold
    // Auto-fetch real exchange candles if not supplied by the caller or insufficient for indicator warmup
    if (!Array.isArray(candles) || candles.length < 35) {
      try {
        const klines = await fetchBinanceKlinesFast(binSym, bInt, 120);
        if (klines && klines.length >= 15) {
          candles = klines.map((k: any) => ({
            timestamp: k.time,
            open: k.open,
            high: k.high,
            low: k.low,
            close: k.close,
            volume: k.volume ?? 0,
            ...(typeof k.taker_buy_vol === "number" ? { taker_buy_vol: k.taker_buy_vol } : {})
          }));
          (candles as any).source = (klines as any).source || "binance";
        }
      } catch (err) {
        // Fall through
      }
    } else if (
      (binSym === "PAXGUSDT" || binSym === "BTCUSDT" || binSym === "ETHUSDT") &&
      candles.some((c: any) => typeof c?.taker_buy_vol !== "number")
    ) {
      // Enrich UI-supplied candles with authentic Binance taker_buy_vol without touching frontend code
      try {
        const klines = await fetchBinanceKlinesFast(binSym, bInt, 120);
        if (klines && klines.length >= 15) {
          const tbMap = new Map<number, number>();
          for (const k of klines) {
            if (typeof k.taker_buy_vol === "number") {
              tbMap.set(Number(k.time), k.taker_buy_vol);
            }
          }
          candles = candles.map((c: any) => {
            const tsRaw = Number(c.timestamp ?? c.time ?? 0);
            const tsSec = tsRaw > 1e11 ? Math.floor(tsRaw / 1000) : Math.floor(tsRaw);
            const tb = tbMap.get(tsSec);
            return typeof tb === "number" ? { ...c, taker_buy_vol: tb } : c;
          });
        }
      } catch { }
    }

    // No real candles → do NOT fabricate random bars (that produced fake signals). Pause instead.
    if (!Array.isArray(candles) || candles.length < 15) {
      return res.status(503).json({
        message: "Live market data unavailable — prediction paused",
        signal: "NO TRADE",
        market,
        timeframe: tf,
      });
    }

    const explicitPx: number | undefined = undefined;   // client prices are not trusted for the shared call
    const lastCandle = candles[candles.length - 1];
    const lastTs = lastCandle ? (lastCandle.time || lastCandle.timestamp || 0) : 0;

    // Score earlier predictions against candles that have now closed (no extra network calls)
    scorePendingFromCandles(market, tf, candles);

    const forceRefresh = Boolean(req.body?.force || req.query?.force === "true");
    const now = Date.now();

    // ONE call per candle: made from closed bars when the candle starts, then held until it closes.
    // Re-polls (every few seconds from every viewer) return the same locked call → no mid-candle flips.
    const win = candleWindow(tf);
    const key = lockKey(market, tf, win.openSec);
    const respond = async (data: any) => res.json({
      ...data,
      locked_for_candle: true,
      candle_open: win.openSec,
      candle_close: win.closeSec,
      seconds_remaining: Math.max(0, win.closeSec - Math.floor(Date.now() / 1000)),
      live_track_record: getTrackRecord(market, tf),
      level_status: await withTimeout(levelStatus(data, binSym, bInt, win.openSec, market), 5_000, "levelStatus").catch(() => null),
    });

    const locked = getLock(key);
    if (locked) return respond(locked);

    const closed = closedBarsOnly(candles, win.openSec);
    if (!Array.isArray(closed) || closed.length < 15) {
      return res.status(503).json({ message: "Not enough closed candles yet — prediction paused", signal: "NO TRADE", market, timeframe: tf });
    }

    // Check if local Python AI should be queried (skip 127.0.0.1 probe on single-container Render free tier unless PYTHON_AI_URL is configured)
    const configuredPyUrl = process.env.PYTHON_AI_URL || "";
    const isRemotePy = configuredPyUrl && !configuredPyUrl.includes("127.0.0.1") && !configuredPyUrl.includes("localhost");
    // Legacy Python engine: queried only when a remote PYTHON_AI_URL or ENABLE_LOCAL_PYTHON is set
    const wantLocalPy = process.env.ENABLE_LOCAL_PYTHON === "true" || process.env.ENABLE_LOCAL_PYTHON_ON_RENDER === "true";
    const skipLocalPyOnRender = !isRemotePy && !wantLocalPy;

    // In-flight deduplication: concurrent first requests in a candle share ONE computation
    let predictionPromise = inFlightPredictions.get(key);
    if (!predictionPromise) {
      let stage = "start";
      const started = Date.now();
      predictionPromise = (async () => {
        stage = "live price + ML model";
        const [livePx, ml] = await Promise.all([
          resolveLiveExecutionPrice(market, binSym, explicitPx),
          getMlPrediction(market, tf, win.openSec),
        ]);
        let data: any = null;

        // Trained LightGBM model (1m BTC/XAU) is authoritative when available; Python is skipped
        if (ml) {
          stage = "levels engine (with ML)";
          data = await computeNodeQuantPrediction(market, tf, closed, livePx, forceRefresh, ml);
        }

        if (!data && !skipLocalPyOnRender) {
          const pyPort = process.env.PYTHON_PORT || "8008";
          const pythonAiUrl = configuredPyUrl || `http://127.0.0.1:${pyPort}`;
          try {
            const response = await fetch(`${pythonAiUrl}/api/predict`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                market,
                timeframe: tf,
                ...(livePx ? { currentPrice: livePx } : {}),
                candles: closed,
                force: forceRefresh
              }),
              signal: AbortSignal.timeout(8000),
            });
            if (response.ok) {
              const pyData = await response.json();
              if (pyData && pyData.signal) data = pyData;
            }
          } catch {
            // Fall through to fast live Node orderflow engine
          }
        }

        if (!data) {
          stage = "levels engine (fallback)";
          data = await computeNodeQuantPrediction(market, tf, closed, livePx, forceRefresh);
        }
        stage = "finalise";

        // The call is FOR the candle that is starting now
        data.target_candle_open = win.openSec;
        data = applyLiveTrackRecord(data, market, tf, lastTs);
        // Unverified engines show their TESTED accuracy, not their internal score (the rule engine
        // printed 70–89% "confidence" but backtested ~50–52%). Live results replace it after 30 calls.
        if (!data.ml_model) {
          const tr = data.live_track_record;
          const live = tr && tr.actionable_signals >= 30 && typeof tr.actionable_hit_rate_pct === "number" ? tr.actionable_hit_rate_pct : null;
          const honest = live ?? UNVERIFIED_BACKTEST_HIT_PCT;
          if (typeof data.raw_confidence !== "number") data.raw_confidence = data.confidence;
          data.confidence = honest;
          data.model_probability = Number((honest / 100).toFixed(3));
          if (data.constant_direction === "BUY") { data.probability_up = honest; data.probability_down = Number((100 - honest).toFixed(1)); }
          else if (data.constant_direction === "SELL") { data.probability_down = honest; data.probability_up = Number((100 - honest).toFixed(1)); }
        }
        data = applyConfirmationGate(data);
        {
          // Single source of truth for the probability object after all adjustments
          const up = Number(data.probability_up);
          if (isFinite(up)) {
            const nt = data.signal === "NO TRADE" ? 0.5 : 0;
            data.probabilities = { buy: Number(((up / 100) * (1 - nt)).toFixed(3)), sell: Number(((1 - up / 100) * (1 - nt)).toFixed(3)), no_trade: nt };
          }
        }
        // EP = the real OPEN price of the candle this call is for, not the price at the moment the call was
        // computed (that drifted a few dollars, and by hundreds when a call was rebuilt mid-candle after a
        // restart). TP/SL are then re-anchored to it by applyCandleLevels.
        {
          const tsOf = (c: any) => { const r = Number(c?.time ?? c?.timestamp ?? 0); return r > 1e11 ? Math.floor(r / 1000) : Math.floor(r); };
          const secs = win.closeSec - win.openSec;
          let forming = candles.find((c: any) => tsOf(c) === win.openSec);
          if (!forming) {
            // candles were fetched a moment before this candle existed: fetch the latest bars once, uncached
            const fresh: any[] | null = await fetchBinanceKlinesFast(binSym, bInt, 3, 0).catch(() => null);
            forming = fresh?.find((c: any) => tsOf(c) === win.openSec);
          }
          const prev = closed[closed.length - 1];
          let openPx = forming ? Number(forming.open) : NaN, src = "candle_open";
          if (!(openPx > 0) && prev && tsOf(prev) + secs === win.openSec) { openPx = Number(prev.close); src = "previous_close"; }
          const ep0 = Number(data.entry_price);
          if (openPx > 0 && (!(ep0 > 0) || Math.abs(openPx - ep0) / openPx <= 0.03)) {
            data.entry_price = openPx; data.optimal_entry_price = openPx; data.entry_source = src;
          }
          data.computed_after_open_sec = Math.max(0, Math.round(Date.now() / 1000 - win.openSec));
        }
        data = applyCandleLevels(data, market, tf, closed);
        data.market_flow = computeMarketFlow(closed, data, market, tf);
        // Keep the active timeframe's MTF entry consistent with the final call
        const tfKey = tf.toLowerCase() === "60m" ? "1h" : tf.toLowerCase();
        if (data.mtf_details?.[tfKey] && (data.constant_direction === "BUY" || data.constant_direction === "SELL")) {
          data.mtf_details[tfKey] = {
            ...data.mtf_details[tfKey],
            signal: data.constant_direction,
            predicted_color: data.constant_direction === "BUY" ? "GREEN" : "RED",
            confidence: data.confidence,
          };
          if (data.mtf) data.mtf[tfKey] = data.constant_direction;
        }

        // Validation labels: only the walk-forward-tested LightGBM 1m model is "validated".
        // The rule engine (5m/15m/1h, other markets) tested ~50–52% → shown as unverified context.
        const mlValidated = Boolean(data.ml_model);
        if (data.mtf_details && typeof data.mtf_details === "object") {
          for (const k of Object.keys(data.mtf_details)) {
            data.mtf_details[k] = { ...data.mtf_details[k], validated: mlValidated && k === tfKey };
          }
        }
        data.engine_validated = mlValidated;
        data.data_source = (candles as any)?.source || "client";
        if (!mlValidated) {
          const note = "Unverified engine on this market/timeframe (backtest ~50–52%) — context only";
          if (Array.isArray(data.reason)) data.reason = [...data.reason, note];
        }

        // Don't lock a fallback call while the trained model is just waiting for the exchange to
        // publish the just-closed candle (first ~10s): retry instead, so the candle's locked call
        // is the model's call, available at candle open.
        const expectsMl = Boolean(mlAppSymbol(market, tf)) && ["1m", "5m", "15m", "30m"].includes(tf.toLowerCase());
        const nowElapsed = Math.floor(Date.now() / 1000) - win.openSec;
        if (!expectsMl || data.ml_model || nowElapsed >= 10) setLock(key, data, win.closeSec);
        else data.pending_model = true;
        prunePredictionCache();
        predictionCache.set(key, { data, createdAt: Date.now(), expiresAt: win.closeSec * 1000 });
        return data;
      })().finally(() => {
        inFlightPredictions.delete(key);
      });
      inFlightPredictions.set(key, predictionPromise);
      // Never let one stuck computation block later requests for this candle
      const pp = predictionPromise;
      setTimeout(() => {
        if (inFlightPredictions.get(key) === pp) {
          inFlightPredictions.delete(key);
          console.warn(`[AI] ${key} still running after ${Math.round((Date.now() - started) / 1000)}s at stage "${stage}" — released`);
        }
      }, 20_000);
    }

    try {
      const prediction = await withTimeout(predictionPromise, 15_000, `prediction ${key}`);
      return respond(prediction);
    } catch (nodeErr) {
      // Fallback: only a cached call for THIS candle (never a previous candle's call)
      const same = predictionCache.get(key);
      if (same?.data?.signal) return res.json(same.data);
      return res.status(503).json({ message: "Prediction temporarily unavailable — retrying", signal: "NO TRADE", market, timeframe: tf });
    }
  } catch (err: any) {
    return res.status(500).json({ message: "Prediction failed", error: err.message });
  }
};
const nodeOrderBookCache = new Map<string, {
  ts: number;
  buyPct: number;
  imb: number;
  bestBid: number | null;
  bestAsk: number | null;
  midPrice: number | null;
  spread: number;
  bidWallPrice: number | null;
  askWallPrice: number | null;
  live: boolean;
}>();

function detectNodeClusteredWall(levels: [number, number][], midPrice: number, bucketSz: number): number | null {
  if (levels.length <= 2 || bucketSz <= 0) return null;
  const buckets = new Map<number, number>();
  for (let i = 1; i < levels.length; i++) {
    const [px, qty] = levels[i];
    if (Math.abs(px - midPrice) < bucketSz * 0.35) continue;
    const key = Number((Math.round(px / bucketSz) * bucketSz).toFixed(6));
    buckets.set(key, (buckets.get(key) || 0) + qty);
  }
  if (buckets.size === 0) return null;
  let total = 0;
  let bestPx: number | null = null;
  let bestQty = -1;
  buckets.forEach((q, k) => {
    total += q;
    if (q > bestQty) {
      bestQty = q;
      bestPx = k;
    }
  });
  const avgQ = total / Math.max(1, buckets.size);
  return bestQty >= avgQ * 1.55 ? bestPx : null;
}
const nodeMacroCache = new Map<string, { ts: number; eurRetPct: number; live: boolean }>();
const nodeMtfBarsCache = new Map<string, { ts: number; bars: any[] }>();
let nodeTpslCalCache: Record<string, any> | null = null;

async function fetchNodeTfBars(binSym: string, interval: string, forceRefresh = false): Promise<any[] | null> {
  if (binSym === SPOT_GOLD_SYM) {
    const k = getSpotGoldKlines(interval, 80);
    return k ? k.map((b: any) => ({ timestamp: b.time, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume })) : null;
  }
  const key = `${binSym}_${interval}`;
  const cached = nodeMtfBarsCache.get(key);
  if (!forceRefresh && cached && Date.now() - cached.ts < 6000) return cached.bars;
  try {
    const hit = await fetchBinanceJson(`/api/v3/klines?symbol=${binSym}&interval=${interval}&limit=80`, {}, 1800);
    if (hit && Array.isArray(hit.data) && hit.data.length >= 20) {
      const bars = hit.data.map((k: any) => ({
        timestamp: Math.floor(Number(k[0]) / 1000),
        open: parseFloat(k[1]),
        high: parseFloat(k[2]),
        low: parseFloat(k[3]),
        close: parseFloat(k[4]),
        volume: parseFloat(k[5]),
        taker_buy_vol: parseFloat(k[9]),
      }));
      if (nodeMtfBarsCache.size > 80) {
        const firstKey = nodeMtfBarsCache.keys().next().value;
        if (firstKey) nodeMtfBarsCache.delete(firstKey);
      }
      nodeMtfBarsCache.set(key, { ts: Date.now(), bars });
      return bars;
    }
  } catch { }
  return null;
}

function getNodeTpslCal(isGold: boolean, tfNorm: string, isTrend: boolean): { slMult: number; tpRr: number } {
  if (nodeTpslCalCache === null) {
    try {
      const calPath = path.resolve(process.cwd(), "python-ai", "saved_models", "tpsl_calibration.json");
      if (fs.existsSync(calPath)) {
        nodeTpslCalCache = JSON.parse(fs.readFileSync(calPath, "utf8"));
      } else {
        nodeTpslCalCache = {};
      }
    } catch {
      nodeTpslCalCache = {};
    }
  }
  const assetKey = isGold ? "XAUUSD" : "BTCUSD";
  const tfKey = ["1m", "5m", "15m", "1h"].includes(tfNorm) ? tfNorm : (tfNorm === "3m" ? "1m" : (tfNorm === "30m" ? "15m" : "1h"));
  const regKey = isTrend ? "TREND" : "RANGE";
  const entry = nodeTpslCalCache?.[assetKey]?.[tfKey]?.[regKey];
  if (entry && typeof entry.sl_mult === "number" && typeof entry.tp_rr === "number") {
    return { slMult: entry.sl_mult, tpRr: entry.tp_rr };
  }
  return { slMult: isTrend ? 1.15 : 1.2, tpRr: isTrend ? 2.05 : 1.35 };
}

export function evalCandleWindowDir(
  bars: any[],
  leadCtx?: { imb5?: number; eurRetPct?: number; isGold?: boolean },
  tf = "1m"
): { signal: "BUY" | "SELL"; conf: number; regime: string; reasons: string[]; earlyLead: "PRE_MOVE_BUY" | "PRE_MOVE_SELL" | null } {
  if (!bars || bars.length < 3) {
    return { signal: "BUY", conf: 54, regime: "RANGE", reasons: ["Insufficient bars for structure"], earlyLead: null };
  }
  const last = bars[bars.length - 1];
  const prev = bars[bars.length - 2];
  const prev2 = bars[bars.length - 3];
  const o0 = Number(last.open), h0 = Number(last.high), l0 = Number(last.low), c0 = Number(last.close);
  const rng = Math.max(1e-8, h0 - l0);
  const upperWick = (h0 - Math.max(o0, c0)) / rng;
  const lowerWick = (Math.min(o0, c0) - l0) / rng;
  const posInRange = (c0 - l0) / rng;
  const clv = (2 * c0 - h0 - l0) / rng; // -1..+1 Close Location Value
  const barDir0 = c0 >= o0 ? 1 : -1;
  const barDir1 = Number(prev.close) >= Number(prev.open) ? 1 : -1;
  const barDir2 = Number(prev2.close) >= Number(prev2.open) ? 1 : -1;

  const closes = bars.map((b: any) => Number(b.close));
  const n = closes.length;
  const ema = (period: number) => {
    const k = 2 / (Math.min(period, n) + 1);
    let e = closes[0];
    for (let i = 1; i < n; i++) e = closes[i] * k + e * (1 - k);
    return e;
  };
  const ema3 = ema(3), ema8 = ema(8), ema20 = ema(20);

  let gains = 0, losses = 0;
  const rsiStart = Math.max(1, n - 14);
  for (let i = rsiStart; i < n; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gains += d;
    else losses -= d;
  }
  const rsi = losses > 1e-9 ? 100 - 100 / (1 + gains / losses) : (gains > 0 ? 100 : 50);

  const tfClean = (tf || "1m").toLowerCase();
  const isFastScalp = tfClean === "1m" || tfClean === "2m" || tfClean === "3m";
  // Regime vs AVERAGE bar range (was the last bar's range alone → any small doji flagged "trend")
  let rngSum = 0, rngCnt = 0;
  for (let i = Math.max(0, n - 14); i < n; i++) {
    const r = Number(bars[i].high) - Number(bars[i].low);
    if (isFinite(r) && r > 0) { rngSum += r; rngCnt++; }
  }
  const avgRng = rngCnt > 0 ? rngSum / rngCnt : rng;
  const regime = Math.abs(c0 - ema20) / Math.max(avgRng, 1e-6) > 1.2 ? (c0 > ema20 ? "TREND_UP" : "TREND_DOWN") : "RANGE";

  let bull = 0, bear = 0;
  let leadBull = 0, leadBear = 0;
  const bullR: string[] = [], bearR: string[] = [];

  if (isFastScalp) {
    // 1m–3m Empirical Continuation Edge (CLV + momentum flow + streak follow; avoids 32%-win wick traps)
    if (barDir0 > 0) {
      bull += 3.0;
      bullR.push("Active bullish 1m candle pressure");
    } else {
      bear += 3.0;
      bearR.push("Active bearish 1m candle pressure");
    }

    if (barDir0 === barDir1) {
      if (barDir0 > 0) { bull += 2.6; bullR.push("2-bar bullish continuation momentum"); }
      else { bear += 2.6; bearR.push("2-bar bearish continuation momentum"); }
    }

    if (clv >= 0.30) {
      bull += 2.2;
      bullR.push(`Strong upper close location (${Math.round(posInRange * 100)}%)`);
    } else if (clv <= -0.30) {
      bear += 2.2;
      bearR.push(`Strong lower close location (${Math.round(posInRange * 100)}%)`);
    }

    if (c0 > ema3 && ema3 > ema8) {
      bull += 1.6;
      bullR.push("Fast EMA3 > EMA8 micro-uptrend");
    } else if (c0 < ema3 && ema3 < ema8) {
      bear += 1.6;
      bearR.push("Fast EMA3 < EMA8 micro-downtrend");
    }

    // Only fade extreme blow-off pinbars (>= 55% wick) when RSI is simultaneously stretched
    if (upperWick >= 0.55 && rsi >= 68) {
      bear += 4.5; bull = Math.max(0, bull - 2.0); leadBear += 3.5;
      bearR.push(`Extreme upper pinbar exhaustion (RSI ${rsi.toFixed(1)})`);
    } else if (lowerWick >= 0.55 && rsi <= 32) {
      bull += 4.5; bear = Math.max(0, bear - 2.0); leadBull += 3.5;
      bullR.push(`Extreme lower pinbar rebound (RSI ${rsi.toFixed(1)})`);
    }
  } else {
    // 5m / 15m / 1h+ Intraday Physics: Fade overextended CLV / 3-bar exhaustion; follow structure when balanced
    const isOverbought = rsi >= 66 || (barDir0 > 0 && clv >= 0.45 && barDir0 === barDir1);
    const isOversold = rsi <= 34 || (barDir0 < 0 && clv <= -0.45 && barDir0 === barDir1);

    if (isOverbought) {
      bear += 4.2;
      if (barDir0 === barDir1 && barDir1 === barDir2) bear += 2.2;
      bearR.push(`Intraday overextension fade (${tfClean} RSI ${rsi.toFixed(1)})`);
    } else if (isOversold) {
      bull += 4.2;
      if (barDir0 === barDir1 && barDir1 === barDir2) bull += 2.2;
      bullR.push(`Intraday oversold mean-reversion bounce (${tfClean} RSI ${rsi.toFixed(1)})`);
    } else {
      if (c0 > ema8 && ema8 >= ema20) { bull += 3.2; bullR.push("Intraday EMA8 > EMA20 bullish trend"); }
      else if (c0 < ema8 && ema8 <= ema20) { bear += 3.2; bearR.push("Intraday EMA8 < EMA20 bearish trend"); }
      if (c0 > Number(prev.high)) { bull += 2.0; bullR.push("Breakout above prior candle high"); }
      else if (c0 < Number(prev.low)) { bear += 2.0; bearR.push("Breakdown below prior candle low"); }
    }

    if (upperWick >= 0.48) {
      bear += 4.0; leadBear += 3.5;
      bearR.push("Strong upper-wick liquidity sweep rejection");
    }
    if (lowerWick >= 0.48) {
      bull += 4.0; leadBull += 3.5;
      bullR.push("Strong lower-wick liquidity sweep defense");
    }
  }

  // Live Taker CVD Delta & Acceleration (authentic aggressive tape hitting BEFORE bar closes)
  const tbLast = Number(last.taker_buy_vol);
  const vLast = Number(last.volume || 0);
  if (!isNaN(tbLast) && vLast > 0) {
    const delta = (2 * (tbLast / vLast)) - 1;
    let prevAvgDelta = 0, pCnt = 0;
    for (let k = Math.max(0, n - 5); k < n - 1; k++) {
      const tk = Number(bars[k].taker_buy_vol), vk = Number(bars[k].volume || 0);
      if (!isNaN(tk) && vk > 0) { prevAvgDelta += (2 * (tk / vk)) - 1; pCnt++; }
    }
    const baseDelta = pCnt > 0 ? prevAvgDelta / pCnt : 0;
    const deltaAccel = delta - baseDelta;
    if (delta >= 0.14 || deltaAccel >= 0.22) {
      bull += 3.5; leadBull += 3.5;
      bullR.push(`Early taker buy surge (${Math.round((tbLast / vLast) * 100)}%, Δ${deltaAccel >= 0 ? "+" : ""}${(deltaAccel * 50).toFixed(0)}%)`);
    } else if (delta <= -0.14 || deltaAccel <= -0.22) {
      bear += 3.5; leadBear += 3.5;
      bearR.push(`Early taker sell surge (${Math.round((1 - tbLast / vLast) * 100)}%, Δ${(deltaAccel * 50).toFixed(0)}%)`);
    }
  }

  // Live L2 Top-5 Orderbook Stacking (orders appear BEFORE candle moves)
  if (leadCtx?.imb5 !== undefined && Math.abs(leadCtx.imb5) >= 0.16) {
    if (leadCtx.imb5 >= 0.16) {
      bull += 4.0; leadBull += 4.0;
      bullR.push(`Pre-move L2 top-5 bid stack (+${Math.round(leadCtx.imb5 * 100)}%)`);
    } else {
      bear += 4.0; leadBear += 4.0;
      bearR.push(`Pre-move L2 top-5 ask stack (${Math.round(leadCtx.imb5 * 100)}%)`);
    }
  }

  // Gold DXY-Inverse 1m/5m Lead-Lag (EURUSDT moves seconds before Gold)
  if (leadCtx?.isGold && leadCtx.eurRetPct !== undefined && Math.abs(leadCtx.eurRetPct) >= 0.035) {
    if (leadCtx.eurRetPct > 0) {
      bull += 3.0; leadBull += 3.0;
      bullR.push(`Early EUR/USD inverse DXY lead (+${leadCtx.eurRetPct.toFixed(3)}%)`);
    } else {
      bear += 3.0; leadBear += 3.0;
      bearR.push(`Early EUR/USD inverse DXY lead (${leadCtx.eurRetPct.toFixed(3)}%)`);
    }
  }

  const bodyRatio0 = Math.abs(c0 - o0) / rng;
  const isFlatDoji = bodyRatio0 < 0.12 && upperWick < 0.34 && lowerWick < 0.34;

  const signal: "BUY" | "SELL" = bull > bear ? "BUY" : (bear > bull ? "SELL" : (c0 >= ema8 ? "BUY" : "SELL"));
  let conf = Math.min(82, Math.max(54, 54 + Math.abs(bull - bear) * 2.5));
  if (isFlatDoji && leadBull < 3.5 && leadBear < 3.5) {
    conf = Math.max(52, conf - 3.5);
  }
  const earlyLead: "PRE_MOVE_BUY" | "PRE_MOVE_SELL" | null =
    (signal === "BUY" && leadBull >= 5.5) ? "PRE_MOVE_BUY" : ((signal === "SELL" && leadBear >= 5.5) ? "PRE_MOVE_SELL" : null);
  return { signal, conf: Number(conf.toFixed(1)), regime, reasons: signal === "BUY" ? bullR : bearR, earlyLead };
}

export function aggregateBars(bars: any[], groupN: number): any[] {
  if (!bars || bars.length < groupN) return bars;
  const out: any[] = [];
  for (let i = 0; i + groupN <= bars.length; i += groupN) {
    const sl = bars.slice(i, i + groupN);
    out.push({
      open: sl[0].open,
      close: sl[sl.length - 1].close,
      high: Math.max(...sl.map((b: any) => Number(b.high))),
      low: Math.min(...sl.map((b: any) => Number(b.low))),
      volume: sl.reduce((a: number, b: any) => a + Number(b.volume || 0), 0),
      taker_buy_vol: sl.every((b: any) => typeof b.taker_buy_vol === "number")
        ? sl.reduce((a: number, b: any) => a + Number(b.taker_buy_vol), 0)
        : undefined
    });
  }
  return out.length >= 4 ? out : bars;
}

export async function computeNodeQuantPrediction(market: string, tf: string, candles: any[], livePrice?: number, forceRefresh = false, ml?: MlPrediction | null) {
  const symUpper = (market || "XAUUSD").toUpperCase();
  const isGold = symUpper.includes("XAU") || symUpper.includes("GOLD") || symUpper.includes("PAXG");
  const isBtc = symUpper.includes("BTC");
  const binSym = isGold ? goldSymFor(symUpper, (tf || "1m").toLowerCase()) : (isBtc ? "BTCUSDT" : (symUpper.endsWith("USDT") ? symUpper : `${symUpper}USDT`));

  // Live L2 Order Book (2.5s normal / 1s pre-close force refresh — depth@500 is weight 25 on Binance)
  const obTtl = forceRefresh ? 1000 : 2500;
  let ob = nodeOrderBookCache.get(binSym);
  // Spot gold has no public order book: skip the (Binance-only) depth request
  if (binSym !== SPOT_GOLD_SYM && (!ob || Date.now() - ob.ts > obTtl)) {
    let nextOb = {
      ts: Date.now(),
      buyPct: 50,
      imb: 0,
      bestBid: null as number | null,
      bestAsk: null as number | null,
      midPrice: null as number | null,
      spread: 0,
      bidWallPrice: null as number | null,
      askWallPrice: null as number | null,
      live: false,
    };
    try {
      const hit = await fetchBinanceJson(`/api/v3/depth?symbol=${binSym}&limit=500`, {}, 1800);
      if (hit?.data?.bids?.length && hit?.data?.asks?.length) {
        const bidLvls: [number, number][] = hit.data.bids.slice(0, 500).map((b: any) => [parseFloat(b[0]), parseFloat(b[1])]);
        const askLvls: [number, number][] = hit.data.asks.slice(0, 500).map((a: any) => [parseFloat(a[0]), parseFloat(a[1])]);
        const bid20 = bidLvls.slice(0, 20).reduce((s, [, q]) => s + q, 0);
        const ask20 = askLvls.slice(0, 20).reduce((s, [, q]) => s + q, 0);
        const bid5 = bidLvls.slice(0, 5).reduce((s, [, q]) => s + q, 0);
        const ask5 = askLvls.slice(0, 5).reduce((s, [, q]) => s + q, 0);
        const imb20 = (bid20 - ask20) / Math.max(bid20 + ask20, 1e-9);
        const imb5 = (bid5 - ask5) / Math.max(bid5 + ask5, 1e-9);
        const imb = 0.65 * imb5 + 0.35 * imb20;
        const buyPct = Math.round(Math.min(90, Math.max(10, (0.5 + 0.5 * imb) * 100)));

        const bestBid = bidLvls[0][0];
        const bestAsk = askLvls[0][0];
        const midPrice = (bestBid + bestAsk) * 0.5;
        const spread = Math.max(0, bestAsk - bestBid);
        const bucketSz = isGold ? 0.5 : (isBtc ? 25.0 : Math.max(midPrice * 0.0004, 1e-5));

        nextOb = {
          ts: Date.now(),
          buyPct,
          imb,
          bestBid,
          bestAsk,
          midPrice,
          spread,
          bidWallPrice: detectNodeClusteredWall(bidLvls, midPrice, bucketSz),
          askWallPrice: detectNodeClusteredWall(askLvls, midPrice, bucketSz),
          live: true,
        };
      }
    } catch { }
    nodeOrderBookCache.set(binSym, nextOb);
    ob = nextOb;
  }

  // Fast Live EURUSDT DXY-inverse 1m lead-lag check for Gold (5s normal / 1.5s force refresh)
  const macroTtl = forceRefresh ? 1500 : 5000;
  let macro = nodeMacroCache.get(isGold ? "XAU" : symUpper);
  if (isGold && (!macro || Date.now() - macro.ts > macroTtl)) {
    let nextMacro = { ts: Date.now(), eurRetPct: 0, live: false };
    try {
      const hit = await fetchBinanceJson(`/api/v3/klines?symbol=EURUSDT&interval=1m&limit=4`, {}, 1500);
      if (hit && Array.isArray(hit.data) && hit.data.length >= 3) {
        const cStart = parseFloat(hit.data[0][4]);
        const cEnd = parseFloat(hit.data[hit.data.length - 1][4]);
        const retPct = cStart > 0 ? ((cEnd - cStart) / cStart) * 100 : 0;
        nextMacro = { ts: Date.now(), eurRetPct: Number(retPct.toFixed(4)), live: true };
      }
    } catch { }
    nodeMacroCache.set("XAU", nextMacro);
    macro = nextMacro;
  }

  if (!ob) {
    ob = { ts: Date.now(), buyPct: 50, imb: 0, bestBid: null, bestAsk: null, midPrice: null, spread: 0, bidWallPrice: null, askWallPrice: null, live: false };
  }
  const tfNorm = (tf || "1m").toLowerCase() === "60m" ? "1h" : (tf || "1m").toLowerCase();
  const leadCtx = {
    imb5: ob.live ? ob.imb : undefined,
    eurRetPct: macro?.live ? macro.eurRetPct : undefined,
    isGold,
  };
  const baseEval = evalCandleWindowDir(candles, leadCtx, tfNorm);

  // Fetch genuine per-timeframe history when direct aggregation would produce < 35 bars
  const agg5 = tfNorm === "1m" ? aggregateBars(candles, 5) : (tfNorm === "5m" ? candles : null);
  const agg15 = tfNorm === "1m" ? aggregateBars(candles, 15) : (tfNorm === "5m" ? aggregateBars(candles, 3) : (tfNorm === "15m" ? candles : null));
  const agg1h = tfNorm === "1h" ? candles : null;

  const [bars1m, bars5m, bars15m, bars1h] = await Promise.all([
    tfNorm === "1m" && candles.length >= 25 ? Promise.resolve(candles) : fetchNodeTfBars(binSym, "1m", forceRefresh),
    agg5 && agg5.length >= 35 ? Promise.resolve(agg5) : fetchNodeTfBars(binSym, "5m", forceRefresh),
    agg15 && agg15.length >= 35 ? Promise.resolve(agg15) : fetchNodeTfBars(binSym, "15m", forceRefresh),
    agg1h && agg1h.length >= 35 ? Promise.resolve(agg1h) : fetchNodeTfBars(binSym, "1h", forceRefresh),
  ]);

  const tf1Eval = bars1m ? evalCandleWindowDir(bars1m, leadCtx, "1m") : baseEval;
  const tf5Eval = bars5m ? evalCandleWindowDir(bars5m, tfNorm === "5m" ? leadCtx : undefined, "5m") : baseEval;
  const tf15Eval = bars15m ? evalCandleWindowDir(bars15m, tfNorm === "15m" ? leadCtx : undefined, "15m") : baseEval;
  const tf1hEval = bars1h ? evalCandleWindowDir(bars1h, tfNorm === "1h" ? leadCtx : undefined, "1h") : baseEval;

  const mtfDetails: Record<string, any> = {
    "1m": { signal: tf1Eval.signal, predicted_color: tf1Eval.signal === "BUY" ? "GREEN" : "RED", confidence: tf1Eval.conf },
    "5m": { signal: tf5Eval.signal, predicted_color: tf5Eval.signal === "BUY" ? "GREEN" : "RED", confidence: tf5Eval.conf },
    "15m": { signal: tf15Eval.signal, predicted_color: tf15Eval.signal === "BUY" ? "GREEN" : "RED", confidence: tf15Eval.conf },
    "1h": { signal: tf1hEval.signal, predicted_color: tf1hEval.signal === "BUY" ? "GREEN" : "RED", confidence: tf1hEval.conf }
  };

  const activeEval = tfNorm === "1m" ? tf1Eval : (tfNorm === "5m" ? tf5Eval : (tfNorm === "15m" ? tf15Eval : (tfNorm === "1h" ? tf1hEval : baseEval)));
  const leanDir = ml ? ml.direction : activeEval.signal;
  let conf = activeEval.conf;
  const reasons = ml && ml.direction !== activeEval.signal ? [] : [...activeEval.reasons];

  // Asset-adaptive weights (BTC weights L2 orderbook higher; Gold weights DXY inverse higher)
  if (ob.live && Math.abs(ob.imb) >= 0.08) {
    const obBonus = isBtc ? 5.5 : 3.5;
    const obPenalty = isBtc ? 6.0 : 4.5;
    if ((leanDir === "BUY" && ob.imb > 0) || (leanDir === "SELL" && ob.imb < 0)) {
      conf = Math.min(86, conf + obBonus);
      reasons.push(`Live L2 Order Book confirms ${leanDir} (${ob.buyPct}% Bids)`);
    } else if (Math.abs(ob.imb) >= 0.22) {
      conf = Math.max(50, conf - obPenalty);
    }
  }
  if (isGold && macro?.live && Math.abs(macro.eurRetPct) >= 0.04) {
    const macroDir = macro.eurRetPct > 0 ? "BUY" : "SELL";
    if (macroDir === leanDir) {
      conf = Math.min(86, conf + 4.0);
      reasons.push(`Macro EUR/USD inverse DXY flow (${macro.eurRetPct > 0 ? "+" : ""}${macro.eurRetPct}%) confirms ${leanDir}`);
    } else if (Math.abs(macro.eurRetPct) >= 0.12) {
      conf = Math.max(50, conf - 4.0);
    }
  }

  const aligned = ["1m", "5m", "15m", "1h"].filter(k => mtfDetails[k].signal === leanDir).length;

  // Stage-2 Chop, Raw ATR Spike Shock & Low-Edge Meta-Gate (matches Python FastAPI api.py)
  const tail10 = (candles || []).slice(-10);
  let effSum = 0;
  let volSum = 0;
  for (const b of tail10) {
    const r = Math.max(1e-8, Number(b.high) - Number(b.low));
    effSum += Math.abs(Number(b.close) - Number(b.open)) / r;
    volSum += Number(b.volume || 0);
  }
  const effRatio = tail10.length > 0 ? effSum / tail10.length : 0.35;
  const lastVol = tail10.length > 0 ? Number(tail10[tail10.length - 1].volume || 0) : 0;
  const avgVol10 = tail10.length > 0 ? volSum / tail10.length : 0;
  const volSurge = avgVol10 > 0 ? lastVol / avgVol10 : 1.0;

  let rawAtrShock = 1.0;
  if (candles && candles.length >= 10) {
    const tr21: number[] = [];
    for (let i = Math.max(1, candles.length - 21); i < candles.length; i++) {
      const h = Number(candles[i].high), l = Number(candles[i].low), pc = Number(candles[i - 1].close);
      tr21.push(Math.max(0, h - l, Math.abs(h - pc), Math.abs(l - pc)));
    }
    const avgTr21 = tr21.reduce((a, b) => a + b, 0) / Math.max(1, tr21.length);
    const lastTr = tr21[tr21.length - 1] || 0;
    if (avgTr21 > 0) rawAtrShock = lastTr / avgTr21;
  }

  // Apply MTF & pre-move confluence calibration BEFORE gating so 3/4 & 4/4 aligned setups aren't rejected as low edge
  if (aligned >= 4) conf = Math.min(89.5, conf + 6.0);
  else if (aligned === 3) conf = Math.min(85.0, conf + 3.5);
  else if (aligned === 2 && activeEval.earlyLead) conf = Math.min(82.0, conf + 2.5);

  const isLowEffChop = effRatio < 0.16 && volSurge < 0.55 && aligned < 3 && !activeEval.earlyLead;
  const isRawVolShock = rawAtrShock >= 2.5;
  const isWeakEdge = aligned >= 3
    ? conf < 54.0
    : (aligned === 2 ? (conf < 57.0 && !activeEval.earlyLead) : conf < 60.0);
  let sig: "BUY" | "SELL" | "NO TRADE" = leanDir;

  if (isRawVolShock || isLowEffChop || isWeakEdge) {
    sig = "NO TRADE";
    conf = Math.min(60.0, Math.max(50.0, conf - (isLowEffChop || isRawVolShock ? 3.5 : 0.0)));
    reasons.unshift(
      isRawVolShock
        ? `Stage-2 Volatility Shock Guard (${rawAtrShock.toFixed(1)}x ATR spike) — wait`
        : isLowEffChop
          ? "Stage-2 Chop Filter: Dead low-volume range — wait"
          : `Stage-2 Gate: Low directional edge (${aligned}/4 MTF, ${conf.toFixed(1)}%) — wait`
    );
  }
  // LightGBM override: direction + actionability from the walk-forward-validated model,
  // confidence = that edge band's measured out-of-sample hit rate (a real win rate, not a score)
  if (ml) {
    reasons.length = 0;
    if (ml.actionable) {
      sig = ml.direction;
      conf = ml.historical_hit_rate_pct;
      reasons.push(`ML model: P(green) ${(ml.prob_up * 100).toFixed(1)}% · this edge band won ${ml.historical_hit_rate_pct}% out-of-sample (n=${ml.band_samples})`);
    } else {
      sig = "NO TRADE";
      conf = ml.historical_hit_rate_pct;
      reasons.push(`ML model: edge ${(ml.edge * 100).toFixed(1)}% below ${(ml.min_edge * 100).toFixed(0)}% threshold — ${ml.direction} lean too weak, wait`);
    }
    if (ml.provisional) reasons.push("Preview for the next candle — locks when it opens");
    reasons.push(...activeEval.reasons.filter(() => activeEval.signal === ml.direction).slice(0, 2));
  }
  conf = Number(conf.toFixed(1));

  // Structural Dual-ATR, Basis-Rebased Structure, MFE/MAE Calibration, L2 Walls, Round Handles & Dual Targets
  const lastBar = candles && candles.length > 0 ? candles[candles.length - 1] : { close: 100, open: 100, high: 101, low: 99 };
  const closePx = Number(lastBar.close || 0);
  const rawAnchorPx = (livePrice && isFinite(livePrice) && livePrice > 0) ? livePrice : (ob.live && ob.midPrice ? ob.midPrice : closePx);
  let entryPx = (rawAnchorPx > 0 && closePx > 0 && Math.abs(rawAnchorPx - closePx) / closePx <= 0.025) ? rawAnchorPx : closePx;
  const basisOffset = (closePx > 0 && Math.abs(entryPx - closePx) / closePx <= 0.025) ? (entryPx - closePx) : 0;

  const isBuy = leanDir === "BUY";
  let obSpread = 0;
  let bidWallPx: number | null = null;
  let askWallPx: number | null = null;
  if (ob.live && entryPx > 0) {
    const snapTol = (livePrice && isFinite(livePrice) && livePrice > 0) ? 0.00025 : 0.0015;
    if (ob.spread > 0 && ob.spread / entryPx < 0.005) obSpread = ob.spread;
    if (isBuy && ob.bestAsk && Math.abs(ob.bestAsk - entryPx) / entryPx <= snapTol) entryPx = ob.bestAsk;
    else if (!isBuy && ob.bestBid && Math.abs(ob.bestBid - entryPx) / entryPx <= snapTol) entryPx = ob.bestBid;
    const obBasis = (ob.midPrice && Math.abs(entryPx - ob.midPrice) / entryPx <= 0.025) ? (entryPx - ob.midPrice) : 0;
    if (ob.bidWallPrice) {
      const rebasedBw = ob.bidWallPrice + obBasis;
      if (Math.abs(rebasedBw - entryPx) / entryPx <= 0.02) bidWallPx = rebasedBw;
    }
    if (ob.askWallPrice) {
      const rebasedAw = ob.askWallPrice + obBasis;
      if (Math.abs(rebasedAw - entryPx) / entryPx <= 0.02) askWallPx = rebasedAw;
    }
  }

  const allBars = candles && candles.length > 0 ? candles : [lastBar];
  const trValues: number[] = [];
  for (let i = Math.max(0, allBars.length - 21); i < allBars.length; i++) {
    const h = Number(allBars[i].high);
    const l = Number(allBars[i].low);
    const pc = i > 0 ? Number(allBars[i - 1].close) : Number(allBars[i].open);
    trValues.push(Math.max(0, h - l, Math.abs(h - pc), Math.abs(l - pc)));
  }
  const atr7Slice = trValues.slice(-7);
  const atr7 = atr7Slice.reduce((a, b) => a + b, 0) / Math.max(1, atr7Slice.length);
  const atr21 = trValues.reduce((a, b) => a + b, 0) / Math.max(1, trValues.length);
  const volExpansion = (atr21 > 0 && atr7 > 0) ? Math.min(1.35, Math.max(0.75, atr7 / atr21)) : 1.0;
  const blendedAtr = 0.65 * atr7 + 0.35 * atr21;
  const safeAtr = blendedAtr > 0 ? blendedAtr : entryPx * 0.0015;

  const tfScale = tfNorm === "1m" ? 0.85 : (["3m", "5m"].includes(tfNorm) ? 1.0 : (["15m", "30m"].includes(tfNorm) ? 1.2 : 1.45));
  const minSl = isGold
    ? Math.max(1.25 * tfScale, safeAtr * 0.9 + obSpread)
    : (isBtc ? Math.max(entryPx * 0.00065 * tfScale, safeAtr * 0.9 + obSpread) : Math.max(entryPx * 0.00045 * tfScale, safeAtr * 0.9 + obSpread));

  const isTrend = baseEval.regime !== "RANGE";
  const { slMult: calSlMult, tpRr: rrTarget } = getNodeTpslCal(isGold, tfNorm, isTrend);
  const maxSl = Math.max(Math.max(1.85, calSlMult * 1.35) * safeAtr, minSl * 1.25);

  const swing8 = allBars.slice(-8);
  const pool20 = allBars.slice(-20);
  const swingLow8 = Math.min(...swing8.map((b: any) => Number(b.low))) + basisOffset;
  const swingHigh8 = Math.max(...swing8.map((b: any) => Number(b.high))) + basisOffset;
  const poolHigh20 = Math.max(...pool20.map((b: any) => Number(b.high))) + basisOffset;
  const poolLow20 = Math.min(...pool20.map((b: any) => Number(b.low))) + basisOffset;
  const atrBufMult = volExpansion > 1.15 ? 0.42 : (volExpansion < 0.85 ? 0.28 : 0.35);
  const bufferAtr = atrBufMult * safeAtr + obSpread;

  // FVG or extended-bar 0.382 pullback optimal_entry_price
  let optimalEntryPx = entryPx;
  const recent6 = allBars.slice(-6);
  let fvgEntry: number | null = null;
  for (let i = recent6.length - 1; i >= 2; i--) {
    if (isBuy && Number(recent6[i].low) > Number(recent6[i - 2].high)) {
      const midFvg = 0.5 * (Number(recent6[i].low) + Number(recent6[i - 2].high)) + basisOffset;
      if ((entryPx - midFvg) >= 0.05 * safeAtr && (entryPx - midFvg) <= 1.25 * safeAtr) { fvgEntry = midFvg; break; }
    } else if (!isBuy && Number(recent6[i].high) < Number(recent6[i - 2].low)) {
      const midFvg = 0.5 * (Number(recent6[i].high) + Number(recent6[i - 2].low)) + basisOffset;
      if ((midFvg - entryPx) >= 0.05 * safeAtr && (midFvg - entryPx) <= 1.25 * safeAtr) { fvgEntry = midFvg; break; }
    }
  }
  const lastBodyExt = Math.abs(Number(lastBar.close || entryPx) - Number(lastBar.open || entryPx));
  if (fvgEntry !== null) {
    optimalEntryPx = fvgEntry;
  } else if (lastBodyExt >= 0.85 * safeAtr) {
    if (isBuy && Number(lastBar.close) > Number(lastBar.open)) {
      optimalEntryPx = Math.max(swingLow8 + 0.15 * safeAtr, entryPx - 0.382 * lastBodyExt);
    } else if (!isBuy && Number(lastBar.close) < Number(lastBar.open)) {
      optimalEntryPx = Math.min(swingHigh8 - 0.15 * safeAtr, entryPx + 0.382 * lastBodyExt);
    }
  }

  const roundStep = isGold
    ? (["15m", "30m", "1h", "4h", "1d"].includes(tfNorm) ? 10.0 : 5.0)
    : (isBtc ? (["15m", "30m", "1h", "4h", "1d"].includes(tfNorm) ? 500.0 : 100.0) : 0.0);

  let rawSlAnchor = isBuy ? swingLow8 - bufferAtr : swingHigh8 + bufferAtr;
  if (isBuy && bidWallPx !== null && (entryPx - maxSl) <= bidWallPx && bidWallPx < entryPx) {
    rawSlAnchor = Math.min(rawSlAnchor, bidWallPx - 0.18 * safeAtr);
  } else if (!isBuy && askWallPx !== null && entryPx < askWallPx && askWallPx <= (entryPx + maxSl)) {
    rawSlAnchor = Math.max(rawSlAnchor, askWallPx + 0.18 * safeAtr);
  }
  if (roundStep > 0) {
    if (isBuy) {
      const h = Math.floor(rawSlAnchor / roundStep) * roundStep;
      if (rawSlAnchor - h >= 0 && rawSlAnchor - h <= Math.max(0.35 * safeAtr, roundStep * 0.08)) {
        rawSlAnchor = h - Math.max(0.20 * safeAtr, isGold ? 0.35 : 15.0);
      }
    } else {
      const h = Math.ceil(rawSlAnchor / roundStep) * roundStep;
      if (h - rawSlAnchor >= 0 && h - rawSlAnchor <= Math.max(0.35 * safeAtr, roundStep * 0.08)) {
        rawSlAnchor = h + Math.max(0.20 * safeAtr, isGold ? 0.35 : 15.0);
      }
    }
  }
  const slDistRaw = isBuy ? Math.max(entryPx - rawSlAnchor, safeAtr * calSlMult) : Math.max(rawSlAnchor - entryPx, safeAtr * calSlMult);
  const slDist = Math.min(maxSl, Math.max(minSl, slDistRaw || minSl));

  const poolDist = isBuy ? (poolHigh20 - entryPx) : (entryPx - poolLow20);
  const idealTpDist = slDist * rrTarget;
  let tpDist = poolDist >= slDist * 1.15
    ? Math.min(slDist * Math.min(2.05, rrTarget + 0.2), Math.max(slDist * 1.15, 0.35 * poolDist + 0.65 * idealTpDist))
    : idealTpDist;
  if (isBuy && askWallPx !== null && (entryPx + slDist * 1.08) <= askWallPx && askWallPx < (entryPx + tpDist)) {
    tpDist = Math.max(slDist * 1.08, (askWallPx - 0.1 * safeAtr) - entryPx);
  } else if (!isBuy && bidWallPx !== null && (entryPx - tpDist) < bidWallPx && bidWallPx <= (entryPx - slDist * 1.08)) {
    tpDist = Math.max(slDist * 1.08, entryPx - (bidWallPx + 0.1 * safeAtr));
  }
  if (roundStep > 0) {
    if (isBuy) {
      const tpPx = entryPx + tpDist;
      const h = Math.floor(tpPx / roundStep) * roundStep;
      if (h > entryPx && tpPx - h >= 0 && tpPx - h <= Math.max(0.42 * safeAtr, roundStep * 0.08)) {
        const frontTp = h - Math.max(0.15 * safeAtr, isGold ? 0.25 : 12.0);
        if (frontTp >= entryPx + slDist * 1.15) tpDist = frontTp - entryPx;
      }
    } else {
      const tpPx = entryPx - tpDist;
      const h = Math.ceil(tpPx / roundStep) * roundStep;
      if (h < entryPx && h - tpPx >= 0 && h - tpPx <= Math.max(0.42 * safeAtr, roundStep * 0.08)) {
        const frontTp = h + Math.max(0.15 * safeAtr, isGold ? 0.25 : 12.0);
        if (frontTp <= entryPx - slDist * 1.15) tpDist = entryPx - frontTp;
      }
    }
  }
  let tp1Dist = Math.max(slDist * 1.0, Math.min(tpDist * 0.62, slDist * 1.15));
  if (tp1Dist >= tpDist) tp1Dist = tpDist * 0.6;
  const scalpFloor = isGold ? 0.35 : (isBtc ? 10.0 : entryPx * 0.00025);
  const tpScalpDist = Math.min(tp1Dist * 0.78, Math.max(0.35 * safeAtr + obSpread, scalpFloor));

  const dec = entryPx >= 10 ? 2 : 5;
  const epOut = Number(entryPx.toFixed(dec));
  const optEpOut = Number(optimalEntryPx.toFixed(dec));
  const tpOut = Number((isBuy ? entryPx + tpDist : entryPx - tpDist).toFixed(dec));
  const tp1Out = Number((isBuy ? entryPx + tp1Dist : entryPx - tp1Dist).toFixed(dec));
  const tpScalpOut = Number((isBuy ? entryPx + tpScalpDist : entryPx - tpScalpDist).toFixed(dec));
  const beTriggerOut = Number((isBuy ? entryPx + slDist * 0.85 : entryPx - slDist * 0.85).toFixed(dec));
  const slOut = Number((isBuy ? entryPx - slDist : entryPx + slDist).toFixed(dec));
  const col = isBuy ? "GREEN" : "RED";

  const isActionable = sig !== "NO TRADE";
  const buyProbPct = Number((isBuy ? conf : (100 - conf)).toFixed(1));
  const sellProbPct = Number((isBuy ? (100 - conf) : conf).toFixed(1));

  return {
    symbol: symUpper,
    market: symUpper,
    timeframe: tfNorm,
    candle_timestamp: new Date().toISOString(),
    signal: sig,
    constant_direction: leanDir,
    early_lead: isActionable ? activeEval.earlyLead : null,
    trend_bias: isBuy ? "BULLISH" : "BEARISH",
    directional_tenure_bars: 1,
    is_reversal: false,
    probabilities: { buy: Number((buyProbPct / 100).toFixed(3)), sell: Number((sellProbPct / 100).toFixed(3)), no_trade: isActionable ? 0.0 : 0.5 },
    model_probability: Number((conf / 100).toFixed(3)),
    model_version: ml ? ml.model : "quantedge_node_v4",
    ...(ml ? { ml_model: ml, target_candle_open: ml.target_candle_open, provisional: ml.provisional } : {}),
    regime: activeEval.regime,
    mtf: { "1m": mtfDetails["1m"].signal, "5m": mtfDetails["5m"].signal, "15m": mtfDetails["15m"].signal, "1h": mtfDetails["1h"].signal, "1H": mtfDetails["1h"].signal },
    mtf_details: mtfDetails,
    mtf_alignment: `${aligned}/4`,
    signal_quality: !isActionable ? "LOW_EDGE_WAIT" : (conf >= 65 ? "HIGH" : (conf >= 58 ? "MODERATE" : "NEUTRAL")),
    confidence: conf,
    probability_up: buyProbPct,
    probability_down: sellProbPct,
    probability_no_trade: isActionable ? 0.0 : 50.0,
    trend: isBuy ? "Bullish" : "Bearish",
    strength: !isActionable ? "LOW EDGE WAIT" : `${conf >= 65 ? "HIGH" : "MODERATE"} CONFLUENCE`,
    risk: !isActionable ? "High" : (conf >= 70 ? "Low" : "Medium"),
    reason: reasons.length > 0 ? reasons : [`${sig} QuantEdge institutional confluence setup`],
    explanation: reasons,
    score: Math.min(23, Math.max(1, Math.round((conf / 100) * 23))),
    candle_volume: Number(lastBar.volume || 1000),
    // null when the live book is unavailable (was a made-up 62/38)
    buy_pressure_pct: ob.live ? ob.buyPct : null,
    sell_pressure_pct: ob.live ? (100 - ob.buyPct) : null,
    upcoming_candle: {
      predicted_color: col,
      candle_type: isBuy ? "BULLISH_EXPANSION" : "BEARISH_EXPANSION",
      target_price: tpOut,
      tp_scalp_price: tpScalpOut,
      tp1_price: tp1Out,
      tp2_price: tpOut,
      invalidation_price: slOut,
      breakeven_trigger: beTriggerOut,
      expected_range_atr: Number(safeAtr.toFixed(dec)),
      stability_score: Number(Math.min(95, Math.max(52, conf + 4)).toFixed(1)),
      risk_reward_ratio: Number((tpDist / Math.max(slDist, 1e-8)).toFixed(2)),
      recommended_horizon_candles: 1
    },
    direction: sig,
    predicted_candle_color: col,
    isConfirmed: isActionable,
    entry_price: epOut,
    optimal_entry_price: optEpOut,
    tp_scalp_price: tpScalpOut,
    target_price: tpOut,
    tp1_price: tp1Out,
    tp2_price: tpOut,
    breakeven_trigger: beTriggerOut,
    stop_loss: slOut,
    risk_reward_ratio: Number((tpDist / Math.max(slDist, 1e-8)).toFixed(2)),
    spread: Number(obSpread.toFixed(Math.max(2, dec))),
    stability_score: Number(Math.min(95, Math.max(52, conf + 4)).toFixed(1)),
    macro_context: macro ? { live: macro.live, eur_ret_15m_pct: macro.eurRetPct } : { live: false }
  };
}

// ── LIVE TRACK RECORD (real hit rate of served predictions) ──
router.get("/api/ai/accuracy", (req: Request, res: Response) => {
  const symbol = String(req.query.symbol || req.query.market || "XAUUSD").toUpperCase();
  const tf = String(req.query.timeframe || req.query.tf || "1m");
  res.json(getTrackRecord(symbol, tf));
});

// Per-IP limit: the UI polls ~every 4s (+2 forced refreshes per candle), so 120/min leaves headroom
// for several tabs while stopping scripted hammering of the shared Binance quota.
const predictLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many prediction requests — slow down." },
});

/** Run the normal (locked) pipeline and capture its JSON instead of writing a response. */
async function runLockedPrediction(market: string, tf: string): Promise<{ status: number; body: any }> {
  return new Promise((resolve) => {
    const r: any = { statusCode: 200 };
    r.status = (c: number) => { r.statusCode = c; return r; };
    r.json = (b: any) => { resolve({ status: r.statusCode, body: b }); return r; };
    handleAiPrediction({ body: { market, timeframe: tf }, query: {} } as any, r)
      .catch((e: any) => resolve({ status: 500, body: { message: e?.message || "failed" } }));
    // One slow timeframe must not freeze the other tiles
    setTimeout(() => resolve({ status: 504, body: { message: `${market} ${tf} timed out` } }), 18_000);
  });
}

// ── LIVE intra-candle call (updates while the candle forms; see server/live-call.ts) ──
const liveCache = new Map<string, { at: number; v: LiveCall | null }>();
const openProbCache = new Map<string, { minute: number; p: number }>();
async function getLiveCall(market: string, tf: string): Promise<LiveCall | null> {
  const m = market.toUpperCase(), t = tf.toLowerCase();
  const key = `${m}:${t}`;
  const hit = liveCache.get(key);
  if (hit && Date.now() - hit.at < 2000) return hit.v;
  let v: LiveCall | null = null;
  try {
    let app: string, bin: string, other: string;
    if (["BTCUSD", "BTCUSDT"].includes(m)) { app = "BTCUSD"; bin = "BTCUSDT"; other = "PAXGUSDT"; }
    else if (["XAUUSD", "GOLD"].includes(m) && spotGoldReady()) { app = "XAUUSD_SPOT"; bin = SPOT_GOLD_SYM; other = "BTCUSDT"; }
    else return null;   // gold on PAXG: the live models were trained on real spot gold only
    if (!loadMlModel(app, `${t}_live`)) return null;
    if (t === "1m") {
      // 1m: second-by-second model (BTC). Needs the candle-open call's probability for this minute.
      const [secs, b1, o1, eth] = await withTimeout(Promise.all([
        fetchMlBars(bin, 1000, "1s", 300), fetchMlBars(bin, 2000, "1m", 260), fetchMlBars(other, 2000, "1m", 260),
        fetchMlBars("ETHUSDT", 2000, "1m", 260),
      ]), 5_000, "live 1s bars");
      if (secs && b1 && o1 && eth) {
        const minuteOpen = Math.floor(Date.now() / 60_000) * 60_000;
        let pOpen = openProbCache.get(app)?.minute === minuteOpen ? openProbCache.get(app)!.p : NaN;
        if (!isFinite(pOpen)) {
          const ml = runMlPrediction(app, b1, o1, Date.now(), 0, eth, "1m");
          if (ml && ml.target_candle_open * 1000 === minuteOpen) { pOpen = ml.prob_up; openProbCache.set(app, { minute: minuteOpen, p: pOpen }); }
        }
        if (isFinite(pOpen)) v = runLiveCall1m(app, secs, b1, o1, pOpen);
      }
      liveCache.set(key, { at: Date.now(), v });
      return v;
    }
    const [b1, o1, h] = await withTimeout(Promise.all([
      fetchMlBars(bin, 2000, "1m", 260), fetchMlBars(other, 2000, "1m", 260), fetchMlBars(bin, 15_000, t, 80),
    ]), 5_000, "live bars");
    if (b1 && o1 && h) v = runLiveCall(app, t, b1, o1, h);
  } catch (e: any) { console.warn("[Live] call failed", m, t, e?.message || e); }
  liveCache.set(key, { at: Date.now(), v });
  return v;
}

router.get("/api/ai/real-accuracy", async (req: Request, res: Response) => {
  try { res.json(await getRealAccuracy(String(req.query.symbol || "BTCUSD"))); }
  catch (e: any) { res.status(500).json({ message: e?.message || "failed" }); }
});

router.get("/api/ai/paper-test", async (req: Request, res: Response) => {
  try { res.json(await getPaperTest(String(req.query.symbol || "BTCUSD"))); }
  catch (e: any) { res.status(500).json({ message: e?.message || "failed" }); }
});

router.get("/api/ai/real-accuracy/recent", async (req: Request, res: Response) => {
  try { res.json(await getRecentOutcomes(String(req.query.symbol || "BTCUSD"), Number(req.query.limit) || 50)); }
  catch (e: any) { res.status(500).json({ message: e?.message || "failed" }); }
});

router.get("/api/ai/live", requireAiAccess, predictLimiter, async (req: Request, res: Response) => {
  const market = String(req.query.symbol || "BTCUSD").toUpperCase();
  const tf = String(req.query.tf || "5m").toLowerCase();
  const live = await getLiveCall(market, tf);
  if (!live) return res.json({ symbol: market, tf, available: false });
  res.json({ symbol: market, tf, available: true, ...live });
});

// ── ALL TIMEFRAMES: the exact locked call each timeframe shows when selected ──
// Tiles and UP/DOWN indicators read this, so tapping a timeframe never "changes" its call.
const ALL_TFS = ["1m", "5m", "15m", "30m"];
// TOP SETUPS: rare filtered calls with the best tested win rates (see server/setups.ts)
const SUPER_MIN_LIVE = 100, BREAKEVEN_PCT = 54.05;
const setupCache = new Map<string, { at: number; v: TopSetup | null }>();
// Safety switch for the gold breakout-pullback setup: counted from the day it went live; after 100 live gold
// setup trades below break-even it turns itself off.
const GOLD_BREAKOUT_LIVE_FROM = Date.UTC(2026, 11, 7, 7, 0) / 1000;
let goldBrkCache: { at: number; ok: boolean } | null = null;
async function goldBreakoutLiveOk(): Promise<boolean> {
  if (goldBrkCache && Date.now() - goldBrkCache.at < 10 * 60_000) return goldBrkCache.ok;
  let ok = true;
  try {
    const r: any = await db.execute(sql`SELECT count(*)::int AS n, sum(CASE WHEN win THEN 1 ELSE 0 END)::int AS w
      FROM ai_signal_outcomes WHERE market = 'XAUUSD' AND kind = 'setup' AND candle_open >= ${GOLD_BREAKOUT_LIVE_FROM}`);
    const row = (r?.rows ?? r ?? [])[0];
    const n = Number(row?.n ?? 0), w = Number(row?.w ?? 0);
    ok = !(n >= 100 && (w / n) * 100 < BREAKEVEN_PCT);
  } catch { /* keep on if the record cannot be read */ }
  goldBrkCache = { at: Date.now(), ok };
  return ok;
}
// BTC 15m breakout pullback: live from 8 Dec 2026; turns itself off after 100 live trades below break-even
const BTC15_LIVE_FROM = Date.UTC(2026, 11, 8, 6, 0) / 1000;
let btc15Cache: { at: number; ok: boolean } | null = null;
async function btc15LiveOk(): Promise<boolean> {
  if (btc15Cache && Date.now() - btc15Cache.at < 10 * 60_000) return btc15Cache.ok;
  let ok = true;
  try {
    const r: any = await db.execute(sql`SELECT count(*)::int AS n, sum(CASE WHEN win THEN 1 ELSE 0 END)::int AS w
      FROM ai_signal_outcomes WHERE market = 'BTCUSD' AND tf = '15m' AND kind = 'setup' AND candle_open >= ${BTC15_LIVE_FROM}`);
    const row = (r?.rows ?? r ?? [])[0]; const n = Number(row?.n ?? 0), w = Number(row?.w ?? 0);
    ok = !(n >= 100 && (w / n) * 100 < BREAKEVEN_PCT);
  } catch { /* keep on if the record cannot be read */ }
  btc15Cache = { at: Date.now(), ok };
  return ok;
}
export const setupTfsFor = (market: string): string[] => {
  const m = market.toUpperCase() === "GOLD" ? "XAUUSD" : market.toUpperCase();
  return [...(SETUP_TFS[m] ? [SETUP_TFS[m]] : []), ...(EXTRA_SETUP_TFS[m] || [])];
};
async function getExtraSetup(m: string, tf: string): Promise<TopSetup | null> {
  if (!(EXTRA_SETUP_TFS[m] || []).includes(tf) || tf !== "15m") return null;
  const open = Math.floor(Date.now() / 1000 / 900) * 900;
  const ck = `${m}|${tf}|${open}`;
  const hit = setupCache.get(ck);
  if (hit && (hit.v || Date.now() - hit.at < 5000)) return hit.v;
  let v: TopSetup | null = null;
  try {
    if (m === "BTCUSD" && await btc15LiveOk()) {
      const bars = await rangeBars("BTCUSD", "15m");
      if (bars?.length) v = breakoutPullbackSetup("BTCUSD", bars, open, 55.8, 9);
    }
  } catch { v = null; }
  setupCache.set(ck, { at: Date.now(), v });
  if (setupCache.size > 50) setupCache.delete(setupCache.keys().next().value!);
  return v;
}

/** A market's Top setup: its main timeframe by default, or a given timeframe (e.g. BTC 15m). */
export async function getTopSetup(market: string, tfWanted?: string): Promise<TopSetup | null> {
  const m = market.toUpperCase() === "GOLD" ? "XAUUSD" : market.toUpperCase();
  if (tfWanted && tfWanted !== SETUP_TFS[m]) return getExtraSetup(m, tfWanted);
  const tf = SETUP_TFS[m];
  if (!tf) return null;
  const secs = tf === "1m" ? 60 : 900;
  const open = Math.floor(Date.now() / 1000 / secs) * secs;
  const ck = `${m}|${open}`;
  const hit = setupCache.get(ck);
  if (hit && (hit.v || Date.now() - hit.at < 5000)) return hit.v;
  let v: TopSetup | null = null;
  try {
    if (m === "BTCUSD") {
      // BTC 1m: super signal (meta-model) OR the AI's top-confidence band. Tested together 64.3%, ~28/day.
      const lock = getLock(lockKey(m, tf, open));
      const base = btcTopSetup(lock, open);
      const bars = await rangeBars("BTCUSD", "1m");
      const supRaw = bars ? await btcSuperSignal(lock, bars, open) : null;
      // safety switch: after 100 live super-signal trades below break-even, the super signal turns itself off
      const live = await getSuperLive();
      const superOn = !(live.n >= SUPER_MIN_LIVE && (live.hit_pct ?? 0) < BREAKEVEN_PCT);
      const sup = supRaw ? { ...supRaw, fires: supRaw.fires && superOn } : null;
      if (sup?.fires || base) {
        const ml = lock?.ml_model; const dirS: "BUY" | "SELL" = ml?.direction === "SELL" ? "SELL" : "BUY";
        const edgePct = (Math.abs(Number(ml?.prob_up) - 0.5) * 100).toFixed(1);
        v = {
          market: "BTCUSD", tf: "1m", candle_open: open, candle_close: open + 60, direction: dirS,
          name: sup?.fires ? "Super signal" : "AI top-confidence call",
          rule: `super score ${sup ? (sup.score * 100).toFixed(1) : "—"}% (needs ${sup ? (sup.threshold * 100).toFixed(1) : "61"}%) · AI edge ${edgePct}%`,
          tested_hit_pct: 64.3, tested_per_day: 28, super_fired: Boolean(sup?.fires),
          checks: [
            { label: `Super score ${sup ? (sup.score * 100).toFixed(1) : "—"}% ≥ ${sup ? (sup.threshold * 100).toFixed(1) : "61.1"}% (AI edge + move size + volatility + recent accuracy)`, ok: Boolean(sup?.fires) },
            { label: `or AI edge ${edgePct}% ≥ 12%`, ok: Boolean(base) },
            { label: `Enter ${dirS} at the candle open, hold to its close`, ok: true },
          ],
        };
      }
    }
    else if (isFxOpen() && spotGoldReadyFor(tf)) {
      const bars: any[] | null = await getSpotGoldKlines(tf, 500);   // enough history for the 4h trend filter (EMA-96)
      if (bars?.length) {
        const bb = bars.map(b => ({ time: Number(b.time), open: Number(b.open), high: Number(b.high), low: Number(b.low), close: Number(b.close) }));
        v = goldReversalSetup(bb, open) || ((await goldBreakoutLiveOk()) ? goldBreakoutPullbackSetup(bb, open) : null);
      }
    }
  } catch { v = null; }
  setupCache.set(ck, { at: Date.now(), v });
  if (setupCache.size > 50) setupCache.delete(setupCache.keys().next().value!);
  return v;
}

// FORECAST RANGE v2 (fan bands, live self-calibration, squeeze, TP/SL odds): see server/range-model.ts
async function rangeBars(market: string, tf: string): Promise<{ time: number; open: number; high: number; low: number; close: number }[] | null> {
  const m = market.toUpperCase() === "GOLD" ? "XAUUSD" : market.toUpperCase();
  if (m !== "BTCUSD" && m !== "XAUUSD") return null;
  const sym = m === "BTCUSD" ? "BTCUSDT" : goldSymFor(m, tf);
  if (m === "XAUUSD" && sym !== SPOT_GOLD_SYM) return null;          // tested on spot gold only
  const k: any[] | null = await fetchBinanceKlinesFast(sym, tf, 300, 5000);
  if (!k || k.length < 120) return null;
  const secs = tf === "1m" ? 60 : parseInt(tf, 10) * 60;
  const now = Date.now() / 1000;
  return k.filter((x: any) => Number(x.time) + secs <= now && Number(x.high) > Number(x.low))
    .map((x: any) => ({ time: Number(x.time), open: Number(x.open), high: Number(x.high), low: Number(x.low), close: Number(x.close) }));
}
async function getForecastRange(market: string, tf: string) {
  const m = market.toUpperCase() === "GOLD" ? "XAUUSD" : market.toUpperCase();
  const bars = await rangeBars(m, tf);
  const r = bars ? await buildForecastRange(m, tf, bars) : null;
  if (r && m === "XAUUSD" && !isFxOpen()) {
    // market closed: zones are from the last close; no "bigger move" alert while nothing trades
    if (r.squeeze) r.squeeze = { ...r.squeeze, alert: false };
    (r as any).market_closed = true;
    r.note = "Gold market is closed. Zones are from the last close and apply once trading resumes.";
  }
  return r;
}

router.get("/api/ai/intraday", requireAiAccess, async (req: Request, res: Response) => {
  const v = await getIntraday(String(req.query.symbol || "BTCUSD")).catch(() => null);
  res.json(v ? { available: true, ...v } : { available: false });
});

const resultsCache = new Map<string, { at: number; v: any }>();
router.get("/api/ai/results", async (req: Request, res: Response) => {
  const m = String(req.query.symbol || "BTCUSD").toUpperCase();
  const hit = resultsCache.get(m);
  if (hit && Date.now() - hit.at < 120_000) return res.json(hit.v);
  const v = await getResults(m).catch((e: any) => ({ error: e?.message || "failed" }));
  resultsCache.set(m, { at: Date.now(), v });
  res.json(v);
});

router.get("/api/ai/gold-positioning", requireAiAccess, async (_req: Request, res: Response) => {
  res.json(await getGoldCot());
});

router.get("/api/ai/orderbook", requireAiAccess, async (req: Request, res: Response) => {
  const m = String(req.query.symbol || "BTCUSD").toUpperCase();
  if (m !== "BTCUSD" && m !== "BTCUSDT") return res.json({ available: false, reason: "Order walls are shown for BTC only: spot gold has no public central order book." });
  const ob = getOrderBook();
  res.json(ob ? { available: true, ...ob } : { available: false, reason: "Loading order book…" });
});

router.get("/api/ai/tpsl", requireAiAccess, predictLimiter, async (req: Request, res: Response) => {
  const m = String(req.query.symbol || "BTCUSD").toUpperCase() === "GOLD" ? "XAUUSD" : String(req.query.symbol || "BTCUSD").toUpperCase();
  const tf = String(req.query.tf || "15m").toLowerCase();
  const side = String(req.query.side || "BUY").toUpperCase() === "SELL" ? "SELL" : "BUY";
  const tp = Number(req.query.tp), sl = Number(req.query.sl);
  if (!["1m", "5m", "15m", "30m"].includes(tf) || !(tp > 0) || !(sl > 0)) return res.status(400).json({ message: "symbol, tf (1m/5m/15m/30m), side, tp and sl are required" });
  const bars = await rangeBars(m, tf);
  const entry = Number(req.query.entry);
  const out = bars ? tpSlOdds(m, tf, bars, side, tp, sl, isFinite(entry) && entry > 0 ? entry : undefined) : null;
  if (!out) return res.json({ available: false });
  res.json({ available: true, symbol: m, tf, ...out });
});

const superStatusCache = new Map<number, { score: number; threshold: number } | null>();
async function btcSuperStatus() {
  const open = Math.floor(Date.now() / 60_000) * 60;
  if (superStatusCache.has(open)) return superStatusCache.get(open)!;
  const bars = await rangeBars("BTCUSD", "1m");
  const sup = bars ? await btcSuperSignal(getLock(lockKey("BTCUSD", "1m", open)), bars, open).catch(() => null) : null;
  const v = sup ? { score: Number((sup.score * 100).toFixed(1)), threshold: Number((sup.threshold * 100).toFixed(1)) } : null;
  if (v) { superStatusCache.clear(); superStatusCache.set(open, v); }
  return v;
}

router.get("/api/ai/setup", requireAiAccess, predictLimiter, async (req: Request, res: Response) => {
  const market = String(req.query.symbol || "BTCUSD").toUpperCase();
  const tfQ = String(req.query.tf || "").toLowerCase();
  const tfSel = tfQ && setupTfsFor(market).includes(tfQ) ? tfQ : (SETUP_TFS[market === "GOLD" ? "XAUUSD" : market] ?? null);
  const isBtc = (market === "BTCUSD" || market === "BTCUSDT") && tfSel === "1m";
  const [setup, sup, live] = await Promise.all([getTopSetup(market, tfSel || undefined).catch(() => null), isBtc ? btcSuperStatus().catch(() => null) : Promise.resolve(null),
    isBtc ? getSuperLive().catch(() => null) : Promise.resolve(null)]);
  const superInfo = isBtc ? { ...(sup || {}), live, switched_off: Boolean(live && live.n >= SUPER_MIN_LIVE && (live.hit_pct ?? 0) < BREAKEVEN_PCT),
    rule: `Turns itself off if, after ${SUPER_MIN_LIVE} live trades, it wins less than ${BREAKEVEN_PCT}%.` } : undefined;
  res.json({ symbol: market, timeframe: tfSel, timeframes: setupTfsFor(market), setup, ...(isBtc ? { super: superInfo } : {}) });
});

router.get("/api/ai/predict-all", requireAiAccess, predictLimiter, async (req: Request, res: Response) => {
  const market = String(req.query.symbol || req.query.market || "XAUUSD").toUpperCase();
  // The on-screen signal is the candle-open call; the mid-candle live model is no longer computed
  // here (it scored worse live and cost a 1s-kline fetch + 4 model runs per request).
  const [results, ranges] = await Promise.all([
    Promise.all(ALL_TFS.map(tf => runLockedPrediction(market, tf))),
    Promise.all(ALL_TFS.map(tf => getForecastRange(market, tf).catch(() => null))),
  ]);
  const timeframes: Record<string, any> = {};
  ALL_TFS.forEach((tf, i) => {
    const { status, body: p } = results[i];
    if (status !== 200 || !p?.signal) { timeframes[tf] = { available: false }; return; }
    const dir = p.constant_direction === "SELL" ? "SELL" : "BUY";
    timeframes[tf] = {
      available: true,
      signal: p.signal,                   // BUY | SELL | NO TRADE
      direction: dir,                     // lean, always present
      confidence: p.confidence,
      probability_up: p.probability_up,
      probability_down: p.probability_down,
      validated: Boolean(p.engine_validated),
      model: p.model_version,
      candle_open: p.candle_open,
      candle_close: p.candle_close,
      seconds_remaining: p.seconds_remaining,
      entry_price: p.entry_price,
      entry_source: p.entry_source ?? null,
      tp1_price: p.tp1_price,
      target_price: p.target_price,
      stop_loss: p.stop_loss,
      level_state: p.level_status?.state ?? null,
      // live call for the price right now (null when this market/timeframe has no live model yet)
      live: null,
      range: ranges[i],
    };
  });
  const tfsWithSetups = setupTfsFor(market);
  const [setup, mode, ...extra] = await Promise.all([getTopSetup(market).catch(() => null), market === "BTCUSD" ? getBtcMode().catch(() => null) : Promise.resolve(null),
    ...tfsWithSetups.map(tf => getTopSetup(market, tf).catch(() => null))]);
  if (mode && timeframes["1m"]?.available) timeframes["1m"].mode = mode;          // tested for BTC 1m only
  const setups: Record<string, any> = {};
  tfsWithSetups.forEach((tf, i) => { if (extra[i]) setups[tf] = extra[i]; });
  res.json({ symbol: market, generated_at: Date.now(), timeframes, setup, setups });
});

router.get("/api/ai/predict", requireAiAccess, predictLimiter, handleAiPrediction);
router.post("/api/ai/predict", requireAiAccess, predictLimiter, handleAiPrediction);
router.get("/api/predict", requireAiAccess, predictLimiter, handleAiPrediction);
router.post("/api/predict", requireAiAccess, predictLimiter, handleAiPrediction);

// ── USE PREDICTION CREDIT ───────────────────────────────────
router.post("/api/ai/use-prediction", isAuthenticated, async (req: any, res: Response) => {
  try {
    const r: any = await openSession(req.user);
    if (r.granted) return res.json({ granted: true, source: r.source, remaining: r.remainingToday ?? null, timeLimitSeconds: r.timeLimitSeconds ?? 0, secondsLeft: r.secondsLeft ?? null });
    return res.status(r.blocked ? 403 : 402).json({ granted: false, message: r.message, needPayment: !!r.needPayment, needPass: !!r.needPass, timeUp: !!r.timeUp, blocked: !!r.blocked });
  } catch (err: any) {
    return res.status(500).json({ message: err.message });
  }
});

// ── AI AUTO-TRADE CONSENT SETTINGS ──────────────────────────
router.post(api.settings.aiTrade.path, isAuthenticated, async (req: any, res: Response) => {
  try {
    const userId = req.user.claims?.sub || req.user.id;
    const input = api.settings.aiTrade.input.parse(req.body);
    await storage.updateAiTradeConsent(userId, input.enabled, input.amount);
    res.json({ ok: true, autoTradeEnabled: input.enabled });
  } catch (err: any) {
    return res.status(400).json({ message: err.message || "Invalid request" });
  }
});

// ── TRAIN 4-TIMEFRAMES AI SIMULTANEOUSLY ───────────────────
router.post("/api/ai/train-4tf", checkAdmin, async (req: Request, res: Response) => {
  try {
    const pyPort = process.env.PYTHON_PORT || "8008";
    const pythonAiUrl = process.env.PYTHON_AI_URL || `http://127.0.0.1:${pyPort}`;
    const response = await fetch(`${pythonAiUrl}/api/train-4tf`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(req.body || {}),
    });
    const data = await response.json();
    return res.json(data);
  } catch (err: any) {
    return res.status(500).json({ error: err.message || "Failed to trigger 4-timeframe AI training" });
  }
});

router.get("/api/ai/train-4tf-status", checkAdmin, async (req: Request, res: Response) => {
  try {
    const pyPort = process.env.PYTHON_PORT || "8008";
    const pythonAiUrl = process.env.PYTHON_AI_URL || `http://127.0.0.1:${pyPort}`;
    const response = await fetch(`${pythonAiUrl}/api/train-4tf-status`);
    const data = await response.json();
    return res.json(data);
  } catch (err: any) {
    return res.status(500).json({ error: err.message || "Failed to get training status" });
  }
});

export default router;

/**
 * Candle-open scheduler: makes the locked call at second ~1 of every candle for the core
 * markets, whether or not anyone is watching. Before this, the call was made by the first
 * viewer's request — possibly 40s into the candle with a stale entry. Running the normal
 * pipeline also scores every closed candle for the live track record.
 * Cost: one shared computation per market/timeframe per candle (klines are cached).
 */
const SCHEDULED_MARKETS = ["BTCUSD", "XAUUSD"];
const SCHEDULED_TFS: Array<{ tf: string; secs: number }> = [
  { tf: "1m", secs: 60 },
  { tf: "5m", secs: 300 },
  { tf: "15m", secs: 900 },
  { tf: "30m", secs: 1800 },
];
let candleSchedulerStarted = false;

export function startCandleOpenScheduler() {
  if (candleSchedulerStarted) return;
  candleSchedulerStarted = true;
  const lastRun = new Map<string, number>();
  const fakeRes = () => {
    const r: any = { statusCode: 200 };
    r.status = (c: number) => { r.statusCode = c; return r; };
    r.json = (_: any) => r;
    return r;
  };
  setInterval(() => {
    const nowSec = Math.floor(Date.now() / 1000);
    for (const { tf, secs } of SCHEDULED_TFS) {
      const open = Math.floor(nowSec / secs) * secs;
      const elapsed = nowSec - open;
      // first 12s of the candle: compute (and retry each second) until the call is locked
      if (elapsed > 12) continue;
      for (const market of SCHEDULED_MARKETS) {
        const key = `${market}|${tf}`;
        if (getLock(lockKey(market, tf, open))) { lastRun.set(key, open); continue; }
        const req: any = { body: { market, timeframe: tf }, query: {} };
        handleAiPrediction(req, fakeRes()).catch(err => console.error("[CandleScheduler]", key, err?.message || err));
      }
    }
  }, 1000);
  console.log("[CandleScheduler] locked calls computed at every candle open for", SCHEDULED_MARKETS.join(", "));

  // TRUE accuracy: score what users see against real candle closes (saved in the database)
  const openCall = (market: string, tf: string, openSec: number) => {
    const l: any = getLock(lockKey(market, tf, openSec));
    if (!l?.signal) return null;
    return { direction: (l.constant_direction === "SELL" ? "SELL" : "BUY") as "BUY" | "SELL", strong: l.signal === "BUY" || l.signal === "SELL" };
  };
  const binFor = (market: string, tf: string) => (market === "BTCUSD" ? "BTCUSDT" : goldSymFor(market, tf));
  startOrderBookPoller();
  startRangeScorer({
    markets: ["BTCUSD", "XAUUSD"], tfs: ["1m", "5m", "15m", "30m"],
    isOpen: (m) => m === "BTCUSD" || isFxOpen(),
    getClosed: (m, tf) => rangeBars(m, tf),
  });
  startTelegramBot();   // only runs when TELEGRAM_BOT_TOKEN is set
  startSignalScorer({
    markets: ["BTCUSD", "XAUUSD"],
    timeframes: [{ tf: "1m", secs: 60 }, { tf: "5m", secs: 300 }, { tf: "15m", secs: 900 }, { tf: "30m", secs: 1800 }],
    isOpen: (m) => m === "BTCUSD" || isFxOpen(),
    getOpenCall: openCall,
    getSetup: async (m, tf, openSec) => {
      if (!setupTfsFor(m).includes(tf)) return null;
      const st = await getTopSetup(m, tf);
      return st && st.candle_open === openSec ? { direction: st.direction, strong: true, superFired: Boolean(st.super_fired) } : null;
    },
    getShown: async (m, tf) => {
      // the on-screen signal is the call made at candle open (fixed for the whole candle)
      const secs = tf === "1m" ? 60 : parseInt(tf, 10) * 60;
      return openCall(m, tf, Math.floor(Date.now() / 1000 / secs) * secs);
    },
    getPrice: async (m) => {
      const k: any[] | null = await fetchBinanceKlinesFast(binFor(m, "1m"), "1m", 2, 1500);
      const px = k?.length ? Number(k[k.length - 1].close) : NaN;
      return isFinite(px) && px > 0 ? px : null;
    },
    getCandle: async (m, tf, openSec) => {
      const k: any[] | null = await fetchBinanceKlinesFast(binFor(m, tf), tf, 5, 0);
      const b = k?.find((x: any) => Number(x.time) === openSec);
      return b ? { open: Number(b.open), close: Number(b.close) } : null;
    },
    // Telegram alerts: the setup (with the candle's real open as entry), then its result after the close
    onSetup: (m, tf, openSec) => {
      (async () => {
        const st = await getTopSetup(m, tf);
        if (!st || st.candle_open !== openSec) return;
        const k: any[] | null = await fetchBinanceKlinesFast(binFor(m, tf), tf, 3, 0).catch(() => null);
        const b = k?.find((x: any) => Number(x.time) === openSec);
        await notifySetup(st, b ? Number(b.open) : null);
      })().catch(() => {});
    },
    onSetupScored: (r) => { notifyResult(r).catch(() => {}); },
  });
}
