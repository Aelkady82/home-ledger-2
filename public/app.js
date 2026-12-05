"use strict";

const $ = (selector, root = document) => root.querySelector(selector);
const HOUSES = {s: "بيت ستو", h: "بيتنا", shared: "مشترك"};
const OTHER = {s: "h", h: "s"};
const TITLES = {overview: "نظرة عامة", purchases: "المشتريات", prices: "متابعة الأسعار", services: "الخدمات والأجور",
  utilities: "فواتير المرافق", income: "دخل بيت ستو", reports: "تقارير المشتريات",
  settlements: "التسويات", catalog: "الكتالوج", accounts: "حسابات الدخول"};
const MONEY = new Intl.NumberFormat("ar-EG", {minimumFractionDigits: 2, maximumFractionDigits: 2});
const NUMBER = new Intl.NumberFormat("ar-EG", {maximumFractionDigits: 3});
const state = {
  session: null, catalog: [], categories: [], filterCategories: [], sharedSplits: null, month: "", filters: {period: "month"},
  purchaseSort: {sort: "date", dir: "desc"},
  page: 0, ticket: 0, editor: null, records: new Map(), finance: null, income: null,
  incomeFilters: {period: "month"}, services: null, serviceFilters: {period: "month"},
  utilities: null, utilityFilters: {period: "month"}, priceFilters: {},
  workspace: "",
};
const content = $("#content");
const dialog = $("#editor");
const form = $("#editor-form");
const loginForm = $("#login-form");
const field = (name) => form.elements.namedItem(name);
const PAGE_SIZE = 25;
const PURCHASE_UNITS = ["وحدة", "كيلو", "جرام", "لتر", "ملي"];
const CUSTOM_UNIT = "__custom_unit__";
const setupFragment = /^#setup=([A-Za-z0-9_-]{32})$/.exec(location.hash);
let setupToken = setupFragment?.[1] || sessionStorage.getItem("ledger-setup") || "";
let settingUp = false;
if (setupFragment) {
  sessionStorage.setItem("ledger-setup", setupToken);
  history.replaceState(null, "", location.pathname + location.search);
}

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[c]);
}
const num = (value) => `<bdi class="num">${esc(value)}</bdi>`;
const money = (cents) => num(`${MONEY.format(cents / 100)} ج.م`);
const decimal = (value, divisor) => value == null ? "" : String(value / divisor);
const query = (params) => new URLSearchParams(Object.entries(params).filter(([, val]) => val)).toString();
const pill = (key) => `<span class="pill ${esc(key)}">${esc(HOUSES[key])}</span>`;
const empty = (text) => `<div class="empty"><span aria-hidden="true">▤</span><p>${esc(text)}</p></div>`;

function alertAt(id, message = "") {
  const el = $(id);
  el.textContent = message;
  el.hidden = !message;
}

let toastTimer;
function toast(message) {
  clearTimeout(toastTimer);
  alertAt("#toast", message);
  toastTimer = setTimeout(() => alertAt("#toast"), 3800);
}

let authToken = "";
let previewAutoLogin = false;

async function api(url, method = "GET", payload) {
  const headers = {};
  if (payload !== undefined) headers["Content-Type"] = "application/json";
  if (authToken) headers["Authorization"] = `Bearer ${authToken}`;
  if (method !== "GET" && state.session) headers["X-CSRF-Token"] = state.session.csrf;
  let response;
  try {
    response = await fetch(url, {method, headers, body: payload === undefined ? undefined : JSON.stringify(payload)});
  } catch {
    throw new Error("تعذّر الاتصال بالتطبيق.");
  }
  let data = {};
  try {
    data = await response.json();
  } catch {
    data = {};
  }
  if (!response.ok) {
    if (response.status === 401 && url !== "/api/login" && state.session) {
      showLogin("انتهت الجلسة. سجّل الدخول مرة أخرى.");
    }
    const error = new Error(data.error || "تعذّر تنفيذ الطلب.");
    error.status = response.status;
    throw error;
  }
  return data;
}

function showLogin(message = "") {
  authToken = "";
  state.session = null;
  state.workspace = "";
  state.ticket += 1;
  state.filters = {period: "month"};
  state.purchaseSort = {sort: "date", dir: "desc"};
  state.incomeFilters = {period: "month"};
  state.serviceFilters = {period: "month"};
  state.utilityFilters = {period: "month"};
  state.priceFilters = {};
  state.page = 0;
  state.catalog = [];
  state.categories = [];
  state.filterCategories = [];
  state.sharedSplits = null;
  state.records.clear();
  state.finance = null;
  state.income = null;
  state.services = null;
  state.utilities = null;
  $("#new-purchase").disabled = true;
  if (dialog.open) dialog.close();
  document.getElementById("app-view").hidden = true;
  $("#login-view").hidden = false;
  loginForm.reset();
  setupMode(false);
  alertAt("#login-error", message);
  alertAt("#toast");
  content.replaceChildren();
  document.title = "حساب البيت";
}

async function showApp(session) {
  setupToken = "";
  sessionStorage.removeItem("ledger-setup");
  if (session.token) authToken = session.token;
  if (typeof session.previewAutoLogin === "boolean") previewAutoLogin = session.previewAutoLogin;
  state.session = session;
  const remembered = sessionStorage.getItem("ledger-workspace");
  state.workspace = session.house || (remembered === "s" || remembered === "h" ? remembered : "");
  $("#workspace").value = state.workspace;
  $(".workspace-control").hidden = Boolean(session.house);
  $("#workspace-label").hidden = !session.house;
  $("#workspace-label").textContent = HOUSES[session.house] || "";
  state.month = session.today.slice(0, 7);
  $("#account-name").textContent = session.username;
  $("#login-view").hidden = true;
  $("#app-view").hidden = false;
  await navigate();
}

function setupMode(required) {
  settingUp = required;
  const needsToken = required && !setupToken;
  $("#login-title").textContent = required ? "إنشاء الحساب الأول" : "تسجيل الدخول";
  $("#setup-help").hidden = !required;
  $("#setup-token-label").hidden = !needsToken;
  $("#setup-confirmation").hidden = !required;
  const previewBtn = $("#preview-admin-login");
  if (previewBtn) previewBtn.hidden = required || !previewAutoLogin;
  const {token, password, confirmation} = loginForm.elements;
  token.disabled = !needsToken;
  token.required = needsToken;
  confirmation.disabled = !required;
  confirmation.required = required;
  password.minLength = required ? 10 : 1;
  password.autocomplete = required ? "new-password" : "current-password";
  $("button[type='submit']", loginForm).textContent = required ? "إنشاء الحساب" : "دخول";
}

function viewName() {
  const hash = location.hash.slice(1);
  if ((hash === "accounts" && state.session?.house) || (hash === "income" && state.workspace === "h")) return "overview";
  return Object.hasOwn(TITLES, hash) ? hash : "overview";
}

function title(view, description, controls = "") {
  return `<header class="page-title"><div><h1>${TITLES[view]}</h1><p class="muted">${esc(description)}</p></div>${controls}</header>`;
}

function metric(label, cents, style, icon) {
  return `<article class="metric ${style}">
    <div class="metric-head"><span>${label}</span><span class="token" aria-hidden="true">${icon}</span></div>
    <div class="metric-value"><b class="num">${MONEY.format(cents / 100)}</b><small>ج.م</small></div>
  </article>`;
}

function totalsCards(t) {
  if (state.workspace) {
    return `<div class="cards single">${metric(`إجمالي مصروفات ${HOUSES[state.workspace]}`, t.total,
      state.workspace === "s" ? "sto" : "home", "⌂")}</div>`;
  }
  return `<div class="cards">
    ${metric("إجمالي المصروفات", t.total, "", "≡")}
    ${metric("حصة بيت ستو", t.s, "sto", "⌂")}
    ${metric("حصة بيتنا", t.h, "home", "⌂")}
  </div>`;
}

function chart(groups) {
  const displayed = groups.slice(0, 6);
  if (!displayed.length) return empty("سجّل عملية شراء لعرض توزيع المصروفات.");
  const max = Math.max(1, ...displayed.flatMap((r) => [r.s, r.h]));
  return `<div class="legend">${state.workspace ? esc(HOUSES[state.workspace])
    : "<span><i></i>بيت ستو</span><span><i></i>بيتنا</span>"}</div>
    <div class="chart">${displayed.map((r) => `<div>
      <div class="bar-label"><span>${esc(r.label)}</span><b>${money(r.total)}</b></div>
      <div class="bar-track${state.workspace ? " single" : ""}">
        ${state.workspace !== "h" ? `<progress max="${max}" value="${r.s}" aria-label="${esc(`${r.label}، بيت ستو، ${MONEY.format(r.s / 100)} جنيه`)}"></progress>` : ""}
        ${state.workspace !== "s" ? `<progress max="${max}" value="${r.h}" aria-label="${esc(`${r.label}، بيتنا، ${MONEY.format(r.h / 100)} جنيه`)}"></progress>` : ""}
      </div>
    </div>`).join("")}</div>`;
}

function balancePanel(finance, overview = false) {
  const details = finance.amount ? `على ${HOUSES[finance.debtor]} لصالح ${HOUSES[finance.creditor]}` : "الحساب بين البيتين متوازن.";
  const action = overview
    ? `<a href="#settlements" class="button">عرض التسويات</a>`
    : state.session.house ? "" : `<button class="primary" type="button" data-action="new-transfer">＋ تسجيل تحويل</button>`;
  return `<article class="panel balance">
    <div class="panel-title"><h2>رصيد التسوية</h2><span class="pill muted">كامل السجل</span></div>
    <div class="balance-body">
      <div class="metric-value"><b class="num">${MONEY.format(finance.amount / 100)}</b><small>ج.م</small></div>
      <p>${esc(details)}</p>
    </div>${action}
  </article>`;
}

function tableHeader(h) {
  if (typeof h === "string") return `<th scope="col">${esc(h)}</th>`;
  const active = Boolean(h.active);
  const ariaSort = active ? (h.dir === "asc" ? "ascending" : "descending") : "none";
  const indicator = active ? (h.dir === "asc" ? "↑" : "↓") : "↕";
  return `<th scope="col" aria-sort="${ariaSort}"><button type="button" class="sort-button${active ? " active" : ""}" data-action="sort-purchases" data-sort="${esc(h.sort)}"><span>${esc(h.label)}</span><span class="sort-indicator" aria-hidden="true">${indicator}</span></button></th>`;
}

function table(headers, rows, itemCol = 0) {
  if (!rows.length) return empty("لا توجد عمليات مطابقة.");
  return `<div class="table-wrap" tabindex="0" role="region" aria-label="جدول البيانات"><table>
    <thead><tr>${headers.map(tableHeader).join("")}</tr></thead>
    <tbody>${rows.map((row) => `<tr>${row.map((cell, i) => `<td${i === itemCol ? ' class="item-cell"' : ""}>${cell}</td>`).join("")}</tr>`).join("")}</tbody>
  </table></div>`;
}

function purchaseTable(rows, selectedHouse = "", full = false, sortState = null) {
  const showShare = selectedHouse && selectedHouse !== "shared" && !state.session.house;
  const totalLabel = state.session.house ? "مبلغ البيت" : "الإجمالي";
  const sortable = (label, sort) => sortState
    ? {label, sort, dir: sortState.dir, active: sortState.sort === sort}
    : label;
  const actionCell = (r) => {
    const edit = r.invoice_id ? r.invoice_editable
      ? `<button type="button" class="text-action" data-action="open-invoice" data-id="${r.invoice_id}" aria-label="عرض الفاتورة ${esc(r.invoice_number)}">فاتورة ${num(r.invoice_number)}</button>`
      : "" : !r.read_only
      ? `<button type="button" class="text-action" data-action="edit-purchase" data-id="${r.id}" aria-label="تفاصيل ${esc(r.item)}">عرض / تعديل</button>`
      : "";
    return edit || `<span class="hint">عرض فقط</span>`;
  };

  if (full) {
    const columns = [
      sortable("التاريخ", "date"),
      sortable("الصنف", "item"),
      sortable("القسم", "category"),
      "الكمية",
      sortable("سعر الوحدة", "price"),
      sortable(totalLabel, "total"),
      sortable("المحل", "store"),
      "الدافع",
      "المستفيد",
    ];
    if (showShare) columns.push(`حصة ${HOUSES[selectedHouse]}`);
    columns.push("التفاصيل");
    return table(columns, rows.map((r) => {
      const cells = [
        num(r.date),
        `<b>${esc(r.item)}</b>`,
        `<span class="pill muted">${esc(r.category)}</span>`,
        r.quantity_milli == null ? "—" : `${num(NUMBER.format(r.quantity_milli / 1000))} ${esc(r.unit)}`,
        r.price == null ? "—" : money(r.price),
        money(r.total),
        esc(r.store) || "—",
        `${r.payer ? pill(r.payer) : "—"}${r.paid_by ? `<small>${esc(r.paid_by)}</small>` : ""}`,
        `${pill(r.beneficiary)}${r.beneficiary === "shared" && !state.session.house
          ? `<small>بيت ستو ${money(r.share_s)} · بيتنا ${money(r.share_h)}</small>` : ""}`,
      ];
      if (showShare) cells.push(money(r.scoped_total));
      cells.push(actionCell(r));
      return cells;
    }), 1);
  }

  const columns = ["الصنف", "التاريخ", "الدافع", "المستفيد", totalLabel];
  if (showShare) columns.push(`حصة ${HOUSES[selectedHouse]}`);
  columns.push("التفاصيل");
  return table(columns, rows.map((r) => {
    const cells = [
      `<b>${esc(r.item)}</b><small>${esc(r.category)}</small>`, num(r.date),
      r.payer ? pill(r.payer) : "—",
      pill(r.beneficiary),
      money(r.total),
    ];
    if (showShare) cells.push(money(r.scoped_total));
    cells.push(actionCell(r));
    return cells;
  }));
}

