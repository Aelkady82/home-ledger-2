import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openDatabase } from "./db.ts";
import { initializeSchema, Problem } from "./ledger.ts";
import {
  LoginRateLimiter,
  authenticateUser,
  createHouseholdUser,
  createUserSession,
  ensureDefaultAdmin,
  getPrimaryAdmin,
  resolveSessionByToken,
  revokeSession,
  sessionHash,
} from "./auth.ts";

const DATA_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "data");

async function createMemoryDb() {
  const db = await openDatabase("");
  initializeSchema(db, DATA_DIR);
  return db;
}

test("ensureDefaultAdmin creates preview admin with non-loginable sentinel hash when ADMIN_PASSWORD is unset", async () => {
  const db = await createMemoryDb();
  ensureDefaultAdmin(db, { adminPassword: "", previewAutoLogin: true });

  const admin = getPrimaryAdmin(db);
  assert.ok(admin);
  assert.equal(admin.username, "admin");
  assert.equal(admin.house, "");

  const limiter = new LoginRateLimiter();
  assert.throws(
    () => authenticateUser(db, { username: "admin", password: "any-password-123" }, limiter),
    (err: unknown) => err instanceof Problem && err.status === 401,
  );
});

test("ensureDefaultAdmin configures password-verified admin when ADMIN_PASSWORD is set", async () => {
  const db = await createMemoryDb();
  ensureDefaultAdmin(db, { adminPassword: "strong-admin-password", previewAutoLogin: false });

  const limiter = new LoginRateLimiter();
  const user = authenticateUser(db, { username: "ADMIN", password: "strong-admin-password" }, limiter);
  assert.equal(user.username, "admin");
  assert.equal(user.house, "");

  assert.throws(
    () => authenticateUser(db, { username: "admin", password: "wrong-password" }, limiter),
    (err: unknown) => err instanceof Problem && err.status === 401,
  );
});

test("household account creation, database credential login, session validation, and logout", async () => {
  const db = await createMemoryDb();
  ensureDefaultAdmin(db, { adminPassword: "", previewAutoLogin: true });

  const created = createHouseholdUser(db, {
    username: "Sitto_Home",
    house: "s",
    password: "sitto-secret-password",
    confirmation: "sitto-secret-password",
  });
  assert.deepEqual(created, { username: "sitto_home", house: "s" });

  // Duplicate username rejected with 409
  assert.throws(
    () =>
      createHouseholdUser(db, {
        username: "sitto_home",
        house: "h",
        password: "another-secret-password",
        confirmation: "another-secret-password",
      }),
    (err: unknown) => err instanceof Problem && err.status === 409,
  );

  // Valid credentials succeed
  const limiter = new LoginRateLimiter();
  const authed = authenticateUser(db, { username: "SITTO_HOME", password: "sitto-secret-password" }, limiter);
  assert.equal(authed.username, "sitto_home");
  assert.equal(authed.house, "s");

  // Session creation, lookup, expiry, and revocation
  const nowSec = 1_700_000_000;
  const { token, csrf } = createUserSession(db, authed.id, undefined, nowSec);
  const resolved = resolveSessionByToken(db, token, nowSec + 10);
  assert.ok(resolved);
  assert.equal(resolved.username, "sitto_home");
  assert.equal(resolved.house, "s");
  assert.equal(resolved.csrf, csrf);

  // Expired session rejected
  assert.equal(resolveSessionByToken(db, token, nowSec + 13 * 3600), undefined);

  // Revoking session removes it from DB
  revokeSession(db, sessionHash(token));
  assert.equal(resolveSessionByToken(db, token, nowSec + 10), undefined);
});

test("login rate limiter enforces 12-attempt sliding window", async () => {
  const db = await createMemoryDb();
  ensureDefaultAdmin(db, { adminPassword: "strong-admin-password", previewAutoLogin: false });
  const limiter = new LoginRateLimiter(3, 60_000);
  const t0 = 100_000;

  for (let i = 0; i < 3; i += 1) {
    assert.throws(
      () => authenticateUser(db, { username: "admin", password: "bad-password" }, limiter, t0 + i * 100),
      (err: unknown) => err instanceof Problem && err.status === 401,
    );
  }
  assert.throws(
    () => authenticateUser(db, { username: "admin", password: "strong-admin-password" }, limiter, t0 + 1000),
    (err: unknown) => err instanceof Problem && err.status === 429,
  );
  // Once window expires, valid login succeeds again
  const user = authenticateUser(db, { username: "admin", password: "strong-admin-password" }, limiter, t0 + 61_000);
  assert.equal(user.username, "admin");
});

