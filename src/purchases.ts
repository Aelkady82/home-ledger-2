import type { LedgerDb, Row } from "./db.ts";
import { Problem, clean, purchaseReport, translateDigits } from "./ledger.ts";

export const PURCHASE_SORT_FIELDS = ["date", "item", "category", "price", "total", "store"] as const;
export type PurchaseSortField = (typeof PURCHASE_SORT_FIELDS)[number];
export type SortDirection = "asc" | "desc";

export interface PurchaseInvoiceSummary {
  invoice_id: string;
  invoice_number: string | null;
  invoice_reference: string | null;
  date: string;
  store: string;
  count: number;
  total: number;
  invoice_editable: boolean;
}

export interface PurchasePagination {
  page: number;
  page_size: number;
  total_items: number;
  total_pages: number;
}

export interface PurchasesListResponse {
  filters: ReturnType<typeof purchaseReport>["filters"];
  sort: PurchaseSortField;
  dir: SortDirection;
  totals: ReturnType<typeof purchaseReport>["totals"];
  pagination: PurchasePagination;
  invoices: PurchaseInvoiceSummary[];
  purchases: Row[];
}

const DEFAULT_PAGE_SIZE = 25;
const MAX_PAGE_SIZE = 100;

function parseSortField(query: Record<string, unknown>): PurchaseSortField {
  const raw = clean(query, "sort", "عمود الترتيب", 16, false) || "date";
  if ((PURCHASE_SORT_FIELDS as readonly string[]).includes(raw)) {
    return raw as PurchaseSortField;
  }
  throw new Problem("اختر عمود ترتيب صحيح.");
}

function parseSortDirection(query: Record<string, unknown>, sort: PurchaseSortField): SortDirection {
  const defaultDir: SortDirection = sort === "date" || sort === "price" || sort === "total" ? "desc" : "asc";
  const raw = clean(query, "dir", "اتجاه الترتيب", 8, false) || defaultDir;
  if (raw === "asc" || raw === "desc") {
    return raw;
  }
  throw new Problem("اختر اتجاه ترتيب صحيح.");
}

function parsePositiveInt(
  query: Record<string, unknown>,
  key: string,
  label: string,
  fallback: number,
  max: number,
): number {
  const raw = translateDigits(clean(query, key, label, 12, false));
  if (!raw) return fallback;
  if (!/^[0-9]+$/.test(raw)) {
    throw new Problem(`أدخل رقمًا صحيحًا لحقل ${label}.`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new Problem(`قيمة ${label} خارج النطاق المسموح.`);
  }
  return value;
}

function compareText(a: string, b: string, dirSign: number): number {
  if (!a && !b) return 0;
  if (!a) return 1;
  if (!b) return -1;
  return dirSign * a.localeCompare(b, "ar");
}

function compareNullableNumber(a: unknown, b: unknown, dirSign: number): number {
  const aMissing = a === null || a === undefined;
  const bMissing = b === null || b === undefined;
  if (aMissing && bMissing) return 0;
  if (aMissing) return 1;
  if (bMissing) return -1;
  return dirSign * (Number(a) - Number(b));
}

function sortPurchases(rows: Row[], sort: PurchaseSortField, dir: SortDirection): Row[] {
  const dirSign = dir === "asc" ? 1 : -1;
  const indexed = rows.map((row, index) => ({ row, index }));

  indexed.sort((left, right) => {
    const a = left.row;
    const b = right.row;
    let cmp = 0;
    if (sort === "date") {
      const aDate = String(a.date ?? "");
      const bDate = String(b.date ?? "");
      cmp = aDate < bDate ? -dirSign : aDate > bDate ? dirSign : 0;
    } else if (sort === "price") {
      cmp = compareNullableNumber(a.price, b.price, dirSign);
    } else if (sort === "total") {
      cmp = compareNullableNumber(a.total, b.total, dirSign);
    } else if (sort === "item") {
      cmp = compareText(String(a.item ?? ""), String(b.item ?? ""), dirSign);
    } else if (sort === "category") {
      cmp = compareText(String(a.category ?? ""), String(b.category ?? ""), dirSign);
    } else if (sort === "store") {
      cmp = compareText(String(a.store ?? ""), String(b.store ?? ""), dirSign);
    }

    if (cmp !== 0) return cmp;
    return left.index - right.index;
  });

  return indexed.map((entry) => entry.row);
}

function summarizeInvoices(rows: Row[]): PurchaseInvoiceSummary[] {
  const map = new Map<string, PurchaseInvoiceSummary>();
  for (const row of rows) {
    const invoiceId = typeof row.invoice_id === "string" ? row.invoice_id : "";
    if (!invoiceId) continue;
    let summary = map.get(invoiceId);
    if (!summary) {
      summary = {
        invoice_id: invoiceId,
        invoice_number: typeof row.invoice_number === "string" ? row.invoice_number : null,
        invoice_reference: typeof row.invoice_reference === "string" ? row.invoice_reference : null,
        date: String(row.date ?? ""),
        store: String(row.store ?? ""),
        count: 0,
        total: 0,
        invoice_editable: Boolean(row.invoice_editable),
      };
      map.set(invoiceId, summary);
    }
    summary.count += 1;
    summary.total += Number(row.scoped_total ?? row.total ?? 0);
  }
  return [...map.values()];
}

export function listPurchases(
  db: LedgerDb,
  query: Record<string, unknown>,
  memberHouse = "",
): PurchasesListResponse {
  const sort = parseSortField(query);
  const dir = parseSortDirection(query, sort);
  const page = parsePositiveInt(query, "page", "الصفحة", 1, 100_000);
  const pageSize = parsePositiveInt(query, "page_size", "حجم الصفحة", DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE);

  const report = purchaseReport(db, query, memberHouse);
  const invoices = summarizeInvoices(report.purchases);
  const sorted = sortPurchases(report.purchases, sort, dir);

  const totalItems = sorted.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  const currentPage = Math.min(page, totalPages);
  const start = (currentPage - 1) * pageSize;

  return {
    filters: report.filters,
    sort,
    dir,
    totals: report.totals,
    pagination: {
      page: currentPage,
      page_size: pageSize,
      total_items: totalItems,
      total_pages: totalPages,
    },
    invoices,
    purchases: sorted.slice(start, start + pageSize),
  };
}