function overviewComparison(combined, previousMonth) {
  if (!combined.previous_total && !combined.total) return "لا توجد مصروفات بعد";
  if (!combined.previous_total) return `لا توجد مصروفات مسجّلة في ${num(previousMonth)}`;
  const diff = combined.delta;
  if (diff === 0) return `مساوٍ لشهر ${num(previousMonth)}`;
  const direction = diff > 0 ? "زيادة" : "انخفاض";
  const pct = Math.round((Math.abs(diff) * 1000) / combined.previous_total) / 10;
  return `${direction} ${money(Math.abs(diff))} (${num(`${NUMBER.format(pct)}٪`)}) عن ${num(previousMonth)}`;
}

function overview(data) {
  const {combined, categories, services_totals: servicesTotals, utilities_totals: utilitiesTotals,
    finance, income, recent_purchases: recentPurchases, previous_month: previousMonth} = data;
  const categoryDetails = categories.length ? `<details class="report-detail">
    <summary>تفاصيل الأقسام (${NUMBER.format(categories.length)})</summary>
    ${table(
      state.workspace ? ["القسم", "العمليات", "النسبة", "الإجمالي"] : ["القسم", "العمليات", "النسبة", "بيت ستو", "بيتنا", "الإجمالي"],
      categories.map((r) => state.workspace
        ? [esc(r.label), NUMBER.format(r.count), num(`${NUMBER.format(r.share_pct)}٪`), money(r.total)]
        : [esc(r.label), NUMBER.format(r.count), num(`${NUMBER.format(r.share_pct)}٪`), money(r.s), money(r.h), money(r.total)]),
    )}</details>` : "";
  return `${title("overview", state.workspace ? `مشتريات وخدمات وفواتير ${HOUSES[state.workspace]} في الشهر.` : "مشتريات الشهر والخدمات وفواتير المرافق لكل بيت.",
          `<label>الشهر<input id="dashboard-month" type="month" value="${esc(state.month)}" required></label>`)}
    ${totalsCards(combined)}
    <article class="panel">
      <div class="panel-title"><h2>ملخص مصروفات الشهر</h2><span class="pill muted">${num(`${NUMBER.format(combined.purchase_count)} عملية شراء`)}</span></div>
      <dl class="summary-figures">
        <div><dt>المشتريات</dt><dd>${money(combined.purchases_total)}</dd></div>
        <div><dt>الخدمات والأجور</dt><dd>${money(combined.services_total)}</dd></div>
        <div><dt>فواتير المرافق</dt><dd>${money(combined.utilities_total)}</dd></div>
        <div><dt>حصة المصروف المشترك</dt><dd>${money(combined.shared_total)}</dd></div>
        <div><dt>مقارنة بالشهر السابق</dt><dd class="hint">${overviewComparison(combined, previousMonth)}</dd></div>
      </dl>
    </article>
    <div class="panel-grid">
      <article class="panel"><div class="panel-title"><h2>المشتريات حسب القسم</h2><a href="#reports" class="text-action">عرض التقارير</a></div>
      ${chart(categories)}${categoryDetails}</article>
      ${balancePanel(finance, true)}
    </div>
    <div class="panel-grid equal">
      <article class="panel">
        <div class="panel-title"><h2>الخدمات والأجور في الشهر</h2><a href="#services" class="text-action">كشف الخدمات</a></div>
        ${serviceFigures(servicesTotals)}
      </article>
      <article class="panel">
        <div class="panel-title"><h2>فواتير المرافق في الشهر</h2><a href="#utilities" class="text-action">كشف الفواتير</a></div>
        ${serviceFigures(utilitiesTotals)}
      </article>
    </div>
    ${income ? `<article class="panel">
      <div class="panel-title"><h2>دخل بيت ستو</h2><a href="#income" class="text-action">سجل الدخل والرصيد</a></div>
      <dl class="summary-figures">
        <div><dt>دخل الشهر</dt><dd>${money(income.totals.income)}</dd></div>
        <div><dt>الصافي بعد حصة الشهر من المصروفات</dt><dd>${money(income.totals.net)}</dd></div>
        <div><dt>الرصيد النقدي الحالي</dt><dd>${income.cash ? money(income.cash.balance)
          : income.opening ? "لم يبدأ بعد" : "بانتظار الرصيد الافتتاحي"}</dd></div>
      </dl>
    </article>` : ""}
    <article class="panel">
      <div class="panel-title"><h2>أحدث مشتريات الشهر</h2><a href="#purchases" class="text-action">سجل المشتريات</a></div>
      ${purchaseTable(recentPurchases, state.workspace)}
    </article>`;
}

function options(list, current) {
  return list.map(([value, label]) => `<option value="${esc(value)}"${value === current ? " selected" : ""}>${esc(label)}</option>`).join("");
}
const householdOptions = [["s", HOUSES.s], ["h", HOUSES.h]];
const beneficiaryOptions = [...householdOptions, ["shared", HOUSES.shared]];
const formHouses = (defaults, choices = householdOptions) => state.session.house
  ? [[state.session.house, HOUSES[state.session.house]]] : [...defaults, ...choices];
const formHouse = (value) => state.session.house || value || state.workspace;

function filtersPanel(f, view) {
  const dateInput = (name, label) => `<label>${label}<input type="date" name="${name}" value="${esc(f[name])}"></label>`;
  const textInput = (name, label) => `<label>${label}<input name="${name}" value="${esc(f[name])}" maxlength="120"></label>`;
  const purchaseFields = `
    ${state.workspace ? "" : `<label>البيت المستفيد<select name="house">${options([["", "كل البيوت"], ...beneficiaryOptions], f.house)}</select></label>`}
    <label>البيت الدافع<select name="payer">${options([["", "كل البيوت"], ...householdOptions], f.payer)}</select></label>
    <label>القسم<select name="category">${options([["", "كل الأقسام"], ...state.filterCategories.map((c) => [c, c])], f.category)}</select></label>
    ${textInput("item", "الصنف")}${textInput("store", "المحل")}
    <label>رقم الفاتورة<input name="invoice_number" value="${esc(f.invoice_number)}" dir="ltr"
      maxlength="23" placeholder="INV-0001" pattern="(?:[Ii][Nn][Vv]-)?[0-9٠-٩۰-۹]{1,19}"
      title="اكتب رقم الفاتورة مثل INV-0001 أو 1"></label>`;
  const serviceFields = view === "services" ? `
    ${state.workspace ? "" : `<label>البيت المستفيد<select name="house">${options([["", "البيتان"], ...householdOptions], f.house)}</select></label>`}
    <label>مقدم الخدمة<select name="provider">${options([["", "الكل"], ...providerOptions()], f.provider)}</select></label>` : "";
  const specificFields = view === "income" ? "" : view === "services" ? serviceFields : purchaseFields;
  return `<article class="panel">
    <div class="panel-title"><h2>تصفية البيانات</h2></div>
    <form id="filters" class="filters">
      ${dateInput("from", "من تاريخ")}${dateInput("to", "إلى تاريخ")}
      ${specificFields}
      ${view !== "purchases" ? `<label>التجميع الزمني<select name="period">${options([["month", "شهري"], ["day", "يومي"]], f.period)}</select></label>` : ""}
      <div class="filter-actions"><button class="primary" type="submit">تطبيق</button><button class="outline" type="button" data-action="clear-filters">مسح الفلاتر</button></div>
    </form>
  </article>`;
}

function exportsLinks(kind, params = {}) {
  const suffix = query(params);
  const href = (ext) => `/api/export/${kind}.${ext}${suffix ? `?${esc(suffix)}` : ""}`;
  return `<div class="links"><a class="button" href="${href("xlsx")}" download>تصدير Excel</a>
    <a class="button" href="${href("csv")}" download>CSV</a></div>`;
}

function invoiceList(invoices) {
  return `<article class="panel"><div class="panel-title"><h2>فواتير الطلبات</h2></div>
    ${invoices.length ? table(["رقم الفاتورة", "رقم إيصال المحل", "التاريخ", "المحل", "البنود الظاهرة", "القيمة الظاهرة", "التفاصيل"],
      invoices.map((invoice) => [
        invoice.invoice_number ? num(invoice.invoice_number) : "—", esc(invoice.invoice_reference) || "—",
        num(invoice.date), esc(invoice.store) || "—", NUMBER.format(invoice.count), money(invoice.total),
        invoice.invoice_editable
          ? `<button class="text-action" type="button" data-action="open-invoice" data-id="${invoice.invoice_id}">عرض / تعديل</button>`
          : `<span class="hint">عرض الحصة في السجل</span>`,
      ])) : empty("لا توجد فواتير طلبات في التصفية الحالية.")}</article>`;
}

function purchasesView(data) {
  const {purchases, filters: f, totals, pagination, invoices = [], sort = "date", dir = "desc"} = data;
  const currentPage = Math.max(1, pagination?.page || 1);
  const totalPages = Math.max(1, pagination?.total_pages || 1);
  state.page = currentPage - 1;
  return `${title("purchases", "ابحث في سجل الشراء وراجع تفاصيل كل عملية.",
      `<div class="links"><button class="primary" type="button" data-action="quick-invoice">
      <span aria-hidden="true">＋</span> تسجيل سريع</button><button class="outline" type="button" data-action="new-invoice">
      <span aria-hidden="true">＋</span> تسجيل فاتورة طلبات</button><a href="#prices" class="button">متابعة الأسعار</a>
      ${exportsLinks("purchases", f)}</div>`)}
    ${filtersPanel(f, "purchases")}
    ${invoiceList(invoices)}
    <article class="panel">
      <div class="panel-title"><h2>سجل المشتريات</h2><span class="hint">${NUMBER.format(totals.count)} عملية · ${money(totals.total)} ضمن الفلاتر</span></div>
      ${purchaseTable(purchases, f.house, true, {sort, dir})}
      ${totalPages > 1 ? `<div class="pagination">
        <button class="outline" type="button" data-action="page-prev"${currentPage <= 1 ? " disabled" : ""}>السابق</button>
        <span>${NUMBER.format(currentPage)} / ${NUMBER.format(totalPages)}</span>
        <button class="outline" type="button" data-action="page-next"${currentPage >= totalPages ? " disabled" : ""}>التالي</button>
      </div>` : ""}
    </article>`;
}

function groupTable(groups, keyLabel) {
  if (state.workspace) {
    return table([keyLabel, "المبلغ", "عدد المشتريات"],
      groups.map((g) => [esc(g.label), money(g.total), NUMBER.format(g.count)]));
  }
  return table([keyLabel, "بيت ستو", "بيتنا", "الإجمالي", "عدد المشتريات"],
    groups.map((g) => [esc(g.label), money(g.s), money(g.h), money(g.total), NUMBER.format(g.count)]));
}

function reportsView(report) {
  const {totals, groups, filters: f} = report;
  const byPeriod = f.period === "day" ? "اليوم" : "الشهر";
  return `${title("reports", "قارن حصص البيتين حسب التاريخ والقسم والصنف والمحل.",
      `<div class="links"><a href="#services" class="button">تقارير الخدمات</a>${exportsLinks("purchases", f)}</div>`)}
    ${filtersPanel(f, "reports")}${totalsCards(totals)}
    <article class="panel"><div class="panel-title"><h2>تفصيل المصروفات</h2>
      <span class="pill">حصة المصروف المشترك ضمن التقرير ${money(totals.shared)}</span></div>
      <details class="report-detail" open><summary>حسب ${byPeriod}</summary>${groupTable(groups.period, byPeriod)}</details>
      <details class="report-detail" open><summary>حسب القسم</summary>${groupTable(groups.category, "القسم")}</details>
      <details class="report-detail"><summary>حسب الصنف</summary>${groupTable(groups.item, "الصنف")}</details>
      <details class="report-detail"><summary>حسب المحل</summary>${groupTable(groups.store, "المحل")}</details>
    </article>`;
}

