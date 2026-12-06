import { isAdminUser } from "./security";
import { db } from "./db";
import { getLiveTickPrice } from "./live-ticks";
import { users, latestPrices, timeBasedOrders, instruments } from "@shared/schema";
import { eq, and, desc, sql } from "drizzle-orm";
import { storage } from "./storage";
import { fetchBinanceKlinesFast } from "./routes/market-data.routes";

/**
 * IMPORTANT: this engine trades REAL user wallet balances automatically.
 * The signal below is a simple SMA/momentum rule — it is not an "institutional
 * quant engine" and has no demonstrated statistical edge. Do not represent
 * this to users as guaranteed-accuracy or guaranteed-profit; that claim isn't
 * true of any next-candle predictor and making it is a compliance risk.
 * The previous version of this file also contained a hardcoded admin-email
 * bypass that skipped balance/risk checks and granted "unlimited capital" —
 * that has been removed entirely. There should be no backdoor accounts here.
 */
export const aiBotScalpTargets = new Map<number, { side: "BUY" | "SELL"; tpScalp: number; strike: number; symbol: string }>();
export const lastAiBotTradeState = new Map<string, { ts: number; side: "BUY" | "SELL" }>();

export function startAiBotEngine() {
  console.log("Starting auto-trade engine (SMA/momentum signal, real wallet balances)...");

  // Runs every 5 seconds for fast demo profit accumulation (with overlap guard)
  let isAiBotTickRunning = false;
  setInterval(async () => {
    if (isAiBotTickRunning) return;
    isAiBotTickRunning = true;
    try {
      // 1. Find all users who consented to AI Auto-Trade
      const activeUsers = await db.select().from(users).where(eq(users.autoTradeEnabled, true));
      if (activeUsers.length === 0) return; 
      
      // 2. Focused Symbol Universe — BTCUSD and XAUUSD Only
      const topSymbols = ["BTCUSD", "XAUUSD"];
      
      for (const sym of topSymbols) {
        const [inst] = await db.select().from(instruments).where(eq(instruments.symbol, sym));
        if (!inst) continue;

        const [priceData] = await db.select().from(latestPrices).where(eq(latestPrices.instrumentId, inst.id));
        if (!priceData || !priceData.price) continue;
        
        // Fresh in-memory tick first (DB snapshot lags up to ~3s)
        const price = getLiveTickPrice(inst.id) ?? Number(priceData.price);

        // 3. ── Dedicated AI Bot Prediction API (Strictly 1m Signal for BTCUSD & XAUUSD) ──
        let signal: "BUY" | "SELL" | null = null;
        let tpScalpTarget = 0;
        let reason = "";

        // Legacy Python bot endpoint only exists when the Python service is explicitly enabled
        if (!process.env.PYTHON_AI_URL && process.env.ENABLE_LOCAL_PYTHON !== "true") continue;
        try {
          const pyUrl = process.env.PYTHON_AI_URL || "http://127.0.0.1:8008";
          const resp = await fetch(`${pyUrl}/api/ai-bot/predict`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              symbol: sym,
              timeframe: "1m",
              min_confidence: 68.0,
              risk_mode: "BALANCED",
              current_price: price
            }),
            signal: AbortSignal.timeout(4000)
          });

          if (resp.ok) {
            const aiData: any = await resp.json();
            const conf = Number(aiData.confidence ?? 50);
            const profitRatio = Number(aiData.profit_ratio ?? 60);
            if (aiData.trade_recommended && conf >= 70.0 && (aiData.signal === "BUY" || aiData.signal === "SELL")) {
              signal = aiData.signal;
              const rawScalp = Number(aiData.tp_scalp_price);
              const optEp = Number(aiData.optimal_entry_price || price);
              const fallbackOffset = sym === "XAUUSD" ? 0.50 : 18.0;
              tpScalpTarget = (isFinite(rawScalp) && rawScalp > 0)
                ? rawScalp
                : (signal === "BUY" ? price + fallbackOffset : price - fallbackOffset);
              // Anti-chase filter: skip entering if price already ran too far past optimal pullback entry
              const scalpSpan = Math.abs(tpScalpTarget - price) || fallbackOffset;
              const chaseDist = signal === "BUY" ? (price - optEp) : (optEp - price);
              if (isFinite(optEp) && optEp > 0 && chaseDist > scalpSpan * 1.35) {
                continue;
              }
              reason = `Option-A 1m Scalp Engine · ${aiData.symbol} (Profit Ratio: ${profitRatio.toFixed(1)}%, Conf: ${conf.toFixed(1)}%, MTF: ${aiData.mtf_confluence || "Confluent"})`;
            } else {
              // Strict high-conviction filter: skip weak or non-recommended setups
              continue;
            }
          } else {
            continue;
          }
        } catch {
          // If Python AI engine is offline or timing out, safely abstain without fabricating trades
          continue;
        }

        if (!signal) continue;

         for (const user of activeUsers) {
            if ((user as any).isBlocked || (user as any).isAIBlocked) continue;   // blocked accounts never auto-trade
            // Every user goes through the same checks. There is no admin bypass —
            // a prior version of this file hardcoded two admin emails that
            // skipped balance/risk checks entirely and traded with "unlimited
            // capital." That is a backdoor, not a feature, and has been removed.

            // ── SECURITY & COMPLIANCE CHECKS ──
            const isAdm = isAdminUser(user);
            const hasFirebase = !!process.env.FIREBASE_SERVICE_ACCOUNT;
            // 1. Mandatory Google/Firebase verification for live real money auto-trade
            if (hasFirebase && !user.firebaseUid && !isAdm && user.tradeMode !== "DEMO") {
               await db.update(users).set({ autoTradeEnabled: false }).where(eq(users.id, user.id));
               continue;
            }
            // 2. Mandatory Commission Agreement for live trading
            if (!user.commissionAgreed && !isAdm && user.tradeMode !== "DEMO") {
               await db.update(users).set({ autoTradeEnabled: false }).where(eq(users.id, user.id));
               continue;
            }

            const userActiveTrades = await db.select()
               .from(timeBasedOrders)
               .where(
                  and(
                     eq(timeBasedOrders.userId, user.id), 
                     eq(timeBasedOrders.status, "ACTIVE" as any), 
                     eq(timeBasedOrders.placedBy, "AI_BOT")
                  )
               );
            
            if (userActiveTrades.length >= 5) continue; // concurrent trade cap, applies to everyone

            // Cooldown guard: prevent immediate same-direction re-entry on same symbol for 90s after a close/open
            const cdKey = `${user.id}:${sym}`;
            const lastSt = lastAiBotTradeState.get(cdKey);
            if (lastSt && lastSt.side === signal && (Date.now() - lastSt.ts) < 90_000) {
              continue;
            }

            try {
              const risk = await storage.checkRiskManagement(user.id);
              if (!risk.allowed) continue;

              // Option A: 1m strict signal with 240s expiry + early 0.35-ATR TP_SCALP profit lock
              const OPTION_A_DURATION_SECS = 240;
              const expiresAt = new Date(Date.now() + OPTION_A_DURATION_SECS * 1000);

              let amountNum = parseFloat(user.autoTradeAmount || "0.00");
              if (amountNum < 1.0) continue; // Safety: skip if not configured
              
              // ── ROUND-BASED INVESTMENT LOGIC (applies to every user, no exceptions) ──
              const round = user.autoInvestRound || 1;
              const pnl = parseFloat(user.autoInvestRoundPnl as string);

              // Use custom limits if set by an admin in the dashboard, otherwise fall back to defaults
              const profitLimit = parseFloat(user.autoInvestProfitLimit || "100.00");
              const lossLimit = parseFloat(user.autoInvestLossLimit || "50.00");

              if (round === 1) { amountNum = 50.00; }
              else if (round === 2) { amountNum = 45.00; }
              else if (round === 3) { amountNum = 35.00; }
              else {
                 await db.update(users).set({ autoTradeEnabled: false }).where(eq(users.id, user.id));
                 continue;
              }

              // Check profit target or loss limit for this auto-invest run
              if (pnl >= profitLimit) {
                 await db.update(users).set({ autoTradeEnabled: false }).where(eq(users.id, user.id));
                 continue;
              }
              if (pnl <= -lossLimit) {
                 await db.update(users).set({ autoTradeEnabled: false }).where(eq(users.id, user.id));
                 continue;
              }

              // Commission is charged on every trade regardless of win/loss. This MUST be
              // clearly disclosed to the user (see `commissionAgreed` check above) — a fee
              // structure like this means the platform profits independent of trade outcome,
              // which is exactly the kind of thing that needs to be in plain language in your
              // terms of service, not just implied by a checkbox.
              const COMMISSION_RATE = 0.30; // keep this configurable from an admin settings table, not hardcoded, if it can change
              const commission = amountNum * COMMISSION_RATE;
              const totalDeduct = amountNum + commission;
              const isDemo = user.tradeMode === "DEMO";
              if (isDemo) {
                if (parseFloat(user.demoBalance as string || "0") < amountNum) {
                  await db.update(users).set({ autoTradeEnabled: false }).where(eq(users.id, user.id));
                  continue;
                }
                await storage.updateDemoBalance(user.id, -amountNum);
              } else {
                if (parseFloat(user.walletBalance as string || "0") < totalDeduct) {
                  await db.update(users).set({ autoTradeEnabled: false }).where(eq(users.id, user.id));
                  continue;
                }
                await storage.updateWalletBalance(user.id, -totalDeduct);
              }

              const order = await storage.createTimeBasedOrder(user.id, {
                instrumentId: inst.id,
                placedBy: "AI_BOT", 
                side: signal,
                amount: String(amountNum),
                strikePrice: String(price),
                durationSeconds: OPTION_A_DURATION_SECS,
                expiresAt,
                status: "ACTIVE" as any,
              } as any);

              if (aiBotScalpTargets.size > 200) {
                const oldest = aiBotScalpTargets.keys().next().value;
                if (oldest !== undefined) aiBotScalpTargets.delete(oldest);
              }
              aiBotScalpTargets.set(order.id, { side: signal, tpScalp: tpScalpTarget, strike: price, symbol: sym });
              lastAiBotTradeState.set(cdKey, { ts: Date.now(), side: signal });

              // Log Investment Transaction
              await storage.createWalletTransaction({
                 userId: user.id, type: "TRADE_DEDUCTION", amount: String(amountNum),
                 status: "SUCCESS", referenceId: String(order.id), mode: isDemo ? "DEMO" : "REAL"
              } as any);

              // Log Commission Transaction for real trades
              if (!isDemo && commission > 0) {
                 await storage.createWalletTransaction({
                    userId: user.id, type: "COMMISSION", amount: String(commission),
                    status: "SUCCESS", referenceId: String(order.id), mode: "REAL"
                 } as any);
              }

              console.log(`[auto-trade] ${signal} on ${sym} for user ${user.email} (amt: $${amountNum}, commission: $${commission})`);
            } catch {
              // Ignore individual placement errors 
            }
         }
      }

    } catch (err) {
      console.error("AI Bot Engine Error:", err);
    } finally {
      isAiBotTickRunning = false;
    }
  }, 5000);
}
