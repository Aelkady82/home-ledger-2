import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import type { NextFunction, Request, Response } from "express";
import {
  LoginRateLimiter,
  SESSION_SECONDS,
  authenticateUser,
  createHouseholdUser,
  createPasswordCredentials,
  createUserSession,
  ensureDefaultAdmin,
  getAuthConfig,
  getPrimaryAdmin,
  hasUsers,
  makeCookie,
  parseCookies,
  resolveSessionByToken,
  revokeSession,
  safeEqual,
  validUsername,
} from "./src/auth.ts";
import type { AuthConfig, SessionRow } from "./src/auth.ts";
import { openDatabase } from "./src/db.ts";
import type { LedgerDb } from "./src/db.ts";
import { changeInvoice, invoiceDetails } from "./src/invoices.ts";
import {
  INCOME_FIELDS,
  OPENING_FIELDS,
  PURCHASE_FIELDS,
  SHARED_SPLITS,
  TRANSFER_FIELDS,
  Problem,
  changeRecord,
  createCatalogItem,
  createPurchaseCategory,
  financialReport,
  incomeReport,
  incomeValues,
  initializeSchema,
  openingValues,
  purchaseCategories,
  purchaseReport,
  purchaseValues,
  recordId,
  transferValues,
} from "./src/ledger.ts";
import type { FieldValidator, RecordTable } from "./src/ledger.ts";
import { overviewReport } from "./src/overview.ts";
import { priceReport } from "./src/prices.ts";
import { listPurchases } from "./src/purchases.ts";
import {
  CHARGE_FIELDS,
  PAYMENT_FIELDS,
  PROVIDER_FIELDS,
  chargeValues,
  createServiceType,
  paymentValues,
  providerValues,
  serviceReport,
} from "./src/services.ts";
import {
  buildWorkbook,
  csvBytes,
  incomeSheets,
  reportSheets,
  serviceSheets,
  settlementSheets,
  utilitySheets,
} from "./src/workbook.ts";
import type { SheetTuple } from "./src/workbook.ts";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, "public");
const DATA_DIR = path.join(ROOT, "src", "data");
function resolvePort(env: NodeJS.ProcessEnv = process.env): number {
  const defaultPort = Number(env.DEFAULT_APP_PORT) || 3000;
  const nginxPort = Number(env.NGINX_PORT) || 0;
  const requested = Number(env.PORT) || 0;
  if (requested > 0 && requested !== nginxPort) {
    return requested;
  }
  return defaultPort;
}

const PORT = resolvePort();
const AUTH_CONFIG = getAuthConfig();

function resolveDbPath(rawPath: string | undefined): string {
  const fallback = path.resolve(ROOT, "data", "ledger.sqlite3");
  const trimmed = (rawPath || "").trim();
  if (!trimmed || !/\.(?:sqlite3?|db)$/i.test(trimmed)) {
    return fallback;
  }
  const resolved = path.resolve(ROOT, trimmed);
  if (resolved !== ROOT && resolved.startsWith(ROOT + path.sep)) {
    return resolved;
  }
  return fallback;
}

const DB_PATH = resolveDbPath(process.env.DB_PATH);

const RECORDS: Record<string, readonly [readonly string[], FieldValidator]> = {
  purchases: [PURCHASE_FIELDS, purchaseValues],
  transfers: [TRANSFER_FIELDS, transferValues],
  incomes: [INCOME_FIELDS, incomeValues],
  providers: [PROVIDER_FIELDS, providerValues],
  service_charges: [CHARGE_FIELDS, chargeValues],
  service_payments: [PAYMENT_FIELDS, paymentValues],
};

function cairoToday(): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "Africa/Cairo",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

function isHttpsRequest(req: Request): boolean {
  const forwarded = req.headers["x-forwarded-proto"];
  if (typeof forwarded === "string") {
    return forwarded.split(",")[0].trim().toLowerCase() === "https";
  }
  return req.secure;
}