function priceChange({latest, previous}) {
  if (previous == null) return "—";
  if (latest === previous) return "ثابت";
  const increased = latest > previous;
  const percent = Math.abs(latest - previous) / previous * 100;
  const amount = percent < 0.01 ? "أقل من ٠٫٠١٪" : num(`${percent.toLocaleString("ar-EG", {maximumFractionDigits: 2})}٪`);
  return `<span class="price-change ${increased ? "higher" : "lower"}">${increased ? "ارتفاع" : "انخفاض"} ${amount}</span>`;
}

function priceTrend(trend) {
  if (trend.length < 2) return '<p class="hint">هيظهر تطوّر السعر لما يتسجّل الصنف في تاريخ شراء تاني.</p>';
  const days = trend.slice(-12);
  const max = Math.max(...days.map((row) => row.price));
  return `<p class="hint">متوسط سعر الوحدة حسب كمية الشراء${trend.length > days.length ? " في آخر ١٢ تاريخ شراء" : ""}.</p>
    <div class="chart price-trend">${days.map((row) => `<div>
      <div class="bar-label"><span>${num(row.date)}</span><b>${money(row.price)}</b></div>
      <div class="bar-track single"><progress max="${max}" value="${row.price}"
        aria-label="${esc(`${row.date}، ${MONEY.format(row.price / 100)} جنيه`)}"></progress></div>
    </div>`).join("")}</div>`;
}

function priceDetail(detail) {
  const {item, unit, latest, date, average, lowest, trend, stores, history} = detail;
  return `<section class="panel price-detail" id="price-detail" tabindex="-1" aria-labelledby="price-detail-title">
    <div class="panel-title"><h2 id="price-detail-title">${esc(item)} <small class="hint">/ ${esc(unit)}</small></h2></div>
    <dl class="summary-figures">
      <div><dt>آخر سعر للوحدة</dt><dd>${money(latest)}</dd><dd class="hint">${num(date)}</dd></div>
      <div><dt>متوسط السعر حسب الكمية</dt><dd>${money(average)}</dd></div>
      <div><dt>أقل سعر في الفترة</dt><dd>${money(lowest)}</dd></div>
    </dl>
    <div class="panel-grid equal price-breakdown">
      <div><h3>تطوّر السعر</h3>${priceTrend(trend)}</div>
      <div><h3>آخر سعر مسجّل في كل محل</h3>
        ${stores.length ? table(["المحل", "سعر الوحدة", "تاريخ الشراء"],
          stores.map((row) => [esc(row.store), money(row.price), num(row.date)])) : '<p class="hint">مفيش محل مسجّل.</p>'}
      </div>
    </div>
    <details class="report-detail"><summary>سجل أسعار الصنف (${NUMBER.format(history.length)})</summary>
      ${table(["التاريخ", "المحل", "الكمية", "سعر الوحدة المدخل", `السعر لكل ${unit}`, "رقم الفاتورة"],
        history.map((row) => [num(row.date), esc(row.store) || "—", `${num(NUMBER.format(row.quantity_milli / 1000))} ${esc(row.unit)}`,
          money(row.recorded_price), money(row.price), row.invoice_number ? num(row.invoice_number) : "—"]))}
    </details>
  </section>`;
}

function pricesView({filters, items, details}) {
  return `${title("prices", "شوف تغيّر سعر الصنف وقارن آخر سعر دفعته في كل محل.")}
    <article class="panel">
      <form id="filters" class="filters" aria-label="تصفية الأسعار">
        ${input("search", "اسم الصنف", filters.search, {required: false})}
        <label>القسم<select name="category">${options([["", "كل الأقسام"],
          ...state.filterCategories.map((name) => [name, name])], filters.category)}</select></label>
        ${input("from", "من تاريخ", filters.from, {type: "date", required: false})}
        ${input("to", "إلى تاريخ", filters.to, {type: "date", required: false})}
        <div class="filter-actions"><button class="primary" type="submit">تطبيق</button>
          <button class="outline" type="button" data-action="clear-filters">مسح الفلاتر</button></div>
      </form>
    </article>
    ${details ? priceDetail(details) : ""}
    <article class="panel">
      <div class="panel-title"><h2>أسعار الأصناف</h2><span class="hint">السعر بالكيلو للوزن وباللتر للسوائل.</span></div>
      ${items.length ? table(["الصنف", "الوحدة", "آخر سعر", "تاريخ الشراء", "التغيّر عن يوم الشراء السابق", "عدد المشتريات"],
        items.map((row) => [
          `<button type="button" class="text-action price-item" data-action="show-price" data-id="${row.key}"
            aria-controls="price-detail" aria-pressed="${row.key === details.key}">${esc(row.item)}</button>`,
          esc(row.unit), money(row.latest), num(row.date), priceChange(row), NUMBER.format(row.count),
        ])) : empty("مفيش أسعار أصناف مطابقة للفلاتر.")}
      ${items.length ? '<p class="hint price-size-hint">لو المنتج له أكتر من حجم، سجّل حجم العبوة في اسم الصنف عشان المقارنة تكون دقيقة.</p>' : ""}
    </article>`;
}

function cashPanel(opening, cash) {
  const activity = cash ? `<details class="report-detail">
    <summary>تفاصيل حركة الرصيد</summary>
    <dl class="summary-figures cash-figures">
      <div><dt>الدخل المستلم</dt><dd>${money(cash.received)}</dd></div>
      <div><dt>مشتريات دفعها بيت ستو</dt><dd>${money(cash.paid)}</dd></div>
      <div><dt>دفعات خدمات دفعها بيت ستو</dt><dd>${money(cash.service_paid)}</dd></div>
      <div><dt>دفعات مرافق دفعها بيت ستو</dt><dd>${money(cash.utility_paid)}</dd></div>
      <div><dt>تحويلات واردة</dt><dd>${money(cash.incoming)}</dd></div>
      <div><dt>تحويلات صادرة</dt><dd>${money(cash.outgoing)}</dd></div>
    </dl>
  </details>` : "";
  return `<article class="panel balance">
    <div class="panel-title"><h2>الرصيد النقدي</h2>
      <button class="outline" type="button" data-action="edit-opening">
        ${opening ? "تعديل الرصيد الافتتاحي" : "ضبط الرصيد الافتتاحي"}
      </button>
    </div>
    ${opening ? `<dl class="summary-figures cash-figures">
      <div><dt>الرصيد الافتتاحي من بداية يوم ${num(opening.date)}</dt><dd>${money(opening.amount)}</dd>
      ${opening.note ? `<dd class="hint">${esc(opening.note)}</dd>` : ""}</div>
      <div><dt>الرصيد المحسوب${cash ? ` حتى ${num(cash.as_of)}` : ""}</dt>
      <dd>${cash ? money(cash.balance) : "تاريخ البداية لم يأتِ بعد"}</dd></div>
    </dl>` : `<p>أدخل المبلغ اللي كان مع ستو في بداية يوم تختاره لحساب الرصيد من اليوم ده.</p>`}
    ${activity}
  </article>`;
}

function incomeView(report) {
  const {totals, filters: f, opening, cash, periods, sources, entries} = report;
  const period = f.period === "day" ? "اليوم" : "الشهر";
  return `${title("income", "سجّل الدخل اللي استلمته ستو وتابع حصة مصروفاتها والرصيد.",
      `<div class="links"><button class="primary" type="button" data-action="new-income">＋ تسجيل دخل</button>${exportsLinks("income", f)}</div>`)}
    ${cashPanel(opening, cash)}
    ${filtersPanel(f, "income")}
    <div class="cards">
      ${metric("إجمالي الدخل", totals.income, "sto", "＋")}
      ${metric("حصة بيت ستو من المصروفات", totals.expense, "home", "−")}
      ${metric("الصافي للفترة", totals.net, "", "≡")}
    </div>
    <article class="panel">
      <div class="panel-title"><h2>الدخل والمصروفات في الفترة</h2></div>
      <details class="report-detail" open><summary>حسب ${period}</summary>
      ${table([period, "الدخل", "حصة المصروفات", "الصافي"], periods.map((r) => [
        num(r.label), money(r.income), money(r.expense), money(r.net),
      ]))}</details>
      <details class="report-detail"><summary>حسب مصدر الدخل</summary>
      ${table(["المصدر", "المبلغ المستلم"], sources.map((r) => [esc(r.label), money(r.amount)]))}
      </details>
    </article>
    <article class="panel"><div class="panel-title"><h2>سجل الدخل</h2></div>
      ${entries.length ? table(["المصدر", "التاريخ", "المبلغ", "ملاحظات", "التفاصيل"], entries.map((r) => [
        esc(r.source), num(r.date), money(r.amount), esc(r.note) || "—",
        `<button type="button" class="text-action" data-action="edit-income" data-id="${r.id}" aria-label="تعديل دخل ${esc(r.source)}">عرض / تعديل</button>`,
      ])) : empty("لا يوجد دخل مُسجّل في الفترة.")}
    </article>`;
}

function financeView(finance) {
  const {accounts, transfers} = finance;
  const accountRows = Object.entries(accounts).filter(([key]) => !state.workspace || state.workspace === key).map(([key, a]) => [
    pill(key), money(a.paid), money(a.share), money(a.for_other), money(a.sent), money(a.received),
  ]);
  return `${title("settlements", "تابع من دفع عن البيت الآخر وسجّل التحويلات الفعلية.", exportsLinks("settlements"))}
    ${balancePanel(finance)}
    <article class="panel">
      <div class="panel-title"><h2>كشف حساب البيتين</h2></div>
      ${table(["البيت", "المدفوع الفعلي", "حصة المصروفات المدفوعة", "مدفوع للبيت الآخر", "تحويلات مرسلة", "تحويلات مستلمة"], accountRows)}
    </article>
    <article class="panel">
      <div class="panel-title"><h2>التحويلات بين البيتين</h2></div>
      ${transfers.length ? table(["التاريخ", "من", "إلى", "المبلغ", "ملاحظات", "التفاصيل"],
        transfers.map((t) => [num(t.date), pill(t.sender), pill(t.recipient), money(t.amount), esc(t.note) || "—",
          state.session.house ? `<span class="hint">عرض فقط</span>`
            : `<button type="button" class="text-action" data-action="edit-transfer" data-id="${t.id}">عرض / تعديل</button>`]))
        : empty("لا توجد تحويلات مسجّلة.")}
    </article>`;
}

function accountsView(accounts) {
  const add = `<button class="primary" type="button" data-action="new-house-user"><span aria-hidden="true">＋</span> إضافة حساب لبيت</button>`;
  return `${title("accounts", "أنشئ دخولًا مستقلًا لكل بيت وحدّد السجل اللي يقدر يفتحه.", add)}
    <article class="panel">
      ${table(["اسم المستخدم", "السجل المتاح"], accounts.map((row) => [
        esc(row.username), row.house ? pill(row.house) : "الحساب الرئيسي · البيتان",
      ]))}
    </article>`;
}

function catalogEntries(search = "") {
  const needle = search.trim().toLocaleLowerCase("ar");
  const matching = state.catalog.filter((entry) => [entry.name, entry.category, HOUSES[entry.beneficiary] || "عام"]
    .some((value) => value.toLocaleLowerCase("ar").includes(needle)));
  if (!matching.length) return empty("لا توجد أصناف مطابقة.");
  return [["s", HOUSES.s], ["h", HOUSES.h], ["", "الأصناف العامة"]].map(([house, label]) => {
    const section = matching.filter((entry) => entry.beneficiary === house);
    if (!section.length) return "";
    return `<section class="catalog-section"><h2>${label}</h2><div class="catalog-grid">
      ${section.map((entry) => `<article class="catalog-item">
        <h3>${esc(entry.name)}</h3>
        <p class="hint">${esc(entry.category)} · ${entry.suggested_quantity ? `${NUMBER.format(entry.suggested_quantity)} ` : ""}${esc(entry.unit)}</p>
        ${entry.note ? `<p class="hint">${esc(entry.note)}</p>` : ""}
        <div class="links"><button class="text-action" type="button" data-action="pick-item" data-id="${entry.id}" aria-label="تسجيل شراء ${esc(entry.name)}">تسجيل شراء</button></div>
      </article>`).join("")}
    </div></section>`;
  }).join("");
}

