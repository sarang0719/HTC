import { isAdminUser, publicUser, normalizeEmail, gmailError } from "../security";
import { Router, type Request, type Response, type NextFunction } from "express";
import { storage } from "../storage";
import { z } from "zod";
import { usageReport, setUserDailyLimit, setUserDailySeconds, endAiSession, grantPass, revokePass, paymentScreenshot, addCredits, listPayments, reviewPayment, getSettings, setSettings } from "../ai-access";
import { destroyUserSessions } from "../pg-session-store";

const router = Router();

// ── ADMIN PRIVILEGE CHECK MIDDLEWARE ────────────────────────
export const checkAdmin = (req: any, res: Response, next: NextFunction) => {
  if (req.isAuthenticated && req.isAuthenticated()) {
    if (isAdminUser(req.user)) return next();
  }
  return res.status(403).json({ message: "Access Denied: Admin privileges required." });
};

// 1. List all users with basic info
router.get("/api/admin/users", checkAdmin, async (_req: Request, res: Response) => {
  try {
    const users = await storage.getAllUsers();
    res.json(users.map((u: any) => publicUser(u)));
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
});

// 2. Comprehensive User Profile / Monitoring
router.get("/api/admin/users/:id/monitoring", checkAdmin, async (req: Request, res: Response) => {
  try {
    const userId = String(req.params.id);
    const user = await storage.getUser(userId);
    if (!user) return res.status(404).json({ message: "User not found" });

    const loginHistory = await storage.getLoginHistory(userId);
    const activities = await storage.getUserActivities(userId);

    const orders = await storage.listOrders(userId);
    const timeTrades = await storage.listTimeBasedOrders(userId);
    const transactions = await storage.getWalletTransactions(userId);

    res.json({
      user: publicUser(user),
      loginHistory,
      activities,
      trades: {
        standard: orders,
        timeBased: timeTrades
      },
      transactions,
    });
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
});

// 3. User Control: Block / Unblock / Restrict AI
router.patch("/api/admin/users/:id/control", checkAdmin, async (req: Request, res: Response) => {
  try {
    const userId = String(req.params.id);
    const { isBlocked, isAIBlocked, reason } = z.object({
      isBlocked: z.boolean().optional(),
      isAIBlocked: z.boolean().optional(),
      reason: z.string().max(300).optional(),
    }).parse(req.body);
    const target = await storage.getUser(userId);
    if (!target) return res.status(404).json({ message: "User not found" });
    if (isAdminUser(target) && (isBlocked || isAIBlocked)) return res.status(400).json({ message: "Admin accounts cannot be blocked." });

    const updated = publicUser(await storage.updateUserAdminFlags(userId, { isBlocked, isAIBlocked }));

    const by = (req.user as any)?.email || "administrator";
    const why = reason ? ` · reason: ${reason}` : "";
    if (isBlocked !== undefined) {
      if (isBlocked) { endAiSession(userId); await destroyUserSessions(userId); }   // logged out everywhere right away
      await storage.logActivity(userId, isBlocked ? "BLOCKED" : "UNBLOCKED", `Account ${isBlocked ? "blocked" : "unblocked"} by ${by}${why}`);
    }
    if (isAIBlocked !== undefined) {
      if (isAIBlocked) endAiSession(userId);
      await storage.logActivity(userId, isAIBlocked ? "AI_RESTRICTED" : "AI_ENABLED", `AI access ${isAIBlocked ? "blocked" : "allowed"} by ${by}${why}`);
    }

    res.json(updated);
  } catch (err: any) {
    res.status(400).json({ message: err.message });
  }
});

// 4. Withdrawal Management
router.get("/api/admin/withdrawals", checkAdmin, async (_req: Request, res: Response) => {
  try {
    const list = await storage.getAllWithdrawalRequests();
    res.json(list);
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
});

router.post("/api/admin/withdrawals/:id/status", checkAdmin, async (req: Request, res: Response) => {
  try {
    const id = parseInt(String(req.params.id));
    const { status, adminNotes } = z.object({
      status: z.enum(["APPROVED", "REJECTED", "CANCELLED"]),
      adminNotes: z.string().optional()
    }).parse(req.body);

    const currentReq = (await storage.getAllWithdrawalRequests()).find(r => r.id === id);
    if (!currentReq) return res.status(404).json({ message: "Request not found" });

    if (status === "REJECTED" && currentReq.status === "PENDING") {
      // Refund the amount if rejected
      await storage.updateWalletBalance(currentReq.userId, parseFloat(currentReq.amount));
      await storage.logActivity(currentReq.userId, "WITHDRAWAL_REJECTED", `Refunded ₹${currentReq.amount} due to rejection`);
    }

    const updated = await storage.updateWithdrawalStatus(id, status, adminNotes);
    res.json(updated);
  } catch (err: any) {
    res.status(400).json({ message: err.message });
  }
});

// 5. AI usage monitor: openings, daily limit, credits and time spent in the AI section per user
router.get("/api/admin/ai-usage", checkAdmin, async (_req: Request, res: Response) => {
  try { res.json(await usageReport()); } catch (err: any) { res.status(500).json({ message: err.message }); }
});

// 6. Per-user AI limit and credits
router.patch("/api/admin/users/:id/ai", checkAdmin, async (req: Request, res: Response) => {
  try {
    const userId = String(req.params.id);
    const { dailyLimit, addCredits: add, dailySeconds } = z.object({
      dailyLimit: z.number().int().min(0).max(1000).nullable().optional(),
      addCredits: z.number().int().min(-10000).max(10000).optional(),
      dailySeconds: z.number().int().min(0).max(86400).nullable().optional(),   // 0 = no time limit, null = default
      passDays: z.number().int().min(1).max(3650).optional(),                   // give N days of AI access
      revokePass: z.boolean().optional(),
    }).parse(req.body);
    const extra = z.object({ passDays: z.number().int().min(1).max(3650).optional(), revokePass: z.boolean().optional() }).parse(req.body);
    if (extra.passDays) {
      const until = await grantPass(userId, extra.passDays);
      await storage.logActivity(userId, "AI_PASS_GRANTED", `${extra.passDays} days of AI access given by administrator (until ${until.slice(0, 10)})`);
    }
    if (extra.revokePass) {
      await revokePass(userId);
      await storage.logActivity(userId, "AI_PASS_REVOKED", "AI access pass removed by administrator");
    }
    if (dailySeconds !== undefined) {
      await setUserDailySeconds(userId, dailySeconds);
      await storage.logActivity(userId, "AI_TIME_LIMIT_CHANGED", dailySeconds == null ? "Daily AI time reset to default by administrator" : dailySeconds === 0 ? "Daily AI time set to unlimited by administrator" : `Daily AI time set to ${dailySeconds}s by administrator`);
    }
    if (dailyLimit !== undefined) {
      await setUserDailyLimit(userId, dailyLimit);
      await storage.logActivity(userId, "AI_LIMIT_CHANGED", dailyLimit == null ? "Daily AI limit reset to default by administrator" : `Daily AI limit set to ${dailyLimit} by administrator`);
    }
    let paidCredits: number | undefined;
    if (add) {
      paidCredits = await addCredits(userId, add);
      await storage.logActivity(userId, "AI_CREDITS_CHANGED", `${add > 0 ? "+" : ""}${add} AI credits by administrator (now ${paidCredits})`);
    }
    res.json({ ok: true, paidCredits });
  } catch (err: any) { res.status(400).json({ message: err.message }); }
});

// 7. Payment verification and approval (manual UPI)
router.get("/api/admin/payments", checkAdmin, async (req: Request, res: Response) => {
  try {
    const st = String(req.query.status || "").toUpperCase();
    res.json(await listPayments(["PENDING", "APPROVED", "REJECTED"].includes(st) ? st : undefined));
  } catch (err: any) { res.status(500).json({ message: err.message }); }
});
router.post("/api/admin/payments/:id/review", checkAdmin, async (req: any, res: Response) => {
  try {
    const { status, adminNote } = z.object({ status: z.enum(["APPROVED", "REJECTED"]), adminNote: z.string().max(300).optional() }).parse(req.body);
    res.json(await reviewPayment(parseInt(String(req.params.id)), status, req.user, adminNote));
  } catch (err: any) { res.status(400).json({ message: err.message }); }
});

// 14. Broker bot (Vantage MT5 demo) trades reported by the Expert Advisor
router.get("/api/admin/bot-trades", checkAdmin, async (_req: Request, res: Response) => {
  const { botTradesSummary } = await import("../bot-feed");
  try { res.json(await botTradesSummary()); } catch (err: any) { res.status(500).json({ message: err.message }); }
});

// 13. Payment screenshot (admin only)
router.get("/api/admin/payments/:id/screenshot", checkAdmin, async (req: Request, res: Response) => {
  try {
    const img = await paymentScreenshot(parseInt(String(req.params.id)));
    if (!img) return res.status(404).json({ message: "No screenshot" });
    res.setHeader("Content-Type", img.mime);
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Content-Security-Policy", "default-src 'none'");
    res.send(img.data);
  } catch (err: any) { res.status(500).json({ message: err.message }); }
});

// 12. Telegram alerts: status and a test message
router.get("/api/admin/telegram", checkAdmin, async (_req: Request, res: Response) => {
  const { telegramAdminStatus } = await import("../telegram");
  try { res.json(await telegramAdminStatus()); } catch (err: any) { res.status(500).json({ message: err.message }); }
});
router.post("/api/admin/telegram/test", checkAdmin, async (req: any, res: Response) => {
  const { telegramTest } = await import("../telegram");
  try { res.json(await telegramTest(String(req.user.id))); } catch (err: any) { res.status(400).json({ message: err.message }); }
});

// 11. Full live record of scored AI calls (for accuracy research), admin only
router.get("/api/admin/outcomes", checkAdmin, async (req: Request, res: Response) => {
  try {
    const market = String(req.query.market || "XAUUSD").toUpperCase();
    const limit = Math.min(50000, Math.max(1, Number(req.query.limit) || 20000));
    const { db } = await import("../db");
    const { sql } = await import("drizzle-orm");
    const r: any = await db.execute(sql`SELECT tf, candle_open, kind, at_sec, direction, strong, entry, close, win
      FROM ai_signal_outcomes WHERE market = ${market} ORDER BY candle_open DESC LIMIT ${limit}`);
    res.json(r?.rows ?? r ?? []);
  } catch (err: any) { res.status(500).json({ message: err.message }); }
});

// 10. Firebase connection status (Google sign-in + Firestore)
router.get("/api/admin/firebase-status", checkAdmin, async (_req: Request, res: Response) => {
  const { firebaseStatus } = await import("../firebase-admin");
  res.json(firebaseStatus());
});

// 9. Manage admin accounts (passwords are stored only as hashes in the database, never in the code)
const OWNER_EMAILS = ["saran123@gmail.com", "htctrade123@gmail.com"];
router.get("/api/admin/admins", checkAdmin, async (_req: Request, res: Response) => {
  try {
    const all: any[] = await storage.getAllUsers();
    res.json(all.filter(u => isAdminUser(u)).map(u => ({ id: u.id, email: u.email, firstName: u.firstName, role: u.role,
      owner: OWNER_EMAILS.includes(u.email), isBlocked: !!u.isBlocked, createdAt: u.createdAt })));
  } catch (err: any) { res.status(500).json({ message: err.message }); }
});
router.post("/api/admin/admins", checkAdmin, async (req: any, res: Response) => {
  try {
    const { email: rawEmail, password, firstName } = z.object({
      email: z.string().min(3).max(254),
      password: z.string().min(4, "Password must be at least 4 characters.").max(128),
      firstName: z.string().max(50).optional(),
    }).parse(req.body);
    const email = normalizeEmail(rawEmail);
    const gErr = gmailError(email);
    if (gErr) return res.status(400).json({ message: gErr });
    const { hashPassword } = await import("../auth");
    const hashed = await hashPassword(password);
    const existing: any = await storage.getUserByUsername(email);
    let id: string;
    if (existing) {
      await storage.updateUser(existing.id, { role: "ADMIN_2", password: hashed, isBlocked: false } as any);
      id = existing.id;
    } else {
      const u: any = await storage.createUser({ email, password: hashed, firstName: (firstName || "Admin").replace(/[<>]/g, "").slice(0, 50) } as any);
      await storage.updateUser(u.id, { role: "ADMIN_2" } as any);
      id = u.id;
    }
    await destroyUserSessions(id);   // any old session of that account must log in again
    await storage.logActivity(id, "ADMIN_GRANTED", `Admin access given by ${req.user?.email}`);
    res.json({ ok: true, id, email, created: !existing });
  } catch (err: any) { res.status(400).json({ message: err?.errors?.[0]?.message || err.message }); }
});
router.delete("/api/admin/admins/:id", checkAdmin, async (req: any, res: Response) => {
  try {
    const target: any = await storage.getUser(String(req.params.id));
    if (!target) return res.status(404).json({ message: "User not found" });
    if (OWNER_EMAILS.includes(target.email)) return res.status(400).json({ message: "The owner accounts cannot be removed." });
    if (String(target.id) === String(req.user?.id)) return res.status(400).json({ message: "You cannot remove your own admin access." });
    await storage.updateUser(target.id, { role: "USER" } as any);
    await destroyUserSessions(target.id);
    await storage.logActivity(target.id, "ADMIN_REVOKED", `Admin access removed by ${req.user?.email}`);
    res.json({ ok: true });
  } catch (err: any) { res.status(400).json({ message: err.message }); }
});

// 8. Settings: UPI details shown to users, default daily AI limit
router.get("/api/admin/settings", checkAdmin, async (_req: Request, res: Response) => {
  try { res.json(await getSettings()); } catch (err: any) { res.status(500).json({ message: err.message }); }
});
router.put("/api/admin/settings", checkAdmin, async (req: Request, res: Response) => {
  try {
    const input = z.object({ upi_id: z.string().max(100).optional(), upi_name: z.string().max(100).optional(), ai_daily_limit: z.number().int().min(0).max(1000).optional(),
      ai_daily_seconds: z.number().int().min(0).max(86400).optional(), telegram_detail: z.enum(["full", "teaser"]).optional(),
      ai_require_pass: z.boolean().optional(), ai_pass_usd: z.number().min(0.01).max(100000).optional(),
      ai_pass_price_inr: z.number().int().min(1).max(10000000).optional(), ai_pass_days: z.number().int().min(1).max(3650).optional() }).parse(req.body);
    res.json(await setSettings(input));
  } catch (err: any) { res.status(400).json({ message: err.message }); }
});

export default router;
