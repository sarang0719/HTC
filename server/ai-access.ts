/**
 * AI ACCESS: daily limits, AI-box sessions, time-in-AI tracking, manual UPI payments, admin settings.
 *
 *  - Users get a daily number of AI-box openings (global default, per-user override by admin).
 *    When the daily openings are used up, purchased credits (users.paid_credits) pay for extra openings.
 *  - Opening the AI box starts a session; the browser sends a heartbeat every 30s while the box is
 *    open. AI signal endpoints only answer users with an active session (admins always).
 *  - Re-opening within 5 minutes does not use another opening.
 *  - Time with the AI box open is summed per user per day (ai_usage_daily.seconds).
 *  - Manual UPI payments: user submits UTR → PENDING → admin approves (credits added) or rejects.
 *  - Optional daily AI TIME allowance (hours/minutes/seconds; global default + per-user override).
 *    Time is measured by the server between heartbeats (the browser's own number is not trusted);
 *    when it runs out the AI box closes and signals are refused until the next day.
 *  - A "day" is the India calendar day (resets at midnight IST).
 */
import { sql } from "drizzle-orm";
import { db } from "./db";
import { storage } from "./storage";

import { isAdminUser } from "./security";
export { isAdminUser };

/** Express middleware: AI signals only for admins, or users while their AI box is open. */
export const requireAiAccess = (req: any, res: any, next: () => void) => {
  const authed = typeof req.isAuthenticated === "function" && req.isAuthenticated();
  if (!authed) return res.status(401).json({ locked: true, message: "Sign in to use AI signals." });
  if (hasAiAccess(req.user)) return next();
  return res.status(402).json({ locked: true, message: "Open the AI bot to view AI signals." });
};

export const PLANS: Record<string, { name: string; credits: number; amountInr: number }> = {
  starter: { name: "Starter", credits: 4, amountInr: 500 },
  pro: { name: "Pro", credits: 10, amountInr: 1000 },
};
const DEFAULT_DAILY_LIMIT = 6;
const REOPEN_FREE_MS = 5 * 60_000;
const SESSION_TTL_MS = 120_000;

let ready = false;
async function ensure() {
  if (ready) return;
  await db.execute(sql`CREATE TABLE IF NOT EXISTS ai_usage_daily (
    user_id text NOT NULL, day date NOT NULL, opens integer NOT NULL DEFAULT 0, paid_opens integer NOT NULL DEFAULT 0,
    seconds integer NOT NULL DEFAULT 0, last_open_at timestamptz, PRIMARY KEY (user_id, day))`);
  await db.execute(sql`CREATE TABLE IF NOT EXISTS ai_user_limits (user_id text PRIMARY KEY, daily_limit integer NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())`);
  await db.execute(sql`ALTER TABLE ai_user_limits ADD COLUMN IF NOT EXISTS daily_seconds integer`);
  await db.execute(sql`ALTER TABLE ai_user_limits ALTER COLUMN daily_limit DROP NOT NULL`);
  await db.execute(sql`CREATE TABLE IF NOT EXISTS app_settings (key text PRIMARY KEY, value text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())`);
  await db.execute(sql`CREATE TABLE IF NOT EXISTS manual_payments (
    id serial PRIMARY KEY, user_id text NOT NULL, plan_id text NOT NULL, amount integer NOT NULL, credits integer NOT NULL,
    utr text NOT NULL UNIQUE, note text, status text NOT NULL DEFAULT 'PENDING', admin_note text,
    created_at timestamptz NOT NULL DEFAULT now(), reviewed_at timestamptz, reviewed_by text)`);
  await db.execute(sql`CREATE TABLE IF NOT EXISTS ai_passes (user_id text PRIMARY KEY, paid_until timestamptz NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())`);
  await db.execute(sql`ALTER TABLE manual_payments ADD COLUMN IF NOT EXISTS screenshot text`);
  await db.execute(sql`ALTER TABLE manual_payments ALTER COLUMN utr DROP NOT NULL`);
  ready = true;
}
const rows = (r: any): any[] => r?.rows ?? r ?? [];
// India calendar day (UTC+5:30), so daily limits reset at midnight for Indian users
const today = () => new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
const daysAgo = (n: number) => new Date(Date.now() + 5.5 * 3600_000 - n * 86400_000).toISOString().slice(0, 10);

