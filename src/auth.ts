import { createHash, pbkdf2Sync, randomBytes, timingSafeEqual } from "node:crypto";
import type { LedgerDb, Row } from "./db.ts";
import { Problem, clean } from "./ledger.ts";

export const SESSION_SECONDS = 12 * 60 * 60;
export const HASH_ROUNDS = 210_000;
export const MAX_LOGIN_ATTEMPTS = 12;
export const LOGIN_WINDOW_MS = 60_000;

export interface UserRow extends Row {
  id: number;
  username: string;
  salt: string;
  password_hash: string;
  house: string;
}

export interface SessionRow extends Row {
  token_hash: string;
  csrf: string;
  username: string;
  house: string;
}

export interface AuthConfig {
  adminPassword: string;
  previewAutoLogin: boolean;
}

export function getAuthConfig(env: NodeJS.ProcessEnv = process.env): AuthConfig {
  const adminPassword = (env.ADMIN_PASSWORD || "").trim();
  return {
    adminPassword,
    previewAutoLogin: adminPassword.length === 0,
  };
}

export function safeEqual(a: string, b: string): boolean {
  const hashA = createHash("sha256").update(a, "utf-8").digest();
  const hashB = createHash("sha256").update(b, "utf-8").digest();
  return timingSafeEqual(hashA, hashB) && a.length === b.length;
}

export function hashPassword(password: string, saltHex: string): string {
  return pbkdf2Sync(password, Buffer.from(saltHex, "hex"), HASH_ROUNDS, 32, "sha256").toString("hex");
}

export function sessionHash(token: string): string {
  return createHash("sha256").update(token, "ascii").digest("hex");
}

export function validUsername(username: unknown): string {
  const cleaned = clean({ username }, "username", "اسم المستخدم", 60).toLowerCase();
  if (!/^[\p{L}\p{N}_.-]{1,60}$/u.test(cleaned)) {
    throw new Problem("استخدم حروفًا أو أرقامًا أو نقطة أو شرطة لاسم المستخدم.");
  }
  return cleaned;
}

export function createPasswordCredentials(password: unknown, confirmation: unknown): [string, string] {
  if (
    typeof password !== "string" ||
    password.length < 10 ||
    password.length > 256 ||
    password !== confirmation
  ) {
    throw new Problem("تحقق من طول كلمة المرور وتطابقها. الحد الأدنى ١٠ محارف.");
  }
  const salt = randomBytes(16).toString("hex");
  return [salt, hashPassword(password, salt)];
}

export function hasUsers(db: LedgerDb): boolean {
  return Boolean(db.get("SELECT 1 AS ok FROM users LIMIT 1"));
}

export function getPrimaryAdmin(db: LedgerDb): { id: number; username: string; house: string } | undefined {
  return db.get<{ id: number; username: string; house: string }>(
    "SELECT id, username, house FROM users WHERE house = '' ORDER BY id LIMIT 1",
  );
}

export function ensureDefaultAdmin(db: LedgerDb, config: AuthConfig): void {
  db.transaction(() => {
    const existingAdmin = db.get<UserRow>(
      "SELECT * FROM users WHERE house = '' ORDER BY id LIMIT 1",
    );
    if (config.adminPassword.length > 0) {
      const salt = randomBytes(16).toString("hex");
      const digest = hashPassword(config.adminPassword, salt);
      if (existingAdmin) {
        const unchanged =
          /^[0-9a-f]{32}$/i.test(existingAdmin.salt) &&
          existingAdmin.password_hash !== "!" &&
          safeEqual(hashPassword(config.adminPassword, existingAdmin.salt), existingAdmin.password_hash);
        if (!unchanged) {
          db.run("UPDATE users SET salt = ?, password_hash = ? WHERE id = ?", [
            salt,
            digest,
            existingAdmin.id,
          ]);
          db.run("DELETE FROM sessions WHERE user_id = ?", [existingAdmin.id]);
        }
      } else {
        db.run("INSERT INTO users (username, salt, password_hash, house) VALUES (?, ?, ?, '')", [
          "admin",
          salt,
          digest,
        ]);
      }
      return;
    }
    if (!existingAdmin) {
      // In preview mode without ADMIN_PASSWORD, create the default primary admin
      // account for automatic preview sessions without storing a hardcoded password.
      db.run("INSERT INTO users (username, salt, password_hash, house) VALUES (?, ?, ?, '')", [
        "admin",
        "0".repeat(32),
        "!",
      ]);
    }
  });
}

export class LoginRateLimiter {
  private readonly attempts: number[] = [];
  private readonly maxAttempts: number;
  private readonly windowMs: number;

  constructor(maxAttempts = MAX_LOGIN_ATTEMPTS, windowMs = LOGIN_WINDOW_MS) {
    this.maxAttempts = maxAttempts;
    this.windowMs = windowMs;
  }