function getQueryObject(req: Request): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const entries = Object.entries(req.query);
  if (entries.length > 20) {
    throw new Problem("عنوان الطلب غير صالح.");
  }
  for (const [k, v] of entries) {
    if (typeof v === "string") out[k] = v;
    else if (Array.isArray(v) && typeof v[0] === "string") out[k] = v[0];
  }
  return out;
}

function verifyOrigin(req: Request): void {
  const origin = req.headers.origin;
  if (!origin) return;
  const forwardedHost = req.headers["x-forwarded-host"];
  const rawHost =
    typeof forwardedHost === "string"
      ? forwardedHost.split(",")[0].trim()
      : (req.headers.host || "").trim();
  if (!rawHost) return;
  try {
    const parsed = new URL(origin);
    if (parsed.host.toLowerCase() !== rawHost.toLowerCase()) {
      throw new Problem("الطلب جاء من موقع آخر.", 403);
    }
  } catch (error) {
    if (error instanceof Problem) throw error;
    throw new Problem("الطلب جاء من موقع آخر.", 403);
  }
}

function requireJsonBody(req: Request, maxBytes = 16_384): Record<string, unknown> {
  if (!req.is("application/json")) {
    throw new Problem("صيغة الطلب غير صالحة.", 415);
  }
  const len = Number(req.headers["content-length"] ?? 0);
  if (Number.isFinite(len) && len > maxBytes) {
    throw new Problem("تعذر قراءة البيانات المرسلة.", 413);
  }
  if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
    throw new Problem("تعذر قراءة البيانات المرسلة.");
  }
  return req.body as Record<string, unknown>;
}

function lookupSession(db: LedgerDb, req: Request): SessionRow | undefined {
  let token = "";
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
    token = authHeader.slice(7).trim();
  } else {
    token = parseCookies(req.headers.cookie).ledger_session ?? "";
  }
  return resolveSessionByToken(db, token);
}

function startSession(
  db: LedgerDb,
  req: Request,
  res: Response,
  userId: number,
  username: string,
  house: string,
  authConfig: AuthConfig,
) {
  const previous = lookupSession(db, req);
  const { token, csrf } = createUserSession(db, userId, previous?.token_hash);

  const https = isHttpsRequest(req);
  res.setHeader("Set-Cookie", [
    makeCookie("ledger_session", token, SESSION_SECONDS, https),
    makeCookie("ledger_logged_out", "", 0, https),
  ]);
  return {
    username,
    house,
    csrf,
    today: cairoToday(),
    token,
    previewAutoLogin: authConfig.previewAutoLogin,
  };
}

