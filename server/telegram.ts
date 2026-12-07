/**
 * TELEGRAM ALERTS for Top setups.
 *  - Needs TELEGRAM_BOT_TOKEN (from @BotFather) in the server environment. Never in the code.
 *  - Optional TELEGRAM_CHANNEL_ID (e.g. "@htc_signals" or "-100…"): every setup is also posted there
 *    (add the bot to the channel as an admin first).
 *  - Users link their own Telegram from the site: the site makes a one-time code, the user opens
 *    t.me/<bot>?start=<code>, and the bot (long polling, no webhook needed) links that chat to the account.
 *    /stop in the bot unsubscribes. Blocked or AI-blocked accounts get nothing.
 *  - After the candle closes, the result (WIN / LOSS) is sent too.
 */
import { randomBytes } from "crypto";
import { sql } from "drizzle-orm";
import { db } from "./db";
import { storage } from "./storage";
import { getSettings } from "./ai-access";

const TOKEN = () => process.env.TELEGRAM_BOT_TOKEN || "";
const CHANNEL = () => process.env.TELEGRAM_CHANNEL_ID || "";
const rows = (r: any): any[] => r?.rows ?? r ?? [];
let botUsername: string | null = null;
let pollingStarted = false;
let ready: Promise<void> | null = null;

function ensure() {
  if (!ready) ready = (async () => {
    await db.execute(sql`CREATE TABLE IF NOT EXISTS telegram_links (user_id text PRIMARY KEY, chat_id text NOT NULL,
      username text, active boolean NOT NULL DEFAULT true, linked_at timestamptz NOT NULL DEFAULT now())`);
    await db.execute(sql`CREATE TABLE IF NOT EXISTS telegram_sent (key text PRIMARY KEY, sent_at timestamptz NOT NULL DEFAULT now())`);
    await db.execute(sql`CREATE TABLE IF NOT EXISTS telegram_codes (code text PRIMARY KEY, user_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`);
  })().catch(e => { ready = null; throw e; });
  return ready;
}

export const telegramConfigured = () => Boolean(TOKEN());

