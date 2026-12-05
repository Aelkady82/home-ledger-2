import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { openDatabase } from "./db.ts";
import {
  INCOME_FIELDS,
  PURCHASE_FIELDS,
  TRANSFER_FIELDS,
  Problem,
  changeRecord,
  incomeValues,
  initializeSchema,
  purchaseValues,
  transferValues,
} from "./ledger.ts";
import {
  CHARGE_FIELDS,
  PAYMENT_FIELDS,
  PROVIDER_FIELDS,
  chargeValues,
  paymentValues,
  providerValues,
} from "./services.ts";
import { ensureDefaultAdmin, createHouseholdUser } from "./auth.ts";
import { overviewReport, parseMonthRange } from "./overview.ts";

const DATA_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "data");

async function createSeededDb() {
  const db = await openDatabase("");
  initializeSchema(db, DATA_DIR);

  // Previous month purchase (2026-10): 100 EGP (10000 piastres) for house 's'
  changeRecord(db, "purchases", PURCHASE_FIELDS, purchaseValues, randomUUID(), "POST", {
    date: "2026-10-15",
    item: "جبنة بيضاء",
    category: "ألبان وبيض",
    quantity: "1",
    unit: "علبة",
    price: "100",
    store: "السوبر ماركت",
    payer: "s",
    paid_by: "",
    beneficiary: "s",
    note: "",
  });

  // Current month (2026-11):
  // 1) Shared vegetables: 2 kg * 25 = 50 EGP (5000) -> regular split 25% s (1250) / 75% h (3750), paid by s
  changeRecord(db, "purchases", PURCHASE_FIELDS, purchaseValues, randomUUID(), "POST", {
    date: "2026-11-05",
    item: "طماطم",
    category: "خضار وفاكهة",
    quantity: "2",
    unit: "كيلو",
    price: "25",
    store: "السوق",
    payer: "s",
    paid_by: "",
    beneficiary: "shared",
    split_rule: "auto",
    note: "",
  });

  // 2) Sole house 'h' groceries: 1 * 200 = 200 EGP (20000), paid by h
  changeRecord(db, "purchases", PURCHASE_FIELDS, purchaseValues, randomUUID(), "POST", {
    date: "2026-11-10",
    item: "أرز بسمتي",
    category: "بقالة",
    quantity: "2",
    unit: "كيلو",
    price: "100",
    store: "فتح الله",
    payer: "h",
    paid_by: "",
    beneficiary: "h",
    note: "",
  });

  // 3) Service provider + charge (150 EGP for house 's') + partial payment (50 EGP by h)
  const providerId = randomUUID();
  changeRecord(db, "providers", PROVIDER_FIELDS, providerValues, providerId, "POST", {
    name: "د. أحمد",
    kind: "doctor",
    note: "",
    house: "",
  });
  const chargeId = randomUUID();
  changeRecord(db, "service_charges", CHARGE_FIELDS, chargeValues, chargeId, "POST", {
    provider_id: providerId,
    date: "2026-11-12",
    description: "كشف متابعة",
    beneficiary: "s",
    amount: "150",
    note: "",
  });
  changeRecord(db, "service_payments", PAYMENT_FIELDS, paymentValues, randomUUID(), "POST", {
    charge_id: chargeId,
    date: "2026-11-12",
    payer: "h",
    amount: "50",
    note: "",
  });

  // 4) Utility bill (80 EGP electricity for house 'h')
  changeRecord(db, "service_charges", CHARGE_FIELDS, chargeValues, randomUUID(), "POST", {
    utility_kind: "electricity",
    billing_period: "2026-11",
    date: "2026-11-18",
    beneficiary: "h",
    amount: "80",
    note: "",
  });

  // 5) Income for Sitto (500 EGP) & transfer (10 EGP from h to s)
  changeRecord(db, "incomes", INCOME_FIELDS, incomeValues, randomUUID(), "POST", {
    date: "2026-11-01",
    source: "معاش",
    amount: "500",
    note: "",
  });
  changeRecord(db, "transfers", TRANSFER_FIELDS, transferValues, randomUUID(), "POST", {
    date: "2026-11-20",
    sender: "h",
    amount: "10",
    note: "",
  });

  return db;
}

