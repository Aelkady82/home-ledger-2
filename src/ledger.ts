import fs from "node:fs";
import path from "node:path";
import type { LedgerDb, Row } from "./db.ts";
import { isIntegrityError } from "./db.ts";

export const HOUSES: Record<string, string> = { s: "بيت ستو", h: "بيتنا", shared: "مشترك" };
export const OTHER: Record<string, string> = { s: "h", h: "s" };
export const CAP = 999_999_999_999;

export const PURCHASE_CATEGORIES = [
  "بقالة", "جزار", "دواجن", "خضار وفاكهة", "مخبوزات", "ألبان وبيض",
  "أدوية", "أدوات نظافة", "أدوات شخصية",
] as const;

export const CATEGORY_RENAMES: Record<string, string> = {
  "البقالة": "بقالة",
  "مشروبات": "بقالة",
  "لحوم ومصنعات": "بقالة",
  "خضار": "خضار وفاكهة",
  "فاكهة": "خضار وفاكهة",
  "الأدوية": "أدوية",
  "الادوية": "أدوية",
  "ادوية": "أدوية",
  "منظفات": "أدوات نظافة",
  "ادوات نظافة": "أدوات نظافة",
  "عناية شخصية": "أدوات شخصية",
  "ادوات شخصية": "أدوات شخصية",
};

export const SHARED_SPLITS = {
  presets: { regular: [2500, 7500], meat: [1250, 8750] },
  meat_categories: ["جزار", "دواجن"],
  meat_words: [
    "لحم", "لحمه", "لحوم", "فراخ", "فرخه", "فرختين", "دجاج", "دجاجه", "بانيه",
    "كفته", "كبده", "سجق", "ستيك", "مفروم", "وراك", "اوراك", "جناحات", "دبابيس", "ريش",
  ],
  other_words: ["مرقه", "مرق", "شوربه", "نكهه", "بهارات", "تتبيله"],
} as const;

export const PURCHASE_FIELDS = [
  "date", "item", "category", "quantity_milli", "unit", "price", "total", "store",
  "payer", "paid_by", "beneficiary", "split_mode", "split_s", "split_h", "share_s",
  "share_h", "note",
] as const;

export const TRANSFER_FIELDS = ["date", "sender", "amount", "note"] as const;
export const INCOME_FIELDS = ["date", "source", "amount", "note"] as const;
export const OPENING_FIELDS = ["date", "amount", "note"] as const;

export const DEFAULT_SERVICE_TYPES: ReadonlyArray<readonly [string, string]> = [
  ["doctor", "دكتور"],
  ["caregiver", "جليسة"],
  ["nurse", "تمريض"],
  ["physiotherapy", "علاج طبيعي"],
];

export type RecordTable =
  | "purchases"
  | "transfers"
  | "incomes"
  | "opening_balances"
  | "providers"
  | "service_charges"
  | "service_payments";

export type FieldValidator = (db: LedgerDb, data: Record<string, unknown>, current: Row | undefined) => unknown[];

const DIGIT_MAP: Record<string, string> = {
  "٠": "0", "١": "1", "٢": "2", "٣": "3", "٤": "4",
  "٥": "5", "٦": "6", "٧": "7", "٨": "8", "٩": "9",
  "۰": "0", "۱": "1", "۲": "2", "۳": "3", "۴": "4",
  "۵": "5", "۶": "6", "۷": "7", "۸": "8", "۹": "9",
  "٫": ".",
};

export function translateDigits(value: string): string {
  return value.replace(/[٠-٩۰-۹٫]/g, (ch) => DIGIT_MAP[ch] ?? ch);
}

export class Problem extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = "Problem";
    this.status = status;
  }
}

