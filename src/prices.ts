import { createHash } from "node:crypto";
import type { LedgerDb } from "./db.ts";
import {
  CATEGORY_RENAMES,
  clean,
  purchaseCategories,
  purchaseReport,
  translateDigits,
} from "./ledger.ts";

const MEASUREMENTS: Record<string, readonly [string, number, number]> = {
  "كيلو": ["كيلو", 1000, 1],
  "كجم": ["كيلو", 1000, 1],
  "كغ": ["كيلو", 1000, 1],
  "كيلوجرام": ["كيلو", 1000, 1],
  "كيلو جرام": ["كيلو", 1000, 1],
  "جرام": ["كيلو", 1, 1000],
  "جم": ["كيلو", 1, 1000],
  "غرام": ["كيلو", 1, 1000],
  "لتر": ["لتر", 1000, 1],
  "ملي": ["لتر", 1, 1000],
  "مل": ["لتر", 1, 1000],
  "مللي": ["لتر", 1, 1000],
  "ملليلتر": ["لتر", 1, 1000],
  "مليلتر": ["لتر", 1, 1000],
};

interface PriceReading {
  item: string;
  unit: string;
  date: string;
  store: string;
  price: number;
  recorded_price: number;
  quantity_milli: number;
  weight: number;
  invoice_number: string | null;
}

interface PriceSummary {
  key: string;
  item: string;
  unit: string;
  date: string;
  latest: number;
  previous: number | null;
  count: number;
}

function comparisonKey(value: string): string {
  return translateDigits(value.normalize("NFKC")).toLowerCase().trim().split(/\s+/).join(" ");
}

function weightedPrice(readings: PriceReading[]): number {
  let quantity = 0n;
  let cost = 0n;
  for (const row of readings) {
    const w = BigInt(row.weight);
    quantity += w;
    cost += BigInt(row.price) * w;
  }
  return Number((cost + quantity / 2n) / quantity);
}

function priceDetails(summary: PriceSummary, readings: PriceReading[]) {
  const days = new Map<string, PriceReading[]>();
  const stores = new Map<string, { store: string; date: string; price: number }>();
  const history: Array<Omit<PriceReading, "weight">> = [];

  for (const row of readings) {
    let dayList = days.get(row.date);
    if (!dayList) {
      dayList = [];
      days.set(row.date, dayList);
    }
    dayList.push(row);
    const { weight: _weight, ...rest } = row;
    history.push(rest);
    if (row.store) {
      const storeKey = comparisonKey(row.store);
      if (!stores.has(storeKey)) {
        stores.set(storeKey, { store: row.store, date: row.date, price: row.price });
      }
    }
  }

  return {
    ...summary,
    average: weightedPrice(readings),
    lowest: Math.min(...readings.map((r) => r.price)),
    trend: [...days.keys()]
      .sort()
      .map((day) => ({ date: day, price: weightedPrice(days.get(day)!) })),
    stores: [...stores.values()].sort((a, b) => a.price - b.price),
    history,
  };
}

export function priceReport(db: LedgerDb, query: Record<string, unknown>, memberHouse = "") {
  const scope: Record<string, unknown> = {
    from: query.from ?? "",
    to: query.to ?? "",
    house: memberHouse || (query.house ?? ""),
    category: query.category ?? "",
  };
  const search = clean(query, "search", "اسم الصنف", 120, false);
  const selected = clean(query, "series", "الصنف ووحدته", 24, false);
  const report = purchaseReport(db, scope, memberHouse);
  const filters = {
    from: report.filters.from,
    to: report.filters.to,
    house: report.filters.house,
    category: report.filters.category,
    search,
  };

  const grouped = new Map<string, { itemKey: string; unit: string; readings: PriceReading[] }>();
  const needle = comparisonKey(search);
  const groupLabels = new Set(
    [...purchaseCategories(db), ...Object.keys(CATEGORY_RENAMES), "مشتريات"].map(comparisonKey),
  );

  for (const row of report.purchases) {
    const price = Number(row.price ?? 0);
    if (!price) continue;
    const itemName = String(row.item);
    const itemKey = comparisonKey(itemName);
    if (!itemKey.includes(needle)) continue;
    if (groupLabels.has(itemKey) || itemKey.startsWith("فاتورة ")) continue;

    const rawUnit = comparisonKey(String(row.unit));
    const [unit, quantityFactor, priceFactor] = MEASUREMENTS[rawUnit] ?? [rawUnit, 1, 1];
    const mapKey = `${itemKey}\0${unit}`;
    let entry = grouped.get(mapKey);
    if (!entry) {
      entry = { itemKey, unit, readings: [] };
      grouped.set(mapKey, entry);
    }
    entry.readings.push({
      item: itemName,
      unit: String(row.unit),
      date: String(row.date),
      store: String(row.store ?? ""),
      price: price * priceFactor,
      recorded_price: price,
      quantity_milli: Number(row.quantity_milli),
      weight: Number(row.quantity_milli) * quantityFactor,
      invoice_number: (row.invoice_number as string | null) ?? null,
    });
  }

  const summaries: PriceSummary[] = [];
  let details: ReturnType<typeof priceDetails> | null = null;
  let fallback: [PriceSummary, PriceReading[]] | null = null;

  for (const { itemKey, unit, readings } of grouped.values()) {
    const key = createHash("sha256").update(`${itemKey}\0${unit}`, "utf-8").digest("hex").slice(0, 24);
    const latest = readings[0];
    const previous = readings.find((row) => row.date < latest.date) ?? null;
    const summary: PriceSummary = {
      key,
      item: latest.item,
      unit,
      date: latest.date,
      latest: latest.price,
      previous: previous ? previous.price : null,
      count: readings.length,
    };
    summaries.push(summary);
    if (key === selected) {
      details = priceDetails(summary, readings);
    }
    if (!fallback || (fallback[0].previous === null && previous !== null)) {
      fallback = [summary, readings];
    }
  }

  if (!details && fallback) {
    details = priceDetails(fallback[0], fallback[1]);
  }

  return { filters, items: summaries, details };
}
