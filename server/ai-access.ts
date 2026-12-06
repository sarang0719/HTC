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
 */
import { sql } from "drizzle-orm";
import { db } from "./db";
import { storage } from "./storage";

const ADMIN_EMAILS = new Set(["saran123@gmail.com", "htctrade123@gmail.com"]);
export const isAdminUser = (u: any) => !!u && (ADMIN_EMAILS.has(String(u.email || "").toLowerCase()) || u.role === "ADMIN_1" || u.role === "ADMIN_2");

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
  await db.execute(sql`CREATE TABLE IF NOT EXISTS app_settings (key text PRIMARY KEY, value text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())`);
  await db.execute(sql`CREATE TABLE IF NOT EXISTS manual_payments (
    id serial PRIMARY KEY, user_id text NOT NULL, plan_id text NOT NULL, amount integer NOT NULL, credits integer NOT NULL,
    utr text NOT NULL UNIQUE, note text, status text NOT NULL DEFAULT 'PENDING', admin_note text,
    created_at timestamptz NOT NULL DEFAULT now(), reviewed_at timestamptz, reviewed_by text)`);
  ready = true;
}
const rows = (r: any): any[] => r?.rows ?? r ?? [];
const today = () => new Date().toISOString().slice(0, 10);

// ---------- settings ----------
export async function getSettings() {
  await ensure();
  const r = rows(await db.execute(sql`SELECT key, value FROM app_settings`));
  const m: Record<string, string> = {}; for (const x of r) m[x.key] = x.value;
  return {
    upi_id: m.upi_id || process.env.UPI_ID || "",
    upi_name: m.upi_name || process.env.UPI_NAME || "HTC",
    ai_daily_limit: Number(m.ai_daily_limit) > 0 ? Number(m.ai_daily_limit) : DEFAULT_DAILY_LIMIT,
  };
}
export async function setSettings(input: { upi_id?: string; upi_name?: string; ai_daily_limit?: number }) {
  await ensure();
  for (const [k, v] of Object.entries(input)) {
    if (v === undefined || v === null) continue;
    await db.execute(sql`INSERT INTO app_settings (key, value, updated_at) VALUES (${k}, ${String(v)}, now())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`);
  }
  return getSettings();
}

// ---------- limits & usage ----------
async function dailyLimitFor(userId: string) {
  const r = rows(await db.execute(sql`SELECT daily_limit FROM ai_user_limits WHERE user_id = ${userId}`))[0];
  return r ? Number(r.daily_limit) : (await getSettings()).ai_daily_limit;
}
export async function setUserDailyLimit(userId: string, limit: number | null) {
  await ensure();
  if (limit == null) await db.execute(sql`DELETE FROM ai_user_limits WHERE user_id = ${userId}`);
  else await db.execute(sql`INSERT INTO ai_user_limits (user_id, daily_limit) VALUES (${userId}, ${limit})
    ON CONFLICT (user_id) DO UPDATE SET daily_limit = EXCLUDED.daily_limit, updated_at = now()`);
}
async function usageToday(userId: string) {
  const r = rows(await db.execute(sql`SELECT opens, paid_opens, seconds, last_open_at FROM ai_usage_daily WHERE user_id = ${userId} AND day = ${today()}`))[0];
  return { opens: Number(r?.opens ?? 0), paid_opens: Number(r?.paid_opens ?? 0), seconds: Number(r?.seconds ?? 0), last_open_at: r?.last_open_at ? new Date(r.last_open_at).getTime() : 0 };
}

// ---------- sessions ----------
const sessions = new Map<string, number>();   // userId -> expires at (ms)
export function hasAiAccess(user: any) {
  if (!user) return false;
  if (isAdminUser(user)) return true;
  const exp = sessions.get(String(user.id));
  return !!exp && exp > Date.now();
}