export function initializeSchema(db: LedgerDb, dataDir: string): void {
  const schemaSql = fs.readFileSync(path.join(dataDir, "db.sql"), "utf-8");
  db.exec(schemaSql);
  db.transaction(() => {
    for (const [id, name] of DEFAULT_SERVICE_TYPES) {
      db.run("INSERT OR IGNORE INTO service_types (id, name) VALUES (?, ?)", [id, name]);
    }
    for (const name of PURCHASE_CATEGORIES) {
      db.run("INSERT OR IGNORE INTO purchase_categories (name) VALUES (?)", [name]);
    }
    db.exec("CREATE INDEX IF NOT EXISTS purchases_invoice ON purchases(invoice_id)");
    db.exec("CREATE INDEX IF NOT EXISTS service_charges_date ON service_charges(date)");
    db.exec("CREATE INDEX IF NOT EXISTS service_charges_provider ON service_charges(provider_id)");
    db.exec("CREATE INDEX IF NOT EXISTS service_charges_billing ON service_charges(billing_period)");
    db.run(`INSERT INTO purchase_invoice_numbers (invoice_id)
            SELECT i.id FROM purchase_invoices i
            WHERE NOT EXISTS (
              SELECT 1 FROM purchase_invoice_numbers n WHERE n.invoice_id = i.id
            )
            ORDER BY i.rowid`);

    if (!db.get("SELECT 1 AS ok FROM catalog LIMIT 1")) {
      const catalogRaw = fs.readFileSync(path.join(dataDir, "catalog.json"), "utf-8");
      const entries = JSON.parse(catalogRaw) as Array<[string, string, string, string | null, string, string]>;
      for (const entry of entries) {
        db.run(
          "INSERT INTO catalog (name, category, unit, suggested_quantity, beneficiary, note) VALUES (?, ?, ?, ?, ?, ?)",
          entry,
        );
      }
    }

    const activeCategories = new Set(purchaseCategories(db));
    for (const [oldName, newName] of Object.entries(CATEGORY_RENAMES)) {
      if (!activeCategories.has(oldName)) {
        db.run("UPDATE catalog SET category = ? WHERE category = ?", [newName, oldName]);
        db.run("UPDATE purchases SET category = ?, version = version + 1 WHERE category = ?", [newName, oldName]);
      }
    }
  });
}

export function clean(
  data: Record<string, unknown>,
  key: string,
  label: string,
  maxLength = 120,
  required = true,
): string {
  const raw = key in data ? data[key] : "";
  if (typeof raw !== "string") {
    throw new Problem(`تحقق من حقل ${label}.`);
  }
  const value = raw.trim();
  if ((required && !value) || value.length > maxLength) {
    throw new Problem(`تحقق من حقل ${label} (حتى ${maxLength} حرفًا).`);
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 32 && code !== 9 && code !== 10 && code !== 13) {
      throw new Problem(`تحقق من النص المدخل في حقل ${label}.`);
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        throw new Problem(`تحقق من النص المدخل في حقل ${label}.`);
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new Problem(`تحقق من النص المدخل في حقل ${label}.`);
    }
  }
  return value;
}

export function numeric(
  data: Record<string, unknown>,
  key: string,
  label: string,
  places = 2,
  minimum = 0,
  maximum = CAP,
): number {
  let raw = translateDigits(clean(data, key, label, 24));
  const negative = minimum < 0 && (raw.startsWith("-") || raw.startsWith("−"));
  if (negative) {
    raw = raw.slice(1);
  }
  const pattern = new RegExp(`^(?:[0-9]+(?:\\.[0-9]{1,${places}})?|\\.[0-9]{1,${places}})$`);
  if (!pattern.test(raw)) {
    throw new Problem(`أدخل قيمة صحيحة لحقل ${label} (حتى ${places} منازل عشرية).`);
  }
  const dot = raw.indexOf(".");
  const whole = dot === -1 ? raw : raw.slice(0, dot);
  const fraction = dot === -1 ? "" : raw.slice(dot + 1);
  const scale = 10n ** BigInt(places);
  let bigVal = BigInt(whole || "0") * scale + BigInt(fraction.padEnd(places, "0"));
  if (negative) {
    bigVal = -bigVal;
  }
  if (bigVal < BigInt(minimum) || bigVal > BigInt(maximum)) {
    throw new Problem(`قيمة ${label} خارج النطاق المسموح.`);
  }
  return Number(bigVal);
}

export function option(
  data: Record<string, unknown>,
  key: string,
  label: string,
  allowed: readonly string[] | Record<string, unknown>,
): string {
  const value = clean(data, key, label);
  const valid = Array.isArray(allowed) ? allowed.includes(value) : Object.hasOwn(allowed, value);
  if (!valid) {
    throw new Problem(`اختر قيمة صحيحة لحقل ${label}.`);
  }
  return value;
}

export function validDate(
  data: Record<string, unknown>,
  key = "date",
  label = "التاريخ",
  required = true,
): string {
  const value = translateDigits(clean(data, key, label, 10, required));
  if (!value) return "";
  const match = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(value);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const parsed = new Date(Date.UTC(year, month - 1, day));
    if (
      parsed.getUTCFullYear() === year &&
      parsed.getUTCMonth() === month - 1 &&
      parsed.getUTCDate() === day
    ) {
      return value;
    }
  }
  throw new Problem(`أدخل تاريخًا صحيحًا في حقل ${label}.`);
}

export function recordId(value: unknown): string {
  if (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)
  ) {
    return value;
  }
  throw new Problem("العملية المطلوبة غير صالحة.");
}

