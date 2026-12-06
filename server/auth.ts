import passport from "passport";
import { Strategy as LocalStrategy } from "passport-local";
import { Express, Request, Response, NextFunction } from "express";
import session from "express-session";
import { scrypt, randomBytes, timingSafeEqual } from "crypto";
import { promisify } from "util";
import { storage } from "./storage";
import { User as SelectUser } from "@shared/schema";
import { firebaseAdmin } from "./firebase-admin";
import { PgSessionStore, destroyUserSessions } from "./pg-session-store";
import { gmailError, passwordError, normalizeEmail, canonicalGmail, rateLimit, isAdminUser, isAdminEmailExact, clientIp } from "./security";
import { sql } from "drizzle-orm";
import { db } from "./db";

const scryptAsync = promisify(scrypt);

export async function hashPassword(password: string) {
  const salt = randomBytes(16).toString("hex");
  const buf = (await scryptAsync(password, salt, 64)) as Buffer;
  return `${buf.toString("hex")}.${salt}`;
}

export async function comparePasswords(supplied: string, stored: string) {
  const [hashed, salt] = String(stored || "").split(".");
  if (!hashed || !salt) return false;
  const hashedBuf = Buffer.from(hashed, "hex");
  const suppliedBuf = (await scryptAsync(supplied, salt, 64)) as Buffer;
  return hashedBuf.length === suppliedBuf.length && timingSafeEqual(hashedBuf, suppliedBuf);
}

/** Old admin passwords that were published in this public repository. They can never be used to log in. */
export const LEAKED_PASSWORDS = ["saran", "HTC123"];

const rowsOf = (r: any): any[] => (r?.rows ?? r ?? []);
/** Find an account by email ignoring letter case (prefers the exact spelling when several exist). */
async function findUserByEmailInsensitive(email: string) {
  const exact = await storage.getUserByUsername(email);
  if (exact) return exact;
  const r = rowsOf(await db.execute(sql`SELECT id FROM users WHERE lower(email) = ${normalizeEmail(email)} ORDER BY created_at ASC LIMIT 1`).catch(() => null));
  return r[0] ? storage.getUser(String(r[0].id)) : undefined;
}
async function findUserByCanonicalGmail(email: string) {
  const local = canonicalGmail(email).split("@")[0];
  if (!/@(gmail|googlemail)\.com$/.test(normalizeEmail(email))) return undefined;
  const r = rowsOf(await db.execute(sql`SELECT id FROM users WHERE split_part(lower(email), '@', 2) IN ('gmail.com', 'googlemail.com')
    AND replace(split_part(split_part(lower(email), '@', 1), '+', 1), '.', '') = ${local} ORDER BY created_at ASC LIMIT 1`).catch(() => null));
  return r[0] ? storage.getUser(String(r[0].id)) : undefined;
}
/** Another account already uses this Gmail (dots / letter case ignored, like Gmail does)? */
async function gmailTaken(email: string) {
  const canon = canonicalGmail(email);
  const local = canon.split("@")[0];
  const r = rowsOf(await db.execute(sql`SELECT id FROM users WHERE lower(email) = ${normalizeEmail(email)}
    OR (split_part(lower(email), '@', 2) IN ('gmail.com', 'googlemail.com')
        AND replace(split_part(split_part(lower(email), '@', 1), '+', 1), '.', '') = ${local}) LIMIT 1`).catch(() => null));
  return r.length > 0;
}

