import { randomUUID } from "node:crypto";
import type { LedgerDb, Row } from "./db.ts";
import {
  OTHER,
  Problem,
  clean,
  dateScope,
  numeric,
  option,
  periodFilters,
  recordId,
  translateDigits,
  validDate,
} from "./ledger.ts";

export const PROVIDER_FIELDS = ["name", "kind", "note", "house"] as const;
export const CHARGE_FIELDS = [
  "provider_id", "date", "description", "beneficiary", "amount", "note",
  "utility_kind", "billing_period", "due_date", "account_reference",
] as const;
export const PAYMENT_FIELDS = ["charge_id", "date", "payer", "amount", "note"] as const;
export const UTILITY_KINDS: Record<string, string> = {
  electricity: "كهرباء",
  gas: "غاز",
  water: "مياه",
};

export function createServiceType(
  db: LedgerDb,
  data: Record<string, unknown>,
): [{ id: string; name: string }, boolean] {
  const name = clean(data, "name", "اسم نوع الخدمة", 60);
  return db.transaction(() => {
    const current = db.get<{ id: string; name: string }>(
      "SELECT * FROM service_types WHERE name = ?",
      [name],
    );
    if (current) return [current, false];
    const key = randomUUID().replace(/-/g, "");
    db.run("INSERT INTO service_types (id, name) VALUES (?, ?)", [key, name]);
    return [{ id: key, name }, true];
  });
}

export function providerValues(
  db: LedgerDb,
  data: Record<string, unknown>,
  current: Row | undefined,
): unknown[] {
  const kind = clean(data, "kind", "نوع الخدمة", 64);
  if (!db.get("SELECT 1 AS ok FROM service_types WHERE id = ?", [kind])) {
    throw new Problem("اختر نوع خدمة من الأنواع المسجّلة.");
  }
  const house = current ? String(current.house) : clean(data, "house", "البيت", 8, false);
  if (house !== "" && !Object.hasOwn(OTHER, house)) {
    throw new Problem("اختر بيتًا صحيحًا.");
  }
  return [
    clean(data, "name", "الاسم"),
    kind,
    clean(data, "note", "الملاحظات", 500, false),
    house,
  ];
}

export function billingMonth(data: Record<string, unknown>, required = true): string {
  const month = translateDigits(clean(data, "billing_period", "شهر الفاتورة", 7, required));
  if (month) {
    validDate({ date: `${month}-01` }, "date", "شهر الفاتورة");
  }
  return month;
}

export function chargeValues(
  db: LedgerDb,
  data: Record<string, unknown>,
  current: Row | undefined,
): unknown[] {
  const utility = clean(data, "utility_kind", "نوع المرفق", 12, false) || null;
  const beneficiary = option(data, "beneficiary", "البيت المستفيد", OTHER);
  if (current && Boolean(current.utility_kind) !== Boolean(utility)) {
    throw new Problem("العملية الحالية لها نوع تسجيل مختلف.", 409);
  }
  let month: string | null = null;
  let due: string | null = null;
  let account: string | null = null;
  let provider: string | null = null;
  let description: string;

  if (utility) {
    option(data, "utility_kind", "نوع المرفق", UTILITY_KINDS);
    month = billingMonth(data);
    due = validDate(data, "due_date", "تاريخ الاستحقاق", false) || null;
    account = clean(data, "account_reference", "رقم الحساب أو العداد", 100, false) || null;
    description = `فاتورة ${UTILITY_KINDS[utility]}`;
  } else {
    provider = recordId(data.provider_id);
    if (!db.get("SELECT 1 AS ok FROM providers WHERE id = ? AND house IN ('', ?)", [provider, beneficiary])) {
      throw new Problem("اختر مقدم خدمة متاحًا للبيت المستفيد.");
    }
    description = clean(data, "description", "بيان الخدمة");
  }

  const amount = numeric(data, "amount", utility ? "قيمة الفاتورة" : "قيمة الخدمة", 2, 1);
  if (current) {
    const paid = Number(
      db.get<{ total: number }>(
        "SELECT COALESCE(SUM(amount), 0) AS total FROM service_payments WHERE charge_id = ?",
        [current.id],
      )?.total ?? 0,
    );
    if (amount < paid) {
      throw new Problem("القيمة الإجمالية لا يمكن أن تقل عن الدفعات المسجّلة.", 409);
    }
  }

  return [
    provider,
    validDate(data),
    description,
    beneficiary,
    amount,
    clean(data, "note", "الملاحظات", 500, false),
    utility,
    month,
    due,
    account,
  ];
}