test("HTTP auth routes handle preview auto-login, logout, DB login, and preview return", async () => {
  const { createApp } = await import("../server.ts");
  const db = await createMemoryDb();
  const config = { adminPassword: "", previewAutoLogin: true };
  ensureDefaultAdmin(db, config);
  const app = createApp(db, config);

  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}`;

  try {
    // 1. Auto-login issues an active admin session backed by DB
    const autoRes = await fetch(`${base}/api/session`);
    assert.equal(autoRes.status, 200);
    const adminSession = (await autoRes.json()) as {
      username: string;
      house: string;
      csrf: string;
      token: string;
      previewAutoLogin: boolean;
    };
    assert.equal(adminSession.username, "admin");
    assert.equal(adminSession.house, "");
    assert.equal(adminSession.previewAutoLogin, true);
    assert.ok(adminSession.token && adminSession.csrf);

    // 2. Admin creates a household user in DB
    const createRes = await fetch(`${base}/api/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminSession.token}`,
        "X-CSRF-Token": adminSession.csrf,
      },
      body: JSON.stringify({
        username: "house_s",
        house: "s",
        password: "secret-password-99",
        confirmation: "secret-password-99",
      }),
    });
    assert.equal(createRes.status, 201);

    // 3. Logout revokes session and sets logged-out cookie
    const logoutRes = await fetch(`${base}/api/logout`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${adminSession.token}`,
        "X-CSRF-Token": adminSession.csrf,
      },
    });
    assert.equal(logoutRes.status, 200);
    const setCookies = logoutRes.headers.getSetCookie();
    const cookieHeader = setCookies.map((c) => c.split(";")[0]).join("; ");

    // After explicit logout, auto-login does not silently re-authenticate
    const afterLogout = await fetch(`${base}/api/session`, { headers: { Cookie: cookieHeader } });
    assert.equal(afterLogout.status, 401);

    // 4. Invalid DB credentials fail with 401
    const badLogin = await fetch(`${base}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "house_s", password: "wrong-password" }),
    });
    assert.equal(badLogin.status, 401);

    // 5. Valid DB credentials authenticate the household user
    const goodLogin = await fetch(`${base}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "house_s", password: "secret-password-99" }),
    });
    assert.equal(goodLogin.status, 200);
    const memberSession = (await goodLogin.json()) as { username: string; house: string; token: string };
    assert.equal(memberSession.username, "house_s");
    assert.equal(memberSession.house, "s");

    // Member cannot access admin-only /api/users route
    const forbidden = await fetch(`${base}/api/users`, {
      headers: { Authorization: `Bearer ${memberSession.token}` },
    });
    assert.equal(forbidden.status, 403);

    // 6. Preview return route restores primary admin session
    const previewRes = await fetch(`${base}/api/preview-login`, { method: "POST" });
    assert.equal(previewRes.status, 200);
    const restored = (await previewRes.json()) as { username: string; house: string };
    assert.equal(restored.username, "admin");
    assert.equal(restored.house, "");
  } finally {
    server.close();
  }
});

test("HTTP auth routes enforce ADMIN_PASSWORD and disable auto-login when configured", async () => {
  const { createApp } = await import("../server.ts");
  const db = await createMemoryDb();
  const config = { adminPassword: "configured-admin-secret", previewAutoLogin: false };
  ensureDefaultAdmin(db, config);
  const app = createApp(db, config);

  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}`;

  try {
    // Auto-login is disabled
    const sessRes = await fetch(`${base}/api/session`);
    assert.equal(sessRes.status, 401);

    const previewRes = await fetch(`${base}/api/preview-login`, { method: "POST" });
    assert.equal(previewRes.status, 403);

    // Validating admin password against DB succeeds
    const loginRes = await fetch(`${base}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "configured-admin-secret" }),
    });
    assert.equal(loginRes.status, 200);
    const session = (await loginRes.json()) as { username: string; house: string; token: string };
    assert.equal(session.username, "admin");
    assert.equal(session.house, "");

    const verifyRes = await fetch(`${base}/api/session`, {
      headers: { Authorization: `Bearer ${session.token}` },
    });
    assert.equal(verifyRes.status, 200);
  } finally {
    server.close();
  }
});
