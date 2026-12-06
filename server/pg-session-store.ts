/**
 * Login sessions kept in the database instead of server memory:
 *  - users stay logged in across deploys / restarts
 *  - an admin can end every session of a blocked user at once
 * Works with Postgres and the local PGlite database (no extra packages).
 */
import session from "express-session";
import { sql } from "drizzle-orm";
import { db } from "./db";

const rows = (r: any): any[] => (r?.rows ?? r ?? []);
let ready: Promise<void> | null = null;
function ensure() {
  if (!ready) ready = (async () => {
    await db.execute(sql`CREATE TABLE IF NOT EXISTS user_sessions (
      sid text PRIMARY KEY, sess text NOT NULL, user_id text, expire timestamptz NOT NULL)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS user_sessions_expire_idx ON user_sessions (expire)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS user_sessions_user_idx ON user_sessions (user_id)`);
  })().catch(e => { ready = null; throw e; });
  return ready;
}

const expiryOf = (s: any) => {
  const ms = s?.cookie?.expires ? new Date(s.cookie.expires).getTime() : Date.now() + 7 * 86400_000;
  return new Date(isFinite(ms) ? ms : Date.now() + 7 * 86400_000).toISOString();
};
const userOf = (s: any) => (s?.passport?.user != null ? String(s.passport.user) : null);

export class PgSessionStore extends session.Store {
  constructor() {
    super();
    setInterval(() => { this.prune().catch(() => {}); }, 3600_000).unref?.();
  }
  async prune() {
    await ensure();
    await db.execute(sql`DELETE FROM user_sessions WHERE expire < now()`);
  }
  get(sid: string, cb: (err: any, s?: session.SessionData | null) => void) {
    ensure()
      .then(() => db.execute(sql`SELECT sess FROM user_sessions WHERE sid = ${sid} AND expire > now()`))
      .then((r: any) => { const row = rows(r)[0]; cb(null, row ? JSON.parse(row.sess) : null); })
      .catch(e => cb(e));
  }
  set(sid: string, s: session.SessionData, cb?: (err?: any) => void) {
    const body = JSON.stringify(s), exp = expiryOf(s), uid = userOf(s);
    ensure()
      .then(() => db.execute(sql`INSERT INTO user_sessions (sid, sess, user_id, expire) VALUES (${sid}, ${body}, ${uid}, ${exp})
        ON CONFLICT (sid) DO UPDATE SET sess = ${body}, user_id = ${uid}, expire = ${exp}`))
      .then(() => cb?.())
      .catch(e => cb?.(e));
  }
  touch(sid: string, s: session.SessionData, cb?: (err?: any) => void) {
    const exp = expiryOf(s);
    ensure()
      .then(() => db.execute(sql`UPDATE user_sessions SET expire = ${exp} WHERE sid = ${sid}`))
      .then(() => cb?.())
      .catch(e => cb?.(e));
  }
  destroy(sid: string, cb?: (err?: any) => void) {
    ensure()
      .then(() => db.execute(sql`DELETE FROM user_sessions WHERE sid = ${sid}`))
      .then(() => cb?.())
      .catch(e => cb?.(e));
  }
}

/** Log a user out everywhere (used when an admin blocks the account or a password changes). */
export async function destroyUserSessions(userId: string, exceptSid?: string) {
  await ensure();
  if (exceptSid) await db.execute(sql`DELETE FROM user_sessions WHERE user_id = ${String(userId)} AND sid <> ${exceptSid}`);
  else await db.execute(sql`DELETE FROM user_sessions WHERE user_id = ${String(userId)}`);
}
