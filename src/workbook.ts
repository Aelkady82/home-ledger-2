import JSZip from "jszip";
import { HOUSES } from "./ledger.ts";
import type { Row } from "./db.ts";

const NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PKG = "http://schemas.openxmlformats.org/package/2006/relationships";
const INVALID_XML = /[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd]/gu;

export type CellValue = string | number;
export type SheetTuple = [string, CellValue[][]];

function escapeXml(value: string, quoteAttr = false): string {
  let out = value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  if (quoteAttr) out = out.replace(/"/g, "&quot;");
  return out;
}

function columnName(index: number): string {
  let n = index;
  let result = "";
  while (n > 0) {
    const digit = (n - 1) % 26;
    n = Math.floor((n - 1) / 26);
    result = String.fromCharCode(65 + digit) + result;
  }
  return result;
}

function renderCell(value: CellValue, ref: string, header: boolean): string {
  const style = header ? ' s="1"' : "";
  if (typeof value === "number" && Number.isFinite(value)) {
    return `<c r="${ref}"${style}><v>${value}</v></c>`;
  }
  const safe = escapeXml(String(value).replace(INVALID_XML, ""));
  return `<c r="${ref}" t="inlineStr"${style}><is><t xml:space="preserve">${safe}</t></is></c>`;
}

export async function buildWorkbook(sheets: SheetTuple[]): Promise<Buffer> {
  const zip = new JSZip();
  const sheetList: string[] = [];
  const overrides: string[] = [];
  const relationships: string[] = [];

  sheets.forEach(([name, rows], idx) => {
    const i = idx + 1;
    sheetList.push(`<sheet name="${escapeXml(name, true)}" sheetId="${i}" r:id="rId${i}"/>`);
    overrides.push(
      `<Override PartName="/xl/worksheets/sheet${i}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
    );
    relationships.push(`<Relationship Id="rId${i}" Type="${REL}/worksheet" Target="worksheets/sheet${i}.xml"/>`);

    const count = rows[0]?.length ?? 1;
    const layout =
      '<sheetViews><sheetView rightToLeft="1" workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>';
    const parts: string[] = [
      `<worksheet xmlns="${NS}">${layout}<cols><col min="1" max="${count}" width="21" customWidth="1"/></cols><sheetData>`,
    ];
    rows.forEach((row, rIdx) => {
      const rowNum = rIdx + 1;
      const cells = row.map((val, cIdx) => renderCell(val, `${columnName(cIdx + 1)}${rowNum}`, rowNum === 1)).join("");
      parts.push(`<row r="${rowNum}">${cells}</row>`);
    });
    parts.push(`</sheetData><autoFilter ref="A1:${columnName(count)}${Math.max(1, rows.length)}"/></worksheet>`);
    zip.file(`xl/worksheets/sheet${i}.xml`, parts.join(""));
  });

  zip.file(
    "xl/workbook.xml",
    `<workbook xmlns="${NS}" xmlns:r="${REL}"><bookViews><workbookView/></bookViews><sheets>${sheetList.join("")}</sheets></workbook>`,
  );
  relationships.push(`<Relationship Id="styles" Type="${REL}/styles" Target="styles.xml"/>`);
  zip.file("xl/_rels/workbook.xml.rels", `<Relationships xmlns="${PKG}">${relationships.join("")}</Relationships>`);
  zip.file(
    "_rels/.rels",
    `<Relationships xmlns="${PKG}"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
  );
  zip.file(
    "[Content_Types].xml",
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
      overrides.join("") +
      "</Types>",
  );
  zip.file(
    "xl/styles.xml",
    `<styleSheet xmlns="${NS}">
      <fonts count="2"><font><sz val="11"/><name val="Arial"/></font><font><b/><color rgb="FFFFFFFF"/><sz val="11"/><name val="Arial"/></font></fonts>
      <fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF174A3A"/><bgColor indexed="64"/></patternFill></fill></fills>
      <borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
      <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
      <cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/></cellXfs>
      <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
    </styleSheet>`,
  );

  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

export function csvBytes(rows: CellValue[][]): Buffer {
  const lines = rows.map((row) =>
    row
      .map((val) => {
        let str = String(val);
        if (
          typeof val === "string" &&
          (/^[=+\-@]/.test(str.trimStart()) || /^[\t\r\n]/.test(str))
        ) {
          str = `'${str}`;
        }
        return `"${str.replace(/"/g, '""')}"`;
      })
      .join(","),
  );
  return Buffer.from(`\uFEFF${lines.join("\r\n")}\r\n`, "utf-8");
}

function amount(value: unknown): number {
  return Number(value ?? 0) / 100;
}

export function reportSheets(report: {
  filters: Record<string, string>;
  totals: Record<string, number>;
  purchases: Row[];
  groups: Record<string, Array<{ label: string; s: number; h: number; total: number; count: number }>>;
}): SheetTuple[] {
  const splitLabels: Record<string, string> = { "": "", percent: "نسبة", amount: "مبلغ" };
  const columns: CellValue[] = [
    "التاريخ", "الصنف", "القسم", "الكمية", "الوحدة", "سعر الوحدة (ج.م)", "الإجمالي (ج.م)",
    "المحل", "البيت الدافع", "اسم الدافع", "المستفيد", "طريقة التقسيم", "نسبة بيت ستو ٪",
    "نسبة بيتنا ٪", "حصة بيت ستو (ج.م)", "حصة بيتنا (ج.م)", "القيمة ضمن التقرير (ج.م)", "ملاحظات",
    "رقم الفاتورة", "رقم إيصال المحل",
  ];
  const first: CellValue[][] = [columns];
  for (const p of report.purchases) {
    first.push([
      String(p.date),
      String(p.item),
      String(p.category),
      p.quantity_milli !== null && p.quantity_milli !== undefined ? Number(p.quantity_milli) / 1000 : "",
      String(p.unit ?? ""),
      p.price !== null && p.price !== undefined ? amount(p.price) : "",
      amount(p.total),
      String(p.store ?? ""),
      HOUSES[String(p.payer ?? "")] ?? "",
      String(p.paid_by ?? ""),
      HOUSES[String(p.beneficiary)] ?? "",
      splitLabels[String(p.split_mode ?? "")] ?? "",
      p.split_mode === "percent" ? amount(p.split_s) : "",
      p.split_mode === "percent" ? amount(p.split_h) : "",
      amount(p.share_s),
      amount(p.share_h),
      amount(p.scoped_total),
      String(p.note ?? ""),
      String(p.invoice_number ?? ""),
      String(p.invoice_reference ?? ""),
    ]);
  }

  const { totals, filters: f } = report;
  const summary: CellValue[][] = [
    ["البند", "القيمة"],
    ["من تاريخ", f.from || "الكل"],
    ["إلى تاريخ", f.to || "الكل"],
    ["المستفيد", HOUSES[f.house] ?? "الكل"],
    ["البيت الدافع", HOUSES[f.payer] ?? "الكل"],
    ["القسم", f.category || "الكل"],
    ["الصنف يتضمن", f.item || "الكل"],
    ["المحل يتضمن", f.store || "الكل"],
    ["رقم الفاتورة", f.invoice_number || "الكل"],
    ["عدد المشتريات", totals.count],
    ["إجمالي التقرير (ج.م)", amount(totals.total)],
    ["بيت ستو (ج.م)", amount(totals.s)],
    ["بيتنا (ج.م)", amount(totals.h)],
    ["حصة المصروف المشترك (ج.م)", amount(totals.shared)],
  ];

  const sheets: SheetTuple[] = [
    ["المشتريات", first],
    ["ملخص التقرير", summary],
  ];
  const groupMeta: Array<[string, string]> = [
    ["period", f.period === "day" ? "حسب اليوم" : "حسب الشهر"],
    ["category", "حسب القسم"],
    ["item", "حسب الصنف"],
    ["store", "حسب المحل"],
  ];
  for (const [key, title] of groupMeta) {
    const rows: CellValue[][] = [[title, "بيت ستو (ج.م)", "بيتنا (ج.م)", "الإجمالي (ج.م)", "عدد المشتريات"]];
    for (const r of report.groups[key]) {
      rows.push([r.label, amount(r.s), amount(r.h), amount(r.total), r.count]);
    }
    sheets.push([title, rows]);
  }
  return sheets;
}

export function settlementSheets(finance: {
  accounts: Record<string, { paid: number; share: number; sent: number; received: number; for_other: number }>;
  amount: number;
  debtor: string;
  creditor: string;
  transfers: Row[];
}): SheetTuple[] {
  const rows: CellValue[][] = [["التاريخ", "من", "إلى", "المبلغ (ج.م)", "ملاحظات"]];
  for (const t of finance.transfers) {
    rows.push([
      String(t.date),
      HOUSES[String(t.sender)],
      HOUSES[String(t.recipient)],
      amount(t.amount),
      String(t.note ?? ""),
    ]);
  }
  const balance: CellValue[][] = [
    ["البند", "القيمة"],
    ["المتبقي (ج.م)", amount(finance.amount)],
    ["على", HOUSES[finance.debtor] ?? "لا يوجد"],
    ["لصالح", HOUSES[finance.creditor] ?? "لا يوجد"],
  ];
  const accounts: CellValue[][] = [[
    "البيت", "المدفوع الفعلي (ج.م)", "حصة المصروفات المدفوعة (ج.م)",
    "مدفوع للبيت الآخر (ج.م)", "تحويلات مرسلة (ج.م)", "تحويلات مستلمة (ج.م)",
  ]];
  for (const [key, a] of Object.entries(finance.accounts)) {
    accounts.push([
      HOUSES[key],
      amount(a.paid),
      amount(a.share),
      amount(a.for_other),
      amount(a.sent),
      amount(a.received),
    ]);
  }
  return [["التحويلات", rows], ["الرصيد", balance], ["البيتان", accounts]];
}

export function incomeSheets(report: {
  filters: { period: string };
  entries: Row[];
  periods: Array<{ label: string; income: number; expense: number; net: number }>;
  sources: Array<{ label: string; amount: number }>;
  totals: { income: number; expense: number; net: number };
  opening: Row | null;
  cash: Record<string, unknown> | null;
}): SheetTuple[] {
  const entries: CellValue[][] = [["التاريخ", "مصدر الدخل", "المبلغ المستلم (ج.م)", "ملاحظات"]];
  for (const r of report.entries) {
    entries.push([String(r.date), String(r.source), amount(r.amount), String(r.note ?? "")]);
  }
  const period = report.filters.period === "day" ? "اليوم" : "الشهر";
  const summary: CellValue[][] = [
    ["الفترة", "الدخل (ج.م)", "حصة بيت ستو من المصروفات (ج.م)", "الصافي (ج.م)"],
    ["إجمالي الفترة", amount(report.totals.income), amount(report.totals.expense), amount(report.totals.net)],
  ];
  for (const row of report.periods) {
    summary.push([row.label, amount(row.income), amount(row.expense), amount(row.net)]);
  }
  const sources: CellValue[][] = [["مصدر الدخل", "المبلغ المستلم (ج.م)"]];
  for (const row of report.sources) {
    sources.push([row.label, amount(row.amount)]);
  }
  const balance: CellValue[][] = [["البند", "القيمة"]];
  if (report.opening) {
    balance.push(
      ["من بداية يوم", String(report.opening.date)],
      ["الرصيد الافتتاحي (ج.م)", amount(report.opening.amount)],
      ["ملاحظات", String(report.opening.note ?? "")],
    );
  }
  if (report.cash) {
    balance.push(["الرصيد حتى نهاية الحركات المسجلة بتاريخ", String(report.cash.as_of)]);
    const cashRows: Array<[string, string]> = [
      ["received", "الدخل المستلم"],
      ["paid", "مشتريات دفعها بيت ستو"],
      ["service_paid", "دفعات خدمات دفعها بيت ستو"],
      ["utility_paid", "دفعات مرافق دفعها بيت ستو"],
      ["incoming", "تحويلات واردة"],
      ["outgoing", "تحويلات صادرة"],
      ["balance", "الرصيد النقدي"],
    ];
    for (const [key, label] of cashRows) {
      balance.push([`${label} (ج.م)`, amount(report.cash[key])]);
    }
  } else {
    balance.push([
      "الحالة",
      report.opening ? "تاريخ الرصيد الافتتاحي لم يبدأ بعد" : "الرصيد الافتتاحي غير محدد",
    ]);
  }
  return [
    ["دخل بيت ستو", entries],
    [`حسب ${period}`, summary],
    ["مصادر الدخل", sources],
    ["الرصيد النقدي", balance],
  ];
}

export function serviceSheets(report: {
  filters: Record<string, string>;
  kinds: Record<string, string>;
  accounts: Row[];
  charges: Row[];
  periods: Array<{ label: string; due: number; paid: number; remaining: number }>;
}): SheetTuple[] {
  const charges: CellValue[][] = [[
    "تاريخ الخدمة", "الخدمة", "مقدم الخدمة", "النوع", "البيت المستفيد",
    "المستحق (ج.م)", "المدفوع (ج.م)", "المتبقي (ج.م)", "ملاحظات",
  ]];
  const payments: CellValue[][] = [[
    "تاريخ الدفعة", "مقدم الخدمة", "الخدمة", "تاريخ الخدمة",
    "البيت المستفيد", "البيت الدافع", "الدفعة (ج.م)", "ملاحظات",
  ]];
  for (const row of report.charges) {
    charges.push([
      String(row.date),
      String(row.description),
      String(row.provider_name ?? ""),
      report.kinds[String(row.provider_kind)] ?? "",
      HOUSES[String(row.beneficiary)],
      amount(row.amount),
      amount(row.paid),
      amount(row.remaining),
      String(row.note ?? ""),
    ]);
    for (const p of (row.payments as Row[]) ?? []) {
      payments.push([
        String(p.date),
        String(row.provider_name ?? ""),
        String(row.description),
        String(row.date),
        HOUSES[String(row.beneficiary)],
        HOUSES[String(p.payer)],
        amount(p.amount),
        String(p.note ?? ""),
      ]);
    }
  }
  const cols = ["المستحق (ج.م)", "المدفوع (ج.م)", "المتبقي (ج.م)"];
  const accounts: CellValue[][] = [["مقدم الخدمة", "النوع", ...cols]];
  for (const row of report.accounts) {
    accounts.push([
      String(row.name),
      report.kinds[String(row.kind)] ?? "",
      amount(row.due),
      amount(row.paid),
      amount(row.remaining),
    ]);
  }
  const period = report.filters.period === "day" ? "اليوم" : "الشهر";
  const periods: CellValue[][] = [[period, ...cols]];
  for (const row of report.periods) {
    periods.push([row.label, amount(row.due), amount(row.paid), amount(row.remaining)]);
  }
  return [
    ["الخدمات والأجور", charges],
    ["الدفعات", payments],
    ["الحسابات", accounts],
    [`حسب ${period}`, periods],
  ];
}

export function utilitySheets(report: {
  filters: Record<string, string>;
  kinds: Record<string, string>;
  charges: Row[];
  periods: Array<{ label: string; due: number; paid: number; remaining: number }>;
}): SheetTuple[] {
  const bills: CellValue[][] = [[
    "المرفق", "البيت", "شهر الفاتورة", "تاريخ الفاتورة", "تاريخ الاستحقاق",
    "رقم الحساب أو العداد", "قيمة الفاتورة (ج.م)", "المدفوع (ج.م)", "المتبقي (ج.م)", "ملاحظات",
  ]];
  const payments: CellValue[][] = [[
    "تاريخ الدفعة", "المرفق", "شهر الفاتورة", "البيت المستفيد", "البيت الدافع", "الدفعة (ج.م)", "ملاحظات",
  ]];
  for (const bill of report.charges) {
    const utility = report.kinds[String(bill.utility_kind)] ?? "";
    const house = HOUSES[String(bill.beneficiary)];
    bills.push([
      utility,
      house,
      String(bill.billing_period ?? ""),
      String(bill.date),
      String(bill.due_date ?? ""),
      String(bill.account_reference ?? ""),
      amount(bill.amount),
      amount(bill.paid),
      amount(bill.remaining),
      String(bill.note ?? ""),
    ]);
    for (const p of (bill.payments as Row[]) ?? []) {
      payments.push([
        String(p.date),
        utility,
        String(bill.billing_period ?? ""),
        house,
        HOUSES[String(p.payer)],
        amount(p.amount),
        String(p.note ?? ""),
      ]);
    }
  }
  const heading = report.filters.period === "day" ? "تاريخ الفاتورة" : "شهر الفاتورة";
  const periods: CellValue[][] = [[heading, "قيمة الفواتير (ج.م)", "المدفوع (ج.م)", "المتبقي (ج.م)"]];
  for (const row of report.periods) {
    periods.push([row.label, amount(row.due), amount(row.paid), amount(row.remaining)]);
  }
  return [
    ["فواتير المرافق", bills],
    ["دفعات المرافق", payments],
    ["ملخص الفترات", periods],
  ];
}