export function paymentValues(
  db: LedgerDb,
  data: Record<string, unknown>,
  current: Row | undefined,
): unknown[] {
  const chargeId = recordId(data.charge_id);
  if (current && chargeId !== current.charge_id) {
    throw new Problem("الدفعة مرتبطة بالعملية الأصلية.");
  }
  const charge = db.get<{ amount: number }>("SELECT amount FROM service_charges WHERE id = ?", [chargeId]);
  if (!charge) {
    throw new Problem("العملية المطلوبة غير موجودة.", 404);
  }
  const amount = numeric(data, "amount", "مبلغ الدفعة", 2, 1);
  const otherPaid = Number(
    db.get<{ total: number }>(
      "SELECT COALESCE(SUM(amount), 0) AS total FROM service_payments WHERE charge_id = ? AND id != ?",
      [chargeId, current ? String(current.id) : ""],
    )?.total ?? 0,
  );
  if (otherPaid + amount > Number(charge.amount)) {
    throw new Problem("الدفعة أكبر من المتبقي. راجع المدفوع والمستحق.", 409);
  }
  return [
    chargeId,
    validDate(data),
    option(data, "payer", "البيت الدافع", OTHER),
    amount,
    clean(data, "note", "الملاحظات", 500, false),
  ];
}

function summarize(charges: Row[]) {
  const totals = { due: 0, paid: 0, remaining: 0, s: 0, h: 0 };
  for (const charge of charges) {
    const amt = Number(charge.amount);
    totals.due += amt;
    totals.paid += Number(charge.paid);
    totals.remaining += Number(charge.remaining);
    if (charge.beneficiary === "s") totals.s += amt;
    else if (charge.beneficiary === "h") totals.h += amt;
  }
  return totals;
}