export function createApp(db: LedgerDb, authConfig: AuthConfig = AUTH_CONFIG) {
  const app = express();
  app.set("trust proxy", 1);
  app.disable("x-powered-by");

  const loginRateLimiter = new LoginRateLimiter();

  // Security headers compatible with AI Studio preview iframe embedding.
  app.use((_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self' https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; connect-src 'self'; img-src 'self' data: blob: https://fonts.gstatic.com; font-src 'self' data: https://fonts.gstatic.com; base-uri 'none'; form-action 'self'",
    );
    next();
  });

  app.use(express.json({ limit: "131kb" }));

  app.get("/favicon.ico", (_req, res) => {
    res.status(204).end();
  });

  // Static UI routes preserving the exact original frontend paths.
  const staticFiles: Record<string, [string, string]> = {
    "/": ["index.html", "text/html; charset=utf-8"],
    "/app.css": ["app.css", "text/css; charset=utf-8"],
    "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  };
  for (const [route, [fileName, contentType]] of Object.entries(staticFiles)) {
    app.get(route, (_req, res) => {
      const filePath = path.join(PUBLIC_DIR, fileName);
      res.setHeader("Content-Type", contentType);
      res.send(fs.readFileSync(filePath));
    });
  }

  // Same-origin enforcement on all mutating API requests.
  app.use("/api", (req, _res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      verifyOrigin(req);
    }
    next();
  });

  // Public authentication endpoints
  app.get("/api/setup", (_req, res) => {
    res.json({ required: !hasUsers(db), previewAutoLogin: authConfig.previewAutoLogin });
  });

  app.post("/api/setup", (req, res) => {
    const data = requireJsonBody(req);
    if (hasUsers(db)) {
      throw new Problem("تم إعداد التطبيق بالفعل. سجّل الدخول بحسابك.", 409);
    }
    const username = validUsername(data.username);
    const [salt, digest] = createPasswordCredentials(data.password, data.confirmation);
    const inserted = db.transaction(() => {
      if (hasUsers(db)) {
        throw new Problem("تم إعداد التطبيق بالفعل. سجّل الدخول بحسابك.", 409);
      }
      return db.run(
        "INSERT INTO users (username, salt, password_hash, house) VALUES (?, ?, ?, '')",
        [username, salt, digest],
      );
    });
    const session = startSession(db, req, res, inserted.lastInsertRowid, username, "", authConfig);
    res.status(201).json(session);
  });

  app.post("/api/preview-login", (req, res) => {
    if (!authConfig.previewAutoLogin) {
      throw new Problem("الدخول التلقائي غير مفعّل.", 403);
    }
    const admin = getPrimaryAdmin(db);
    if (!admin) {
      throw new Problem("الحساب الرئيسي غير موجود.", 404);
    }
    res.json(startSession(db, req, res, admin.id, admin.username, admin.house, authConfig));
  });

  app.post("/api/login", (req, res) => {
    const data = requireJsonBody(req);
    const user = authenticateUser(db, data, loginRateLimiter);
    const session = startSession(db, req, res, user.id, user.username, user.house, authConfig);
    res.json(session);
  });

  // Session bootstrap endpoint (auto-logs in default admin in preview unless explicitly signed out)
  app.get("/api/session", (req, res) => {
    const existing = lookupSession(db, req);
    if (existing) {
      res.json({
        username: existing.username,
        house: existing.house,
        csrf: existing.csrf,
        today: cairoToday(),
        previewAutoLogin: authConfig.previewAutoLogin,
      });
      return;
    }
    const cookies = parseCookies(req.headers.cookie);
    if (authConfig.previewAutoLogin && cookies.ledger_logged_out !== "1" && req.query.manual !== "1") {
      const admin = getPrimaryAdmin(db);
      if (admin) {
        res.json(startSession(db, req, res, admin.id, admin.username, admin.house, authConfig));
        return;
      }
    }
    throw new Problem("سجّل الدخول للمتابعة.", 401);
  });

  // Protected API middleware
  app.use("/api", (req, res, next) => {
    const session = lookupSession(db, req);
    if (!session) {
      throw new Problem("سجّل الدخول للمتابعة.", 401);
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      const csrfHeader = typeof req.headers["x-csrf-token"] === "string" ? req.headers["x-csrf-token"] : "";
      if (!safeEqual(csrfHeader, session.csrf)) {
        throw new Problem("انتهت صلاحية الطلب. حدّث الصفحة.", 403);
      }
    }
    const member = session.house;
    if (member) {
      if (
        req.path === "/users" ||
        req.path === "/service-types" ||
        req.path === "/purchase-categories"
      ) {
        throw new Problem("متاح للحساب الرئيسي فقط.", 403);
      }
      if (
        member !== "s" &&
        (req.path === "/income" ||
          req.path === "/export/income.xlsx" ||
          req.path === "/export/income.csv")
      ) {
        throw new Problem("دخل بيت ستو متاح للحساب المختص.", 403);
      }
    }
    res.locals.session = session;
    next();
  });

  function scopedQuery(req: Request, member: string): Record<string, unknown> {
    const query = getQueryObject(req);
    if (member) query.house = member;
    return query;
  }

  app.post("/api/logout", (req, res) => {
    const session = res.locals.session as SessionRow;
    revokeSession(db, session.token_hash);
    const https = isHttpsRequest(req);
    res.setHeader("Set-Cookie", [
      makeCookie("ledger_session", "", 0, https),
      makeCookie("ledger_logged_out", "1", SESSION_SECONDS, https),
    ]);
    res.json({});
  });

  app.get("/api/users", (_req, res) => {
    res.json(db.all("SELECT username, house FROM users ORDER BY id"));
  });

  app.post("/api/users", (req, res) => {
    const created = createHouseholdUser(db, requireJsonBody(req));
    res.status(201).json(created);
  });

  app.get("/api/catalog", (req, res) => {
    const session = res.locals.session as SessionRow;
    const query = scopedQuery(req, session.house);
    const house = typeof query.house === "string" ? query.house : "";
    let catalogSql = "SELECT * FROM catalog";
    let categorySql = "SELECT DISTINCT category FROM purchases";
    let params: unknown[] = [];
    if (house === "s" || house === "h") {
      catalogSql += " WHERE beneficiary IN ('', ?)";
      categorySql += " WHERE beneficiary IN ('shared', ?)";
      params = [house];
    }
    const catalog = db.all(catalogSql + " ORDER BY id", params);
    const recorded = db
      .all<{ category: string }>(categorySql + " ORDER BY category", params)
      .map((r) => r.category);
    const categories = purchaseCategories(db);
    const filters = [...new Set([...categories, ...recorded])];
    res.json({
      items: catalog,
      categories,
      filter_categories: filters,
      shared_splits: SHARED_SPLITS,
    });
  });

  app.post("/api/catalog", (req, res) => {
    const session = res.locals.session as SessionRow;
    const data = requireJsonBody(req);
    if (session.house) data.beneficiary = session.house;
    const [item, created] = createCatalogItem(db, data);
    res.status(created ? 201 : 200).json(item);
  });

  app.post("/api/service-types", (req, res) => {
    const [record, created] = createServiceType(db, requireJsonBody(req));
    res.status(created ? 201 : 200).json(record);
  });

  app.post("/api/purchase-categories", (req, res) => {
    const [record, created] = createPurchaseCategory(db, requireJsonBody(req));
    res.status(created ? 201 : 200).json(record);
  });

  app.get("/api/overview", (req, res) => {
    const session = res.locals.session as SessionRow;
    res.json(overviewReport(db, scopedQuery(req, session.house), cairoToday(), session.house));
  });

  app.get("/api/purchases", (req, res) => {
    const session = res.locals.session as SessionRow;
    res.json(listPurchases(db, scopedQuery(req, session.house), session.house));
  });

  app.get("/api/report", (req, res) => {
    const session = res.locals.session as SessionRow;
    res.json(purchaseReport(db, scopedQuery(req, session.house), session.house));
  });

  app.get("/api/prices", (req, res) => {
    const session = res.locals.session as SessionRow;
    res.json(priceReport(db, scopedQuery(req, session.house), session.house));
  });

  app.get("/api/finance", (_req, res) => {
    const session = res.locals.session as SessionRow;
    res.json(financialReport(db, session.house));
  });

  app.get("/api/income", (req, res) => {
    const session = res.locals.session as SessionRow;
    res.json(incomeReport(db, scopedQuery(req, session.house), cairoToday()));
  });

  app.get("/api/services", (req, res) => {
    const session = res.locals.session as SessionRow;
    res.json(serviceReport(db, scopedQuery(req, session.house), { memberHouse: session.house }));
  });

  app.get("/api/utilities", (req, res) => {
    const session = res.locals.session as SessionRow;
    res.json(
      serviceReport(db, scopedQuery(req, session.house), {
        utilities: true,
        memberHouse: session.house,
      }),
    );
  });

  app.get("/api/export/:name.:format", async (req, res, next) => {
    try {
      const session = res.locals.session as SessionRow;
      const { name, format } = req.params;
      if (
        !["purchases", "settlements", "income", "services", "utilities"].includes(name) ||
        (format !== "xlsx" && format !== "csv")
      ) {
        throw new Problem("الصفحة غير موجودة.", 404);
      }
      const query = scopedQuery(req, session.house);
      let sheets: SheetTuple[];
      if (name === "purchases") {
        sheets = reportSheets(purchaseReport(db, query, session.house));
      } else if (name === "income") {
        sheets = incomeSheets(incomeReport(db, query, cairoToday()));
      } else if (name === "services") {
        sheets = serviceSheets(serviceReport(db, query, { memberHouse: session.house }));
      } else if (name === "utilities") {
        sheets = utilitySheets(serviceReport(db, query, { utilities: true, memberHouse: session.house }));
      } else {
        sheets = settlementSheets(financialReport(db, session.house));
      }
      let payload: Buffer;
      let contentType: string;
      if (format === "csv") {
        payload = csvBytes(sheets[0][1]);
        contentType = "text/csv; charset=utf-8";
      } else {
        payload = await buildWorkbook(sheets);
        contentType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
      }
      res.setHeader("Content-Type", contentType);
      res.setHeader("Content-Disposition", `attachment; filename="${name}.${format}"`);
      res.send(payload);
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/invoices/:id", (req, res) => {
    const session = res.locals.session as SessionRow;
    const key = recordId(req.params.id);
    res.json(invoiceDetails(db, key, session.house));
  });

  for (const method of ["post", "put", "delete"] as const) {
    app[method]("/api/invoices/:id", (req, res) => {
      const session = res.locals.session as SessionRow;
      const key = recordId(req.params.id);
      const data = requireJsonBody(req, 131_072);
      res.json(changeInvoice(db, key, method.toUpperCase() as "POST" | "PUT" | "DELETE", data, session.house));
    });
  }

  for (const method of ["post", "put"] as const) {
    app[method]("/api/opening-balance", (req, res) => {
      const session = res.locals.session as SessionRow;
      const data = requireJsonBody(req);
      res.json(
        changeRecord(
          db,
          "opening_balances",
          OPENING_FIELDS,
          openingValues,
          "s",
          method.toUpperCase() as "POST" | "PUT",
          data,
          session.house,
        ),
      );
    });
  }

  for (const method of ["post", "put", "delete"] as const) {
    app[method]("/api/:table/:id", (req, res) => {
      const session = res.locals.session as SessionRow;
      const tableParam = req.params.table;
      if (!Object.hasOwn(RECORDS, tableParam)) {
        throw new Problem("الصفحة غير موجودة.", 404);
      }
      const [fields, validator] = RECORDS[tableParam];
      const key = recordId(req.params.id);
      const data = requireJsonBody(req);
      res.json(
        changeRecord(
          db,
          tableParam as RecordTable,
          fields,
          validator,
          key,
          method.toUpperCase() as "POST" | "PUT" | "DELETE",
          data,
          session.house,
        ),
      );
    });
  }

  app.use((_req, _res) => {
    throw new Problem("الصفحة غير موجودة.", 404);
  });

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof Problem) {
      res.status(error.status).json({ error: error.message });
      return;
    }
    if (error instanceof SyntaxError && "status" in error) {
      res.status(400).json({ error: "تعذر قراءة البيانات المرسلة." });
      return;
    }
    if (typeof error === "object" && error !== null && "type" in error && (error as { type?: string }).type === "entity.too.large") {
      res.status(413).json({ error: "تعذر قراءة البيانات المرسلة." });
      return;
    }
    console.error("Unexpected server error:", error);
    res.status(500).json({ error: "حدث خطأ في التطبيق. حاول مرة أخرى." });
  });

  return app;
}

async function startServer() {
  const db = await openDatabase(DB_PATH);
  initializeSchema(db, DATA_DIR);
  ensureDefaultAdmin(db, AUTH_CONFIG);
  const app = createApp(db, AUTH_CONFIG);
  const server = app.listen(PORT, "0.0.0.0", () => {
    console.log(`Home Ledger running on http://0.0.0.0:${PORT}`);
  });
  server.on("error", (error) => {
    console.error("Server listen error:", error);
    process.exit(1);
  });
  const shutdown = () => {
    server.closeAllConnections?.();
    server.close(() => process.exit(0));
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}

function isDirectEntrypoint(): boolean {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isDirectEntrypoint()) {
  startServer().catch((error) => {
    console.error("Failed to start server:", error);
    process.exit(1);
  });
}