async function tg(method: string, body: any, timeoutMs = 15000): Promise<any> {
  const base = process.env.TELEGRAM_API_BASE || "https://api.telegram.org";   // override only for local tests
  const r = await fetch(`${base}/bot${TOKEN()}/${method}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
  });
  const d: any = await r.json().catch(() => ({}));
  if (!d.ok) throw new Error(d.description || `Telegram ${method} failed (${r.status})`);
  return d.result;
}
export async function sendTelegram(chatId: string, text: string) {
  return tg("sendMessage", { chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true });
}
const esc = (s: string) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// ---------- linking ----------
export async function botName(): Promise<string | null> {
  if (botUsername || !telegramConfigured()) return botUsername;
  try { botUsername = (await tg("getMe", {})).username || null; } catch { /* token wrong or network */ }
  return botUsername;
}
export async function linkStatus(userId: string) {
  if (!telegramConfigured()) return { configured: false, linked: false, botUsername: null };
  await ensure();
  const r = rows(await db.execute(sql`SELECT chat_id, username, active FROM telegram_links WHERE user_id = ${userId}`))[0];
  return { configured: true, linked: Boolean(r?.active), username: r?.username ?? null, botUsername: await botName() };
}
export async function createLinkCode(userId: string) {
  if (!telegramConfigured()) throw new Error("Telegram alerts are not set up yet.");
  await ensure();
  const code = randomBytes(12).toString("hex");
  await db.execute(sql`DELETE FROM telegram_codes WHERE user_id = ${userId} OR created_at < now() - interval '1 hour'`);
  await db.execute(sql`INSERT INTO telegram_codes (code, user_id) VALUES (${code}, ${userId})`);
  const name = await botName();
  if (!name) throw new Error("Telegram bot is not reachable. Check TELEGRAM_BOT_TOKEN.");
  return { url: `https://t.me/${name}?start=${code}`, botUsername: name };
}
export async function unlink(userId: string) {
  await ensure();
  await db.execute(sql`UPDATE telegram_links SET active = false WHERE user_id = ${userId}`);
}

async function handleUpdate(u: any) {
  const msg = u?.message;
  const chatId = msg?.chat?.id != null ? String(msg.chat.id) : null;
  const text: string = String(msg?.text || "").trim();
  if (!chatId || msg?.chat?.type !== "private") return;
  if (text.startsWith("/start")) {
    const code = text.split(/\s+/)[1] || "";
    if (!/^[a-f0-9]{24}$/.test(code)) {
      await sendTelegram(chatId, "Hi! To get HTC setup alerts, open the HTC site, tap <b>Connect Telegram</b>, and press Start here.");
      return;
    }
    await ensure();
    const row = rows(await db.execute(sql`DELETE FROM telegram_codes WHERE code = ${code} AND created_at > now() - interval '1 hour' RETURNING user_id`))[0];
    if (!row) { await sendTelegram(chatId, "That link has expired. Tap <b>Connect Telegram</b> on the HTC site again."); return; }
    const uname = msg?.from?.username ? String(msg.from.username).slice(0, 64) : null;
    await db.execute(sql`INSERT INTO telegram_links (user_id, chat_id, username, active) VALUES (${row.user_id}, ${chatId}, ${uname}, true)
      ON CONFLICT (user_id) DO UPDATE SET chat_id = EXCLUDED.chat_id, username = EXCLUDED.username, active = true, linked_at = now()`);
    storage.logActivity(String(row.user_id), "TELEGRAM_LINKED", `Telegram alerts connected${uname ? ` (@${uname})` : ""}`).catch(() => {});
    await sendTelegram(chatId, "✅ Connected. You will get a message here when an HTC 🎯 Top setup fires, and its result when the candle closes.\n\nSend /stop to turn alerts off.");
    return;
  }
  if (text === "/stop") {
    await ensure();
    await db.execute(sql`UPDATE telegram_links SET active = false WHERE chat_id = ${chatId}`);
    await sendTelegram(chatId, "🔕 Alerts turned off. Tap Connect Telegram on the HTC site to turn them on again.");
    return;
  }
  await sendTelegram(chatId, "Commands: /stop to turn alerts off. Alerts arrive automatically when a 🎯 Top setup fires.");
}

/** Long polling for /start and /stop (one server instance). */
export function startTelegramBot() {
  if (pollingStarted || !telegramConfigured()) return;
  pollingStarted = true;
  let offset = 0;
  (async () => {
    try { await tg("deleteWebhook", { drop_pending_updates: false }); } catch { /* none set */ }
    console.log(`[Telegram] bot @${(await botName()) || "?"} polling for /start and /stop`);
    for (;;) {
      try {
        const ups: any[] = await tg("getUpdates", { offset, timeout: 25, allowed_updates: ["message"] }, 35000);
        for (const u of ups) { offset = Math.max(offset, Number(u.update_id) + 1); await handleUpdate(u).catch(e => console.warn("[Telegram] update:", e?.message)); }
      } catch (e: any) {
        console.warn("[Telegram] polling:", e?.message || e);
        await new Promise(r => setTimeout(r, 10000));
      }
    }
  })();
}

// ---------- broadcasting ----------
async function recipients(): Promise<string[]> {
  await ensure();
  const list = rows(await db.execute(sql`SELECT user_id, chat_id FROM telegram_links WHERE active = true`));
  const out: string[] = [];
  for (const r of list) {
    const u: any = await storage.getUser(String(r.user_id)).catch(() => null);
    if (u && !u.isBlocked && !u.isAIBlocked) out.push(String(r.chat_id));
  }
  return out;
}
async function broadcast(text: string) {
  if (!telegramConfigured()) return;
  const targets = [...(CHANNEL() ? [CHANNEL()] : []), ...(await recipients())];
  for (const chat of targets) {
    try { await sendTelegram(chat, text); }
    catch (e: any) {
      const m = String(e?.message || "");
      if (/blocked by the user|chat not found|user is deactivated/i.test(m)) {
        await db.execute(sql`UPDATE telegram_links SET active = false WHERE chat_id = ${chat}`).catch(() => {});
      } else console.warn("[Telegram] send:", m);
    }
    await new Promise(r => setTimeout(r, 60));   // stay far below Telegram's rate limits
  }
}

const marketName = (m: string) => (m === "XAUUSD" ? "GOLD" : m === "BTCUSD" ? "BTC" : m);
const ist = (sec: number) => new Date(sec * 1000).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: true });
const SITE = () => process.env.PUBLIC_SITE_URL || "https://htc-ai-trading.onrender.com";

