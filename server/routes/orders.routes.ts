import { Router, type Request, type Response } from "express";
import { storage } from "../storage";
import { isAuthenticated } from "../auth";
import { api } from "@shared/routes";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { db } from "../db";
import { latestPrices, instruments } from "@shared/schema";
import { getLiveTickPrice } from "../live-ticks";
import { spotGoldEnabled, isFxOpen } from "../spot-gold";

const router = Router();

const MIN_TRADE_AMOUNT = 1;
const MAX_TRADE_AMOUNT = 100000;
const MIN_DURATION_S = 10;
const MAX_DURATION_S = 86400;

/** Live tick (fresh, in-memory) first, then the DB snapshot. */
async function resolveServerPrice(instrumentId: number): Promise<number | undefined> {
  const tick = getLiveTickPrice(instrumentId);
  if (tick) return tick;
  const [priceRow] = await db.select().from(latestPrices).where(eq(latestPrices.instrumentId, instrumentId));
  const px = priceRow?.price ? parseFloat(priceRow.price as string) : NaN;
  return isFinite(px) && px > 0 ? px : undefined;
}

// ── STANDARD SPOT ORDERS ────────────────────────────────────
router.get(api.orders.list.path, isAuthenticated, async (req: any, res: Response) => {
  const userId = req.user.claims?.sub || req.user.id;
  const list = await storage.listOrders(userId);
  res.json(list);
});

router.post(api.orders.create.path, isAuthenticated, async (req: any, res: Response) => {
  try {
    const userId = req.user.claims?.sub || req.user.id;
    const input = api.orders.create.input.parse(req.body);
    const order = await storage.createOrder(userId, input as any);
    res.status(201).json(order);
  } catch (err) {
    if (err instanceof z.ZodError) {
      return res.status(400).json({
        message: err.errors[0]?.message ?? "Invalid request",
        field: err.errors[0]?.path?.join("."),
      });
    }
    throw err;
  }
});

router.post(api.orders.cancel.path, isAuthenticated, async (req: any, res: Response) => {
  const userId = req.user.claims?.sub || req.user.id;
  const id = Number(req.params.id);
  const updated = await storage.cancelOrder(userId, id);
  if (!updated) return res.status(404).json({ message: "Order not found" });
  res.json(updated);
});

// ── TIME-BASED BINARY TRADES ────────────────────────────────
router.get(api.timeTrades.list.path, isAuthenticated, async (req: any, res: Response) => {
  const userId = req.user.claims?.sub || req.user.id;
  const list = await storage.listTimeBasedOrders(userId);
  res.json(list);
});

router.post(api.timeTrades.create.path, isAuthenticated, async (req: any, res: Response) => {
  try {
    const userId = req.user.claims?.sub || req.user.id;
    const input = api.timeTrades.create.input.parse(req.body);

    // ── Server-side validation (never trust client money fields) ──
    const amount = Number(parseFloat(String(input.amount)).toFixed(2));
    if (!isFinite(amount) || amount < MIN_TRADE_AMOUNT || amount > MAX_TRADE_AMOUNT) {
      return res.status(400).json({ message: `Trade amount must be between ${MIN_TRADE_AMOUNT} and ${MAX_TRADE_AMOUNT}.` });
    }
    const durationSeconds = Number(input.durationSeconds);
    if (!Number.isInteger(durationSeconds) || durationSeconds < MIN_DURATION_S || durationSeconds > MAX_DURATION_S) {
      return res.status(400).json({ message: `Duration must be between ${MIN_DURATION_S}s and ${MAX_DURATION_S}s.` });
    }
    if (input.side !== "BUY" && input.side !== "SELL") {
      return res.status(400).json({ message: "Side must be BUY or SELL." });
    }

    // Spot gold is closed on weekends: its price is frozen, so contracts would only ever tie
    if (spotGoldEnabled() && !isFxOpen()) {
      const [inst] = await db.select().from(instruments).where(eq(instruments.id, Number(input.instrumentId)));
      const sym = String(inst?.symbol || "").toUpperCase();
      if (sym === "XAUUSD" || sym === "GOLD") {
        return res.status(400).json({ message: "Gold (spot) market is closed for the weekend. It reopens Sunday 17:00 New York time." });
      }
    }

    // Strike is the SERVER's live price at entry — a client-supplied strike could be set to guarantee a win
    const strike = await resolveServerPrice(Number(input.instrumentId));
    if (!strike) {
      return res.status(503).json({ message: "Live price unavailable for this market. Try again in a moment." });
    }

    const user = await storage.getUser(userId);
    if (!user) return res.status(404).json({ message: "User not found" });
    const mode: "REAL" | "DEMO" = user.tradeMode === "REAL" ? "REAL" : "DEMO";

    const debited = await storage.tryDebitBalance(userId, amount, mode);
    if (!debited) {
      return res.status(400).json({
        message: mode === "REAL"
          ? "Insufficient Real Wallet Balance. Deposit funds to trade real markets!"
          : "Insufficient Demo Balance. Reset demo account to get $10,000 again!",
      });
    }

    let order;
    try {
      order = await storage.createTimeBasedOrder(userId, {
        ...input,
        amount: String(amount),
        durationSeconds,
        strikePrice: String(strike),
        placedBy: "USER",
      } as any);
    } catch (createErr) {
      // Refund the debit if the order could not be created
      if (mode === "REAL") await storage.updateWalletBalance(userId, amount);
      else await storage.updateDemoBalance(userId, amount);
      throw createErr;
    }

    await storage.createWalletTransaction({
      userId, type: "TRADE_DEDUCTION", amount: String(amount),
      status: "SUCCESS", referenceId: String(order.id), mode
    } as any);
    res.status(201).json(order);
  } catch (err: any) {
    if (err instanceof z.ZodError) {
      console.error("ZOD ERROR in /api/time-trades:", JSON.stringify(err.errors, null, 2));
      return res.status(400).json({
        message: err.errors[0]?.message ?? "Invalid request",
        field: err.errors[0]?.path?.join("."),
      });
    }
    console.error("OTHER ERROR in /api/time-trades:", err);
    return res.status(400).json({ message: err.message || "Invalid request" });
  }
});