export function purchaseCategories(db: LedgerDb): string[] {
  return db.all<{ name: string }>("SELECT name FROM purchase_categories ORDER BY rowid").map((r) => r.name);
}

export function registeredPurchaseCategory(db: LedgerDb, name: string): string | undefined {
  const row = db.get<{ name: string }>("SELECT name FROM purchase_categories WHERE name = ?", [name]);
  return row ? row.name : CATEGORY_RENAMES[name];
}

export function createPurchaseCategory(
  db: LedgerDb,
  data: Record<string, unknown>,
): [{ name: string }, boolean] {
  const name = clean(data, "name", "اسم القسم", 60).split(/\s+/).join(" ");
  return db.transaction(() => {
    const res = db.run("INSERT OR IGNORE INTO purchase_categories (name) VALUES (?)", [name]);
    const saved = db.get<{ name: string }>("SELECT name FROM purchase_categories WHERE name = ?", [name]);
    return [saved ?? { name }, res.changes > 0];
  });
}

export function createCatalogItem(
  db: LedgerDb,
  data: Record<string, unknown>,
): [Row, boolean] {
  const name = clean(data, "name", "اسم الصنف");
  const category = registeredPurchaseCategory(db, clean(data, "category", "القسم", 60));
  if (!category) {
    throw new Problem("اختر قسمًا من أقسام المشتريات.");
  }
  const unit = clean(data, "unit", "الوحدة", 40);
  const quantityText = clean(data, "suggested_quantity", "الكمية المقترحة", 24, false);
  let quantity: string | null = null;
  if (quantityText) {
    const milli = numeric(data, "suggested_quantity", "الكمية المقترحة", 3, 1, 999_999_999);
    const whole = Math.floor(milli / 1000);
    const fraction = String(milli % 1000).padStart(3, "0").replace(/0+$/, "");
    quantity = fraction ? `${whole}.${fraction}` : String(whole);
  }
  const beneficiary = clean(data, "beneficiary", "البيت المقترح", 8, false);
  if (beneficiary !== "" && !Object.hasOwn(OTHER, beneficiary)) {
    throw new Problem("اختر بيتًا صحيحًا أو صنفًا عامًا.");
  }
  const note = clean(data, "note", "الملاحظات", 500, false);

  return db.transaction(() => {
    const current = db.get<Row>(
      "SELECT * FROM catalog WHERE name = ? COLLATE NOCASE AND beneficiary = ?",
      [name, beneficiary],
    );
    if (current) {
      if (
        current.category === category &&
        current.unit === unit &&
        current.suggested_quantity === quantity &&
        current.note === note
      ) {
        return [current, false];
      }
      throw new Problem(
        "فيه صنف بنفس الاسم لهذا الاختيار. استخدم الصنف الموجود أو اكتب اسمًا يميّز الصنف الجديد.",
        409,
      );
    }
    const inserted = db.run(
      "INSERT INTO catalog (name, category, unit, suggested_quantity, beneficiary, note) VALUES (?, ?, ?, ?, ?, ?)",
      [name, category, unit, quantity, beneficiary, note],
    );
    const row = db.get<Row>("SELECT * FROM catalog WHERE id = ?", [inserted.lastInsertRowid])!;
    return [row, true];
  });
}

export function defaultSharedSplit(item: string, category: string): "meat" | "regular" {
  if ((SHARED_SPLITS.meat_categories as readonly string[]).includes(category)) {
    return "meat";
  }
  const plain = item
    .normalize("NFKC")
    .replace(/[\u0640\u064b-\u065f\u0670]/g, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ة/g, "ه");
  const matches = plain.match(/[ء-غف-ي]+/g) ?? [];
  const words = new Set(matches.map((w) => (w.startsWith("ال") ? w.slice(2) : w)));
  const hasMeat = (SHARED_SPLITS.meat_words as readonly string[]).some((w) => words.has(w));
  const hasOther = (SHARED_SPLITS.other_words as readonly string[]).some((w) => words.has(w));
  return hasMeat && !hasOther ? "meat" : "regular";
}