test("parseMonthRange handles leap years, year rollover, Arabic digits, and rejects invalid input", () => {
  const jan = parseMonthRange("2026-01", "2026-11-30");
  assert.equal(jan.from, "2026-01-01");
  assert.equal(jan.to, "2026-01-31");
  assert.equal(jan.previousMonth, "2025-12");
  assert.equal(jan.previousTo, "2025-12-31");

  const leap = parseMonthRange("٢٠٢٤-٠٢", "2026-11-30");
  assert.equal(leap.month, "2024-02");
  assert.equal(leap.to, "2024-02-29");

  assert.throws(
    () => parseMonthRange("2026-13", "2026-11-30"),
    (err: unknown) => err instanceof Problem && err.status === 400,
  );
});

test("overviewReport aggregates monthly totals, category percentages, previous-month delta, and house scoping", async () => {
  const db = await createSeededDb();

  // Combined both houses for 2026-11
  const full = overviewReport(db, { month: "2026-11" }, "2026-11-30");
  assert.equal(full.month, "2026-11");
  assert.equal(full.previous_month, "2026-10");
  assert.equal(full.combined.purchases_total, 25000); // 5000 + 20000
  assert.equal(full.combined.services_total, 15000);
  assert.equal(full.combined.utilities_total, 8000);
  assert.equal(full.combined.total, 48000);
  assert.equal(full.combined.s, 1250 + 15000); // 16250
  assert.equal(full.combined.h, 3750 + 20000 + 8000); // 31750
  assert.equal(full.combined.shared_total, 5000);
  assert.equal(full.combined.purchase_count, 2);
  assert.equal(full.combined.previous_total, 10000);
  assert.equal(full.combined.delta, 38000);

  // Category breakdown sorted descending with accurate percentage shares
  assert.equal(full.categories.length, 2);
  assert.equal(full.categories[0].label, "بقالة");
  assert.equal(full.categories[0].total, 20000);
  assert.equal(full.categories[0].share_pct, 80);
  assert.equal(full.categories[1].label, "خضار وفاكهة");
  assert.equal(full.categories[1].total, 5000);
  assert.equal(full.categories[1].share_pct, 20);
  assert.ok(full.income);
  assert.equal(full.income.totals.income, 50000);
  assert.equal(full.recent_purchases.length, 2);

  // Scoped to house 'h' as a member account
  const houseH = overviewReport(db, { month: "2026-11", house: "s" }, "2026-11-30", "h");
  assert.equal(houseH.house, "h");
  assert.equal(houseH.income, null); // Sitto's income hidden for house 'h'
  assert.equal(houseH.combined.s, 0);
  assert.equal(houseH.combined.h, 31750);
  assert.equal(houseH.combined.total, 31750);
  assert.equal(houseH.combined.previous_total, 0);
  const sharedRow = houseH.recent_purchases.find((p) => p.beneficiary === "shared");
  assert.ok(sharedRow);
  assert.equal(sharedRow.read_only, true);
  assert.equal(sharedRow.store, "");
});

test("GET /api/overview enforces authentication and returns aggregated overview JSON", async () => {
  const { createApp } = await import("../server.ts");
  const db = await createSeededDb();
  const config = { adminPassword: "", previewAutoLogin: true };
  ensureDefaultAdmin(db, config);
  createHouseholdUser(db, {
    username: "home_member",
    house: "h",
    password: "member-password-123",
    confirmation: "member-password-123",
  });

  const app = createApp(db, config);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    // Unauthenticated request rejected
    const unauth = await fetch(`${base}/api/overview?month=2026-11`);
    assert.equal(unauth.status, 401);

    // Admin auto-session gets full overview
    const sess = (await (await fetch(`${base}/api/session`)).json()) as { token: string };
    const ovRes = await fetch(`${base}/api/overview?month=2026-11`, {
      headers: { Authorization: `Bearer ${sess.token}` },
    });
    assert.equal(ovRes.status, 200);
    const ov = (await ovRes.json()) as {
      combined: { total: number; purchases_total: number };
      categories: Array<{ label: string; share_pct: number }>;
    };
    assert.equal(ov.combined.total, 48000);
    assert.equal(ov.combined.purchases_total, 25000);
    assert.equal(ov.categories[0].label, "بقالة");
    assert.equal(ov.categories[0].share_pct, 80);

    // House 'h' user cannot request house 's' overview
    const memberLogin = (await (
      await fetch(`${base}/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "home_member", password: "member-password-123" }),
      })
    ).json()) as { token: string };
    const memberOv = (await (
      await fetch(`${base}/api/overview?month=2026-11&house=s`, {
        headers: { Authorization: `Bearer ${memberLogin.token}` },
      })
    ).json()) as { house: string; income: unknown; combined: { total: number } };
    assert.equal(memberOv.house, "h");
    assert.equal(memberOv.income, null);
    assert.equal(memberOv.combined.total, 31750);
  } finally {
    server.close();
  }
});
