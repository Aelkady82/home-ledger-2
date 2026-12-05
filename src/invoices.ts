import type { LedgerDb, Row } from "./db.ts";
import {
  OTHER,
  PURCHASE_FIELDS,
  Problem,
  clean,
  formatInvoiceNumber,
  option,
  purchaseValues,
  recordId,
  validDate,
} from "./ledger.ts";

const HEADER_FIELDS = ["date", "store", "payer", "paid_by", "reference", "note", "house"] as const;

function invoiceLines(db: LedgerDb, key: string): Row[] {
  return db.all<Row>("SELECT * FROM purchases WHERE invoice_id = ? ORDER BY rowid", [key]);
}

function invoiceResponse(header: Row, lines: Row[]): Row {
  const total = lines.reduce((sum, line) => sum + Number(line.total), 0);
  return {
    ...header,
    invoice_number: formatInvoiceNumber(header.invoice_number),
    lines,
    total,
  };
}

function invoiceHeader(db: LedgerDb, key: string): Row | undefined {
  return db.get<Row>(
    `SELECT i.*, n.number AS invoice_number
     FROM purchase_invoices i JOIN purchase_invoice_numbers n ON n.invoice_id = i.id
     WHERE i.id = ?`,
    [key],
  );
}

export function invoiceDetails(db: LedgerDb, key: string, member = ""): Row {
  const header = invoiceHeader(db, key);
  if (!header || (member && header.house !== member)) {
    throw new Problem("الفاتورة غير متاحة في هذا السجل.", 404);
  }
  return invoiceResponse(header, invoiceLines(db, key));
}

function invoiceValues(
  db: LedgerDb,
  data: Record<string, unknown>,
  stored: Map<string, Row>,
  member: string,
): { header: Record<string, string>; normalized: Map<string, Record<string, unknown>> } {
  const header: Record<string, string> = {
    date: validDate(data),
    store: clean(data, "store", "المحل"),
    payer: option(data, "payer", "البيت الدافع", OTHER),
    paid_by: clean(data, "paid_by", "اسم الدافع", 100, false),
    reference: clean(data, "reference", "رقم إيصال المحل", 80, false),
    note: clean(data, "note", "ملاحظات الفاتورة", 500, false),
    house: "",
  };
  if (member && header.payer !== member) {
    throw new Problem("يمكن تسجيل الفاتورة من حساب البيت الحالي.", 403);
  }
  const lines = data.lines;
  if (!Array.isArray(lines) || lines.length === 0) {
    throw new Problem("أضف بندًا واحدًا على الأقل للفاتورة.");
  }
  const common = {
    date: header.date,
    store: header.store,
    payer: header.payer,
    paid_by: header.paid_by,
  };
  const normalized = new Map<string, Record<string, unknown>>();
  lines.forEach((rawLine, idx) => {
    const number = idx + 1;
    if (!rawLine || typeof rawLine !== "object" || Array.isArray(rawLine)) {
      throw new Problem(`تحقق من بيانات البند ${number}.`);
    }
    const lineObj = rawLine as Record<string, unknown>;
    try {
      const key = recordId(lineObj.id);
      if (
        normalized.has(key) ||
        (!stored.has(key) && db.get("SELECT 1 AS ok FROM purchases WHERE id = ?", [key]))
      ) {
        throw new Problem("معرّف البند مستخدم بالفعل.", 409);
      }
      const vals = purchaseValues(db, { ...lineObj, ...common }, stored.get(key));
      const mapped: Record<string, unknown> = {};
      PURCHASE_FIELDS.forEach((field, i) => {
        mapped[field] = vals[i];
      });
      if (member && mapped.beneficiary !== member) {
        throw new Problem("يمكن تسجيل البنود لصالح البيت الحالي فقط.", 403);
      }
      normalized.set(key, mapped);
    } catch (error) {
      if (error instanceof Problem) {
        throw new Problem(`البند ${number}، ${error.message}`, error.status);
      }
      throw error;
    }
  });
  const payer = header.payer;
  const allSameHouse = [...normalized.values()].every((line) => line.beneficiary === payer);
  header.house = allSameHouse ? payer : "";
  return { header, normalized };
}

export function changeInvoice(
  db: LedgerDb,
  key: string,
  method: "POST" | "PUT" | "DELETE",
  data: Record<string, unknown>,
  member = "",
): Row {
  return db.transaction(() => {
    const current = invoiceHeader(db, key);
    if (current && member && current.house !== member) {
      throw new Problem("الفاتورة غير متاحة في هذا السجل.", 404);
    }
    if (method !== "POST") {
      if (!current) {
        throw new Problem("الفاتورة غير موجودة.", 404);
      }
      const version = data.version;
      if (typeof version !== "number" || !Number.isInteger(version) || version !== current.version) {
        throw new Problem("تغيّرت الفاتورة بعد فتحها. حدّث الصفحة.", 409);
      }
    }
    if (method === "DELETE") {
      db.run("DELETE FROM purchases WHERE invoice_id = ?", [key]);
      db.run("DELETE FROM purchase_invoices WHERE id = ?", [key]);
      return {};
    }
    const storedRows = current ? invoiceLines(db, key) : [];
    const stored = new Map<string, Row>(storedRows.map((row) => [String(row.id), row]));
    const { header, normalized: lines } = invoiceValues(db, data, stored, member);

    if (current && method === "POST") {
      const sameHeader = HEADER_FIELDS.every((field) => current[field] === header[field]);
      const sameLines =
        stored.size === lines.size &&
        [...lines.entries()].every(([lineId, lineVals]) => {
          const existing = stored.get(lineId);
          return existing !== undefined && PURCHASE_FIELDS.every((field) => existing[field] === lineVals[field]);
        });
      if (sameHeader && sameLines) {
        return invoiceResponse(current, storedRows);
      }
      throw new Problem("تم حفظ فاتورة أخرى بهذا المعرّف. حدّث الصفحة.", 409);
    }

    if (current) {
      const sets = HEADER_FIELDS.map((field) => `${field} = ?`).join(", ");
      db.run(
        `UPDATE purchase_invoices SET ${sets}, version = version + 1 WHERE id = ?`,
        [...HEADER_FIELDS.map((field) => header[field]), key],
      );
    } else {
      const columns = ["id", ...HEADER_FIELDS].join(", ");
      const marks = new Array(HEADER_FIELDS.length + 1).fill("?").join(", ");
      db.run(
        `INSERT INTO purchase_invoices (${columns}) VALUES (${marks})`,
        [key, ...HEADER_FIELDS.map((field) => header[field])],
      );
      db.run("INSERT INTO purchase_invoice_numbers (invoice_id) VALUES (?)", [key]);
    }

    for (const storedId of stored.keys()) {
      if (!lines.has(storedId)) {
        db.run("DELETE FROM purchases WHERE id = ?", [storedId]);
      }
    }

    for (const [lineId, line] of lines.entries()) {
      const values = PURCHASE_FIELDS.map((field) => line[field]);
      if (stored.has(lineId)) {
        const sets = PURCHASE_FIELDS.map((field) => `${field} = ?`).join(", ");
        db.run(`UPDATE purchases SET ${sets}, version = version + 1 WHERE id = ?`, [...values, lineId]);
      } else {
        const columns = ["id", "invoice_id", ...PURCHASE_FIELDS].join(", ");
        const marks = new Array(PURCHASE_FIELDS.length + 2).fill("?").join(", ");
        db.run(`INSERT INTO purchases (${columns}) VALUES (${marks})`, [lineId, key, ...values]);
      }
    }

    return invoiceDetails(db, key, member);
  });
}