function sharedSplit(
  data: Record<string, unknown>,
  item: string,
  category: string,
  total: number,
  current: Row | undefined,
): [string, number, number] {
  let rule = clean(data, "split_rule", "قاعدة التقسيم", 12, false);
  const unspecified = !rule && !data.split_mode;
  const preserve = Boolean(unspecified && current && current.beneficiary === "shared");
  if (rule === "auto" || (unspecified && !preserve)) {
    rule = defaultSharedSplit(item, category);
  }
  if (rule === "regular" || rule === "meat") {
    const [partS, partH] = SHARED_SPLITS.presets[rule];
    return ["percent", partS, partH];
  }
  if (rule !== "" && rule !== "manual") {
    throw new Problem("اختر قاعدة صحيحة لتقسيم المصروف.");
  }
  const mode = preserve
    ? String(current!.split_mode)
    : option(data, "split_mode", "طريقة التقسيم", ["percent", "amount"]);
  const maximum = mode === "percent" ? 10000 : total;
  const partS = preserve ? Number(current!.split_s) : numeric(data, "split_s", "حصة بيت ستو", 2, 0, maximum);
  const partH = preserve ? Number(current!.split_h) : numeric(data, "split_h", "حصة بيتنا", 2, 0, maximum);
  if (partS + partH !== maximum) {
    throw new Problem(
      mode === "percent"
        ? "مجموع النسب يجب أن يساوي ١٠٠٪."
        : "مجموع الحصتين يجب أن يساوي إجمالي الشراء.",
    );
  }
  if ((mode === "percent" || total > 0) && Math.min(partS, partH) === 0) {
    throw new Problem("أدخل حصة لكل بيت أو اختر بيتًا واحدًا كمستفيد.");
  }
  return [mode, partS, partH];
}

export function purchaseValues(
  db: LedgerDb,
  data: Record<string, unknown>,
  current: Row | undefined,
): unknown[] {
  const item = clean(data, "item", "الصنف");
  const rawCategory = clean(data, "category", "القسم", 60);
  const registered = registeredPurchaseCategory(db, rawCategory);
  if (!registered && (!current || rawCategory !== current.category)) {
    throw new Problem("اختر قسمًا من أقسام المشتريات.");
  }
  const category = registered ?? rawCategory;
  const quantity = numeric(data, "quantity", "الكمية", 3, 1, 999_999_999);
  const price = numeric(data, "price", "سعر الوحدة");
  const totalBig = (BigInt(quantity) * BigInt(price) + 500n) / 1000n;
  if (totalBig > BigInt(CAP)) {
    throw new Problem("إجمالي الشراء أكبر من الحد المسموح.");
  }
  const total = Number(totalBig);
  const beneficiary = option(data, "beneficiary", "البيت المستفيد", HOUSES);
  let mode = "";
  let partS: number | null = null;
  let partH: number | null = null;
  let shareS = beneficiary === "s" ? total : 0;
  if (beneficiary === "shared") {
    [mode, partS, partH] = sharedSplit(data, item, category, total, current);
    shareS =
      mode === "percent"
        ? Number((BigInt(total) * BigInt(partS) + 5000n) / 10000n)
        : partS;
  }
  return [
    validDate(data),
    item,
    category,
    quantity,
    clean(data, "unit", "الوحدة", 40),
    price,
    total,
    clean(data, "store", "المحل"),
    option(data, "payer", "البيت الدافع", OTHER),
    clean(data, "paid_by", "اسم الدافع", 100, false),
    beneficiary,
    mode,
    partS,
    partH,
    shareS,
    total - shareS,
    clean(data, "note", "الملاحظات", 500, false),
  ];
}

export function transferValues(_db: LedgerDb, data: Record<string, unknown>): unknown[] {
  return [
    validDate(data),
    option(data, "sender", "البيت المحوّل", OTHER),
    numeric(data, "amount", "مبلغ التحويل", 2, 1),
    clean(data, "note", "الملاحظات", 500, false),
  ];
}

export function incomeValues(_db: LedgerDb, data: Record<string, unknown>): unknown[] {
  return [
    validDate(data),
    clean(data, "source", "مصدر الدخل"),
    numeric(data, "amount", "المبلغ المستلم", 2, 1),
    clean(data, "note", "الملاحظات", 500, false),
  ];
}

export function openingValues(_db: LedgerDb, data: Record<string, unknown>): unknown[] {
  return [
    validDate(data),
    numeric(data, "amount", "الرصيد الافتتاحي", 2, -CAP),
    clean(data, "note", "الملاحظات", 500, false),
  ];
}

export function canUseProvider(db: LedgerDb, provider: string, house: string): boolean {
  return Boolean(
    db.get(
      `SELECT 1 AS ok FROM providers v WHERE v.id = ? AND (
         v.house = ? OR (v.house = '' AND EXISTS (
           SELECT 1 FROM service_charges c WHERE c.provider_id = v.id AND c.beneficiary = ?
         )))`,
      [provider, house, house],
    ),
  );
}