// ---------- settings ----------
export async function getSettings() {
  await ensure();
  const r = rows(await db.execute(sql`SELECT key, value FROM app_settings`));
  const m: Record<string, string> = {}; for (const x of r) m[x.key] = x.value;
  return {
    upi_id: m.upi_id || process.env.UPI_ID || "",
    upi_name: m.upi_name || process.env.UPI_NAME || "HTC",
    ai_daily_limit: Number(m.ai_daily_limit) > 0 ? Number(m.ai_daily_limit) : DEFAULT_DAILY_LIMIT,
    ai_daily_seconds: Number(m.ai_daily_seconds) > 0 ? Number(m.ai_daily_seconds) : 0,   // 0 = no time limit
    telegram_detail: m.telegram_detail === "teaser" ? "teaser" : "full",                  // what Telegram alerts show
    // AI access pass: users pay once (UPI + screenshot, admin approves) to unlock the AI bot for N days
    ai_require_pass: m.ai_require_pass !== "0",
    ai_pass_usd: Number(m.ai_pass_usd) > 0 ? Number(m.ai_pass_usd) : 10,
    ai_pass_price_inr: Number(m.ai_pass_price_inr) > 0 ? Number(m.ai_pass_price_inr) : 900,
    ai_pass_days: Number(m.ai_pass_days) > 0 ? Number(m.ai_pass_days) : 30,
  };
}
export async function setSettings(input: { upi_id?: string; upi_name?: string; ai_daily_limit?: number; ai_daily_seconds?: number; telegram_detail?: "full" | "teaser";
  ai_require_pass?: boolean; ai_pass_usd?: number; ai_pass_price_inr?: number; ai_pass_days?: number }) {
  await ensure();
  for (const [k, v0] of Object.entries(input)) {
    if (v0 === undefined || v0 === null) continue;
    const v = typeof v0 === "boolean" ? (v0 ? "1" : "0") : v0;
    await db.execute(sql`INSERT INTO app_settings (key, value, updated_at) VALUES (${k}, ${String(v)}, now())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`);
  }
  return getSettings();
}

// ---------- limits & usage ----------
async function limitsFor(userId: string) {
  const [r, st] = await Promise.all([
    db.execute(sql`SELECT daily_limit, daily_seconds FROM ai_user_limits WHERE user_id = ${userId}`).then((x: any) => rows(x)[0]),
    getSettings(),
  ]);
  return {
    opens: r?.daily_limit != null ? Number(r.daily_limit) : st.ai_daily_limit,
    seconds: r?.daily_seconds != null ? Number(r.daily_seconds) : st.ai_daily_seconds,   // 0 = unlimited
  };
}
async function dailyLimitFor(userId: string) { return (await limitsFor(userId)).opens; }
async function cleanupLimits(userId: string) {
  await db.execute(sql`DELETE FROM ai_user_limits WHERE user_id = ${userId} AND daily_limit IS NULL AND daily_seconds IS NULL`);
}
export async function setUserDailyLimit(userId: string, limit: number | null) {
  await ensure();
  await db.execute(sql`INSERT INTO ai_user_limits (user_id, daily_limit) VALUES (${userId}, ${limit})
    ON CONFLICT (user_id) DO UPDATE SET daily_limit = EXCLUDED.daily_limit, updated_at = now()`);
  await cleanupLimits(userId);
}
/** Per-user daily AI time in seconds (0 = unlimited for this user, null = use the default). */
export async function setUserDailySeconds(userId: string, seconds: number | null) {
  await ensure();
  await db.execute(sql`INSERT INTO ai_user_limits (user_id, daily_seconds) VALUES (${userId}, ${seconds})
    ON CONFLICT (user_id) DO UPDATE SET daily_seconds = EXCLUDED.daily_seconds, updated_at = now()`);
  await cleanupLimits(userId);
  const s = sessions.get(userId);
  if (s) s.limit = seconds != null ? seconds : (await getSettings()).ai_daily_seconds;
}
async function usageToday(userId: string) {
  const r = rows(await db.execute(sql`SELECT opens, paid_opens, seconds, last_open_at FROM ai_usage_daily WHERE user_id = ${userId} AND day = ${today()}`))[0];
  return { opens: Number(r?.opens ?? 0), paid_opens: Number(r?.paid_opens ?? 0), seconds: Number(r?.seconds ?? 0), last_open_at: r?.last_open_at ? new Date(r.last_open_at).getTime() : 0 };
}