export async function notifySetup(st: { market: string; tf: string; direction: string; candle_open: number; candle_close: number; name?: string; rule?: string; tested_hit_pct?: number }, entry?: number | null) {
  try {
    if (!telegramConfigured()) return;
    await ensure();
    const first = rows(await db.execute(sql`INSERT INTO telegram_sent (key) VALUES (${`setup|${st.market}|${st.tf}|${st.candle_open}`}) ON CONFLICT DO NOTHING RETURNING key`));
    if (!first.length) return;   // already sent (e.g. after a restart)
    const detail = (await getSettings().catch(() => ({} as any)))?.telegram_detail === "teaser" ? "teaser" : "full";
    const arrow = st.direction === "BUY" ? "🟢 ▲ BUY" : "🔴 ▼ SELL";
    const head = `🎯 <b>${marketName(st.market)} ${st.tf} Top setup</b>`;
    const text = detail === "teaser"
      ? `${head}\nA setup just fired for the candle closing at ${ist(st.candle_close)} IST.\nOpen HTC to see the direction: ${SITE()}`
      : `${head}\n${arrow} this ${st.tf} candle\nEntry: candle open${entry ? ` ${entry.toFixed(2)}` : ""} · closes ${ist(st.candle_close)} IST\n` +
        `${st.name ? `${esc(st.name)}: ` : ""}${esc(st.rule || "")}\n` +
        `${st.tested_hit_pct ? `Tested ${st.tested_hit_pct}% · ` : ""}live record: ${SITE()}/track-record\n<i>Not financial advice. Risk only what you can afford to lose.</i>`;
    await broadcast(text);
  } catch (e: any) { console.warn("[Telegram] notifySetup:", e?.message || e); }
}

export async function notifyResult(r: { market: string; tf: string; direction: string; entry: number; close: number; win: boolean }) {
  try {
    if (!telegramConfigured()) return;
    const detail = (await getSettings().catch(() => ({} as any)))?.telegram_detail === "teaser" ? "teaser" : "full";
    const text = detail === "teaser"
      ? `${r.win ? "✅ WIN" : "❌ LOSS"} · ${marketName(r.market)} ${r.tf} setup closed. Full record: ${SITE()}/track-record`
      : `${r.win ? "✅ <b>WIN</b>" : "❌ <b>LOSS</b>"} · ${marketName(r.market)} ${r.tf} ${r.direction} · ${r.entry.toFixed(2)} → ${r.close.toFixed(2)}\nFull record: ${SITE()}/track-record`;
    await broadcast(text);
  } catch (e: any) { console.warn("[Telegram] notifyResult:", e?.message || e); }
}

export async function telegramAdminStatus() {
  const configured = telegramConfigured();
  if (!configured) return { configured, botUsername: null, channel: null, subscribers: 0 };
  await ensure();
  const n = Number(rows(await db.execute(sql`SELECT count(*)::int AS n FROM telegram_links WHERE active = true`))[0]?.n ?? 0);
  return { configured, botUsername: await botName(), channel: CHANNEL() || null, subscribers: n };
}
export async function telegramTest(adminUserId: string) {
  if (!telegramConfigured()) throw new Error("TELEGRAM_BOT_TOKEN is not set on the server.");
  await ensure();
  const sent: string[] = [];
  if (CHANNEL()) { await sendTelegram(CHANNEL(), "🔔 HTC test message: channel alerts are working."); sent.push("channel"); }
  const me = rows(await db.execute(sql`SELECT chat_id FROM telegram_links WHERE user_id = ${adminUserId} AND active = true`))[0];
  if (me) { await sendTelegram(String(me.chat_id), "🔔 HTC test message: your alerts are working."); sent.push("you"); }
  if (!sent.length) throw new Error("Nothing to send to: connect your own Telegram first, or set TELEGRAM_CHANNEL_ID.");
  return { sent };
}
