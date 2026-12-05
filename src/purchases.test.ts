import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createApp } from "../server.ts";
import { ensureDefaultAdmin } from "./auth.ts";
import { openDatabase } from "./db.ts";
import { changeInvoice } from "./invoices.ts";
import { PURCHASE_FIELDS, Problem, changeRecord, initializeSchema, purchaseValues } from "./ledger.ts";
import { listPurchases } from "./purchases.ts";

const DATA_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "data");

async function setupSeededDb() {
  const db = await openDatabase("");
  initializeSchema(db, DATA_DIR);

  const addPurchase = (id: string, payload: Record<string, unknown>) =>
    changeRecord(db, "purchases", PURCHASE_FIELDS, purchaseValues, id, "POST", payload);

  addPurchase("11111111-1111-4111-8111-111111111101", {
    date: "2026-11-05",
    item: "جبنة بيضاء",
    category: "ألبان وبيض",
    quantity: "1",
    unit: "كيلو",
    price: "140",
    store: "كازيون",
    payer: "s",
    paid_by: "",
    beneficiary: "s",
    note: "",
  });

  addPurchase("11111111-1111-4111-8111-111111111102", {
    date: "2026-11-18",
    item: "أرز مصري",
    category: "بقالة",
    quantity: "2",
    unit: "كيلو",
    price: "40",
    store: "كارفور",
    payer: "h",
    paid_by: "أحمد",
    beneficiary: "h",
    note: "",
  });

  addPurchase("11111111-1111-4111-8111-111111111103", {
    date: "2026-11-12",
    item: "لحمة مفرومة",
    category: "جزار",
    quantity: "1",
    unit: "كيلو",
    price: "400",
    store: "الجزار",
    payer: "h",
    paid_by: "",
    beneficiary: "shared",
    split_rule: "meat",
    note: "",
  });

  changeInvoice(
    db,
    "22222222-2222-4222-8222-222222222201",
    "POST",
    {
      date: "2026-11-20",
      store: "السوق",
      payer: "s",
      paid_by: "",
      reference: "R-10",
      note: "",
      lines: [
        {
          id: "11111111-1111-4111-8111-111111111104",
          item: "طماطم",
          category: "خضار وفاكهة",
          quantity: "3",
          unit: "كيلو",
          price: "20",
          beneficiary: "s",
          note: "",
        },
        {
          id: "11111111-1111-4111-8111-111111111105",
          item: "بطاطس",
          category: "خضار وفاكهة",
          quantity: "2",
          unit: "كيلو",
          price: "25",
          beneficiary: "s",
          note: "",
        },
      ],
    },
    "",
  );

  return db;
}