export async function accessStatus(user: any) {
  await ensure();
  const id = String(user.id);
  if (isAdminUser(user)) return { isAdmin: true, unlimited: true, dailyLimit: null, usedToday: 0, remainingToday: null, paidCredits: 0, sessionActive: true, secondsToday: (await usageToday(id)).seconds };
  const [limit, u, fresh] = await Promise.all([dailyLimitFor(id), usageToday(id), storage.getUser(id)]);
  const freeUsed = Math.max(0, u.opens - u.paid_opens);
  return {
    isAdmin: false, unlimited: false, dailyLimit: limit, usedToday: freeUsed, remainingToday: Math.max(0, limit - freeUsed),
    paidCredits: Number((fresh as any)?.paidCredits ?? 0), sessionActive: hasAiAccess(user), secondsToday: u.seconds,
    blocked: Boolean((fresh as any)?.isAIBlocked || (fresh as any)?.isBlocked),
  };
}

export async function openSession(user: any) {
  await ensure();
  const id = String(user.id);
  if (isAdminUser(user)) { sessions.set(id, Date.now() + SESSION_TTL_MS); return { granted: true, source: "admin" as const }; }
  const fresh: any = await storage.getUser(id);
  if (!fresh || fresh.isBlocked || fresh.isAIBlocked) return { granted: false, blocked: true, message: "AI access is restricted for your account. Contact support." };
  const [limit, u] = await Promise.all([dailyLimitFor(id), usageToday(id)]);
  const now = Date.now();
  if (u.last_open_at && now - u.last_open_at < REOPEN_FREE_MS) {          // quick re-open: no extra charge
    sessions.set(id, now + SESSION_TTL_MS);
    return { granted: true, source: "reopen" as const, remainingToday: Math.max(0, limit - (u.opens - u.paid_opens)) };
  }
  const freeUsed = u.opens - u.paid_opens;
  let source: "daily" | "paid";
  if (freeUsed < limit) source = "daily";
  else if (Number(fresh.paidCredits ?? 0) > 0) { source = "paid"; await storage.updateAiCredits(id, { paidCredits: Number(fresh.paidCredits) - 1 }); }
  else return { granted: false, needPayment: true, message: `You've used today's ${limit} AI openings. Buy credits for more, or come back tomorrow.` };
  await db.execute(sql`INSERT INTO ai_usage_daily (user_id, day, opens, paid_opens, last_open_at) VALUES (${id}, ${today()}, 1, ${source === "paid" ? 1 : 0}, now())
    ON CONFLICT (user_id, day) DO UPDATE SET opens = ai_usage_daily.opens + 1, paid_opens = ai_usage_daily.paid_opens + ${source === "paid" ? 1 : 0}, last_open_at = now()`);
  sessions.set(id, now + SESSION_TTL_MS);
  return { granted: true, source, remainingToday: Math.max(0, limit - freeUsed - (source === "daily" ? 1 : 0)) };
}

export async function heartbeat(user: any, seconds: number, closing = false) {
  await ensure();
  const id = String(user.id);
  const add = Math.max(0, Math.min(60, Math.round(Number(seconds) || 0)));
  const active = hasAiAccess(user);
  if (active && add > 0) await db.execute(sql`INSERT INTO ai_usage_daily (user_id, day, seconds) VALUES (${id}, ${today()}, ${add})
    ON CONFLICT (user_id, day) DO UPDATE SET seconds = ai_usage_daily.seconds + ${add}`);
  if (closing) sessions.delete(id);
  else if (active) sessions.set(id, Date.now() + SESSION_TTL_MS);
  return { active: closing ? false : active };
}