function restrictChange(
  db: LedgerDb,
  table: RecordTable,
  house: string,
  current: Row | undefined,
  method: string,
  data: Record<string, unknown>,
): Record<string, unknown> {
  if (table === "transfers" || (house !== "s" && (table === "incomes" || table === "opening_balances"))) {
    throw new Problem("العملية متاحة للحساب الرئيسي أو البيت المختص.", 403);
  }
  const checksMap: Partial<Record<RecordTable, readonly string[]>> = {
    purchases: ["payer", "beneficiary"],
    providers: ["house"],
    service_charges: ["beneficiary"],
    service_payments: ["payer"],
  };
  const checks = checksMap[table] ?? [];
  if (current && checks.some((key) => current[key] !== house)) {
    throw new Problem("العملية غير موجودة في سجل هذا البيت.", 404);
  }
  if (
    current &&
    table === "service_charges" &&
    db.get("SELECT 1 AS ok FROM service_payments WHERE charge_id = ? AND payer != ?", [current.id, house])
  ) {
    throw new Problem("تعديل العملية المشتركة متاح للحساب الرئيسي.", 403);
  }
  if (table === "service_payments") {
    const chargeId = current ? String(current.charge_id) : recordId(data.charge_id);
    if (!db.get("SELECT 1 AS ok FROM service_charges WHERE id = ? AND beneficiary = ?", [chargeId, house])) {
      throw new Problem("العملية غير موجودة في سجل هذا البيت.", 404);
    }
  }
  if (method === "DELETE") return data;
  let nextData = data;
  if (table === "providers") {
    nextData = { ...data, house };
  }
  for (const key of checks) {
    if (nextData[key] !== house) {
      throw new Problem("يمكن تسجيل العمليات لصالح البيت الحالي ومن حسابه.", 403);
    }
  }
  if (table === "service_charges" && !nextData.utility_kind) {
    const provider = recordId(nextData.provider_id);
    if (!canUseProvider(db, provider, house)) {
      throw new Problem("مقدم الخدمة غير موجود لهذا البيت.", 404);
    }
  }
  return nextData;
}

export function changeRecord(
  db: LedgerDb,
  table: RecordTable,
  fields: readonly string[],
  validator: FieldValidator,
  key: string,
  method: "POST" | "PUT" | "DELETE",
  rawData: Record<string, unknown>,
  house = "",
): Row {
  return db.transaction(() => {
    const current = db.get<Row>(`SELECT * FROM ${table} WHERE id = ?`, [key]);
    const data = house ? restrictChange(db, table, house, current, method, rawData) : rawData;
    if (current && table === "purchases" && current.invoice_id) {
      throw new Problem("هذا البند مرتبط بفاتورة. افتح فاتورة الطلبات لتعديله.", 409);
    }
    if (method === "POST") {
      const values = validator(db, data, current);
      if (current) {
        const same = fields.every((field, i) => current[field] === values[i]);
        if (same) return current;
        throw new Problem("تم حفظ عملية أخرى بهذا المعرّف. حدّث الصفحة.", 409);
      }
      const columns = ["id", ...fields].join(",");
      const marks = new Array(fields.length + 1).fill("?").join(",");
      db.run(`INSERT INTO ${table} (${columns}) VALUES (${marks})`, [key, ...values]);
    } else {
      if (!current) {
        if (method === "DELETE") return {};
        throw new Problem("العملية غير موجودة.", 404);
      }
      const version = data.version;
      if (typeof version !== "number" || !Number.isInteger(version) || version !== current.version) {
        throw new Problem("تغيّرت العملية منذ فتحها. أغلق النموذج وحدّث الصفحة.", 409);
      }
      if (method === "DELETE") {
        try {
          db.run(`DELETE FROM ${table} WHERE id = ?`, [key]);
        } catch (error) {
          if (isIntegrityError(error)) {
            throw new Problem("العملية مرتبطة بسجلات أخرى. صحّح السجلات المرتبطة أولًا.", 409);
          }
          throw error;
        }
        return {};
      }
      const values = validator(db, data, current);
      const sets = fields.map((field) => `${field} = ?`).join(",");
      db.run(`UPDATE ${table} SET ${sets}, version = version + 1 WHERE id = ?`, [...values, key]);
    }
    return db.get<Row>(`SELECT * FROM ${table} WHERE id = ?`, [key])!;
  });
}

export interface PeriodFilters {
  from: string;
  to: string;
  period: string;
}

export function periodFilters(query: Record<string, unknown>): PeriodFilters {
  const result: PeriodFilters = {
    from: validDate(query, "from", "من تاريخ", false),
    to: validDate(query, "to", "إلى تاريخ", false),
    period: clean(query, "period", "الفترة", 8, false) || "month",
  };
  if (result.from && result.to && result.from > result.to) {
    throw new Problem("تاريخ البداية يجب أن يسبق تاريخ النهاية أو يساويه.");
  }
  if (result.period !== "day" && result.period !== "month") {
    throw new Problem("اختر التجميع اليومي أو الشهري.");
  }
  return result;
}