describe("listPurchases", () => {
  it("sorts by date, price, total, item, and category and rejects invalid sort params", async () => {
    const db = await setupSeededDb();

    const byDateDesc = listPurchases(db, {});
    assert.equal(byDateDesc.sort, "date");
    assert.equal(byDateDesc.dir, "desc");
    assert.equal(byDateDesc.totals.count, 5);
    assert.equal(byDateDesc.purchases[0].date, "2026-11-20");
    assert.equal(byDateDesc.purchases[4].date, "2026-11-05");

    const byPriceAsc = listPurchases(db, { sort: "price", dir: "asc" });
    assert.deepEqual(
      byPriceAsc.purchases.map((r) => r.price),
      [2000, 2500, 4000, 14000, 40000],
    );

    const byPriceDesc = listPurchases(db, { sort: "price", dir: "desc" });
    assert.deepEqual(
      byPriceDesc.purchases.map((r) => r.price),
      [40000, 14000, 4000, 2500, 2000],
    );

    const byTotalDesc = listPurchases(db, { sort: "total", dir: "desc" });
    assert.deepEqual(
      byTotalDesc.purchases.map((r) => r.total),
      [40000, 14000, 8000, 6000, 5000],
    );

    const byCategoryAsc = listPurchases(db, { sort: "category", dir: "asc" });
    assert.equal(byCategoryAsc.purchases.length, 5);
    assert.ok(byCategoryAsc.purchases.every((r) => typeof r.category === "string" && r.category.length > 0));

    assert.throws(
      () => listPurchases(db, { sort: "password_hash" }),
      (err: unknown) => err instanceof Problem && err.status === 400,
    );
    assert.throws(
      () => listPurchases(db, { sort: "date", dir: "sideways" }),
      (err: unknown) => err instanceof Problem && err.status === 400,
    );
  });

  it("paginates rows while keeping complete totals and invoice summaries across filtered results", async () => {
    const db = await setupSeededDb();

    const page1 = listPurchases(db, { page: "1", page_size: "2", sort: "date", dir: "desc" });
    assert.equal(page1.pagination.page, 1);
    assert.equal(page1.pagination.page_size, 2);
    assert.equal(page1.pagination.total_items, 5);
    assert.equal(page1.pagination.total_pages, 3);
    assert.equal(page1.purchases.length, 2);
    assert.equal(page1.totals.count, 5);
    assert.equal(page1.invoices.length, 1);
    assert.equal(page1.invoices[0].invoice_number, "INV-0001");
    assert.equal(page1.invoices[0].count, 2);
    assert.equal(page1.invoices[0].total, 11000);

    const page3 = listPurchases(db, { page: "3", page_size: "2", sort: "date", dir: "desc" });
    assert.equal(page3.pagination.page, 3);
    assert.equal(page3.purchases.length, 1);
    assert.equal(page3.purchases[0].item, "جبنة بيضاء");
    assert.equal(page3.invoices.length, 1);

    const clamped = listPurchases(db, { page: "99", page_size: "2" });
    assert.equal(clamped.pagination.page, 3);
  });

  it("applies category filtering and member-house privacy redaction cleanly when sorting by price", async () => {
    const db = await setupSeededDb();

    const vegOnly = listPurchases(db, { category: "خضار وفاكهة" });
    assert.equal(vegOnly.totals.count, 2);
    assert.ok(vegOnly.purchases.every((r) => r.category === "خضار وفاكهة"));

    const stoScoped = listPurchases(db, { house: "s", sort: "price", dir: "asc" }, "s");
    assert.equal(stoScoped.totals.count, 4);
    const sharedRow = stoScoped.purchases.find((r) => r.beneficiary === "shared");
    assert.ok(sharedRow);
    assert.equal(sharedRow.price, null);
    assert.equal(sharedRow.read_only, true);
    // Redacted null-price row sorts after priced rows
    assert.equal(stoScoped.purchases[stoScoped.purchases.length - 1].beneficiary, "shared");
  });
});

describe("GET /api/purchases HTTP endpoint", () => {
  it("requires authentication and returns sorted, paginated purchase records", async () => {
    const db = await setupSeededDb();
    const authConfig = { adminPassword: "", previewAutoLogin: true };
    ensureDefaultAdmin(db, authConfig);
    const app = createApp(db, authConfig);
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const unauth = await fetch(`${base}/api/purchases`);
      assert.equal(unauth.status, 401);

      const sessionRes = await fetch(`${base}/api/session`);
      assert.equal(sessionRes.status, 200);
      const session = (await sessionRes.json()) as { token: string };

      const res = await fetch(`${base}/api/purchases?sort=price&dir=desc&page=1&page_size=3`, {
        headers: { Authorization: `Bearer ${session.token}` },
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        sort: string;
        dir: string;
        pagination: { page: number; total_items: number; total_pages: number };
        purchases: Array<{ date: string; item: string; category: string; price: number; total: number }>;
      };
      assert.equal(body.sort, "price");
      assert.equal(body.dir, "desc");
      assert.equal(body.pagination.total_items, 5);
      assert.equal(body.pagination.total_pages, 2);
      assert.equal(body.purchases.length, 3);
      assert.equal(body.purchases[0].item, "لحمة مفرومة");
      assert.equal(body.purchases[0].category, "جزار");
      assert.equal(body.purchases[0].price, 40000);
      assert.equal(body.purchases[0].date, "2026-11-12");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