/** Admin: AI usage per user (today + last 7 / 30 days). */
export async function usageReport() {
  await ensure();
  const users: any[] = await storage.getAllUsers();
  const agg = rows(await db.execute(sql`SELECT user_id,
      sum(CASE WHEN day = CURRENT_DATE THEN opens ELSE 0 END)::int AS opens_today,
      sum(CASE WHEN day = CURRENT_DATE THEN seconds ELSE 0 END)::int AS seconds_today,
      sum(CASE WHEN day > CURRENT_DATE - 7 THEN seconds ELSE 0 END)::int AS seconds_7d,
      sum(CASE WHEN day > CURRENT_DATE - 30 THEN seconds ELSE 0 END)::int AS seconds_30d,
      sum(CASE WHEN day > CURRENT_DATE - 30 THEN opens ELSE 0 END)::int AS opens_30d,
      max(last_open_at) AS last_open_at
    FROM ai_usage_daily GROUP BY user_id`));
  const lim = rows(await db.execute(sql`SELECT user_id, daily_limit FROM ai_user_limits`));
  const def = (await getSettings()).ai_daily_limit;
  const by = new Map(agg.map((a: any) => [String(a.user_id), a])), lm = new Map(lim.map((l: any) => [String(l.user_id), Number(l.daily_limit)]));
  return users.map(u => {
    const a: any = by.get(String(u.id)) || {};
    return { id: u.id, email: u.email, name: [u.firstName, u.lastName].filter(Boolean).join(" "), admin: isAdminUser(u),
      isBlocked: !!u.isBlocked, isAIBlocked: !!u.isAIBlocked, paidCredits: Number(u.paidCredits ?? 0),
      dailyLimit: lm.get(String(u.id)) ?? def, customLimit: lm.has(String(u.id)),
      opensToday: Number(a.opens_today ?? 0), secondsToday: Number(a.seconds_today ?? 0), seconds7d: Number(a.seconds_7d ?? 0),
      seconds30d: Number(a.seconds_30d ?? 0), opens30d: Number(a.opens_30d ?? 0), lastOpenAt: a.last_open_at ?? null,
      sessionActive: hasAiAccess(u) && !isAdminUser(u) };
  });
}

// ---------- manual UPI payments ----------
export async function submitManualPayment(user: any, planId: string, utr: string, note?: string) {
  await ensure();
  const plan = PLANS[planId];
  if (!plan) throw new Error("Unknown plan.");
  const clean = String(utr || "").replace(/\s+/g, "").toUpperCase();
  if (!/^[A-Z0-9]{8,30}$/.test(clean)) throw new Error("Enter the UTR / transaction number from your UPI app (8–30 letters or digits).");
  const dup = rows(await db.execute(sql`SELECT id FROM manual_payments WHERE utr = ${clean}`))[0];
  if (dup) throw new Error("This transaction number was already submitted.");
  const r = rows(await db.execute(sql`INSERT INTO manual_payments (user_id, plan_id, amount, credits, utr, note)
    VALUES (${String(user.id)}, ${planId}, ${plan.amountInr}, ${plan.credits}, ${clean}, ${note ? String(note).slice(0, 300) : null}) RETURNING *`))[0];
  try { await storage.logActivity(String(user.id), "PAYMENT_SUBMITTED", `UPI ₹${plan.amountInr} (${plan.name}) UTR ${clean} — waiting for admin approval`); } catch { /* optional */ }
  return r;
}
export async function myPayments(user: any) {
  await ensure();
  return rows(await db.execute(sql`SELECT id, plan_id, amount, credits, utr, status, admin_note, created_at, reviewed_at FROM manual_payments WHERE user_id = ${String(user.id)} ORDER BY id DESC LIMIT 20`));
}
export async function listPayments(status?: string) {
  await ensure();
  const list = rows(status
    ? await db.execute(sql`SELECT * FROM manual_payments WHERE status = ${status} ORDER BY id DESC LIMIT 300`)
    : await db.execute(sql`SELECT * FROM manual_payments ORDER BY id DESC LIMIT 300`));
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
  if (status === "APPROVED") {
    const u: any = await storage.getUser(String(p.user_id));
    await storage.updateAiCredits(String(p.user_id), { paidCredits: Number(u?.paidCredits ?? 0) + Number(p.credits) });
  }
  try { await storage.logActivity(String(p.user_id), status === "APPROVED" ? "PAYMENT_APPROVED" : "PAYMENT_REJECTED", `UPI ₹${p.amount} UTR ${p.utr}${status === "APPROVED" ? ` — ${p.credits} AI credits added` : ""}${adminNote ? ` · ${adminNote}` : ""}`); } catch { /* optional */ }
  return upd;
}
export async function addCredits(userId: string, credits: number) {
  const u: any = await storage.getUser(userId);
  if (!u) throw new Error("User not found.");
  const next = Math.max(0, Number(u.paidCredits ?? 0) + Math.round(credits));
  await storage.updateAiCredits(userId, { paidCredits: next });
  return next;
}
