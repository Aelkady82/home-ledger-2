import type { LedgerDb } from "./db.ts";
import {
  OTHER,
  Problem,
  clean,
  financialReport,
  incomeReport,
  purchaseReport,
  translateDigits,
} from "./ledger.ts";
import { serviceReport } from "./services.ts";

export interface MonthRange {
  month: string;
  from: string;
  to: string;
  previousMonth: string;
  previousFrom: string;
  previousTo: string;
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function formatMonth(year: number, month: number): string {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}`;
}

export function parseMonthRange(rawMonth: unknown, fallbackAsOf: string): MonthRange {
  const input = translateDigits(clean({ month: rawMonth ?? "" }, "month", "الشهر", 7, false));
  const month = input || fallbackAsOf.slice(0, 7);
  const match = /^([0-9]{4})-([0-9]{2})$/.exec(month);
  if (!match) {
    throw new Problem("أدخل شهرًا صحيحًا بصيغة YYYY-MM.");
  }
  const year = Number(match[1]);
  const monthNum = Number(match[2]);
  if (year < 1 || monthNum < 1 || monthNum > 12) {
    throw new Problem("أدخل شهرًا صحيحًا بصيغة YYYY-MM.");
  }
  const lastDay = String(daysInMonth(year, monthNum)).padStart(2, "0");
  const prevYear = monthNum === 1 ? year - 1 : year;
  const prevMonthNum = monthNum === 1 ? 12 : monthNum - 1;
  const previousMonth = formatMonth(prevYear, prevMonthNum);
  const prevLastDay = String(daysInMonth(prevYear, prevMonthNum)).padStart(2, "0");

  return {
    month,
    from: `${month}-01`,
    to: `${month}-${lastDay}`,
    previousMonth,
    previousFrom: `${previousMonth}-01`,
    previousTo: `${previousMonth}-${prevLastDay}`,
  };
}

function combinedMonthTotal(
  db: LedgerDb,
  from: string,
  to: string,
  house: string,
): number {
  let purchaseTotal = 0;
  if (house === "s") {
    purchaseTotal = Number(
      db.get<{ total: number }>(
        "SELECT COALESCE(SUM(share_s), 0) AS total FROM purchases WHERE beneficiary IN ('s', 'shared') AND date BETWEEN ? AND ?",
        [from, to],
      )?.total ?? 0,
    );
  } else if (house === "h") {
    purchaseTotal = Number(
      db.get<{ total: number }>(
        "SELECT COALESCE(SUM(share_h), 0) AS total FROM purchases WHERE beneficiary IN ('h', 'shared') AND date BETWEEN ? AND ?",
        [from, to],
      )?.total ?? 0,
    );
  } else {
    purchaseTotal = Number(
      db.get<{ total: number }>(
        "SELECT COALESCE(SUM(total), 0) AS total FROM purchases WHERE date BETWEEN ? AND ?",
        [from, to],
      )?.total ?? 0,
    );
  }

  const chargeSql = house
    ? "SELECT COALESCE(SUM(amount), 0) AS total FROM service_charges WHERE beneficiary = ? AND date BETWEEN ? AND ?"
    : "SELECT COALESCE(SUM(amount), 0) AS total FROM service_charges WHERE date BETWEEN ? AND ?";
  const chargeParams = house ? [house, from, to] : [from, to];
  const chargeTotal = Number(db.get<{ total: number }>(chargeSql, chargeParams)?.total ?? 0);

  return purchaseTotal + chargeTotal;
}

export function overviewReport(
  db: LedgerDb,
  query: Record<string, unknown>,
  asOf: string,
  memberHouse = "",
) {
  const house = memberHouse || clean(query, "house", "البيت", 8, false);
  if (house !== "" && !Object.hasOwn(OTHER, house)) {
    throw new Problem("اختر بيتًا صحيحًا.");
  }
  const range = parseMonthRange(query.month, asOf);
  const dateParams = { from: range.from, to: range.to, period: "month" };
  const scopedParams = house ? { ...dateParams, house } : dateParams;

  const purchases = purchaseReport(db, scopedParams, memberHouse);
  const services = serviceReport(db, scopedParams, { utilities: false, memberHouse });
  const utilities = serviceReport(db, scopedParams, { utilities: true, memberHouse });
  const finance = financialReport(db, memberHouse);
  const income = house === "h" ? null : incomeReport(db, dateParams, asOf);

  const combinedS = purchases.totals.s + services.totals.s + utilities.totals.s;
  const combinedH = purchases.totals.h + services.totals.h + utilities.totals.h;
  const combinedTotal = purchases.totals.total + services.totals.due + utilities.totals.due;
  const previousTotal = combinedMonthTotal(db, range.previousFrom, range.previousTo, house);

  const purchaseTotal = purchases.totals.total;
  const categories = purchases.groups.category.map((group) => ({
    ...group,
    share_pct:
      purchaseTotal > 0 ? Math.round((group.total * 1000) / purchaseTotal) / 10 : 0,
  }));

  return {
    month: range.month,
    previous_month: range.previousMonth,
    house,
    combined: {
      total: combinedTotal,
      s: combinedS,
      h: combinedH,
      purchases_total: purchaseTotal,
      services_total: services.totals.due,
      utilities_total: utilities.totals.due,
      shared_total: purchases.totals.shared,
      purchase_count: purchases.totals.count,
      previous_total: previousTotal,
      delta: combinedTotal - previousTotal,
    },
    categories,
    services_totals: services.totals,
    utilities_totals: utilities.totals,
    finance,
    income,
    recent_purchases: purchases.purchases.slice(0, 6),
  };
}