function catalogView() {
  return `${title("catalog", "أصناف محفوظة تقدر تختار منها عند تسجيل المشتريات.",
    `<div class="links">
      <button class="primary" type="button" data-action="new-catalog-item"><span aria-hidden="true">＋</span> إضافة صنف</button>
      ${state.session.house ? "" : `<button class="outline" type="button" data-action="new-purchase-category">إضافة قسم</button>`}
    </div>`)}
    <div class="catalog-controls"><label>بحث في الكتالوج<input id="catalog-search" type="search" placeholder="اكتب اسم الصنف أو القسم"></label></div>
    <div id="catalog-entries">${catalogEntries()}</div>`;
}

function providerOptions() {
  const {providers, kinds} = state.services;
  return providers.map((row) => [row.id, `${row.name} (${kinds[row.kind]})`]);
}

function serviceFigures({due, paid, remaining}) {
  return `<dl class="summary-figures">
    <div><dt>المستحق</dt><dd>${money(due)}</dd></div>
    <div><dt>المدفوع</dt><dd>${money(paid)}</dd></div>
    <div><dt>المتبقي</dt><dd>${money(remaining)}</dd></div>
  </dl>`;
}

function serviceRecord(row, kinds) {
  const bill = Boolean(row.utility_kind);
  const details = bill
    ? `شهر ${num(row.billing_period)} · بتاريخ ${num(row.date)}${row.due_date ? ` · تستحق ${num(row.due_date)}` : ""}`
    : `${esc(row.provider_name)} (${esc(kinds[row.provider_kind])}) · ${num(row.date)}`;
  const status = row.remaining === 0 ? "مسددة" : row.paid ? "مسددة جزئيًا" : "غير مسددة";
  const payments = row.payments.map((p) => [
    num(p.date), pill(p.payer), money(p.amount), esc(p.note) || "—",
    p.read_only ? `<span class="hint">عرض فقط</span>` : `<button class="text-action" type="button" data-action="edit-payment" data-id="${p.id}" data-charge="${row.id}">تعديل الدفعة</button>`,
  ]);
  return `<article class="service-record">
    <div class="panel-title">
      <div><h3>${esc(row.description)}</h3>
        <p class="hint">${details} · ${pill(row.beneficiary)}${bill ? ` · <span class="pill muted">${status}</span>` : ""}</p>
      </div>
      <div class="links">
        ${row.remaining > 0 ? `<button class="outline" type="button" data-action="new-payment" data-id="${row.id}"
          aria-label="تسجيل دفعة عن ${esc(row.description)}">تسجيل دفعة</button>` : ""}
        ${row.read_only ? "" : `<button class="text-action" type="button" data-action="edit-charge" data-id="${row.id}">${bill ? "تعديل الفاتورة" : "تعديل الخدمة"}</button>`}
      </div>
    </div>
    ${serviceFigures({due: row.amount, paid: row.paid, remaining: row.remaining})}
    ${row.account_reference ? `<p class="hint service-note">رقم الحساب أو العداد ${esc(row.account_reference)}</p>` : ""}
    ${row.note ? `<p class="hint service-note">${esc(row.note)}</p>` : ""}
    ${payments.length ? `<details class="report-detail"><summary>الدفعات (${NUMBER.format(payments.length)})</summary>
      ${table(["التاريخ", "البيت الدافع", "المبلغ", "ملاحظات", "التفاصيل"], payments)}</details>` : ""}
  </article>`;
}

function servicesView(report) {
  const {totals, accounts, filters: f, charges, kinds, periods} = report;
  const period = f.period === "day" ? "اليوم" : "الشهر";
  const rows = accounts.map((r) => [
    `<button class="text-action" type="button" data-action="focus-provider" data-id="${r.id}">${esc(r.name)}</button>`,
    esc(kinds[r.kind]), money(r.due), money(r.paid), money(r.remaining),
    r.read_only ? `<span class="hint">عرض فقط</span>` : `<button class="text-action" type="button" data-action="edit-provider" data-id="${r.id}">تعديل الحساب</button>`,
  ]);
  return `${title("services", "تابع تكاليف الخدمات ومستحقات ودفعات مقدميها.",
      `<div class="links">
        <button class="primary" type="button" data-action="new-charge"><span aria-hidden="true">＋</span> إضافة خدمة جديدة</button>
        <button class="outline" type="button" data-action="new-provider"><span aria-hidden="true">＋</span> إضافة مقدم خدمة</button>
        ${state.session.house ? "" : `<button class="outline" type="button" data-action="new-service-type"><span aria-hidden="true">＋</span> إضافة نوع خدمة</button>`}
        ${exportsLinks("services", f)}
      </div>`)}
    ${filtersPanel(f, "services")}
    <div class="cards">
      ${metric("المستحق عن الخدمات", totals.due, "", "≡")}
      ${metric("المدفوع عن الخدمات", totals.paid, "sto", "✓")}
      ${metric("المتبقي لمقدمي الخدمة", totals.remaining, "home", "−")}
    </div>
    <article class="panel">
      <div class="panel-title"><h2>حسابات مقدمي الخدمة</h2></div>
      ${rows.length ? table(["مقدم الخدمة", "النوع", "المستحق", "المدفوع", "المتبقي", "التفاصيل"], rows)
        : empty("أضف مقدم خدمة لبدء تسجيل الخدمات والدفعات.")}
      ${periods.length ? `<details class="report-detail"><summary>حسب ${period}</summary>
        ${table([period, "المستحق", "المدفوع", "المتبقي"], periods.map((r) => [
            num(r.label), money(r.due), money(r.paid), money(r.remaining),
        ]))}</details>` : ""}
    </article>
    <article class="panel">
      <div class="panel-title"><h2>سجل الخدمات</h2></div>
      <p class="hint service-note">الفترة بتصفّي الخدمات حسب تاريخها، والمدفوع يشمل دفعات الخدمات الظاهرة.</p>
      ${charges.length ? `<div class="service-list">${charges.map((row) => serviceRecord(row, kinds)).join("")}</div>`
        : empty("لا توجد خدمات مسجّلة في التصفية الحالية.")}
    </article>`;
}

function utilitiesView(report) {
  const {filters: f, totals, kinds, charges, periods} = report;
  return `${title("utilities", "سجّل فواتير الكهرباء والغاز والمياه لكل بيت، وتابع المستحق والمدفوع.",
    `<div class="links">
      <button class="primary" type="button" data-action="new-bill"><span aria-hidden="true">＋</span> إضافة فاتورة</button>
      ${exportsLinks("utilities", f)}
    </div>`)}
    <article class="panel">
      <div class="panel-title"><h2>تصفية الفواتير</h2></div>
      <form id="filters" class="filters">
        ${input("billing_period", "شهر الفاتورة", f.billing_period, {type: "month", required: false})}
        <label>المرفق<select name="utility">${options([["", "كل المرافق"], ...Object.entries(kinds)], f.utility)}</select></label>
        ${state.workspace ? "" : `<label>البيت<select name="house">${options([["", "البيتان"], ...householdOptions], f.house)}</select></label>`}
        <div class="filter-actions"><button class="primary" type="submit">تطبيق</button>
          <button class="outline" type="button" data-action="clear-filters">مسح الفلاتر</button></div>
      </form>
    </article>
    <div class="cards">
      ${metric("قيمة الفواتير", totals.due, "", "≡")}
      ${metric("المدفوع", totals.paid, "sto", "✓")}
      ${metric("المتبقي", totals.remaining, "home", "−")}
    </div>
    <article class="panel">
      <div class="panel-title"><h2>سجل الفواتير</h2></div>
      ${charges.length ? `<div class="service-list">${charges.map((row) => serviceRecord(row, kinds)).join("")}</div>`
        : empty("لا توجد فواتير مسجّلة في التصفية الحالية.")}
      ${periods.length ? `<details class="report-detail"><summary>حسب شهر الفاتورة</summary>
        ${table(["الشهر", "قيمة الفواتير", "المدفوع", "المتبقي"], periods.map((r) => [
          num(r.label), money(r.due), money(r.paid), money(r.remaining),
        ]))}</details>` : ""}
    </article>`;
}