// ── EARLY SELL / SETTLEMENT ─────────────────────────────────
router.post("/api/timeTrades/:id/sell", isAuthenticated, async (req: any, res: Response) => {
  try {
    const userId = req.user.claims?.sub || req.user.id;
    const orderId = Number(req.params.id);

    const orders = await storage.getActiveTimeBasedOrders();
    const trade = orders.find(o => o.id === orderId && String(o.userId) === userId);

    if (!trade) {
      return res.status(404).json({ message: "Active trade not found for immediate sale." });
    }

    const currentPrice = await resolveServerPrice(trade.instrumentId);
    if (!currentPrice) return res.status(400).json({ message: "No current price available." });
    const strike = parseFloat(trade.strikePrice as string);
    let isWin = false;

    if (trade.side === "BUY") isWin = currentPrice > strike;
    if (trade.side === "SELL") isWin = currentPrice < strike;

    const parsedAmount = parseFloat(trade.amount as string);
    const payout = parseFloat(trade.payoutRatio || "0.85");
    let returnAmount = 0;
    let status = "LOSS";

    if (Math.abs(currentPrice - strike) < 0.0001) {
      status = "TIE";
      returnAmount = parsedAmount;
    } else if (isWin) {
      returnAmount = parsedAmount + (parsedAmount * payout);
      status = "WIN";
    }

    // Atomic claim: prevents double payout if expiry settlement runs at the same moment
    const claimed = await storage.settleTimeBasedOrderIfActive(trade.id, {
      status: status as any,
      settlePrice: currentPrice.toString(),
    });
    if (!claimed) {
      return res.status(409).json({ message: "Trade was already settled." });
    }

    if ((status === "WIN" || status === "TIE") && returnAmount > 0) {
      const txs = await storage.getWalletTransactions(userId);
      const deductTx = txs.find(t => t.referenceId === String(trade.id) && t.type === "TRADE_DEDUCTION");
      const tradeMode = (deductTx as any)?.mode ?? "REAL";

      if (tradeMode === "DEMO") {
        await storage.updateDemoBalance(userId, returnAmount);
      } else {
        await storage.updateWalletBalance(userId, returnAmount);
      }

      const txType = status === "TIE" ? "TRADE_REFUND" : "TRADE_WIN";
      await storage.createWalletTransaction({
        userId, type: txType, amount: String(returnAmount),
        status: "SUCCESS", referenceId: String(trade.id), mode: tradeMode
      } as any);
    }

    res.json({ message: "Trade settled immediately.", status, returnAmount });
  } catch (err: any) {
    console.error("Manual Sell Error:", err);
    res.status(500).json({ message: "Failed to settle early." });
  }
});

export default router;