export function serviceReport(
  db: LedgerDb,
  query: Record<string, unknown>,
  options: { utilities?: boolean; memberHouse?: string } = {},
) {
  const utilities = Boolean(options.utilities);
  const memberHouse = options.memberHouse ?? "";

  const base = periodFilters(query);
  const filters: Record<string, string> = {
    ...base,
    house: clean(query, "house", "البيت", 8, false),
  };
  if (filters.house !== "" && !Object.hasOwn(OTHER, filters.house)) {
    throw new Problem("اختر بيتًا صحيحًا.");
  }
  const [clauses, args] = dateScope(base);
  clauses.push(utilities ? "utility_kind IS NOT NULL" : "utility_kind IS NULL");
  if (filters.house) {
    clauses.push("beneficiary = ?");
    args.push(filters.house);
  }
  if (utilities) {
    filters.utility = clean(query, "utility", "نوع المرفق", 12, false);
    filters.billing_period = billingMonth(query, false);
    if (filters.utility !== "" && !Object.hasOwn(UTILITY_KINDS, filters.utility)) {
      throw new Problem("اختر نوع مرفق صحيحًا.");
    }
    if (filters.utility) {
      clauses.push("utility_kind = ?");
      args.push(filters.utility);
    }
    if (filters.billing_period) {
      clauses.push("billing_period = ?");
      args.push(filters.billing_period);
    }
  } else {
    filters.provider = clean(query, "provider", "مقدم الخدمة", 36, false);
    if (filters.provider) {
      clauses.push("provider_id = ?");
      args.push(recordId(filters.provider));
    }
  }
  const scope = ` WHERE ${clauses.join(" AND ")}`;

  const kinds: Record<string, string> = utilities
    ? { ...UTILITY_KINDS }
    : Object.fromEntries(
        db.all<{ id: string; name: string }>("SELECT id, name FROM service_types ORDER BY rowid").map((r) => [r.id, r.name]),
      );

  let providers: Row[] = [];
  if (!utilities) {
    let sql = "SELECT v.* FROM providers v";
    let providerArgs: unknown[] = [];
    if (memberHouse) {
      sql += ` WHERE v.house = ? OR (v.house = '' AND EXISTS (
        SELECT 1 FROM service_charges c WHERE c.provider_id = v.id AND c.beneficiary = ?))`;
      providerArgs = [memberHouse, memberHouse];
    } else if (filters.house) {
      sql += " WHERE v.house IN ('', ?)";
      providerArgs = [filters.house];
    }
    providers = db.all<Row>(`${sql} ORDER BY v.name, v.rowid`, providerArgs);
    if (memberHouse) {
      for (const provider of providers) {
        if (provider.house !== memberHouse) {
          provider.note = "";
          provider.read_only = true;
        }
      }
    }
  }

  const charges = db.all<Row>(
    `SELECT c.*, v.name AS provider_name, v.kind AS provider_kind
     FROM service_charges c LEFT JOIN providers v ON v.id = c.provider_id
     WHERE c.id IN (SELECT id FROM service_charges${scope})
     ORDER BY c.date DESC, c.rowid DESC`,
    args,
  );
  const payments = db.all<Row>(
    `SELECT p.* FROM service_payments p
     WHERE p.charge_id IN (SELECT id FROM service_charges${scope})
     ORDER BY p.date DESC, p.rowid DESC`,
    args,
  );

  const byCharge = new Map<string, Row[]>();
  const byProvider = new Map<string, Row[]>();
  const byPeriod = new Map<string, Row[]>();

  for (const payment of payments) {
    if (memberHouse && payment.payer !== memberHouse) {
      payment.note = "";
      payment.read_only = true;
    }
    const cid = String(payment.charge_id);
    let list = byCharge.get(cid);
    if (!list) {
      list = [];
      byCharge.set(cid, list);
    }
    list.push(payment);
  }

  for (const charge of charges) {
    const cid = String(charge.id);
    const chargePayments = byCharge.get(cid) ?? [];
    charge.payments = chargePayments;
    if (memberHouse && chargePayments.some((p) => p.payer !== memberHouse)) {
      charge.read_only = true;
    }
    const paid = chargePayments.reduce((sum, row) => sum + Number(row.amount), 0);
    charge.paid = paid;
    charge.remaining = Number(charge.amount) - paid;

    if (charge.provider_id) {
      const pid = String(charge.provider_id);
      let list = byProvider.get(pid);
      if (!list) {
        list = [];
        byProvider.set(pid, list);
      }
      list.push(charge);
    }
    const dateStr = String(charge.date);
    const label = filters.period === "day" ? dateStr : String(charge.billing_period || dateStr.slice(0, 7));
    let periodList = byPeriod.get(label);
    if (!periodList) {
      periodList = [];
      byPeriod.set(label, periodList);
    }
    periodList.push(charge);
  }

  const accounts = providers
    .filter((provider) => !filters.provider || filters.provider === provider.id)
    .map((provider) => ({
      ...provider,
      ...summarize(byProvider.get(String(provider.id)) ?? []),
    }));

  const periods = [...byPeriod.entries()]
    .sort(([a], [b]) => (a < b ? 1 : a > b ? -1 : 0))
    .map(([label, rows]) => ({ label, ...summarize(rows) }));

  return {
    filters,
    kinds,
    providers,
    accounts,
    charges,
    totals: summarize(charges),
    periods,
  };
}