  private prune(nowMs: number): void {
    while (this.attempts.length > 0 && nowMs - this.attempts[0] > this.windowMs) {
      this.attempts.shift();
    }
  }

  check(nowMs = Date.now()): void {
    this.prune(nowMs);
    if (this.attempts.length >= this.maxAttempts) {
      throw new Problem("محاولات كثيرة. حاول مرة أخرى بعد دقيقة.", 429);
    }
  }

  recordFailure(nowMs = Date.now()): void {
    this.prune(nowMs);
    this.attempts.push(nowMs);
  }
}

export function authenticateUser(
  db: LedgerDb,
  data: Record<string, unknown>,
  rateLimiter: LoginRateLimiter,
  nowMs = Date.now(),
): { id: number; username: string; house: string } {
  const username = clean(data, "username", "اسم المستخدم", 60).toLowerCase();
  const password = data.password;
  if (typeof password !== "string" || password.length < 1 || password.length > 256) {
    throw new Problem("اسم المستخدم أو كلمة المرور غير صحيحة.", 401);
  }
  rateLimiter.check(nowMs);

  const user = db.get<UserRow>("SELECT * FROM users WHERE username = ?", [username]);
  const salt = user && /^[0-9a-f]{32}$/i.test(user.salt) ? user.salt : "0".repeat(32);
  const computed = hashPassword(password, salt);
  const expected = user ? user.password_hash : "0".repeat(64);
  if (!user || expected === "!" || !safeEqual(computed, expected)) {
    rateLimiter.recordFailure(nowMs);
    throw new Problem("اسم المستخدم أو كلمة المرور غير صحيحة.", 401);
  }

  // Re-verify the stored hash inside a transaction so concurrent password resets take effect immediately.
  return db.transaction(() => {
    const current = db.get<{ password_hash: string }>("SELECT password_hash FROM users WHERE id = ?", [user.id]);
    if (!current || !safeEqual(computed, current.password_hash)) {
      throw new Problem("اسم المستخدم أو كلمة المرور غير صحيحة.", 401);
    }
    return { id: user.id, username: user.username, house: user.house };
  });
}

export function createHouseholdUser(
  db: LedgerDb,
  data: Record<string, unknown>,
): { username: string; house: string } {
  const username = validUsername(data.username);
  const house = clean(data, "house", "البيت", 8);
  if (house !== "s" && house !== "h") {
    throw new Problem("اختر بيتًا صحيحًا.");
  }
  const [salt, digest] = createPasswordCredentials(data.password, data.confirmation);
  const inserted = db.transaction(() =>
    db.run(
      "INSERT OR IGNORE INTO users (username, salt, password_hash, house) VALUES (?, ?, ?, ?)",
      [username, salt, digest, house],
    ),
  );
  if (inserted.changes === 0) {
    throw new Problem("اسم المستخدم موجود بالفعل.", 409);
  }
  return { username, house };
}

export function resolveSessionByToken(
  db: LedgerDb,
  token: string,
  nowSec = Math.floor(Date.now() / 1000),
): SessionRow | undefined {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) {
    return undefined;
  }
  return db.get<SessionRow>(
    `SELECT sessions.token_hash, sessions.csrf, users.username, users.house
     FROM sessions JOIN users ON sessions.user_id = users.id
     WHERE token_hash = ? AND expires > ?`,
    [sessionHash(token), nowSec],
  );
}

export function createUserSession(
  db: LedgerDb,
  userId: number,
  previousTokenHash?: string,
  nowSec = Math.floor(Date.now() / 1000),
): { token: string; csrf: string } {
  const token = randomBytes(32).toString("base64url");
  const csrf = randomBytes(32).toString("base64url");
  db.transaction(() => {
    db.run("DELETE FROM sessions WHERE expires <= ?", [nowSec]);
    if (previousTokenHash) {
      db.run("DELETE FROM sessions WHERE token_hash = ?", [previousTokenHash]);
    }
    db.run("INSERT INTO sessions VALUES (?, ?, ?, ?)", [
      sessionHash(token),
      userId,
      csrf,
      nowSec + SESSION_SECONDS,
    ]);
  });
  return { token, csrf };
}

export function revokeSession(db: LedgerDb, tokenHash: string): void {
  db.transaction(() => {
    db.run("DELETE FROM sessions WHERE token_hash = ?", [tokenHash]);
  });
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!header) return cookies;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) cookies[key] = val;
  }
  return cookies;
}

export function makeCookie(name: string, value: string, maxAge: number, https: boolean): string {
  const attrs = [
    `${name}=${value}`,
    "Path=/",
    "HttpOnly",
    `Max-Age=${maxAge}`,
    https ? "SameSite=None; Secure; Partitioned" : "SameSite=Lax",
  ];
  return attrs.join("; ");
}
