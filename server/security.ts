/**
 * Shared security helpers: who is an admin, which emails may register, login rate limits
 * and password rules.
 */
import type { Request, Response, NextFunction } from "express";

// The two owner accounts. Admin rights come from the ADMIN role set on these accounts at start-up,
// or from an EXACT (case-sensitive) email match. Never lowercase before comparing: "SARAN123@gmail.com"
// is a different account and must not get admin rights.
export const ADMIN_EMAILS = ["saran123@gmail.com", "htctrade123@gmail.com"] as const;
export const isAdminEmailExact = (email?: string | null) => !!email && (ADMIN_EMAILS as readonly string[]).includes(email);
export const isAdminUser = (u: any) => !!u && (u.role === "ADMIN_1" || u.role === "ADMIN_2" || isAdminEmailExact(u.email));

// ---------------------------------------------------------------- email rules
export const normalizeEmail = (e: unknown) => String(e ?? "").trim().toLowerCase();

/** Gmail treats dots as nothing ("a.b@gmail.com" = "ab@gmail.com"): used to stop duplicate accounts. */
export const canonicalGmail = (email: string) => {
  const [local, domain] = normalizeEmail(email).split("@");
  if (domain !== "gmail.com" && domain !== "googlemail.com") return normalizeEmail(email);
  return `${local.split("+")[0].replace(/\./g, "")}@gmail.com`;
};

/**
 * New user accounts must be a real-format Gmail address (Gmail's own rules: 6–30 letters, digits or dots,
 * starts and ends with a letter or digit, no double dots). Admin accounts are exempt.
 * Returns an error message, or null when the address is acceptable.
 */
export function gmailError(email: string): string | null {
  const e = normalizeEmail(email);
  if (isAdminEmailExact(e)) return null;
  const m = /^([^@]+)@(gmail\.com)$/.exec(e);
  if (!m) return "Please use a Gmail address (example@gmail.com). Other email providers are not accepted.";
  const local = m[1];
  const letters = local.replace(/\./g, "");
  if (!/^[a-z0-9.]+$/.test(local)) return "A Gmail address can only contain letters, numbers and dots.";
  if (letters.length < 6 || letters.length > 30) return "A Gmail username has 6 to 30 letters or numbers.";
  if (/^\./.test(local) || /\.$/.test(local) || /\.\./.test(local)) return "That is not a valid Gmail address.";
  if (!/[a-z]/.test(letters)) return "That is not a valid Gmail address.";
  return null;
}

export function passwordError(pw: unknown): string | null {
  const p = String(pw ?? "");
  if (p.length < 8) return "Password must be at least 8 characters.";
  if (p.length > 128) return "Password is too long.";
  if (!/[a-zA-Z]/.test(p) || !/[0-9]/.test(p)) return "Password must include letters and numbers.";
  return null;
}

// ---------------------------------------------------------------- rate limits (in memory)
const hits = new Map<string, number[]>();
setInterval(() => {
  const now = Date.now();
  for (const [k, ts] of Array.from(hits.entries())) if (!ts.length || now - ts[ts.length - 1] > 3600_000) hits.delete(k);
}, 600_000).unref?.();

/** true when the key has made more than `max` requests in the last `windowMs`. */
export function overLimit(key: string, max: number, windowMs: number) {
  const now = Date.now();
  const ts = (hits.get(key) || []).filter(t => now - t < windowMs);
  ts.push(now);
  hits.set(key, ts);
  return ts.length > max;
}
// Render sits behind Cloudflare, which overwrites these headers with the visitor's real IP;
// req.ip alone can be a shared edge address there.
export const clientIp = (req: Request) =>
  String(req.headers["cf-connecting-ip"] || req.headers["true-client-ip"] || req.ip || req.socket?.remoteAddress || "unknown").split(",")[0].trim();

/**
 * Express middleware: limit per email address (tight) and per IP (looser, because many mobile users in
 * India share one carrier IP address).
 */
export function rateLimit(name: string, emailMax: number, windowMs: number, ipMax = emailMax * 5) {
  return (req: Request, res: Response, next: NextFunction) => {
    const ip = clientIp(req);
    const email = normalizeEmail((req.body as any)?.email);
    if (overLimit(`${name}:ip:${ip}`, ipMax, windowMs) || (email && overLimit(`${name}:em:${email}`, emailMax, windowMs))) {
      res.setHeader("Retry-After", String(Math.ceil(windowMs / 1000)));
      return res.status(429).json({ message: "Too many attempts. Please wait a few minutes and try again." });
    }
    next();
  };
}

/** Remove secrets before sending a user record to the browser. */
export function publicUser<T extends Record<string, any> | null | undefined>(u: T): T {
  if (!u || typeof u !== "object") return u;
  const { password, ...rest } = u as any;
  return rest as T;
}