function monthQuery(month) {
  const [year, m] = month.split("-").map(Number);
  if (!/^\d{4}-\d{2}$/.test(month) || year < 1 || m < 1 || m > 12) return {};
  const lastDay = [31, year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28,
    31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
  return {from: `${month}-01`, to: `${month}-${lastDay}`};
}

async function navigate({keep = false} = {}) {
  if (!state.session) return;
  const ticket = ++state.ticket;
  const view = viewName();
  document.title = `${TITLES[view]} | حساب البيت`;
  for (const link of document.querySelectorAll("[data-view]")) {
    link.hidden = (link.dataset.view === "accounts" && Boolean(state.session.house)) ||
      (link.dataset.view === "income" && state.workspace === "h");
    if (link.dataset.view === view) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  alertAt("#app-error");
  $("#main").setAttribute("aria-busy", "true");
  if (!keep) content.innerHTML = `<p class="muted">جارٍ تحميل البيانات…</p>`;
  try {
    const workspaceQuery = (params = {}) => query(state.workspace ? {...params, house: state.workspace} : params);
    const request = (params) => api(`/api/report?${workspaceQuery(params)}`);
    const getIncome = (params) => api(`/api/income?${query(params)}`);
    const getServices = (params) => api(`/api/services?${workspaceQuery(params)}`);
    const getUtilities = (params) => api(`/api/utilities?${workspaceQuery(params)}`);
    const jobs = [api(`/api/catalog?${workspaceQuery()}`)];
    if (view === "overview") {
      jobs.push(api(`/api/overview?${workspaceQuery({month: state.month})}`));
    }
    if (view === "purchases") {
      jobs.push(api(`/api/purchases?${workspaceQuery({
        ...state.filters,
        sort: state.purchaseSort.sort,
        dir: state.purchaseSort.dir,
        page: state.page + 1,
        page_size: PAGE_SIZE,
      })}`));
    }
    if (view === "reports") jobs.push(request(state.filters));
    if (view === "prices") jobs.push(api(`/api/prices?${workspaceQuery(state.priceFilters)}`));
    if (view === "income") jobs.push(getIncome(state.incomeFilters));
    if (view === "services") jobs.push(getServices(state.serviceFilters));
    if (view === "utilities") jobs.push(getUtilities(state.utilityFilters));
    if (view === "settlements") jobs.push(api("/api/finance"));
    if (view === "accounts") jobs.push(api("/api/users"));
    const [catalog, data] = await Promise.all(jobs);
    if (ticket !== state.ticket) return;
    state.catalog = catalog.items;
    state.categories = catalog.categories;
    state.filterCategories = catalog.filter_categories;
    state.sharedSplits = catalog.shared_splits;
    $("#new-purchase").disabled = false;
    const purchaseRows = view === "overview" ? (data?.recent_purchases || []) : (data?.purchases || []);
    state.records = new Map(purchaseRows.map((r) => [r.id, r]));
    state.finance = view === "overview" ? data.finance : (view === "settlements" ? data : null);
    state.income = view === "overview" ? data.income : (view === "income" ? data : null);
    state.services = view === "services" ? data : null;
    state.utilities = view === "utilities" ? data : null;
    const makeView = {
      overview: () => overview(data),
      purchases: () => purchasesView(data),
      prices: () => pricesView(data),
      services: () => servicesView(data),
      utilities: () => utilitiesView(data),
      income: () => incomeView(data),
      reports: () => reportsView(data),
      settlements: () => financeView(data),
      catalog: catalogView,
      accounts: () => accountsView(data),
    };
    content.innerHTML = makeView[view]();
  } catch (error) {
    if (ticket !== state.ticket) return;
    if (!keep) content.innerHTML = `<button class="outline" type="button" data-action="retry">إعادة التحميل</button>`;
    alertAt("#app-error", error.message);
  } finally {
    if (ticket === state.ticket) $("#main").setAttribute("aria-busy", "false");
  }
}

function currentDate() {
  const parts = new Intl.DateTimeFormat("en-CA", {timeZone: "Africa/Cairo",
    year: "numeric", month: "2-digit", day: "2-digit"}).formatToParts(new Date());
  const {year, month, day} = Object.fromEntries(parts.map(({type, value}) => [type, value]));
  return `${year}-${month}-${day}`;
}

function input(name, label, value, config = {}) {
  const {type = "text", required = true, limit = 120, list = "", wide = "", decimalField = false} = config;
  return `<label class="${wide}">${label}<input name="${name}" type="${type}" value="${esc(value)}"
    ${required ? "required" : ""} maxlength="${limit}"${list ? ` list="${list}"` : ""}${decimalField ? ' inputmode="decimal" dir="ltr"' : ""}></label>`;
}

function memo(value) {
  return `<label class="wide">ملاحظات <textarea name="note" rows="2" maxlength="500">${esc(value)}</textarea></label>`;
}

function unitChoices() {
  const units = new Set([...PURCHASE_UNITS, "قطعة", ...state.catalog.map((entry) => entry.unit)]);
  return `<datalist id="unit-list">${options([...units].map((u) => [u, u]), "")}</datalist>`;
}

function purchaseUnitChoice(unit) {
  return unit && !PURCHASE_UNITS.includes(unit) ? CUSTOM_UNIT : unit || "";
}

function purchaseUnitFields(unit) {
  const selected = purchaseUnitChoice(unit);
  const custom = selected === CUSTOM_UNIT;
  const choices = [["", "اختر الوحدة"], ...PURCHASE_UNITS.map((name) => [name, name]), [CUSTOM_UNIT, "أخرى"]];
  return `<label>الوحدة<select name="unit_choice" required>${options(choices, selected)}</select></label>
    <label class="wide" id="custom-purchase-unit"${custom ? "" : " hidden"}>اسم الوحدة
      <input name="unit" value="${esc(custom ? unit : "")}" maxlength="40"${custom ? " required" : " disabled"}>
    </label>`;
}

function syncPurchaseUnit() {
  const custom = field("unit_choice").value === CUSTOM_UNIT;
  $("#custom-purchase-unit").hidden = !custom;
  field("unit").disabled = !custom;
  field("unit").required = custom;
}

function catalogEditor() {
  const categories = state.categories.map((name) => [name, name]);
  return `<div class="editor-grid">
    ${input("name", "اسم الصنف", "", {wide: "double"})}
    <label>القسم<select name="category" required>${options([["", "اختر القسم"], ...categories], "")}</select></label>
    ${input("unit", "الوحدة", "", {limit: 40, list: "unit-list"})}
    ${unitChoices()}
    ${input("suggested_quantity", "الكمية المقترحة (اختياري)", "", {required: false, limit: 24, decimalField: true})}
    <label>البيت المقترح<select name="beneficiary">${options(formHouses([["", "عام"]]), formHouse(""))}</select></label>
    ${memo("")}
  </div>`;
}

function sharedRuleLabel(rule) {
  const [sto, home] = state.sharedSplits.presets[rule];
  const label = rule === "meat" ? "لحوم وفراخ" : "مشترك عادي";
  return `${label} · بيت ستو ${NUMBER.format(sto / 100)}٪ · بيتنا ${NUMBER.format(home / 100)}٪`;
}

function selectedSharedPreset(rule, item, category) {
  if (rule !== "auto") return rule;
  if (state.sharedSplits.meat_categories.includes(category)) return "meat";
  const plain = item.normalize("NFKC").replace(/[\u0640\u064b-\u065f\u0670]/g, "")
    .replace(/[أإآٱ]/g, "ا").replace(/ة/g, "ه");
  const words = new Set((plain.match(/[ء-غف-ي]+/g) || []).map((word) => word.replace(/^ال/, "")));
  const meat = state.sharedSplits.meat_words.some((word) => words.has(word));
  const other = state.sharedSplits.other_words.some((word) => words.has(word));
  return meat && !other ? "meat" : "regular";
}

function purchaseSplitFields(record) {
  const [sto, home] = state.sharedSplits.presets.regular;
  const choices = [["auto", "تلقائي حسب الصنف"], ["regular", sharedRuleLabel("regular")],
    ["meat", sharedRuleLabel("meat")], ["manual", "تقسيم يدوي"]];
  return `<div class="wide split-field editor-grid" id="split-field" hidden>
    <label class="wide">قاعدة التقسيم<select name="split_rule">${options(choices, record.beneficiary === "shared" ? "manual" : "auto")}</select></label>
    <p class="hint wide" id="split-rule-note"></p>
    <div class="wide editor-grid" id="manual-split" hidden>
      <label class="wide">طريقة تقسيم المصروف<select name="split_mode">
        ${options([["percent", "بالنسب المئوية"], ["amount", "بالمبالغ"]], record.split_mode || "percent")}
      </select></label>
      ${input("split_s", '<span id="split-s-label">حصة بيت ستو</span>', decimal(record.split_s ?? sto, 100), {limit: 24, decimalField: true})}
      ${input("split_h", '<span id="split-h-label">حصة بيتنا</span>', decimal(record.split_h ?? home, 100), {limit: 24, decimalField: true})}
      <button class="outline" id="equal-split" type="button">تقسيم بالتساوي</button>
    </div>
  </div>`;
}

function purchaseEditor(entry, record) {
  const r = record || {};
  const categories = state.categories.map((c) => [c, c]);
  if (r.category && !state.categories.includes(r.category)) categories.push([r.category, `${r.category} (قديم)`]);
  const chooseCatalog = !record && state.catalog.length ? `<label class="wide">اختيار من الكتالوج
    <select id="editor-catalog">${options([["", "صنف جديد / اختيار يدوي"], ...state.catalog.map((e) => [
      String(e.id), `${e.name} — ${HOUSES[e.beneficiary] || "عام"}`,
    ])], entry ? String(entry.id) : "")}</select></label>` : "";
  return `<div class="editor-grid">
    ${chooseCatalog}
    ${input("item", "الصنف", r.item ?? entry?.name, {wide: "double"})}
    <label>القسم<select name="category" required>${options([["", "اختر القسم"], ...categories], r.category ?? entry?.category ?? "")}</select></label>
    ${input("quantity", "الكمية / الوزن", decimal(r.quantity_milli, 1000) || entry?.suggested_quantity, {limit: 24, decimalField: true})}
    ${purchaseUnitFields(r.unit ?? entry?.unit)}
    ${input("price", "سعر الوحدة (ج.م)", decimal(r.price, 100), {limit: 24, decimalField: true})}
    ${input("date", "تاريخ الشراء", r.date || currentDate(), {type: "date"})}
    ${input("store", "المحل", r.store, {wide: "double"})}
    <label>البيت الدافع<select name="payer" required>${options(formHouses([["", "اختر البيت الدافع"]]), formHouse(r.payer))}</select></label>
    ${input("paid_by", "اسم الدافع (اختياري)", r.paid_by, {required: false, limit: 100})}
    <label>المستفيد<select name="beneficiary" required>${options(formHouses([["", "اختر المستفيد"]], beneficiaryOptions), formHouse(r.beneficiary ?? entry?.beneficiary))}</select></label>
    ${purchaseSplitFields(r)}
    <div class="preview wide"><b>إجمالي الشراء</b><strong id="purchase-total">—</strong><span class="hint" id="computed-shares"></span></div>
    ${memo(r.note)}
  </div>`;
}

function invoiceLine(record, defaultHouse) {
  const r = record || {};
  const id = r.id || crypto.randomUUID();
  const unit = purchaseUnitChoice(r.unit);
  const categories = state.categories.map((name) => [name, name]);
  if (r.category && !state.categories.includes(r.category)) categories.push([r.category, `${r.category} (قديم)`]);
  const unitOptions = [["", "اختر الوحدة"], ...PURCHASE_UNITS.map((name) => [name, name]), [CUSTOM_UNIT, "أخرى"]];
  const splitOptions = [["auto", "تلقائي حسب الصنف"], ["regular", sharedRuleLabel("regular")],
    ["meat", sharedRuleLabel("meat")], ["manual", "تقسيم يدوي"]];
  const [sto, home] = state.sharedSplits.presets.regular;
  return `<fieldset class="editor-grid invoice-line" data-invoice-line="${esc(id)}">
    <legend></legend>
    ${!record && state.catalog.length ? `<label class="wide">اختيار من الكتالوج
      <select name="line_catalog">${options([["", "اختيار يدوي"], ...state.catalog.map((c) => [
        String(c.id), `${c.name} — ${HOUSES[c.beneficiary] || "عام"}`,
      ])], "")}</select></label>` : ""}
    ${input("item", "الصنف", r.item, {wide: "double"})}
    <label>القسم<select name="category" required>${options([["", "اختر القسم"], ...categories], r.category || "")}</select></label>
    ${input("quantity", "الكمية / الوزن", decimal(r.quantity_milli, 1000), {limit: 24, decimalField: true})}
    <label>الوحدة<select name="unit_choice" required>${options(unitOptions, unit)}</select></label>
    ${input("price", "سعر الوحدة (ج.م)", decimal(r.price, 100), {limit: 24, decimalField: true})}
    <label class="wide" data-line-unit hidden>اسم الوحدة
      <input name="unit" maxlength="40" value="${esc(unit === CUSTOM_UNIT ? r.unit : "")}">
    </label>
    <label>المستفيد<select name="beneficiary" required>${options(formHouses([["", "اختر المستفيد"]], beneficiaryOptions),
      formHouse(r.beneficiary ?? defaultHouse))}</select></label>
    <label class="double" data-line-rule hidden>قاعدة التقسيم
      <select name="split_rule">${options(splitOptions, r.beneficiary === "shared" ? "manual" : "auto")}</select>
    </label>
    <div class="wide editor-grid split-field" data-line-manual hidden>
      <label class="wide">طريقة التقسيم<select name="split_mode">${options([["percent", "بالنسب المئوية"],
        ["amount", "بالمبالغ"]], r.split_mode || "percent")}</select></label>
      ${input("split_s", "حصة بيت ستو", decimal(r.split_s ?? sto, 100), {limit: 24, decimalField: true})}
      ${input("split_h", "حصة بيتنا", decimal(r.split_h ?? home, 100), {limit: 24, decimalField: true})}
    </div>
    <input type="hidden" name="line_note" value="${esc(r.note)}">
    <div class="wide preview"><strong data-line-total>—</strong><span class="hint" data-line-shares></span>
      <button class="text-action" type="button" data-remove-invoice-line>إزالة البند</button></div>
  </fieldset>`;
}

function invoiceEditor(record) {
  const r = record || {};
  return `<div class="editor-grid">
    ${r.invoice_number ? `<div class="wide preview"><strong>رقم الفاتورة ${num(r.invoice_number)}</strong></div>`
      : '<p class="wide hint">رقم الفاتورة بيتحدد تلقائيًا عند الحفظ.</p>'}
    ${input("date", "تاريخ الفاتورة", r.date || currentDate(), {type: "date"})}
    ${input("store", "المحل", r.store, {wide: "double"})}
    <label>البيت الدافع<select name="payer" required>${options(formHouses([["", "اختر البيت الدافع"]]), formHouse(r.payer))}</select></label>
    ${input("paid_by", "اسم الدافع (اختياري)", r.paid_by, {limit: 100, required: false})}
    ${input("reference", "رقم إيصال المحل (اختياري)", r.reference, {limit: 80, required: false})}
    ${memo(r.note)}
    <div class="wide invoice-lines" id="invoice-lines">${r.lines ? r.lines.map((line) => invoiceLine(line)).join("") : invoiceLine()}</div>
    <div class="wide preview"><strong id="invoice-total">إجمالي الفاتورة —</strong>
      <button class="outline" type="button" id="add-invoice-line">＋ إضافة بند</button></div>
  </div>`;
}

function lineField(line, name) {
  return $(`[name="${name}"]`, line);
}

function readInvoiceLine(line) {
  const value = (name) => lineField(line, name).value;
  const result = {id: line.dataset.invoiceLine, item: value("item"), category: value("category"),
    quantity: value("quantity"), price: value("price"), beneficiary: value("beneficiary"),
    unit: value("unit_choice") === CUSTOM_UNIT ? value("unit") : value("unit_choice"), note: value("line_note")};
  if (result.beneficiary === "shared") {
    result.split_rule = value("split_rule");
    if (result.split_rule === "manual") {
      for (const name of ["split_mode", "split_s", "split_h"]) result[name] = value(name);
    }
  }
  return result;
}

function syncInvoice() {
  const lines = [...form.querySelectorAll("[data-invoice-line]")];
  let total = 0n;
  let complete = true;
  for (const [index, line] of lines.entries()) {
    const data = readInvoiceLine(line);
    $("legend", line).textContent = `بند ${NUMBER.format(index + 1)}`;
    $("[data-remove-invoice-line]", line).disabled = lines.length === 1;
    const custom = lineField(line, "unit_choice").value === CUSTOM_UNIT;
    $("[data-line-unit]", line).hidden = !custom;
    lineField(line, "unit").disabled = !custom;
    lineField(line, "unit").required = custom;
    const shared = data.beneficiary === "shared";
    const manual = data.split_rule === "manual";
    $("[data-line-rule]", line).hidden = !shared;
    $("[data-line-manual]", line).hidden = !manual;
    lineField(line, "split_rule").disabled = !shared;
    for (const name of ["split_mode", "split_s", "split_h"]) lineField(line, name).disabled = !manual;
    const cents = centsForPurchase(data.quantity, data.price);
    $("[data-line-total]", line).innerHTML = cents == null ? "—" : money(Number(cents));
    const shares = $("[data-line-shares]", line);
    shares.textContent = "";
    if (cents == null) complete = false;
    else total += cents;
    if (shared && cents != null) {
      const preset = selectedSharedPreset(data.split_rule, data.item, data.category);
      const [s, h] = manual ? [scaled(data.split_s, 2), scaled(data.split_h, 2)]
        : state.sharedSplits.presets[preset].map(BigInt);
      const amounts = data.split_mode === "amount";
      if (s != null && h != null && s + h === (amounts ? cents : 10000n)) {
        const sto = amounts ? s : (cents * s + 5000n) / 10000n;
        shares.innerHTML = `بيت ستو ${money(Number(sto))} · بيتنا ${money(Number(cents - sto))}`;
      }
    }
  }
  $("#invoice-total").innerHTML = `إجمالي الفاتورة ${complete ? money(Number(total)) : "—"}`;
}

function invoiceFormData(quick = false) {
  const header = Object.fromEntries(["date", "store", "payer", "paid_by", "reference", "note"].map((name) => [name, field(name).value]));
  header.lines = quick
    ? quickRows().map(readQuickLine)
    : [...form.querySelectorAll("[data-invoice-line]")].map(readInvoiceLine);
  return header;
}

const quickRows = () => [...form.querySelectorAll("[data-quick-line]")];

function quickLine({item = "", quantity = "1", unit = "وحدة", price = "", category = "بقالة"} = {}) {
  const choice = purchaseUnitChoice(unit);
  const units = [...PURCHASE_UNITS.map((name) => [name, name]), [CUSTOM_UNIT, "أخرى"]];
  return `<div class="quick-row" data-quick-line="${crypto.randomUUID()}">
    ${input("item", "الصنف", item, {wide: "quick-item", list: "quick-catalog-items"})}
    ${input("quantity", "الكمية", quantity, {limit: 24, decimalField: true})}
    <label>الوحدة<select name="unit_choice" required>${options(units, choice)}</select></label>
    ${input("price", "سعر الوحدة (ج.م)", price, {limit: 24, decimalField: true})}
    <label>القسم<select name="category" required>${options(state.categories.map((name) => [name, name]), category)}</select></label>
    <output class="quick-line-total" data-quick-total aria-label="إجمالي البند">—</output>
    <button class="text-action" type="button" data-quick-remove aria-label="إزالة البند">إزالة</button>
    <label class="quick-custom-unit" data-quick-unit hidden>اسم الوحدة
      <input name="unit" maxlength="40" value="${esc(choice === CUSTOM_UNIT ? unit : "")}">
    </label>
  </div>`;
}

function quickInvoiceEditor() {
  const house = formHouse("");
  return `<div class="editor-grid" id="quick-invoice-fields">
    <label>الفاتورة لمين؟<select name="quick_beneficiary" required>${options(
      formHouses([["", "اختر المستفيد"]], beneficiaryOptions), house)}</select></label>
    <label>مين دفع؟<select name="payer" required>${options(formHouses([["", "اختر البيت الدافع"]]), house)}</select></label>
    ${input("date", "تاريخ الشراء", currentDate(), {type: "date"})}
    ${input("store", "المحل", "", {wide: "wide"})}
    <datalist id="quick-catalog-items">${options([...new Set(state.catalog.map((item) => item.name))].map((name) => [name, name]), "")}</datalist>
    <details class="wide report-detail quick-paste">
      <summary>لصق بنود من قائمة أو جدول</summary>
      <label>البنود
        <textarea id="quick-paste" rows="4" placeholder="اسم الصنف | الكمية | الوحدة | سعر الوحدة | القسم"></textarea>
      </label>
      <p class="hint">كل صنف في سطر. تقدر تلصق الأسماء بس، أو الأعمدة من جدول، أو تفصلها بعلامة |. الاسم والسعر لوحدهم كفاية لو الكمية وحدة واحدة.</p>
      <button class="outline" type="button" id="add-from-paste">إضافة البنود من النص</button>
      <p class="form-error" id="quick-paste-error" role="alert" hidden></p>
    </details>
    <div class="wide invoice-lines" id="quick-lines">${quickLine()}</div>
    <div class="wide preview"><div><strong id="quick-total">إجمالي الفاتورة —</strong><p class="hint" id="quick-shares"></p></div>
      <button class="outline" type="button" id="add-quick-line">＋ إضافة بند</button></div>
    <details class="wide report-detail"><summary>رقم إيصال المحل وملاحظات (اختياري)</summary>
      <div class="editor-grid">
        ${input("reference", "رقم إيصال المحل", "", {limit: 80, required: false, wide: "double"})}
        ${input("paid_by", "اسم الدافع", "", {limit: 100, required: false})}
        ${memo("")}
      </div>
    </details>
  </div>`;
}

function readQuickLine(row) {
  const value = (name) => lineField(row, name).value;
  const beneficiary = field("quick_beneficiary").value;
  const choice = value("unit_choice");
  return {id: row.dataset.quickLine, item: value("item"), category: value("category"), quantity: value("quantity"),
    unit: choice === CUSTOM_UNIT ? value("unit") : choice, price: value("price"), beneficiary,
    ...(beneficiary === "shared" ? {split_rule: "auto"} : {})};
}

function syncQuickInvoice() {
  const rows = quickRows();
  let total = 0n, stoShare = 0n, complete = true;
  for (const row of rows) {
    const data = readQuickLine(row);
    const custom = lineField(row, "unit_choice").value === CUSTOM_UNIT;
    $("[data-quick-unit]", row).hidden = !custom;
    lineField(row, "unit").disabled = !custom;
    lineField(row, "unit").required = custom;
    $("[data-quick-remove]", row).disabled = rows.length === 1;
    const cents = centsForPurchase(data.quantity, data.price);
    $("[data-quick-total]", row).innerHTML = cents == null ? "—" : money(Number(cents));
    if (cents == null) complete = false;
    else {
      total += cents;
      if (data.beneficiary === "shared") {
        const [sto] = state.sharedSplits.presets[selectedSharedPreset("auto", data.item, data.category)];
        stoShare += (cents * BigInt(sto) + 5000n) / 10000n;
      }
    }
  }
  $("#quick-total").innerHTML = `إجمالي الفاتورة ${complete ? money(Number(total)) : "—"}`;
  $("#quick-shares").innerHTML = complete && field("quick_beneficiary").value === "shared"
    ? `بيت ستو ${money(Number(stoShare))} · بيتنا ${money(Number(total - stoShare))}` : "";
}

function findQuickCatalog(name) {
  const house = field("quick_beneficiary").value;
  const matching = state.catalog.filter((entry) => entry.name === name.trim());
  return matching.find((item) => item.beneficiary === house) || matching[0];
}

function quickCatalogDefaults(row, name) {
  const entry = findQuickCatalog(name);
  if (!entry) return;
  const fill = (key, value) => {
    const control = lineField(row, key);
    if (!control.dataset.preferred) control.value = value;
  };
  fill("category", entry.category);
  fill("quantity", entry.suggested_quantity || "1");
  fill("unit_choice", purchaseUnitChoice(entry.unit));
  if (!lineField(row, "unit_choice").dataset.preferred) lineField(row, "unit").value = entry.unit;
}

function parsePastedQuickLines(text) {
  const rows = [];
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    if (!raw.trim()) continue;
    const cells = raw.split(raw.includes("\t") ? "\t" : "|").map((value) => value.trim());
    if (rows.length === 0 && cells[0] === "الصنف" && cells.length > 1) continue;
    const [item, ...columns] = cells;
    const entry = findQuickCatalog(item);
    const [quantity = entry?.suggested_quantity || "1", unit = entry?.unit || "وحدة",
      price = "", category = entry?.category || "بقالة"] =
      cells.length === 2 ? ["1", "وحدة", columns[0]] : columns;
    const q = scaled(quantity || "1", 3), p = price ? scaled(price, 2) : 0n;
    if (cells.length > 5 || !item || item.length > 120 || unit.length > 40 ||
        (category && !state.categories.includes(category)) ||
        q == null || q < 1n || q > 999999999n || p == null || p > 999999999999n) {
      throw new Error(`راجع اسم الصنف والأعمدة في السطر ${NUMBER.format(index + 1)}.`);
    }
    rows.push({item, quantity: quantity || "1", unit: unit || "وحدة", price, category: category || "بقالة"});
  }
  if (!rows.length) throw new Error("الصق بندًا واحدًا على الأقل.");
  return rows;
}

function addPastedQuickLines() {
  const paste = $("#quick-paste");
  alertAt("#quick-paste-error");
  try {
    const records = parsePastedQuickLines(paste.value);
    const rows = quickRows();
    if (rows.length === 1 && !lineField(rows[0], "item").value && !lineField(rows[0], "price").value) rows[0].remove();
    $("#quick-lines").insertAdjacentHTML("beforeend", records.map(quickLine).join(""));
    paste.value = "";
    paste.closest("details").open = false;
    syncQuickInvoice();
  } catch (error) {
    alertAt("#quick-paste-error", error.message);
  }
}

function transferEditor(record) {
  const r = record || {};
  return `<div class="editor-grid">
    ${input("date", "تاريخ التحويل", r.date || currentDate(), {type: "date"})}
    <label>من بيت<select name="sender" required>${options([["", "اختر البيت المحوّل"], ...householdOptions], r.sender || state.finance?.debtor || "")}</select></label>
    <div><span class="hint">إلى بيت</span><p id="transfer-recipient"></p></div>
    ${input("amount", "مبلغ التحويل (ج.م)", decimal(r.amount, 100), {decimalField: true, limit: 24, wide: "double"})}
    ${!record && state.finance?.amount ? `<button type="button" class="outline" id="fill-balance">استخدام مبلغ الرصيد</button>` : ""}
    ${memo(r.note)}
  </div>`;
}

function incomeEditor(record, opening = false) {
  const r = record || {};
  const dateLabel = opening ? "تاريخ بداية الرصيد" : "تاريخ استلام الدخل";
  const amountLabel = opening ? "الرصيد الافتتاحي (ج.م)" : "المبلغ المستلم (ج.م)";
  return `<div class="editor-grid">
    ${input("date", dateLabel, r.date || currentDate(), {type: "date"})}
    ${input("amount", amountLabel, decimal(r.amount, 100), {decimalField: true, limit: 24, wide: "double"})}
    ${opening
      ? `<p class="hint wide">اكتب الرصيد في بداية اليوم. الرصيد المحسوب يشمل الحركات المسجّلة من نفس اليوم.</p>`
      : input("source", "مصدر الدخل (مثل المعاش)", r.source, {wide: "wide"})}
    ${memo(r.note)}
  </div>`;
}

function providerEditor(record, continueToCharge) {
  const r = record || {};
  return `<div class="editor-grid">
    ${continueToCharge ? `<p class="hint wide">أضف مقدم الخدمة الأول. بعد الحفظ هيفتح نموذج الخدمة الجديدة.</p>` : ""}
    ${input("name", "اسم مقدم الخدمة", r.name, {wide: "double"})}
    <label>نوع الخدمة<select name="kind" required>${options([["", "اختر النوع"],
      ...Object.entries(state.services.kinds)], r.kind || "")}</select></label>
    ${record ? "" : `<label class="wide">سجل مقدم الخدمة<select name="house">${options(formHouses([["", "عام"]]), formHouse(""))}</select></label>`}
    ${memo(r.note)}
  </div>`;
}

function serviceTypeEditor() {
  return `<div class="editor-grid">
    ${input("name", "اسم نوع الخدمة", "", {limit: 60, wide: "wide"})}
    <p class="hint wide">النوع هيظهر في قائمة «نوع الخدمة» عند إضافة مقدم خدمة أو تعديله.</p>
  </div>`;
}

function householdUserEditor() {
  return `<div class="editor-grid">
    ${input("username", "اسم المستخدم", "", {limit: 60, wide: "double"})}
    <label>البيت<select name="house" required>${options([["", "اختر البيت"], ...householdOptions], state.workspace)}</select></label>
    <label class="wide">كلمة المرور<input type="password" name="password" autocomplete="new-password" minlength="10" maxlength="256" required></label>
    <label class="wide">تأكيد كلمة المرور<input type="password" name="confirmation" autocomplete="new-password" minlength="10" maxlength="256" required></label>
    <p class="hint wide">اختر كلمة مرور من ١٠ محارف على الأقل.</p>
  </div>`;
}

function chargeEditor(record, providerId = "") {
  const r = record || {};
  const providers = providerOptions();
  const selected = r.provider_id || providerId || state.serviceFilters.provider || (providers.length === 1 ? providers[0][0] : "");
  return `<div class="editor-grid">
    <label class="double">مقدم الخدمة<select name="provider_id" required>${options(
      [["", "اختر مقدم الخدمة"], ...providers], selected)}</select></label>
    ${input("date", "تاريخ الخدمة", r.date || currentDate(), {type: "date"})}
    ${input("description", "بيان الخدمة", r.description, {wide: "wide"})}
    <label>البيت المستفيد<select name="beneficiary" required>${options(formHouses([["", "اختر البيت المستفيد"]]),
      formHouse(r.beneficiary ?? state.serviceFilters.house))}</select></label>
    ${input("amount", "قيمة الخدمة (ج.م)", decimal(r.amount, 100), {decimalField: true, limit: 24, wide: "double"})}
    ${memo(r.note)}
  </div>`;
}

function utilityEditor(record) {
  const r = record || {};
  return `<div class="editor-grid">
    <label>نوع المرفق<select name="utility_kind" required>${options([["", "اختر المرفق"],
      ...Object.entries(state.utilities.kinds)], r.utility_kind ?? state.utilityFilters.utility ?? "")}</select></label>
    <label>البيت المستفيد<select name="beneficiary" required>${options(formHouses([["", "اختر البيت"]]),
      formHouse(r.beneficiary ?? state.utilityFilters.house))}</select></label>
    ${input("billing_period", "شهر الفاتورة", r.billing_period || state.utilityFilters.billing_period || currentDate().slice(0, 7), {type: "month"})}
    ${input("date", "تاريخ الفاتورة", r.date || currentDate(), {type: "date"})}
    ${input("due_date", "تاريخ الاستحقاق (اختياري)", r.due_date, {type: "date", required: false})}
    ${input("amount", "قيمة الفاتورة (ج.م)", decimal(r.amount, 100), {decimalField: true, limit: 24})}
    ${input("account_reference", "رقم الحساب أو العداد (اختياري)", r.account_reference, {limit: 100, required: false, wide: "wide"})}
    ${memo(r.note)}
  </div>`;
}

function paymentEditor(record, charge) {
  const r = record || {};
  const maximum = charge.remaining + (r.amount || 0);
  return `<div class="editor-grid">
    <input type="hidden" name="charge_id" value="${charge.id}">
    <p class="wide">${esc(charge.description)} · ${charge.billing_period ? num(charge.billing_period) : esc(charge.provider_name)} · ${pill(charge.beneficiary)}</p>
    ${input("date", "تاريخ الدفعة", r.date || currentDate(), {type: "date"})}
    <label>البيت الدافع<select name="payer" required>${options(formHouses([]), formHouse(r.payer || charge.beneficiary))}</select></label>
    ${input("amount", "مبلغ الدفعة (ج.م)", decimal(r.amount, 100), {decimalField: true, limit: 24})}
    <p class="hint wide">المتاح تسجيله كدفعة ${money(maximum)}</p>
    ${memo(r.note)}
  </div>`;
}

function openEditor(type, record, entry) {
  if (!state.session || dialog.open) return;
  const opening = type === "opening-balance";
  const collectionPaths = {"opening-balance": "/api/opening-balance", catalog: "/api/catalog",
    "service-types": "/api/service-types", "purchase-categories": "/api/purchase-categories", accounts: "/api/users"};
  const table = {"utility-bill": "service_charges", "quick-invoice": "invoices"}[type] || type;
  const path = collectionPaths[type] ?? `/api/${table}/${record?.id || crypto.randomUUID()}`;
  const continueToCharge = type === "providers" && entry?.continueToCharge;
  state.editor = {type, record, path, busy: false, continueToCharge};
  const editors = {
    catalog: ["إضافة صنف جديد", "", catalogEditor],
    "purchase-categories": ["إضافة قسم", "", () => input("name", "اسم القسم", "", {limit: 60})],
    "service-types": ["إضافة نوع خدمة", "", serviceTypeEditor],
    accounts: ["إضافة حساب لبيت", "", householdUserEditor],
    purchases: ["إضافة شراء", "تفاصيل الشراء", () => purchaseEditor(entry, record)],
    invoices: ["تسجيل فاتورة طلبات", "تعديل فاتورة طلبات", () => invoiceEditor(record)],
    "quick-invoice": ["تسجيل سريع", "", quickInvoiceEditor],
    transfers: ["تسجيل تحويل", "تفاصيل التحويل", () => transferEditor(record)],
    incomes: ["تسجيل دخل", "تعديل الدخل", () => incomeEditor(record)],
    "opening-balance": ["ضبط الرصيد الافتتاحي", "تعديل الرصيد الافتتاحي", () => incomeEditor(record, true)],
    providers: ["إضافة مقدم خدمة", "تعديل حساب مقدم الخدمة", () => providerEditor(record, continueToCharge)],
    service_charges: ["إضافة خدمة جديدة", "تعديل الخدمة", () => chargeEditor(record, entry?.providerId)],
    "utility-bill": ["إضافة فاتورة", "تعديل الفاتورة", () => utilityEditor(record)],
    service_payments: ["تسجيل دفعة", "تعديل الدفعة", () => paymentEditor(record, entry)],
  };
  const [newTitle, editTitle, fields] = editors[type];
  dialog.classList.toggle("quick-invoice", type === "quick-invoice");
  $("#editor-title").textContent = record ? editTitle : newTitle;
  $("#editor-fields").innerHTML = fields();
  const inlineCategory = $("#editor-add-category");
  inlineCategory.hidden = Boolean(state.session.house) || !["purchases", "invoices", "quick-invoice", "catalog"].includes(type);
  inlineCategory.open = false;
  $("#inline-category-name").value = "";
  alertAt("#inline-category-error");
  alertAt("#inline-category-status");
  $("#delete-record").hidden = !record || opening;
  $("#delete-record").textContent = type === "invoices" ? "حذف الفاتورة" : "حذف العملية";
  alertAt("#editor-error");
  if (type === "quick-invoice") syncQuickInvoice();
  else if (type === "invoices") syncInvoice();
  else updatePreview();
  dialog.showModal();
}

function scaled(raw, digits) {
  raw = raw.trim()
    .replace(/[٠-٩]/g, (c) => String(c.charCodeAt(0) - 1632))
    .replace(/[۰-۹]/g, (c) => String(c.charCodeAt(0) - 1776))
    .replace("٫", ".");
  const [whole, fraction = ""] = raw.split(".");
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(raw) || raw.length > 24 || fraction.length > digits) return null;
  return BigInt((whole || "0") + fraction.padEnd(digits, "0"));
}