// ---------- sessions ----------
// userId -> open AI box: expiry, last time we counted, seconds used today at that moment, time allowance (0 = none)
type Sess = { exp: number; lastBeat: number; used: number; limit: number };
const sessions = new Map<string, Sess>();
const liveUsed = (s: Sess) => s.used + Math.min(SESSION_TTL_MS, Math.max(0, Date.now() - s.lastBeat)) / 1000;
export function endAiSession(userId: string) { sessions.delete(String(userId)); }
export function hasAiAccess(user: any) {
  if (!user) return false;
  if (isAdminUser(user)) return true;
  const s = sessions.get(String(user.id));
  if (!s || s.exp <= Date.now()) return false;
  if (s.limit > 0 && liveUsed(s) >= s.limit) return false;   // daily AI time used up
  return true;
}
const fmtHms = (sec: number) => {
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}h ${m}m${s ? ` ${s}s` : ""}` : m ? `${m}m${s ? ` ${s}s` : ""}` : `${s}s`;
};

export async function accessStatus(user: any) {
  await ensure();
  const id = String(user.id);
  if (isAdminUser(user)) return { isAdmin: true, unlimited: true, dailyLimit: null, usedToday: 0, remainingToday: null, paidCredits: 0, sessionActive: true, secondsToday: (await usageToday(id)).seconds };
  const [lim, u, fresh] = await Promise.all([limitsFor(id), usageToday(id), storage.getUser(id)]);
  const limit = lim.opens;
  const freeUsed = Math.max(0, u.opens - u.paid_opens);
  const s = sessions.get(id);
  const used = s && s.exp > Date.now() ? liveUsed(s) : u.seconds;
  return {
    isAdmin: false, unlimited: false, dailyLimit: limit, usedToday: freeUsed, remainingToday: Math.max(0, limit - freeUsed),
    paidCredits: Number((fresh as any)?.paidCredits ?? 0), sessionActive: hasAiAccess(user), secondsToday: Math.round(used),
    timeLimitSeconds: lim.seconds, secondsLeft: lim.seconds > 0 ? Math.max(0, Math.floor(lim.seconds - used)) : null,
    ...(await (async () => { const st = await getSettings(); const ps = await passStatus(id);
      return { requirePass: st.ai_require_pass, passActive: ps.active, passUntil: ps.until }; })()),
    blocked: Boolean((fresh as any)?.isAIBlocked || (fresh as any)?.isBlocked),
  };
}

// ---------- AI access pass ----------
export async function passStatus(userId: string) {
  await ensure();
  const r = rows(await db.execute(sql`SELECT paid_until FROM ai_passes WHERE user_id = ${String(userId)}`))[0];
  const until = r?.paid_until ? new Date(r.paid_until).getTime() : 0;
  return { active: until > Date.now(), until: until || null };
}
/** Add N days of AI access (from now, or from the end of the current pass). */
export async function grantPass(userId: string, days: number) {
  await ensure();
  const cur = await passStatus(userId);
  const from = Math.max(Date.now(), cur.until || 0);
  const until = new Date(from + Math.round(days) * 86400_000).toISOString();
  await db.execute(sql`INSERT INTO ai_passes (user_id, paid_until) VALUES (${String(userId)}, ${until})
    ON CONFLICT (user_id) DO UPDATE SET paid_until = EXCLUDED.paid_until, updated_at = now()`);
  return until;
}
export async function revokePass(userId: string) {
  await ensure();
  await db.execute(sql`DELETE FROM ai_passes WHERE user_id = ${String(userId)}`);
  sessions.delete(String(userId));
}

export async function openSession(user: any) {
  await ensure();
  const id = String(user.id);
  if (isAdminUser(user)) { sessions.set(id, { exp: Date.now() + SESSION_TTL_MS, lastBeat: Date.now(), used: 0, limit: 0 }); return { granted: true, source: "admin" as const }; }
  const fresh: any = await storage.getUser(id);
  if (!fresh || fresh.isBlocked || fresh.isAIBlocked) return { granted: false, blocked: true, message: "AI access is restricted for your account. Contact support." };
  const st0 = await getSettings();
  if (st0.ai_require_pass && !(await passStatus(id)).active) {
    return { granted: false, needPass: true, needPayment: true, message: `The AI bot is locked. Pay $${st0.ai_pass_usd} (₹${st0.ai_pass_price_inr}) to unlock it for ${st0.ai_pass_days} days.` };
  }
  const [lim, u] = await Promise.all([limitsFor(id), usageToday(id)]);
  const limit = lim.opens;
  const now = Date.now();
  const prev = sessions.get(id);
  const usedNow = prev && prev.exp > now ? liveUsed(prev) : u.seconds;
  if (lim.seconds > 0 && usedNow >= lim.seconds) {
    return { granted: false, timeUp: true, message: `Your AI time for today (${fmtHms(lim.seconds)}) is used up. It resets at midnight (IST).` };
  }
  const start = (): Sess => prev && prev.exp > now ? { ...prev, exp: now + SESSION_TTL_MS, limit: lim.seconds } : { exp: now + SESSION_TTL_MS, lastBeat: now, used: u.seconds, limit: lim.seconds };
  const timeInfo = () => lim.seconds > 0 ? { timeLimitSeconds: lim.seconds, secondsLeft: Math.max(0, Math.floor(lim.seconds - usedNow)) } : { timeLimitSeconds: 0, secondsLeft: null };
  if (u.last_open_at && now - u.last_open_at < REOPEN_FREE_MS) {          // quick re-open: no extra charge
    sessions.set(id, start());
    return { granted: true, source: "reopen" as const, remainingToday: Math.max(0, limit - (u.opens - u.paid_opens)), ...timeInfo() };
  }
  const freeUsed = u.opens - u.paid_opens;
  let source: "daily" | "paid";
  if (freeUsed < limit) source = "daily";
  else if (Number(fresh.paidCredits ?? 0) > 0) { source = "paid"; await storage.updateAiCredits(id, { paidCredits: Number(fresh.paidCredits) - 1 }); }
  else return { granted: false, needPayment: true, message: `You've used today's ${limit} AI openings. Buy credits for more, or come back tomorrow.` };
  await db.execute(sql`INSERT INTO ai_usage_daily (user_id, day, opens, paid_opens, last_open_at) VALUES (${id}, ${today()}, 1, ${source === "paid" ? 1 : 0}, now())
    ON CONFLICT (user_id, day) DO UPDATE SET opens = ai_usage_daily.opens + 1, paid_opens = ai_usage_daily.paid_opens + ${source === "paid" ? 1 : 0}, last_open_at = now()`);
  sessions.set(id, start());
  return { granted: true, source, remainingToday: Math.max(0, limit - freeUsed - (source === "daily" ? 1 : 0)), ...timeInfo() };
}

/** Count the time since the last heartbeat (measured on the server; the browser's number is only a fallback cap). */
export async function heartbeat(user: any, _clientSeconds: number, closing = false) {
  await ensure();
  const id = String(user.id);
  const s = sessions.get(id);
  const now = Date.now();
  if (!s || s.exp <= now) { sessions.delete(id); return { active: false }; }
  let add = Math.min(SESSION_TTL_MS, Math.max(0, now - s.lastBeat)) / 1000;
  if (s.limit > 0) add = Math.min(add, Math.max(0, s.limit - s.used));      // never count past the allowance
  const whole = Math.round(add);
  if (whole > 0 && !isAdminUser(user)) await db.execute(sql`INSERT INTO ai_usage_daily (user_id, day, seconds) VALUES (${id}, ${today()}, ${whole})
    ON CONFLICT (user_id, day) DO UPDATE SET seconds = ai_usage_daily.seconds + ${whole}`);
  s.used += add; s.lastBeat = now;
  const timeUp = s.limit > 0 && s.used >= s.limit - 0.5;
  if (closing || timeUp) { sessions.delete(id); }
  else s.exp = now + SESSION_TTL_MS;
  return { active: !closing && !timeUp, timeUp, secondsLeft: s.limit > 0 ? Math.max(0, Math.floor(s.limit - s.used)) : null, secondsToday: Math.round(s.used) };
}

/** Admin: AI usage per user (today + last 7 / 30 days). */
export async function usageReport() {
  await ensure();
  const users: any[] = await storage.getAllUsers();
  const agg = rows(await db.execute(sql`SELECT user_id,
      sum(CASE WHEN day = ${today()}::date THEN opens ELSE 0 END)::int AS opens_today,
      sum(CASE WHEN day = ${today()}::date THEN seconds ELSE 0 END)::int AS seconds_today,
      sum(CASE WHEN day > ${daysAgo(7)}::date THEN seconds ELSE 0 END)::int AS seconds_7d,
      sum(CASE WHEN day > ${daysAgo(30)}::date THEN seconds ELSE 0 END)::int AS seconds_30d,
      sum(CASE WHEN day > ${daysAgo(30)}::date THEN opens ELSE 0 END)::int AS opens_30d,
      max(last_open_at) AS last_open_at
    FROM ai_usage_daily GROUP BY user_id`));
  const lim = rows(await db.execute(sql`SELECT user_id, daily_limit, daily_seconds FROM ai_user_limits`));
  const st = await getSettings();
  const def = st.ai_daily_limit;
  const by = new Map(agg.map((a: any) => [String(a.user_id), a]));
  const lm = new Map(lim.filter((l: any) => l.daily_limit != null).map((l: any) => [String(l.user_id), Number(l.daily_limit)]));
  const ls = new Map(lim.filter((l: any) => l.daily_seconds != null).map((l: any) => [String(l.user_id), Number(l.daily_seconds)]));
  const pm = new Map(rows(await db.execute(sql`SELECT user_id, paid_until FROM ai_passes`)).map((r: any) => [String(r.user_id), new Date(r.paid_until).getTime()]));
  return users.map(u => {
    const a: any = by.get(String(u.id)) || {};
    return { id: u.id, email: u.email, name: [u.firstName, u.lastName].filter(Boolean).join(" "), admin: isAdminUser(u),
      isBlocked: !!u.isBlocked, isAIBlocked: !!u.isAIBlocked, paidCredits: Number(u.paidCredits ?? 0),
      dailyLimit: lm.get(String(u.id)) ?? def, customLimit: lm.has(String(u.id)),
      opensToday: Number(a.opens_today ?? 0), secondsToday: Number(a.seconds_today ?? 0), seconds7d: Number(a.seconds_7d ?? 0),
      seconds30d: Number(a.seconds_30d ?? 0), opens30d: Number(a.opens_30d ?? 0), lastOpenAt: a.last_open_at ?? null,
      sessionActive: hasAiAccess(u) && !isAdminUser(u),
      dailySeconds: ls.get(String(u.id)) ?? st.ai_daily_seconds, customSeconds: ls.has(String(u.id)),
      passUntil: pm.get(String(u.id)) ?? null, passActive: (pm.get(String(u.id)) ?? 0) > Date.now(),
      ...(() => {
        const sx = sessions.get(String(u.id));
        const used = sx && sx.exp > Date.now() ? liveUsed(sx) : Number(a.seconds_today ?? 0);
        const lim2 = ls.get(String(u.id)) ?? st.ai_daily_seconds;
        return { secondsTodayLive: Math.round(used), secondsLeft: lim2 > 0 && !isAdminUser(u) ? Math.max(0, Math.floor(lim2 - used)) : null };
      })() };
  });
}

// ---------- manual UPI payments ----------
export async function submitManualPayment(user: any, planId: string, utr: string, note?: string, screenshot?: string) {
  await ensure();
  const st = await getSettings();
  const plan = planId === "ai_pass"
    ? { name: `AI access ${st.ai_pass_days} days`, credits: 0, amountInr: st.ai_pass_price_inr }
    : PLANS[planId];
  if (!plan) throw new Error("Unknown plan.");
  const clean = String(utr || "").replace(/\s+/g, "").toUpperCase();
  let shot: string | null = null;
  if (screenshot) {
    if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(screenshot)) throw new Error("The screenshot must be a JPG, PNG or WEBP image.");
    if (screenshot.length > 950_000) throw new Error("The screenshot is too large. Please upload a smaller image.");
    shot = screenshot;
  }
  if (planId === "ai_pass" && !shot) throw new Error("Please upload the payment screenshot.");
  if (clean) {
    if (!/^[A-Z0-9]{8,30}$/.test(clean)) throw new Error("The UTR / transaction number should be 8–30 letters or digits.");
    const dup = rows(await db.execute(sql`SELECT id FROM manual_payments WHERE utr = ${clean}`))[0];
    if (dup) throw new Error("This transaction number was already submitted.");
  } else if (!shot) {
    throw new Error("Enter the UTR / transaction number from your UPI app (8–30 letters or digits).");
  }
  const pend = rows(await db.execute(sql`SELECT count(*)::int AS n FROM manual_payments WHERE user_id = ${String(user.id)} AND status = 'PENDING'`))[0];
  if (Number(pend?.n ?? 0) >= 3) throw new Error("You already have payments waiting for approval. Please wait for the admin to review them.");
  const r = rows(await db.execute(sql`INSERT INTO manual_payments (user_id, plan_id, amount, credits, utr, note, screenshot)
    VALUES (${String(user.id)}, ${planId}, ${plan.amountInr}, ${plan.credits}, ${clean || null}, ${note ? String(note).slice(0, 300) : null}, ${shot})
    RETURNING id, plan_id, amount, credits, utr, status, created_at`))[0];
  try { await storage.logActivity(String(user.id), "PAYMENT_SUBMITTED", `UPI ₹${plan.amountInr} (${plan.name})${clean ? ` UTR ${clean}` : ""}${shot ? " with screenshot" : ""} — waiting for admin approval`); } catch { /* optional */ }
  return r;
}
export async function myPayments(user: any) {
  await ensure();
  return rows(await db.execute(sql`SELECT id, plan_id, amount, credits, utr, status, admin_note, created_at, reviewed_at, (screenshot IS NOT NULL) AS has_screenshot
    FROM manual_payments WHERE user_id = ${String(user.id)} ORDER BY id DESC LIMIT 20`));
}
export async function paymentScreenshot(id: number): Promise<{ mime: string; data: Buffer } | null> {
  await ensure();
  const r = rows(await db.execute(sql`SELECT screenshot FROM manual_payments WHERE id = ${id}`))[0];
  const m = r?.screenshot ? /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(String(r.screenshot)) : null;
  return m ? { mime: m[1], data: Buffer.from(m[2], "base64") } : null;
}
export async function listPayments(status?: string) {
  await ensure();
  const list = rows(status
    ? await db.execute(sql`SELECT id, user_id, plan_id, amount, credits, utr, note, status, admin_note, created_at, reviewed_at, reviewed_by, (screenshot IS NOT NULL) AS has_screenshot
        FROM manual_payments WHERE status = ${status} ORDER BY id DESC LIMIT 300`)
    : await db.execute(sql`SELECT id, user_id, plan_id, amount, credits, utr, note, status, admin_note, created_at, reviewed_at, reviewed_by, (screenshot IS NOT NULL) AS has_screenshot
        FROM manual_payments ORDER BY id DESC LIMIT 300`));
  const users: any[] = await storage.getAllUsers();
  const um = new Map(users.map(u => [String(u.id), u]));
  return list.map(p => ({ ...p, email: um.get(String(p.user_id))?.email ?? null, name: [um.get(String(p.user_id))?.firstName, um.get(String(p.user_id))?.lastName].filter(Boolean).join(" ") }));
}
export async function reviewPayment(id: number, status: "APPROVED" | "REJECTED", admin: any, adminNote?: string) {
  await ensure();
  const p = rows(await db.execute(sql`SELECT * FROM manual_payments WHERE id = ${id}`))[0];
  if (!p) throw new Error("Payment not found.");
  if (p.status !== "PENDING") throw new Error(`Already ${String(p.status).toLowerCase()}.`);
  const upd = rows(await db.execute(sql`UPDATE manual_payments SET status = ${status}, admin_note = ${adminNote ?? null}, reviewed_at = now(), reviewed_by = ${String(admin?.email || admin?.id || "admin")}
    WHERE id = ${id} AND status = 'PENDING' RETURNING *`))[0];
  if (!upd) throw new Error("Payment was reviewed by someone else.");
  let what = "";
  if (status === "APPROVED") {
    if (p.plan_id === "ai_pass") {
      const days = (await getSettings()).ai_pass_days;
      const until = await grantPass(String(p.user_id), days);
      what = ` — AI unlocked for ${days} days (until ${until.slice(0, 10)})`;
    } else {
      const u: any = await storage.getUser(String(p.user_id));
      await storage.updateAiCredits(String(p.user_id), { paidCredits: Number(u?.paidCredits ?? 0) + Number(p.credits) });
      what = ` — ${p.credits} AI credits added`;
    }
  }
  try { await storage.logActivity(String(p.user_id), status === "APPROVED" ? "PAYMENT_APPROVED" : "PAYMENT_REJECTED", `UPI ₹${p.amount}${p.utr ? ` UTR ${p.utr}` : ""}${what}${adminNote ? ` · ${adminNote}` : ""}`); } catch { /* optional */ }
  return upd;
}
export async function addCredits(userId: string, credits: number) {
  const u: any = await storage.getUser(userId);
  if (!u) throw new Error("User not found.");
  const next = Math.max(0, Number(u.paidCredits ?? 0) + Math.round(credits));
  await storage.updateAiCredits(userId, { paidCredits: next });
  return next;
}