export function dateScope(filters: { from: string; to: string }): [string[], unknown[]] {
  const clauses: string[] = [];
  const args: unknown[] = [];
  if (filters.from) {
    clauses.push("date >= ?");
    args.push(filters.from);
  }
  if (filters.to) {
    clauses.push("date <= ?");
    args.push(filters.to);
  }
  return [clauses, args];
}

export function formatInvoiceNumber(number: unknown): string | null {
  if (number === null || number === undefined) return null;
  return `INV-${String(Number(number)).padStart(4, "0")}`;
}

export function parseInvoiceNumber(query: Record<string, unknown>): number | null {
  const raw = translateDigits(clean(query, "invoice_number", "رقم الفاتورة", 24, false)).toUpperCase();
  if (!raw) return null;
  const match = /^(?:INV-)?([0-9]+)$/.exec(raw);
  const num = match ? Number(match[1]) : 0;
  if (!Number.isSafeInteger(num) || num < 1) {
    throw new Problem("اكتب رقم الفاتورة مثل INV-0001 أو 1.");
  }
  return num;
}

export function purchaseFilters(db: LedgerDb, query: Record<string, unknown>) {
  const base = periodFilters(query);
  const result = {
    ...base,
    house: clean(query, "house", "البيت", 8, false),
    category: clean(query, "category", "القسم", 60, false),
    item: clean(query, "item", "الصنف", 120, false),
    store: clean(query, "store", "المحل", 120, false),
    payer: clean(query, "payer", "البيت الدافع", 8, false),
    invoice_number: "",
  };
  if (
    (result.house !== "" && !Object.hasOwn(HOUSES, result.house)) ||
    (result.payer !== "" && !Object.hasOwn(OTHER, result.payer))
  ) {
    throw new Problem("اختر بيتًا صحيحًا.");
  }
  if (result.category) {
    result.category = registeredPurchaseCategory(db, result.category) ?? result.category;
  }
  return result;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function purchaseReport(
  db: LedgerDb,
  query: Record<string, unknown>,
  memberHouse = "",
) {
  const f = purchaseFilters(db, query);
  const invoiceNumber = parseInvoiceNumber(query);
  f.invoice_number = formatInvoiceNumber(invoiceNumber) ?? "";
  const [clauses, args] = dateScope(f);

  const filterClauses: Array<[keyof typeof f, string]> = [
    ["category", "category = ?"],
    ["payer", "payer = ?"],
    ["item", "instr(item, ?) > 0"],
    ["store", "instr(store, ?) > 0"],
  ];
  for (const [key, clause] of filterClauses) {
    if (f[key]) {
      clauses.push(clause);
      args.push(f[key]);
    }
  }
  if (invoiceNumber !== null) {
    clauses.push("p.invoice_id = (SELECT invoice_id FROM purchase_invoice_numbers WHERE number = ?)");
    args.push(invoiceNumber);
    if (memberHouse) {
      clauses.push("p.invoice_id IN (SELECT id FROM purchase_invoices WHERE house = ?)");
      args.push(memberHouse);
    }
  }
  if (memberHouse && (f.store || f.payer)) {
    clauses.push("beneficiary != 'shared'");
  }
  if (f.house === "shared") {
    clauses.push("beneficiary = 'shared'");
  } else if (f.house) {
    clauses.push("beneficiary IN (?, 'shared')");
    args.push(f.house);
  }
  const where = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
  const rows = db.all<Row>(
    `SELECT p.*,
       (SELECT i.house FROM purchase_invoices i WHERE i.id = p.invoice_id) AS invoice_house,
       (SELECT i.reference FROM purchase_invoices i WHERE i.id = p.invoice_id) AS invoice_reference,
       (SELECT n.number FROM purchase_invoice_numbers n WHERE n.invoice_id = p.invoice_id) AS invoice_number
     FROM purchases p${where} ORDER BY date DESC, rowid DESC`,
    args,
  );

  const groups: Record<"period" | "category" | "item" | "store", Map<string, [number, number, number]>> = {
    period: new Map(),
    category: new Map(),
    item: new Map(),
    store: new Map(),
  };
  const totals = { s: 0, h: 0, total: 0, shared: 0, count: rows.length };

  for (const row of rows) {
    const invoiceHouse = row.invoice_house;
    delete row.invoice_house;
    if (row.invoice_id) {
      const editable = !memberHouse || invoiceHouse === memberHouse;
      row.invoice_editable = editable;
      if (!editable) {
        row.invoice_reference = null;
        row.invoice_number = null;
      }
    }
    row.invoice_number = formatInvoiceNumber(row.invoice_number);
    const s = f.house === "h" ? 0 : Number(row.share_s);
    const h = f.house === "s" ? 0 : Number(row.share_h);
    row.scoped_total = s + h;
    totals.s += s;
    totals.h += h;
    totals.total += s + h;
    if (row.beneficiary === "shared") {
      totals.shared += s + h;
    }
    if (memberHouse && row.beneficiary === "shared") {
      Object.assign(row, {
        total: s + h,
        share_s: s,
        share_h: h,
        quantity_milli: null,
        price: null,
        unit: "",
        store: "",
        paid_by: "",
        payer: "",
        note: "",
        split_mode: "",
        split_s: null,
        split_h: null,
        read_only: true,
      });
    } else if (memberHouse && row.payer !== memberHouse) {
      Object.assign(row, { paid_by: "", read_only: true });
    }

    const rowDate = String(row.date);
    const periodLabel = f.period === "day" ? rowDate : rowDate.slice(0, 7);
    const groupEntries: Array<["period" | "category" | "item" | "store", string]> = [
      ["period", periodLabel],
      ["category", String(row.category)],
      ["item", String(row.item)],
      ["store", String(row.store || "غير معروض")],
    ];
    for (const [key, label] of groupEntries) {
      let bucket = groups[key].get(label);
      if (!bucket) {
        bucket = [0, 0, 0];
        groups[key].set(label, bucket);
      }
      bucket[0] += s;
      bucket[1] += h;
      bucket[2] += 1;
    }
  }

  const grouped = (key: "period" | "category" | "item" | "store") => {
    const data = [...groups[key].entries()].map(([label, [s, h, count]]) => ({
      label,
      s,
      h,
      total: s + h,
      count,
    }));
    if (key === "period") {
      return data.sort((a, b) => compareStrings(b.label, a.label));
    }
    return data.sort((a, b) => (b.total - a.total) || compareStrings(a.label, b.label));
  };

  return {
    filters: f,
    totals,
    purchases: rows,
    groups: {
      period: grouped("period"),
      category: grouped("category"),
      item: grouped("item"),
      store: grouped("store"),
    },
  };
}

export function cashPosition(db: LedgerDb, opening: Row | undefined, asOf: string) {
  if (!opening || String(opening.date) > asOf) return null;
  const dates = [String(opening.date), asOf];
  const received = Number(
    db.get<{ total: number }>("SELECT COALESCE(SUM(amount), 0) AS total FROM incomes WHERE date BETWEEN ? AND ?", dates)?.total ?? 0,
  );
  const paid = Number(
    db.get<{ total: number }>("SELECT COALESCE(SUM(total), 0) AS total FROM purchases WHERE payer = 's' AND date BETWEEN ? AND ?", dates)?.total ?? 0,
  );
  const paymentRows = db.all<{ is_bill: number; total: number }>(
    `SELECT (c.utility_kind IS NOT NULL) AS is_bill, SUM(p.amount) AS total
     FROM service_payments p JOIN service_charges c ON c.id = p.charge_id
     WHERE p.payer = 's' AND p.date BETWEEN ? AND ? GROUP BY is_bill`,
    dates,
  );
  let servicePaid = 0;
  let utilityPaid = 0;
  for (const row of paymentRows) {
    if (Number(row.is_bill) === 1) utilityPaid = Number(row.total ?? 0);
    else servicePaid = Number(row.total ?? 0);
  }
  const transferRows = db.all<{ sender: string; total: number }>(
    "SELECT sender, SUM(amount) AS total FROM transfers WHERE date BETWEEN ? AND ? GROUP BY sender",
    dates,
  );
  let incoming = 0;
  let outgoing = 0;
  for (const row of transferRows) {
    if (row.sender === "h") incoming = Number(row.total ?? 0);
    if (row.sender === "s") outgoing = Number(row.total ?? 0);
  }
  return {
    as_of: asOf,
    received,
    paid,
    service_paid: servicePaid,
    utility_paid: utilityPaid,
    incoming,
    outgoing,
    balance: Number(opening.amount) + received - paid - servicePaid - utilityPaid + incoming - outgoing,
  };
}

export function incomeReport(db: LedgerDb, query: Record<string, unknown>, asOf: string) {
  const f = periodFilters(query);
  const [clauses, args] = dateScope(f);
  const scope = clauses.length ? clauses.join(" AND ") : "1 = 1";
  const entries = db.all<Row>(`SELECT * FROM incomes WHERE ${scope} ORDER BY date DESC, rowid DESC`, args);
  const periodExpr = f.period === "day" ? "date" : "substr(date, 1, 7)";

  const expenseByPeriod = new Map<string, number>();
  for (const row of db.all<{ label: string; total: number }>(
    `SELECT ${periodExpr} AS label, SUM(share_s) AS total FROM purchases
     WHERE beneficiary IN ('s', 'shared') AND ${scope} GROUP BY ${periodExpr}`,
    args,
  )) {
    expenseByPeriod.set(row.label, Number(row.total ?? 0));
  }
  for (const row of db.all<{ label: string; total: number }>(
    `SELECT ${periodExpr} AS label, SUM(amount) AS total FROM service_charges
     WHERE beneficiary = 's' AND ${scope} GROUP BY ${periodExpr}`,
    args,
  )) {
    expenseByPeriod.set(row.label, (expenseByPeriod.get(row.label) ?? 0) + Number(row.total ?? 0));
  }

  const incomeByPeriod = new Map<string, number>();
  const sources = new Map<string, number>();
  for (const entry of entries) {
    const label = f.period === "day" ? String(entry.date) : String(entry.date).slice(0, 7);
    const amt = Number(entry.amount);
    incomeByPeriod.set(label, (incomeByPeriod.get(label) ?? 0) + amt);
    const src = String(entry.source);
    sources.set(src, (sources.get(src) ?? 0) + amt);
  }

  const figures = (income: number, expense: number) => ({ income, expense, net: income - expense });
  const allLabels = new Set([...incomeByPeriod.keys(), ...expenseByPeriod.keys()]);
  const periods = [...allLabels]
    .sort((a, b) => compareStrings(b, a))
    .map((label) => ({
      label,
      ...figures(incomeByPeriod.get(label) ?? 0, expenseByPeriod.get(label) ?? 0),
    }));

  const opening = db.get<Row>("SELECT * FROM opening_balances WHERE id = 's'");
  const totalIncome = [...incomeByPeriod.values()].reduce((acc, v) => acc + v, 0);
  const totalExpense = [...expenseByPeriod.values()].reduce((acc, v) => acc + v, 0);

  return {
    filters: f,
    entries,
    periods,
    sources: [...sources.entries()]
      .map(([label, amount]) => ({ label, amount }))
      .sort((a, b) => (b.amount - a.amount) || compareStrings(a.label, b.label)),
    totals: figures(totalIncome, totalExpense),
    opening: opening ?? null,
    cash: cashPosition(db, opening, asOf),
  };
}

export function financialReport(db: LedgerDb, memberHouse = "") {
  const account: Record<string, { paid: number; share: number; sent: number; received: number; for_other: number }> = {
    s: { paid: 0, share: 0, sent: 0, received: 0, for_other: 0 },
    h: { paid: 0, share: 0, sent: 0, received: 0, for_other: 0 },
  };
  for (const row of db.all<{ payer: string; paid: number; s: number; h: number }>(
    "SELECT payer, SUM(total) AS paid, SUM(share_s) AS s, SUM(share_h) AS h FROM purchases GROUP BY payer",
  )) {
    const payer = row.payer;
    account[payer].paid = Number(row.paid ?? 0);
    account[payer].for_other = Number(OTHER[payer] === "s" ? row.s : row.h);
    account.s.share += Number(row.s ?? 0);
    account.h.share += Number(row.h ?? 0);
  }
  for (const row of db.all<{ payer: string; beneficiary: string; paid: number }>(
    `SELECT p.payer, c.beneficiary, SUM(p.amount) AS paid
     FROM service_payments p JOIN service_charges c ON c.id = p.charge_id
     GROUP BY p.payer, c.beneficiary`,
  )) {
    const paid = Number(row.paid ?? 0);
    account[row.payer].paid += paid;
    account[row.beneficiary].share += paid;
    if (row.payer !== row.beneficiary) {
      account[row.payer].for_other += paid;
    }
  }
  const transfers = db.all<Row>("SELECT * FROM transfers ORDER BY date DESC, rowid DESC");
  for (const row of transfers) {
    const sender = String(row.sender);
    const recipient = OTHER[sender];
    const amt = Number(row.amount);
    row.recipient = recipient;
    account[sender].sent += amt;
    account[recipient].received += amt;
    if (memberHouse) {
      row.note = "";
    }
  }
  const s = account.s;
  const balance = s.paid - s.share + s.sent - s.received;
  const visibleAccounts = memberHouse ? { [memberHouse]: account[memberHouse] } : account;
  return {
    accounts: visibleAccounts,
    amount: Math.abs(balance),
    debtor: balance > 0 ? "h" : balance < 0 ? "s" : "",
    creditor: balance > 0 ? "s" : balance < 0 ? "h" : "",
    transfers,
  };
}