function centsForPurchase(quantity, price) {
  const q = scaled(quantity, 3), p = scaled(price, 2);
  if (q == null || p == null || q < 1n || q > 999999999n || p > 999999999999n) return null;
  const total = (q * p + 500n) / 1000n;
  return total <= 999999999999n ? total : null;
}

const previewTotal = () => centsForPurchase(field("quantity").value, field("price").value);

function updatePreview() {
  if (state.editor?.type === "transfers") {
    $("#transfer-recipient").textContent = HOUSES[OTHER[field("sender").value]] || "—";
    return;
  }
  if (state.editor?.type !== "purchases") return;
  const total = previewTotal();
  $("#purchase-total").innerHTML = total == null ? "—" : money(Number(total));
  const shared = field("beneficiary").value === "shared";
  const rule = field("split_rule").value;
  const manual = shared && rule === "manual";
  const percent = !manual || field("split_mode").value === "percent";
  $("#split-field").hidden = !shared;
  field("split_rule").disabled = !shared;
  $("#manual-split").hidden = !manual;
  for (const name of ["split_s", "split_h", "split_mode"]) field(name).disabled = !manual;
  const preset = shared && !manual ? selectedSharedPreset(rule, field("item").value, field("category").value) : null;
  $("#split-rule-note").hidden = !preset || rule !== "auto";
  if (preset && rule === "auto") $("#split-rule-note").textContent = sharedRuleLabel(preset);
  $("#equal-split").disabled = !percent && total == null;
  $("#split-s-label").textContent = `حصة بيت ستو ${percent ? "(٪)" : "(ج.م)"}`;
  $("#split-h-label").textContent = `حصة بيتنا ${percent ? "(٪)" : "(ج.م)"}`;
  const parts = $("#computed-shares");
  parts.replaceChildren();
  if (!shared || total == null) return;
  const [s, h] = preset ? state.sharedSplits.presets[preset].map(BigInt)
    : [scaled(field("split_s").value, 2), scaled(field("split_h").value, 2)];
  const target = percent ? 10000n : total;
  if (s == null || h == null || s + h !== target) {
    parts.textContent = percent ? "مجموع الحصتين ١٠٠٪" : "مجموع الحصتين يساوي إجمالي الشراء";
    return;
  }
  const share = percent ? (total * s + 5000n) / 10000n : s;
  parts.innerHTML = `بيت ستو ${money(Number(share))} · بيتنا ${money(Number(total - share))}`;
}