export async function setupAuth(app: Express) {
  const isProd = app.get("env") === "production";
  const sessionSettings: session.SessionOptions = {
    secret: process.env.SESSION_SECRET || (() => { throw new Error("SESSION_SECRET environment variable is required"); })(),
    name: "htc.sid",
    resave: false,
    saveUninitialized: false,
    rolling: true,
    store: new PgSessionStore(),   // sessions survive deploys and can be ended by an admin
    cookie: {
      maxAge: 7 * 24 * 60 * 60 * 1000,
      httpOnly: true,
      sameSite: "lax",
      secure: isProd ? "auto" : false,
    } as any,
  };

  if (app.get("env") === "production") {
    app.set("trust proxy", 1);
  }

  app.use(session(sessionSettings));
  app.use(passport.initialize());
  app.use(passport.session());

  passport.use(
    new LocalStrategy({ usernameField: "email" }, async (email, password, done) => {
      try {
        const user = await findUserByEmailInsensitive(String(email).trim());
        if (!user || !user.password || !(await comparePasswords(password, user.password))) {
          return done(null, false, { message: "Invalid email or password" });
        }
        if (isAdminUser(user) && LEAKED_PASSWORDS.includes(password)) {
          return done(null, false, { message: "Invalid email or password" });
        }
        if (user.isBlocked) {
          return done(null, false, { message: "This account has been blocked by an administrator" });
        }
        return done(null, user);
      } catch (err) {
        return done(err);
      }
    }),
  );

  passport.serializeUser((user, done) => {
    done(null, (user as SelectUser).id);
  });

  passport.deserializeUser(async (id: string, done) => {
    try {
      const user = await storage.getUser(id);
      if (!user || user.isBlocked) {
        return done(null, false);
      }
      done(null, user);
    } catch (err) {
      done(err);
    }
  });

  // Override type declarations for passport user
  app.post("/api/register", rateLimit("register", 5, 60 * 60_000, 30), async (req, res, next) => {
    try {
      const { password, firstName, lastName } = req.body || {};
      const email = normalizeEmail(req.body?.email);

      if (!email || !password) {
        return res.status(400).json({ message: "Email and password are required" });
      }
      const emailErr = gmailError(email);
      if (emailErr) return res.status(400).json({ message: emailErr });
      // On the live site new accounts must prove they own the Gmail (Google sign-in or the verification link)
      if (process.env.NODE_ENV === "production" && process.env.ALLOW_UNVERIFIED_SIGNUP !== "true") {
        return res.status(400).json({ code: "USE_VERIFIED_SIGNUP", message: "Please sign up with Google, or with your Gmail and the verification link we email you." });
      }
      if (isAdminEmailExact(email)) return res.status(400).json({ message: "Email already exists" });
      const pwErr = passwordError(password);
      if (pwErr) return res.status(400).json({ message: pwErr });
      if (await gmailTaken(email)) {
        return res.status(400).json({ message: "Email already exists" });
      }

      const clean = (v: unknown) => String(v ?? "").replace(/[<>]/g, "").trim().slice(0, 50);
      const hashedPassword = await hashPassword(String(password));
      const user = await storage.createUser({
        email,
        password: hashedPassword,
        firstName: clean(firstName) || null,
        lastName: clean(lastName) || null,
      } as any);

      req.login(user, (err) => {
        if (err) return next(err);
        res.status(201).json({
          id: user.id,
          email: user.email,
          firstName: user.firstName,
          profileImageUrl: user.profileImageUrl,
          walletBalance: user.walletBalance,
          demoBalance: user.demoBalance,
          tradeMode: user.tradeMode,
        });
      });
    } catch (err) {
      next(err);
    }
  });

  const validateLogin = (req: any, res: any, next: any) => {
    const { email, password } = req.body || {};
    if (!email || typeof email !== 'string' || !email.includes('@') || !password) {
      return res.status(400).json({ message: "Invalid email or password format" });
    }
    next();
  };

  const handleLoginSuccess = (req: any, res: any) => {
    const u: any = req.user;
    
    // Asynchronous Institutional Logging: Return response immediately, log in background
    const ua = req.headers["user-agent"];
    const browser = req.headers["sec-ch-ua"];
    storage.logLogin(u.id, {
      ip: clientIp(req),
      device: Array.isArray(ua) ? ua[0] : ua || "unknown",
      browser: Array.isArray(browser) ? browser[0] : browser || "standard browser"
    }).catch(e => console.error("[Background logLogin error]", e));
    
    storage.logActivity(u.id, "LOGIN", "Basic email/password login")
      .catch(e => console.error("[Background logActivity error]", e));

    res.status(200).json({
      id: u.id,
      email: u.email,
      firstName: u.firstName,
      profileImageUrl: u.profileImageUrl,
      walletBalance: u.walletBalance,
      demoBalance: u.demoBalance,
      tradeMode: u.tradeMode,
      role: u.role,
      autoTradeEnabled: u.autoTradeEnabled,
      autoTradeAmount: u.autoTradeAmount,
      autoInvestProfitLimit: u.autoInvestProfitLimit,
      autoInvestLossLimit: u.autoInvestLossLimit
    });
  };

  const authenticateLocal = (req: Request, res: Response, next: NextFunction) => {
    passport.authenticate("local", (err: any, user: SelectUser | false, info?: { message?: string }) => {
      if (err) return next(err);
      if (!user) {
        return res.status(401).json({ message: info?.message || "Invalid email or password" });
      }
      req.login(user, (loginErr) => {
        if (loginErr) return next(loginErr);
        return next();
      });
    })(req, res, next);
  };

  const loginLimit = rateLimit("login", 10, 15 * 60_000);
  app.post("/api/login", loginLimit, validateLogin, authenticateLocal, handleLoginSuccess);
  app.post("/api/auth/login", loginLimit, validateLogin, authenticateLocal, handleLoginSuccess);

  // Change your own password (all other sessions of this account are logged out)
  app.post("/api/account/password", rateLimit("pwchange", 10, 15 * 60_000), async (req: any, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ message: "Unauthorized" });
    try {
      const { currentPassword, newPassword } = req.body || {};
      const user = await storage.getUser(req.user.id);
      if (!user) return res.status(401).json({ message: "Unauthorized" });
      if (user.password && !(await comparePasswords(String(currentPassword || ""), user.password))) {
        return res.status(400).json({ message: "Current password is wrong." });
      }
      const err = passwordError(newPassword);
      if (err) return res.status(400).json({ message: err });
      if (String(newPassword).length < 12 && isAdminUser(user)) return res.status(400).json({ message: "Admin passwords must be at least 12 characters." });
      if (LEAKED_PASSWORDS.includes(String(newPassword))) return res.status(400).json({ message: "Choose a different password." });
      await storage.updateUser(user.id, { password: await hashPassword(String(newPassword)) } as any);
      await destroyUserSessions(user.id, req.sessionID);
      storage.logActivity(user.id, "PASSWORD_CHANGED", "Password changed; other sessions logged out").catch(() => {});
      res.json({ ok: true });
    } catch (e: any) { res.status(500).json({ message: e.message }); }
  });

  app.post("/api/logout", (req, res, next) => {
    req.logout((err) => {
      if (err) return next(err);
      res.sendStatus(200);
    });
  });

  // Firebase Authentication Bridge
  app.post("/api/auth/firebase", async (req, res, next) => {
    try {
      const { idToken, firstName, lastName } = req.body;
      if (!idToken) return res.status(400).json({ message: "ID Token is required" });

      // 1. Verify token with Firebase Admin
      let decodedToken: any;
      try { decodedToken = await firebaseAdmin.auth().verifyIdToken(idToken); }
      catch (e: any) { console.error("[Firebase Auth] Verification failed:", e?.message); return res.status(401).json({ message: "Invalid Firebase token" }); }
      const { uid, name, picture } = decodedToken;
      const email = decodedToken.email ? normalizeEmail(decodedToken.email) : undefined;
      // Only a Gmail address that Google has confirmed belongs to this person may sign in / link an account.
      // (Without this, anyone could create an unverified Firebase account with someone else's email.)
      if (!email) return res.status(400).json({ message: "Please sign in with a Gmail account." });
      if (!decodedToken.email_verified) {
        return res.status(403).json({ code: "EMAIL_NOT_VERIFIED", message: "Please confirm your Gmail first: open the verification email we sent and click the link, then sign in." });
      }

      // 2. Check if user exists in local DB by Firebase UID
      let user = await storage.getUserByFirebaseUid(uid);
      
      // 3. Auto-register if not exists
      if (!user) {
        // Link an existing account with the same (verified) Gmail; Gmail ignores dots and letter case
        const existingByEmail = await findUserByEmailInsensitive(email) || await findUserByCanonicalGmail(email);
        if (existingByEmail) {
           await storage.updateUser(existingByEmail.id, { 
             firebaseUid: uid,
             firstName: existingByEmail.firstName || firstName || name?.split(" ")[0],
             lastName: existingByEmail.lastName || lastName || name?.split(" ").slice(1).join(" "),
             profileImageUrl: existingByEmail.profileImageUrl || picture || ""
           });
           user = await storage.getUser(existingByEmail.id);
        } else {
           const gErr = email ? gmailError(email) : "Please sign in with a Gmail account.";
           if (gErr) return res.status(400).json({ message: gErr });
           user = await storage.createUser({
             email,
             firstName: firstName || name?.split(" ")[0] || "User",
             lastName: lastName || name?.split(" ").slice(1).join(" ") || "",
             profileImageUrl: picture || "",
             firebaseUid: uid,
           });
           console.log(`[Firebase Auth] New user registered: ${email}`);
        }
      }

      // 4. Log in into session
      if (!user) throw new Error("Could not create local user record");
      if (user.isBlocked) return res.status(403).json({ message: "This account has been blocked by an administrator" });

      req.login(user, async (err) => {
        if (err) return next(err);

        // Log Activity
        const ua = req.headers["user-agent"];
        const browser = req.headers["sec-ch-ua"];
        await storage.logLogin(user!.id, {
          ip: clientIp(req),
          device: Array.isArray(ua) ? ua[0] : ua || "unknown",
          browser: Array.isArray(browser) ? browser[0] : browser || "standard browser"
        });
        await storage.logActivity(user!.id, "LOGIN", "Cloud authentication (Firebase)");

        res.json({
          id: user!.id,
          email: user!.email,
          firstName: user!.firstName,
          profileImageUrl: user!.profileImageUrl,
          walletBalance: user!.walletBalance,
          demoBalance: user!.demoBalance,
          tradeMode: user!.tradeMode,
          role: user!.role,
          autoTradeEnabled: user!.autoTradeEnabled,
          autoTradeAmount: user!.autoTradeAmount,
          autoInvestProfitLimit: user!.autoInvestProfitLimit,
          autoInvestLossLimit: user!.autoInvestLossLimit
        });
      });
    } catch (error: any) {
      console.error("[Firebase Auth] Verification failed:", error.message);
      res.status(401).json({ message: "Invalid Firebase token" });
    }
  });

  app.get("/api/user", (req, res) => {
    if (!req.isAuthenticated()) return res.status(200).json(null);
    const u: any = req.user;
    res.json({
      id: u.id,
      email: u.email,
      firstName: u.firstName,
      profileImageUrl: u.profileImageUrl,
      walletBalance: u.walletBalance,
      demoBalance: u.demoBalance,
      tradeMode: u.tradeMode,
      role: u.role,
      autoTradeEnabled: u.autoTradeEnabled,
    });
  });
}

// Ensure the user is authenticated, else throw 401
export function isAuthenticated(req: Request, res: Response, next: NextFunction) {
  if (req.isAuthenticated()) {
    // Add claims for compatibility with previous Replit Auth assumption
    (req.user as any).claims = { sub: (req.user as any).id };
    return next();
  }
  res.status(401).json({ message: "Unauthorized" });
}

export function registerAuthRoutes(app: Express) {
  // handled in setupAuth
}