function equalSplit() {
  if (field("split_mode").value === "percent") {
    field("split_s").value = "50";
    field("split_h").value = "50";
  } else {
    const total = previewTotal();
    if (total == null) return;
    const s = (total + 1n) / 2n;
    field("split_s").value = decimal(Number(s), 100);
    field("split_h").value = decimal(Number(total - s), 100);
  }
  updatePreview();
}

function applyCatalog(id) {
  const entry = state.catalog.find((e) => String(e.id) === id);
  if (!entry) return;
  field("item").value = entry.name;
  field("category").value = entry.category;
  const selectedUnit = purchaseUnitChoice(entry.unit);
  field("unit_choice").value = selectedUnit;
  field("unit").value = selectedUnit === CUSTOM_UNIT ? entry.unit : "";
  syncPurchaseUnit();
  field("quantity").value = entry.suggested_quantity || "";
  field("beneficiary").value = formHouse(entry.beneficiary);
}

function editorBusy(busy) {
  if (!state.editor) return;
  state.editor.busy = busy;
  for (const button of dialog.querySelectorAll(".dialog-actions button, .dialog-heading button")) {
    button.disabled = busy;
  }
}

async function saveInlineCategory() {
  const editor = state.editor;
  if (!editor || editor.busy || $("#editor-add-category").hidden) return;
  const input = $("#inline-category-name");
  const button = $("#save-inline-category");
  const name = input.value.trim();
  alertAt("#inline-category-error");
  alertAt("#inline-category-status");
  if (!name) {
    alertAt("#inline-category-error", "اكتب اسم القسم.");
    input.focus();
    return;
  }
  editorBusy(true);
  input.disabled = button.disabled = true;
  try {
    const category = await api("/api/purchase-categories", "POST", {name});
    if (state.editor !== editor) return;
    if (!state.categories.includes(category.name)) state.categories.push(category.name);
    if (!state.filterCategories.includes(category.name)) state.filterCategories.push(category.name);
    for (const select of form.querySelectorAll('#editor-fields select[name="category"]')) {
      if (![...select.options].some((opt) => opt.value === category.name)) {
        select.add(new Option(category.name, category.name));
      }
    }
    input.value = "";
    alertAt("#inline-category-status", `القسم «${category.name}» متاح دلوقتي في قائمة القسم.`);
  } catch (error) {
    if (state.editor === editor) alertAt("#inline-category-error", error.message);
  } finally {
    input.disabled = button.disabled = false;
    if (state.editor === editor) editorBusy(false);
  }
}

async function saveRecord(method) {
  const editor = state.editor;
  if (!editor || editor.busy) return;
  const quick = editor.type === "quick-invoice";
  const invoice = editor.type === "invoices" || quick;
  const warning = invoice ? "تأكيد حذف الفاتورة وكل بنودها من سجل المشتريات؟"
    : "هيتم حذف العملية من السجل وتحديث الأرصدة. تأكيد الحذف؟";
  if (method === "DELETE" && !window.confirm(warning)) return;
  const params = method === "DELETE" ? {} : invoice ? invoiceFormData(quick) : Object.fromEntries(new FormData(form));
  if (editor.type === "purchases" && method !== "DELETE") {
    if (params.unit_choice !== CUSTOM_UNIT) params.unit = params.unit_choice;
    delete params.unit_choice;
  }
  if (editor.record) params.version = editor.record.version;
  editorBusy(true);
  alertAt("#editor-error");
  try {
    const saved = await api(editor.path, method, params);
    if (method === "DELETE" && editor.type === "providers" && state.serviceFilters.provider === editor.record.id) {
      delete state.serviceFilters.provider;
    }
    const closed = editor.continueToCharge
      ? new Promise((resolve) => dialog.addEventListener("close", resolve, {once: true}))
      : null;
    dialog.close();
    const addedCatalogItem = editor.type === "catalog";
    const savedMessage = {catalog: "تم حفظ الصنف في الكتالوج.", "service-types": "تم حفظ نوع الخدمة.",
      "purchase-categories": "تم حفظ قسم المشتريات.",
      accounts: "تم إنشاء حساب البيت."};
    const message = invoice ? `تم حفظ الفاتورة ${saved.invoice_number}.` : savedMessage[editor.type];
    toast(method === "DELETE" ? "تم حذف العملية." : (message || "تم حفظ العملية."));
    await navigate({keep: true});
    if (closed) {
      await closed;
      if (viewName() === "services" && state.services?.providers.some((provider) => provider.id === saved.id)) {
        openEditor("service_charges", null, {providerId: saved.id});
      }
    }
    if (addedCatalogItem) {
      const search = $("#catalog-search");
      if (search) {
        search.value = saved.name;
        $("#catalog-entries").innerHTML = catalogEntries(saved.name);
      }
    }
  } catch (error) {
    if (dialog.open) alertAt("#editor-error", error.message);
  } finally {
    if (state.editor === editor) editorBusy(false);
  }
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  if (state.editor) saveRecord(state.editor.record ? "PUT" : "POST");
});
$("#save-inline-category").addEventListener("click", saveInlineCategory);
$("#inline-category-name").addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    saveInlineCategory();
  }
});
form.addEventListener("input", () => {
  if (state.editor?.type === "quick-invoice") syncQuickInvoice();
  else if (state.editor?.type === "invoices") syncInvoice();
  else updatePreview();
});
form.addEventListener("change", (event) => {
  if (state.editor?.type === "quick-invoice") {
    const row = event.target.closest("[data-quick-line]");
    const {name, value} = event.target;
    if (row && name === "item") quickCatalogDefaults(row, value);
    if (row && ["category", "quantity", "unit_choice", "unit"].includes(name)) {
      lineField(row, name === "unit" ? "unit_choice" : name).dataset.preferred = "true";
    }
    const header = $("#quick-invoice-fields");
    if (name === "payer") header.dataset.payerPicked = "true";
    if (name === "quick_beneficiary" && !header.dataset.payerPicked) field("payer").value = value === "shared" ? "" : value;
    syncQuickInvoice();
    return;
  }
  if (state.editor?.type === "invoices") {
    const line = event.target.closest("[data-invoice-line]");
    if (line && event.target.name === "line_catalog") {
      const entry = state.catalog.find((item) => String(item.id) === event.target.value);
      if (entry) {
        lineField(line, "item").value = entry.name;
        lineField(line, "category").value = entry.category;
        lineField(line, "quantity").value = entry.suggested_quantity || "";
        lineField(line, "unit_choice").value = purchaseUnitChoice(entry.unit);
        lineField(line, "unit").value = purchaseUnitChoice(entry.unit) === CUSTOM_UNIT ? entry.unit : "";
        lineField(line, "beneficiary").value = formHouse(lineField(line, "beneficiary").value || entry.beneficiary);
      }
    }
    if (line && event.target.name === "split_mode") {
      const [sto, home] = state.sharedSplits.presets.regular;
      const percent = event.target.value === "percent";
      lineField(line, "split_s").value = percent ? decimal(sto, 100) : "";
      lineField(line, "split_h").value = percent ? decimal(home, 100) : "";
    }
    syncInvoice();
    return;
  }
  if (event.target.id === "editor-catalog") applyCatalog(event.target.value);
  if (event.target.name === "unit_choice") syncPurchaseUnit();
  if (event.target.name === "split_mode") {
    const percent = event.target.value === "percent";
    field("split_s").value = percent ? "50" : "";
    field("split_h").value = percent ? "50" : "";
  }
  updatePreview();
});
form.addEventListener("click", (event) => {
  if (state.editor?.type === "quick-invoice") {
    if (state.editor.busy) return;
    if (event.target.id === "add-quick-line") {
      const lines = $("#quick-lines");
      lines.insertAdjacentHTML("beforeend", quickLine());
      syncQuickInvoice();
      lineField(lines.lastElementChild, "item").focus();
    }
    if (event.target.id === "add-from-paste") addPastedQuickLines();
    const remove = event.target.closest("[data-quick-remove]");
    if (remove && quickRows().length > 1) {
      remove.closest("[data-quick-line]").remove();
      syncQuickInvoice();
    }
    return;
  }
  if (state.editor?.type === "invoices") {
    if (state.editor.busy) return;
    const lines = $("#invoice-lines");
    if (event.target.id === "add-invoice-line") {
      const lastHouse = lineField(lines.lastElementChild, "beneficiary").value;
      lines.insertAdjacentHTML("beforeend", invoiceLine(null, lastHouse));
      syncInvoice();
      lineField(lines.lastElementChild, "item").focus();
    }
    const remove = event.target.closest("[data-remove-invoice-line]");
    if (remove && lines.children.length > 1) {
      remove.closest("[data-invoice-line]").remove();
      syncInvoice();
    }
    return;
  }
  if (event.target.id === "equal-split") equalSplit();
  if (event.target.id === "fill-balance" && state.finance?.amount) {
    field("sender").value = state.finance.debtor;
    field("amount").value = decimal(state.finance.amount, 100);
    updatePreview();
  }
});
$("#delete-record").addEventListener("click", () => saveRecord("DELETE"));
$("#new-purchase").addEventListener("click", () => openEditor("purchases"));
for (const id of ["#close-editor", "#cancel-editor"]) $(id).addEventListener("click", () => dialog.close());
dialog.addEventListener("cancel", (event) => {
  if (state.editor?.busy) event.preventDefault();
});
dialog.addEventListener("close", () => {
  editorBusy(false);
  state.editor = null;
  dialog.classList.remove("quick-invoice");
  $("#editor-fields").replaceChildren();
});

function filterKey() {
  return {income: "incomeFilters", services: "serviceFilters", utilities: "utilityFilters", prices: "priceFilters"}[viewName()] || "filters";
}

async function openPurchaseInvoice(id) {
  const view = viewName();
  try {
    const invoice = await api(`/api/invoices/${id}`);
    if (viewName() === view) openEditor("invoices", invoice);
  } catch (error) {
    if (state.session) alertAt("#app-error", error.message);
  }
}

content.addEventListener("click", (event) => {
  const exportLink = event.target.closest('a[href^="/api/export/"]');
  if (exportLink && authToken) {
    event.preventDefault();
    const href = exportLink.getAttribute("href");
    fetch(href, {headers: {Authorization: `Bearer ${authToken}`}})
      .then(async (res) => {
        if (!res.ok) throw new Error("تعذّر تصدير الملف.");
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        const match = /filename="([^"]+)"/.exec(res.headers.get("Content-Disposition") || "");
        a.download = match ? match[1] : href.split("?")[0].split("/").pop();
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      })
      .catch((error) => alertAt("#app-error", error.message));
    return;
  }
  const button = event.target.closest("[data-action]");
  if (!button) return;
  const {action, id, charge} = button.dataset;
  if (action === "new-invoice") openEditor("invoices");
  if (action === "quick-invoice") openEditor("quick-invoice");
  if (action === "open-invoice") openPurchaseInvoice(id);
  if (action === "show-price") {
    state.priceFilters.series = id;
    navigate({keep: true}).then(() => {
      if (viewName() === "prices" && state.priceFilters.series === id) $("#price-detail")?.focus();
    });
  }
  if (action === "new-house-user") openEditor("accounts");
  if (action === "edit-purchase") openEditor("purchases", state.records.get(id));
  if (action === "edit-transfer") openEditor("transfers", state.finance?.transfers.find((t) => t.id === id));
  if (action === "new-transfer") openEditor("transfers");
  if (action === "new-income") openEditor("incomes");
  if (action === "edit-income") openEditor("incomes", state.income?.entries.find((r) => r.id === id));
  if (action === "edit-opening") openEditor("opening-balance", state.income?.opening);
  if (action === "new-provider") openEditor("providers");
  if (action === "new-service-type") openEditor("service-types");
  if (action === "edit-provider") openEditor("providers", state.services.providers.find((r) => r.id === id));
  if (action === "new-charge") {
    if (state.services.providers.length) openEditor("service_charges");
    else openEditor("providers", null, {continueToCharge: true});
  }
  if (action === "new-bill") openEditor("utility-bill");
  const charges = (state.services || state.utilities)?.charges;
  if (action === "edit-charge") {
    const entry = charges.find((r) => r.id === id);
    openEditor(entry.utility_kind ? "utility-bill" : "service_charges", entry);
  }
  if (action === "new-payment") openEditor("service_payments", null, charges.find((r) => r.id === id));
  if (action === "edit-payment") {
    const service = charges.find((r) => r.id === charge);
    openEditor("service_payments", service.payments.find((r) => r.id === id), service);
  }
  if (action === "focus-provider") {
    state.serviceFilters.provider = id;
    navigate({keep: true});
  }
  if (action === "new-catalog-item") openEditor("catalog");
  if (action === "new-purchase-category") openEditor("purchase-categories");
  if (action === "pick-item") openEditor("purchases", null, state.catalog.find((e) => String(e.id) === id));
  if (action === "retry") navigate();
  if (action === "sort-purchases") {
    const sort = button.dataset.sort;
    if (sort) {
      if (state.purchaseSort.sort === sort) {
        state.purchaseSort.dir = state.purchaseSort.dir === "asc" ? "desc" : "asc";
      } else {
        state.purchaseSort = {
          sort,
          dir: sort === "date" || sort === "price" || sort === "total" ? "desc" : "asc",
        };
      }
      state.page = 0;
      navigate({keep: true});
    }
  }
  if (action === "clear-filters") {
    const key = filterKey();
    state[key] = key === "priceFilters" ? {} : {period: "month"};
    if (key === "filters") state.purchaseSort = {sort: "date", dir: "desc"};
    state.page = 0;
    navigate({keep: true});
  }
  if (action === "page-prev" || action === "page-next") {
    state.page = Math.max(0, state.page + (action === "page-prev" ? -1 : 1));
    navigate({keep: true});
  }
});
content.addEventListener("submit", (event) => {
  if (event.target.id !== "filters") return;
  event.preventDefault();
  const key = filterKey();
  state[key] = {...state[key], ...Object.fromEntries(new FormData(event.target))};
  state.page = 0;
  navigate({keep: true});
});
content.addEventListener("input", (event) => {
  if (event.target.id === "catalog-search") $("#catalog-entries").innerHTML = catalogEntries(event.target.value);
});
content.addEventListener("change", (event) => {
  if (event.target.id !== "dashboard-month") return;
  if (!event.target.value || !monthQuery(event.target.value).from) {
    event.target.value = state.month;
    return;
  }
  state.month = event.target.value;
  navigate({keep: true});
});
window.addEventListener("hashchange", () => {
  state.page = 0;
  navigate();
  window.scrollTo(0, 0);
});

$("#workspace").addEventListener("change", (event) => {
  if (!state.session || state.session.house) return;
  state.workspace = event.target.value;
  sessionStorage.setItem("ledger-workspace", state.workspace);
  state.filters = {period: "month"};
  state.purchaseSort = {sort: "date", dir: "desc"};
  state.serviceFilters = {period: "month"};
  state.utilityFilters = {period: "month"};
  state.priceFilters = {};
  state.page = 0;
  if (state.workspace === "h" && location.hash === "#income") {
    history.replaceState(null, "", "#overview");
  }
  navigate();
});

loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = $("button", event.target);
  button.disabled = true;
  alertAt("#login-error");
  try {
    const payload = Object.fromEntries(new FormData(loginForm));
    if (settingUp) payload.token = setupToken || payload.token.trim();
    const session = await api(settingUp ? "/api/setup" : "/api/login", "POST", payload);
    loginForm.reset();
    await showApp(session);
  } catch (error) {
    if (settingUp && (error.status === 403 || error.status === 409)) {
      setupToken = "";
      sessionStorage.removeItem("ledger-setup");
      setupMode(error.status === 403);
    }
    alertAt("#login-error", error.message);
  } finally {
    button.disabled = false;
  }
});
$("#logout").addEventListener("click", async (event) => {
  event.target.disabled = true;
  try {
    await api("/api/logout", "POST");
    showLogin();
  } catch (error) {
    if (state.session) alertAt("#app-error", error.message);
  } finally {
    event.target.disabled = false;
  }
});

$("#preview-admin-login")?.addEventListener("click", async (event) => {
  event.target.disabled = true;
  alertAt("#login-error");
  try {
    await showApp(await api("/api/preview-login", "POST"));
  } catch (error) {
    alertAt("#login-error", error.message);
  } finally {
    event.target.disabled = false;
  }
});

async function boot() {
  try {
    await showApp(await api("/api/session"));
  } catch (error) {
    if (error.status !== 401) throw error;
    const setup = await api("/api/setup");
    previewAutoLogin = Boolean(setup.previewAutoLogin);
    if (!setup.required) {
      setupToken = "";
      sessionStorage.removeItem("ledger-setup");
    }
    setupMode(setup.required);
  }
}

boot().catch((error) => alertAt("#login-error", error.message))
  .finally(() => { $("button[type='submit']", loginForm).disabled = false; });
